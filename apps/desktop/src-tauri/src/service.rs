use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

const HANDSHAKE_PREFIX: &str = "GOUDA_SERVICE_READY ";
const MAX_BACKOFF: Duration = Duration::from_secs(30);
// A run that lasted this long resets the backoff, so one crash a day doesn't stretch to 30s.
const HEALTHY_RUN: Duration = Duration::from_secs(60);
const KILL_ESCALATION: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Endpoint {
    pub port: u16,
    pub token: String,
}

pub struct ServiceConfig {
    pub node: PathBuf,
    pub entry: PathBuf,
    pub data_dir: PathBuf,
    pub data_key: String,
}

#[derive(Default)]
struct State {
    endpoint: Option<Endpoint>,
    child: Option<Child>,
    stopping: bool,
}

#[derive(Clone)]
pub struct Supervisor {
    state: Arc<Mutex<State>>,
}

impl Supervisor {
    pub fn start(app: AppHandle, config: ServiceConfig) -> Self {
        let supervisor = Supervisor { state: Arc::new(Mutex::new(State::default())) };
        let handle = supervisor.clone();
        thread::spawn(move || handle.run(app, config));
        supervisor
    }

    pub fn endpoint(&self) -> Option<Endpoint> {
        self.state.lock().unwrap().endpoint.clone()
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

    fn run(&self, app: AppHandle, config: ServiceConfig) {
        let mut backoff = Duration::from_secs(1);
        loop {
            if self.state.lock().unwrap().stopping {
                return;
            }
            let started = Instant::now();
            match self.spawn(&config) {
                Ok(stdout) => {
                    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                        if let Some(json) = line.strip_prefix(HANDSHAKE_PREFIX) {
                            match serde_json::from_str::<Endpoint>(json) {
                                Ok(endpoint) => {
                                    self.state.lock().unwrap().endpoint = Some(endpoint.clone());
                                    let _ = app.emit("service-ready", endpoint);
                                }
                                Err(error) => eprintln!("[service] bad handshake: {error}"),
                            }
                        } else {
                            println!("[service] {line}");
                        }
                    }
                }
                Err(error) => eprintln!("[service] failed to start: {error}"),
            }

            let status = {
                let mut state = self.state.lock().unwrap();
                state.endpoint = None;
                if state.stopping {
                    return;
                }
                state.child.take().and_then(|mut c| c.wait().ok())
            };
            eprintln!("[service] exited ({status:?}); restarting in {backoff:?}");
            let _ = app.emit("service-lost", ());
            if started.elapsed() > HEALTHY_RUN {
                backoff = Duration::from_secs(1);
            }
            thread::sleep(backoff);
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
    }

    fn spawn(&self, config: &ServiceConfig) -> std::io::Result<std::process::ChildStdout> {
        let mut child = Command::new(&config.node)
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
