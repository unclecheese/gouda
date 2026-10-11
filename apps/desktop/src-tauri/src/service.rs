use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

const HANDSHAKE_PREFIX: &str = "GOUDA_SERVICE_READY ";
const REFUSED_PREFIX: &str = "GOUDA_SERVICE_REFUSED ";
const MAX_BACKOFF: Duration = Duration::from_secs(30);
// A run that lasted this long resets the backoff, so one crash a day doesn't stretch to 30s.
const HEALTHY_RUN: Duration = Duration::from_secs(60);
const KILL_ESCALATION: Duration = Duration::from_secs(5);
// Quick exits in a row before the supervisor gives up and asks the user to retry.
const MAX_QUICK_FAILURES: u32 = 5;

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

#[derive(Clone)]
pub struct Supervisor {
    state: Arc<Mutex<State>>,
    app: AppHandle,
    config: Arc<ServiceConfig>,
}

impl Supervisor {
    pub fn start(app: AppHandle, config: ServiceConfig) -> Self {
        let supervisor = Supervisor { state: Arc::new(Mutex::new(State::default())), app, config: Arc::new(config) };
        supervisor.spawn_loop();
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
            let deadline = Instant::now() + KILL_ESCALATION;
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
            unsafe { libc::kill(-pgid, libc::SIGKILL) };
            let _ = child.wait();
        }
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
                                    let _ = app.emit("service-ready", endpoint);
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

            let status = {
                let mut state = self.state.lock().unwrap();
                state.endpoint = None;
                if state.stopping {
                    return;
                }
                state.child.take().and_then(|mut c| c.wait().ok())
            };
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
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .process_group(0)
            .spawn()?;
        let stdout = child.stdout.take().expect("piped stdout");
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
}
