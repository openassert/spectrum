//! Starts Node processes and moves messages between them and the run loop.

use std::{
    io::{BufRead, BufReader, IsTerminal, Read, Write, stderr, stdout},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command as Process, Stdio},
    sync::{Arc, Mutex, mpsc::Sender},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};

use crate::{
    global::Environment,
    protocol::{Command, Message, TestError},
};

const OUTPUT_TAIL: usize = 16 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

// Events are handled one at a time and not kept, so their size does not matter.
#[allow(clippy::large_enum_variant)]
pub enum Event {
    Connected { host: usize, epoch: u64, stream: TcpStream },
    Message { host: usize, epoch: u64, message: Message },
    Gone { host: usize, epoch: u64 },
}

struct Host {
    child: Child,
    epoch: u64,
    slots: usize,
    stream: Option<TcpStream>,
    output: Arc<Mutex<Vec<u8>>>,
    last_seen: Instant,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Tests,
    /// Runs global setup and teardown. What it prints goes straight to the user.
    Global,
    /// Runs the project's reporters. Prints to the user as well.
    Reporters,
}

pub struct Hosts {
    role: Role,
    environment: Environment,
    /// Whether the process writes to the terminal itself. It can only tell that it is one if nothing is in between.
    direct: bool,
    listener: TcpListener,
    token: String,
    node: String,
    root: PathBuf,
    bootstrap: PathBuf,
    manifest: PathBuf,
    events: Sender<Event>,
    hosts: Vec<Host>,
    epoch: u64,
}

impl Hosts {
    pub fn new(
        role: Role,
        node: String,
        root: PathBuf,
        bootstrap: PathBuf,
        manifest: PathBuf,
        events: Sender<Event>,
    ) -> Result<Self> {
        let mut random = [0u8; 16];
        let listener = TcpListener::bind(("127.0.0.1", 0)).context("Cannot open a loopback socket")?;
        // Only our own children may connect, so the token must not be guessable.
        getrandom::fill(&mut random).map_err(|error| anyhow::anyhow!("No random source: {error}"))?;
        let token = random.iter().map(|byte| format!("{byte:02x}")).collect();
        Ok(Self { role, environment: Environment::new(), direct: false, listener, token, node, root, bootstrap, manifest, events, hosts: vec![], epoch: 0 })
    }

    /// Applies to processes that start later.
    pub fn set_environment(&mut self, environment: Environment) {
        self.environment = environment;
    }

    /// For processes that start later. Only possible while nobody else draws on the terminal.
    pub fn write_directly(&mut self) {
        self.direct = true;
    }

