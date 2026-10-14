use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Runtime, Wry};

const HANDSHAKE_PREFIX: &str = "GOUDA_SERVICE_READY ";
const REFUSED_PREFIX: &str = "GOUDA_SERVICE_REFUSED ";
const MAX_BACKOFF: Duration = Duration::from_secs(30);
// A run that lasted this long resets the backoff, so one crash a day doesn't stretch to 30s.
const HEALTHY_RUN: Duration = Duration::from_secs(60);
const KILL_ESCALATION: Duration = Duration::from_secs(5);
// How long the service's own shutdown may take before it SIGKILLs its children and exits, passed to it in
// GOUDA_SHUTDOWN_DEADLINE_MS. Quitting waits a little longer than that before SIGKILLing the service's group, since the
// children it stops on the way out (agents, terminals, dev servers) live in groups of their own that the kill misses.
const SERVICE_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(15);
const STOP_ESCALATION: Duration = SERVICE_SHUTDOWN_DEADLINE.saturating_add(Duration::from_secs(3));
// Quick exits in a row before the supervisor gives up and asks the user to retry.
const MAX_QUICK_FAILURES: u32 = 5;
// The service's process group, kept in the data folder so a later launch can sweep a group an unclean exit left behind.
const PGID_FILE: &str = "service.pgid";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Endpoint {
    pub port: u16,
    pub token: String,
}

pub struct ServiceConfig {
    pub preferred_node: Option<PathBuf>,
    /// Runs the service under `node --watch`, so editing its source restarts it with a fresh handshake.
    pub watch: bool,
    pub entry: PathBuf,
    pub data_dir: PathBuf,
    pub data_key: String,
}

