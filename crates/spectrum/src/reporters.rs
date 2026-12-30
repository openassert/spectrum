//! Forwards the run to the project's reporters, which live in a Node process of their own.

use std::{
    io::Write,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc::{Receiver, RecvTimeoutError, Sender, channel},
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::Result;
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    cucumber::Overview,
    hosts::{Event, Hosts},
    protocol::{Attempt, Message, TestError},
    report::{Reporter, Test},
};

const TICK: Duration = Duration::from_millis(50);
const HOST: usize = 0;

pub struct Reporters {
    hosts: Hosts,
    events: Receiver<Event>,
    /// A slow reporter must not hold up the tests, so a thread of its own does the writing.
    outbox: Sender<Vec<u8>>,
    /// Until the process is connected.
    unsent: Option<Receiver<Vec<u8>>>,
    interrupts: Arc<AtomicUsize>,
    /// Whether they know all tests.
    pub begun: bool,
    stopped: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Begin<'a> {
    t: &'static str,
    tests: Vec<Value>,
    /// Only for formatters.
    overview: Option<Overview<'a>>,
    started_at: f64,
}

/// How the reporters answered.
#[derive(Default)]
pub struct Answer {
    pub errors: Vec<TestError>,
    pub status: Option<String>,
}

impl Reporters {
    pub fn start(mut hosts: Hosts, events: Receiver<Event>, interrupts: Arc<AtomicUsize>) -> Result<Self> {
        hosts.listen()?;
        hosts.start(1)?;
        let (outbox, unsent) = channel();
        Ok(Self { hosts, events, outbox, unsent: Some(unsent), interrupts, begun: false, stopped: false })
    }

    /// Announces all tests. What was sent before this is held back by the other side.
    pub fn begin(&mut self, tests: &[Test], names: &[String], default_retries: u32, overview: Option<Overview>) {
        self.begun = true;
        let tests: Vec<Value> = tests
            .iter()
            .map(|Test { file, case, .. }| {
                json!({
                    "file": names[*file],
                    "title": case.titles.last(),
                    "line": case.line,
                    "tags": case.tags,
                    "retries": case.retries.unwrap_or(default_retries),
                    "skip": case.skip,
                    "detail": case.detail,
                })
            })
            .collect();
        let started_at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0;
        self.send(&Begin { t: "begin", tests, overview, started_at });
    }

    pub fn started(&self, test: usize, retry: u32, worker: usize, started_at: f64, id: Option<&str>) {
        self.send(&json!({ "t": "start", "test": test, "retry": retry, "worker": worker, "startedAt": started_at, "id": id }));
    }

    pub fn result(&self, test: usize, retry: u32, attempt: &Attempt, retrying: bool) {
        self.send(&json!({ "t": "result", "test": test, "retry": retry, "attempt": attempt, "retrying": retrying }));
    }

    /// Hooks that ran once for a slot.
    pub fn run_hooks(&self, hooks: &Value) {
        self.send(&json!({ "t": "runHooks", "hooks": hooks }));
    }

    /// A failure earlier in its serial group kept this test from running.
    pub fn unreached(&self, test: usize, retry: u32) {
        self.send(&json!({ "t": "unreached", "test": test, "retry": retry }));
    }

    pub fn error(&self, error: &TestError) {
        self.send(&json!({ "t": "error", "error": error }));
    }

    fn send(&self, message: &impl Serialize) {
        let mut line = serde_json::to_vec(message).expect("messages always serialize");
        line.push(b'\n');
        // Fails when the process is gone, which `wait` reports.
        let _ = self.outbox.send(line);
    }

    /// Waits until all reporters are loaded.
    pub fn loaded(&mut self, reporter: &mut Reporter) -> Vec<TestError> {
        self.wait("load", "load", reporter).errors
    }

    /// Waits for everything that reporters still do with the events so far.
    pub fn settle(&mut self, reporter: &mut Reporter) -> Vec<TestError> {
        self.send(&json!({ "t": "settle" }));
        self.wait("settle", "finish their work", reporter).errors
    }

    pub fn end(&mut self, status: &str, started_at: f64, duration: u64, reporter: &mut Reporter) -> Answer {
        self.send(&json!({ "t": "end", "status": status, "startedAt": started_at, "duration": duration }));
        self.wait("end", "finish", reporter)
    }

    fn wait(&mut self, question: &str, what: &str, reporter: &mut Reporter) -> Answer {
        let interrupts_before = self.interrupts.load(Ordering::SeqCst);
        let mut earlier = vec![];
        let mut announced = false;
        while !self.stopped {
            match self.events.recv_timeout(TICK) {
                Ok(Event::Connected { mut stream, .. }) => {
                    if let Some(unsent) = self.unsent.take() {
                        thread::spawn(move || {
                            for line in unsent {
                                if stream.write_all(&line).is_err() {
                                    return;
                                }
                            }
                        });
                    }
                }
                Ok(Event::Message { message: Message::Finished { errors, status, to, .. }, .. }) => {
                    // A run that ends early never waited for the answers before.
                    earlier.extend(errors);
                    if to == question {
                        return Answer { errors: earlier, status };
                    }
                }
                Ok(Event::Gone { .. }) | Err(RecvTimeoutError::Disconnected) => self.stopped = true,
                Ok(Event::Message { .. }) | Err(RecvTimeoutError::Timeout) => {}
            }
            let interrupts = self.interrupts.load(Ordering::SeqCst);
            if interrupts > interrupts_before && !announced {
                announced = true;
                reporter.notice("Stopping. Reporters may finish first. Press Ctrl-C again to stop now.");
            }
            if interrupts > interrupts_before.max(1) {
                self.hosts.stop();
                std::process::exit(130);
            }
        }
        let message = format!("The reporters could not {what}\nTheir process stopped ({})", self.hosts.reap(HOST));
        earlier.push(TestError::new(message));
        Answer { errors: earlier, status: None }
    }
}