    /// Accepts connections and forwards their messages. Call once, before the first `start`.
    pub fn listen(&self) -> Result<()> {
        let listener = self.listener.try_clone()?;
        let (token, events) = (self.token.clone(), self.events.clone());
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (token, events) = (token.clone(), events.clone());
                thread::spawn(move || read_messages(stream, &token, &events));
            }
        });
        Ok(())
    }

    pub fn start(&mut self, slots: usize) -> Result<usize> {
        let host = self.hosts.len();
        let started = self.spawn(host, slots)?;
        self.hosts.push(started);
        Ok(host)
    }

    pub fn restart(&mut self, host: usize) -> Result<()> {
        self.kill(host);
        self.hosts[host] = self.spawn(host, self.hosts[host].slots)?;
        Ok(())
    }

    fn spawn(&mut self, host: usize, slots: usize) -> Result<Host> {
        self.epoch += 1;
        let epoch = self.epoch;
        let first_slot: usize = self.hosts.iter().take(host).map(|host| host.slots).sum();
        let mut process = Process::new(&self.node);
        for (name, value) in &self.environment {
            match value {
                Some(value) => process.env(name, value),
                None => process.env_remove(name),
            };
        }
        // Signals to our group are for this process, which lets tests finish. Libraries in the others may exit at once.
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut process, 0);
        let mut child = process
            .arg("--disable-warning=ExperimentalWarning")
            .arg(&self.bootstrap)
            .current_dir(&self.root)
            .env("SPECTRUM_PORT", self.listener.local_addr()?.port().to_string())
            .env("SPECTRUM_TOKEN", &self.token)
            .env("SPECTRUM_HOST", host.to_string())
            .env("SPECTRUM_EPOCH", epoch.to_string())
            .env("SPECTRUM_SLOTS", slots.to_string())
            .env(
                "SPECTRUM_ROLE",
                match self.role {
                    Role::Tests => "tests",
                    Role::Global => "global",
                    Role::Reporters => "reporters",
                },
            )
            .env("SPECTRUM_FIRST_SLOT", first_slot.to_string())
            .env("SPECTRUM_MANIFEST", &self.manifest)
            .stdin(Stdio::null())
            .stdout(if self.direct { Stdio::inherit() } else { Stdio::piped() })
            .stderr(Stdio::piped())
            .spawn()
            .with_context(|| format!("Cannot start {:?}. Node 24 or newer must be installed.", self.node))?;

        let output = Arc::new(Mutex::new(Vec::new()));
        let echo = self.role != Role::Tests;
        // Do not write into the progress line.
        let clear = !self.direct && stderr().is_terminal();
        collect_output(child.stdout.take(), &output, echo.then(stdout), clear);
        let stderr = collect_output(child.stderr.take(), &output, echo.then(stderr), clear);
        // A process that dies before it connects never closes a socket, so watch stderr as well.
        let events = self.events.clone();
        thread::spawn(move || {
            let _ = stderr.join();
            thread::sleep(Duration::from_millis(200));
            let _ = events.send(Event::Gone { host, epoch });
        });
        Ok(Host { child, epoch, slots, stream: None, output, last_seen: Instant::now() })
    }

    pub fn connected(&mut self, host: usize, stream: TcpStream) {
        self.hosts[host].stream = Some(stream);
        self.seen(host);
    }

    pub fn is_connected(&self, host: usize) -> bool {
        self.hosts[host].stream.is_some()
    }

    pub fn is_current(&self, host: usize, epoch: u64) -> bool {
        self.hosts.get(host).is_some_and(|state| state.epoch == epoch)
    }

    pub fn seen(&mut self, host: usize) {
        self.hosts[host].last_seen = Instant::now();
    }

    pub fn silent_for(&self, host: usize) -> Duration {
        self.hosts[host].last_seen.elapsed()
    }

    pub fn len(&self) -> usize {
        self.hosts.len()
    }

    pub fn send(&mut self, host: usize, command: &Command) {
        let Some(stream) = &mut self.hosts[host].stream else { return };
        let mut line = serde_json::to_vec(command).expect("commands always serialize");
        line.push(b'\n');
        // A failed write means the process is gone. Its reader thread reports that.
        let _ = stream.write_all(&line);
    }

    /// What the process printed outside of any test, for crash reports.
    pub fn output(&self, host: usize) -> String {
        String::from_utf8_lossy(&self.hosts[host].output.lock().unwrap()).trim().to_string()
    }

    pub fn kill(&mut self, host: usize) -> String {
        let child = &mut self.hosts[host].child;
        let _ = child.kill();
        child.wait().map(|status| status.to_string()).unwrap_or_default()
    }

    pub fn stop(&mut self) {
        for host in 0..self.hosts.len() {
            self.kill(host);
        }
    }

    /// Waits for a process that is already exiting, so the real exit status can be reported.
    pub fn reap(&mut self, host: usize) -> String {
        for _ in 0..50 {
            if let Ok(Some(status)) = self.hosts[host].child.try_wait() {
                return status.to_string();
            }
            thread::sleep(Duration::from_millis(10));
        }
        self.kill(host)
    }
}

impl Drop for Hosts {
    fn drop(&mut self) {
        self.stop();
    }
}

fn read_messages(stream: TcpStream, token: &str, events: &Sender<Event>) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    let Ok(writer) = stream.try_clone() else { return };
    let mut lines = BufReader::with_capacity(64 * 1024, stream);
    let mut line = String::new();
    if lines.by_ref().take(4096).read_line(&mut line).is_err() {
        return;
    }
    let Ok(Message::Hello { token: given, host, epoch }) = serde_json::from_str(&line) else { return };
    if given != token {
        return;
    }
    let _ = lines.get_ref().set_read_timeout(None);
    let _ = events.send(Event::Connected { host, epoch, stream: writer });
    loop {
        line.clear();
        match lines.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => match serde_json::from_str(&line) {
                Ok(message) => {
                    if events.send(Event::Message { host, epoch, message }).is_err() {
                        return;
                    }
                }
                Err(error) => {
                    // A result may be missing now, so the run must not succeed.
                    let error = TestError::new(format!("A message from a Node process could not be read: {error}"));
                    let _ = events.send(Event::Message { host, epoch, message: Message::Stray { error } });
                }
            },
        }
    }
    let _ = events.send(Event::Gone { host, epoch });
}

fn collect_output(
    pipe: Option<impl Read + Send + 'static>,
    output: &Arc<Mutex<Vec<u8>>>,
    mut echo: Option<impl Write + Send + 'static>,
    clear: bool,
) -> thread::JoinHandle<()> {
    let output = Arc::clone(output);
    thread::spawn(move || {
        let Some(mut pipe) = pipe else { return };
        let mut chunk = [0u8; 8192];
        while let Ok(read) = pipe.read(&mut chunk) {
            if read == 0 {
                break;
            }
            if let Some(echo) = &mut echo {
                if clear {
                    let _ = stderr().write_all(b"\r\x1b[2K");
                }
                let _ = echo.write_all(&chunk[..read]).and_then(|()| echo.flush());
            }
            let mut output = output.lock().unwrap();
            output.extend_from_slice(&chunk[..read]);
            let excess = output.len().saturating_sub(OUTPUT_TAIL);
            output.drain(..excess);
        }
    })
}