/// A line the service prints: its handshake, why it refuses to start, or anything else, which is logged.
#[derive(Debug, PartialEq, Eq)]
enum ServiceLine<'a> {
    Ready(&'a str),
    Refused(&'a str),
    Log(&'a str),
}

fn service_line(line: &str) -> ServiceLine<'_> {
    if let Some(json) = line.strip_prefix(HANDSHAKE_PREFIX) {
        ServiceLine::Ready(json)
    } else if let Some(reason) = line.strip_prefix(REFUSED_PREFIX) {
        ServiceLine::Refused(reason)
    } else {
        ServiceLine::Log(line)
    }
}

#[derive(Default)]
struct State {
    endpoint: Option<Endpoint>,
    child: Option<Child>,
    stopping: bool,
    failure: Option<String>,
}

pub struct Supervisor<R: Runtime = Wry> {
    state: Arc<Mutex<State>>,
    app: AppHandle<R>,
    config: Arc<ServiceConfig>,
}

impl<R: Runtime> Clone for Supervisor<R> {
    fn clone(&self) -> Self {
        Supervisor { state: self.state.clone(), app: self.app.clone(), config: self.config.clone() }
    }
}

/// Sends SIGTERM to a process group, then SIGKILL to whatever is left of it after `grace`.
fn kill_group(pgid: i32, grace: Duration) {
    if unsafe { libc::kill(-pgid, libc::SIGTERM) } != 0 {
        return;
    }
    escalate(pgid, grace);
}

/// SIGKILLs whatever is left of a signalled process group after `grace`.
fn escalate(pgid: i32, grace: Duration) {
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if unsafe { libc::kill(-pgid, 0) } != 0 {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    unsafe { libc::kill(-pgid, libc::SIGKILL) };
}

/// Whether `pid` leads a process group running `entry`: a service, or its `node --watch`, from this checkout.
/// A pid reused by anything else doesn't match.
fn leads_service_group(pid: i32, entry: &Path) -> bool {
    if unsafe { libc::getpgid(pid) } != pid {
        return false;
    }
    let Ok(output) = Command::new("ps").args(["-ww", "-o", "command=", "-p", &pid.to_string()]).output() else {
        return false;
    };
    String::from_utf8_lossy(&output.stdout).contains(&*entry.to_string_lossy())
}

/// Kills the group a previous launch's service left running, as when the app died without a clean exit.
fn sweep_stale_group(data_dir: &Path, entry: &Path, grace: Duration) {
    let file = data_dir.join(PGID_FILE);
    let Some(pgid) = std::fs::read_to_string(&file).ok().and_then(|text| text.trim().parse::<i32>().ok()) else {
        return;
    };
    if pgid > 1 && leads_service_group(pgid, entry) {
        eprintln!("[service] stopping a service group left by an earlier launch ({pgid})");
        kill_group(pgid, grace);
    }
    let _ = std::fs::remove_file(file);
}

impl<R: Runtime> Supervisor<R> {
    pub fn start(app: AppHandle<R>, config: ServiceConfig) -> Self {
        let supervisor = Supervisor { state: Arc::new(Mutex::new(State::default())), app, config: Arc::new(config) };
        let handle = supervisor.clone();
        thread::spawn(move || {
            sweep_stale_group(&handle.config.data_dir, &handle.config.entry, KILL_ESCALATION);
            handle.run();
        });
        supervisor
    }

    fn spawn_loop(&self) {
        let handle = self.clone();
        thread::spawn(move || handle.run());
    }

    /// The live endpoint, or why the service gave up.
    pub fn endpoint(&self) -> Result<Option<Endpoint>, String> {
        let state = self.state.lock().unwrap();
        match &state.failure {
            Some(failure) => Err(failure.clone()),
            None => Ok(state.endpoint.clone()),
        }
    }

    /// Starts again after the supervisor gave up.
    pub fn retry(&self) {
        let mut state = self.state.lock().unwrap();
        if state.stopping || state.failure.take().is_none() {
            return;
        }
        drop(state);
        self.spawn_loop();
    }

    /// Kills the service's whole process group: it owns agent and PTY children that must go with it.
    pub fn stop(&self) {
        let mut state = self.state.lock().unwrap();
        state.stopping = true;
        state.endpoint = None;
        if let Some(mut child) = state.child.take() {
            let pgid = child.id() as i32;
            unsafe { libc::kill(-pgid, libc::SIGTERM) };
            let deadline = Instant::now() + STOP_ESCALATION;
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
            unsafe { libc::kill(-pgid, libc::SIGKILL) };
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(self.config.data_dir.join(PGID_FILE));
    }

    fn give_up(&self, failure: String) {
        self.state.lock().unwrap().failure = Some(failure.clone());
        let _ = self.app.emit("service-failed", failure);
    }

    fn run(&self) {
        let app = &self.app;
        let config = &self.config;
        let mut backoff = Duration::from_secs(1);
        let mut quick_failures = 0;
        let mut last_error: Option<String> = None;
        loop {
            if self.state.lock().unwrap().stopping {
                return;
            }
            let node = match crate::node::find(config.preferred_node.as_deref()) {
                Ok(node) => node,
                Err(failure) => {
                    eprintln!("[service] {failure}");
                    self.give_up(failure);
                    return;
                }
            };
            let started = Instant::now();
            let mut refused: Option<String> = None;
            match self.spawn(&node, config) {
                Ok(stdout) => {
                    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                        match service_line(&line) {
                            ServiceLine::Ready(json) => match serde_json::from_str::<Endpoint>(json) {
                                Ok(endpoint) => {
                                    self.state.lock().unwrap().endpoint = Some(endpoint.clone());
                                    let _ = app.emit_to("main", "service-ready", endpoint);
                                }
                                Err(error) => eprintln!("[service] bad handshake: {error}"),
                            },
                            ServiceLine::Refused(reason) => {
                                eprintln!("[service] refused to start: {reason}");
                                refused = Some(reason.to_string());
                                // Under `node --watch` the watcher outlives the service and waits for an edit.
                                self.terminate_child();
                            }
                            ServiceLine::Log(line) => println!("[service] {line}"),
                        }
                    }
                }
                Err(error) => {
                    eprintln!("[service] failed to start: {error}");
                    last_error = Some(format!("{} could not start: {error}", node.display()));
                }
            }

            let (pgid, status) = {
                let mut state = self.state.lock().unwrap();
                state.endpoint = None;
                if state.stopping {
                    return;
                }
                match state.child.take() {
                    Some(mut child) => {
                        // Children that outlive the service, like `docker events`, would otherwise linger with ppid 1.
                        // They're signalled before the leader is reaped, while it still holds the group's id.
                        let pgid = child.id() as i32;
                        unsafe { libc::kill(-pgid, libc::SIGTERM) };
                        (Some(pgid), child.wait().ok())
                    }
                    None => (None, None),
                }
            };
            if let Some(pgid) = pgid {
                escalate(pgid, KILL_ESCALATION);
            }
            if let Some(failure) = refused {
                self.give_up(failure);
                return;
            }
            if started.elapsed() > HEALTHY_RUN {
                backoff = Duration::from_secs(1);
                quick_failures = 0;
            }
            quick_failures += 1;
            if let Some(status) = status {
                last_error = Some(format!("The service exited ({status})."));
            }
            if quick_failures >= MAX_QUICK_FAILURES {
                let failure = format!(
                    "The Gouda service failed {MAX_QUICK_FAILURES} times in a row. {}",
                    last_error.clone().unwrap_or_default()
                );
                eprintln!("[service] giving up: {failure}");
                self.give_up(failure);
                return;
            }
            eprintln!("[service] exited ({status:?}); restarting in {backoff:?}");
            let _ = app.emit("service-lost", ());
            thread::sleep(backoff);
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
    }

    fn terminate_child(&self) {
        if let Some(child) = &self.state.lock().unwrap().child {
            unsafe { libc::kill(-(child.id() as i32), libc::SIGTERM) };
        }
    }

    fn spawn(&self, node: &Path, config: &ServiceConfig) -> std::io::Result<std::process::ChildStdout> {
        let mut child = Command::new(node)
            .args(config.watch.then_some("--watch"))
            .arg(&config.entry)
            .env("GOUDA_DATA_DIR", &config.data_dir)
            .env("GOUDA_DATA_KEY", &config.data_key)
            .env("GOUDA_SHUTDOWN_DEADLINE_MS", SERVICE_SHUTDOWN_DEADLINE.as_millis().to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .process_group(0)
            .spawn()?;
        let stdout = child.stdout.take().expect("piped stdout");
        let _ = std::fs::write(config.data_dir.join(PGID_FILE), child.id().to_string());
        self.state.lock().unwrap().child = Some(child);
        Ok(stdout)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_handshake_line_carries_the_endpoint() {
        assert_eq!(service_line(r#"GOUDA_SERVICE_READY {"port":4317,"token":"t"}"#), ServiceLine::Ready(r#"{"port":4317,"token":"t"}"#));
    }

    #[test]
    fn a_refusal_line_carries_the_reason() {
        assert_eq!(
            service_line("GOUDA_SERVICE_REFUSED Another Gouda is using this data folder."),
            ServiceLine::Refused("Another Gouda is using this data folder.")
        );
    }

    #[test]
    fn any_other_line_is_logged() {
        assert_eq!(service_line("listening"), ServiceLine::Log("listening"));
        assert_eq!(service_line(" GOUDA_SERVICE_REFUSED indented"), ServiceLine::Log(" GOUDA_SERVICE_REFUSED indented"));
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gouda-supervisor-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn script(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-node");
        std::fs::write(&path, format!("#!/bin/sh\n{body}")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn running(pid: i32) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    fn until(timeout: Duration, mut done: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if done() {
                return true;
            }
            thread::sleep(Duration::from_millis(50));
        }
        done()
    }

    fn read_pid(path: &Path) -> Option<i32> {
        std::fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    #[test]
    fn a_restart_after_an_unexpected_exit_kills_the_old_group_first() {
        let dir = scratch_dir("restart");
        // The first run leaves a grandchild behind and exits; the second records whether it was still alive.
        let node = script(
            &dir,
            r#"[ "$1" = "-v" ] && { echo v24.0.0; exit 0; }
dir=$(dirname "$0")
if [ -f "$dir/grandchild.pid" ]; then
  if kill -0 "$(cat "$dir/grandchild.pid")" 2>/dev/null; then echo alive > "$dir/verdict"; else echo gone > "$dir/verdict"; fi
  exec sleep 600
fi
sleep 600 >/dev/null 2>&1 &
echo $! > "$dir/grandchild.pid"
exit 1
"#,
        );
        let app = tauri::test::mock_app();
        let config = ServiceConfig {
            preferred_node: Some(node),
            watch: false,
            entry: dir.join("main.ts"),
            data_dir: dir.clone(),
            data_key: "key".into(),
        };
        let supervisor = Supervisor::start(app.handle().clone(), config);
        let respawned = until(Duration::from_secs(15), || dir.join("verdict").exists());
        supervisor.stop();
        let grandchild = read_pid(&dir.join("grandchild.pid"));
        if let Some(pid) = grandchild.filter(|&pid| running(pid)) {
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
        assert!(respawned, "the service was never restarted");
        assert_eq!(std::fs::read_to_string(dir.join("verdict")).unwrap().trim(), "gone");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stopping_waits_out_the_service_shutdown_deadline_it_was_given_before_killing_it() {
        let dir = scratch_dir("stop");
        // Takes longer than a short escalation to shut down, as a service stopping live agents can.
        let node = script(
            &dir,
            r#"[ "$1" = "-v" ] && { echo v24.0.0; exit 0; }
dir=$(dirname "$0")
echo "$GOUDA_SHUTDOWN_DEADLINE_MS" > "$dir/deadline"
trap 'sleep 6; echo clean > "$dir/verdict"; exit 0' TERM
echo 'GOUDA_SERVICE_READY {"port":1,"token":"t"}'
while :; do sleep 0.1; done
"#,
        );
        let app = tauri::test::mock_app();
        let config = ServiceConfig {
            preferred_node: Some(node),
            watch: false,
            entry: dir.join("main.ts"),
            data_dir: dir.clone(),
            data_key: "key".into(),
        };
        let supervisor = Supervisor::start(app.handle().clone(), config);
        let ready = until(Duration::from_secs(10), || matches!(supervisor.endpoint(), Ok(Some(_))));
        supervisor.stop();
        assert!(ready, "the service never handed over its endpoint");
        assert_eq!(std::fs::read_to_string(dir.join("deadline")).unwrap().trim(), SERVICE_SHUTDOWN_DEADLINE.as_millis().to_string());
        assert_eq!(std::fs::read_to_string(dir.join("verdict")).map(|v| v.trim().to_string()).ok(), Some("clean".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stale_pgid_naming_a_live_gouda_group_is_swept() {
        let dir = scratch_dir("stale-gouda");
        let entry = dir.join("main.ts");
        let node = script(&dir, "sleep 600 >/dev/null 2>&1 &\necho $! > \"$(dirname \"$0\")/grandchild.pid\"\nwait\n");
        let mut ghost = Command::new(&node).arg("--watch").arg(&entry).process_group(0).spawn().unwrap();
        std::fs::write(dir.join(PGID_FILE), ghost.id().to_string()).unwrap();
        assert!(until(Duration::from_secs(5), || dir.join("grandchild.pid").exists()));
        let grandchild = read_pid(&dir.join("grandchild.pid")).unwrap();

        sweep_stale_group(&dir, &entry, Duration::from_millis(500));

        let leader_gone = until(Duration::from_secs(5), || matches!(ghost.try_wait(), Ok(Some(_))));
        let grandchild_gone = until(Duration::from_secs(5), || !running(grandchild));
        if !leader_gone || !grandchild_gone {
            unsafe { libc::kill(-(ghost.id() as i32), libc::SIGKILL) };
            let _ = ghost.wait();
        }
        assert!(leader_gone && grandchild_gone, "the stale group is still running");
        assert!(!dir.join(PGID_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stale_pgid_naming_an_unrelated_process_is_left_alone() {
        let dir = scratch_dir("stale-reused");
        let mut unrelated = Command::new("sleep").arg("600").process_group(0).spawn().unwrap();
        std::fs::write(dir.join(PGID_FILE), unrelated.id().to_string()).unwrap();

        sweep_stale_group(&dir, &dir.join("main.ts"), Duration::from_millis(500));

        let still_running = matches!(unrelated.try_wait(), Ok(None));
        let _ = unrelated.kill();
        let _ = unrelated.wait();
        assert!(still_running, "an unrelated process was killed");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
