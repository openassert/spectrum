//! Runs the project's `globalSetup` and `globalTeardown` in a Node process of their own. The
//! process stays alive during the run, so that a setup can keep a server running for the tests.

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc::{Receiver, RecvTimeoutError},
    },
    time::Duration,
};

use anyhow::Result;

use crate::{
    hosts::{Event, Hosts},
    protocol::{Command, Deferred, Message, TestError},
    report::Reporter,
};

const TICK: Duration = Duration::from_millis(100);
const HOST: usize = 0;

/// Environment variables that the setup changed. `None` stands for a removed one.
pub type Environment = BTreeMap<String, Option<String>>;

#[derive(Default)]
pub struct Outcome {
    pub errors: Vec<TestError>,
    pub environment: Environment,
    pub deferred: Vec<Deferred>,
}

pub struct GlobalHooks {
    hosts: Hosts,
    events: Receiver<Event>,
    interrupts: Arc<AtomicUsize>,
    stopped: bool,
}

impl GlobalHooks {
    pub fn start(mut hosts: Hosts, events: Receiver<Event>, interrupts: Arc<AtomicUsize>) -> Result<Self> {
        hosts.listen()?;
        hosts.start(1)?;
        Ok(Self { hosts, events, interrupts, stopped: false })
    }

    /// Runs one of the two hooks to its end. There is no time limit, because a setup may well build
    /// or migrate something. The first Ctrl-C waits as well, so that nothing is left half done.
    pub fn run(&mut self, command: &Command, reporter: &mut Reporter) -> Outcome {
        let name = if matches!(command, Command::Setup) { "Global setup" } else { "Global teardown" };
        let interrupts_before = self.interrupts.load(Ordering::SeqCst);
        let mut announced = false;
        self.hosts.send(HOST, command);
        while !self.stopped {
            match self.events.recv_timeout(TICK) {
                Ok(Event::Connected { stream, .. }) => {
                    self.hosts.connected(HOST, stream);
                    self.hosts.send(HOST, command);
                }
                Ok(Event::Message { message: Message::Finished { mut errors, environment, deferred }, .. }) => {
                    for error in &mut errors {
                        error.message = format!("{name} failed\n{}", error.message);
                    }
                    return Outcome { errors, environment, deferred };
                }
                Ok(Event::Gone { .. }) | Err(RecvTimeoutError::Disconnected) => self.stopped = true,
                Ok(Event::Message { .. }) | Err(RecvTimeoutError::Timeout) => {}
            }
            let interrupts = self.interrupts.load(Ordering::SeqCst);
            if interrupts > interrupts_before && !announced {
                announced = true;
                reporter.notice(&format!("Stopping. {name} may finish first. Press Ctrl-C again to stop now."));
            }
            if interrupts > interrupts_before.max(1) {
                self.hosts.stop();
                std::process::exit(130);
            }
        }
        let message = format!("{name} failed\n{}", self.stop_reason());
        Outcome { errors: vec![TestError { message, ..TestError::default() }], ..Outcome::default() }
    }

    fn stop_reason(&mut self) -> String {
        format!("Its process stopped ({})", self.hosts.reap(HOST))
    }

    /// Which deferred work finished since the last call. `pending` all fail if the process is gone.
    pub fn ready(&mut self, pending: &[usize]) -> Vec<(usize, Option<TestError>)> {
        let mut ready = vec![];
        while let Ok(event) = self.events.try_recv() {
            match event {
                Event::Message { message: Message::Ready { id, error }, .. } => ready.push((id, error)),
                Event::Gone { .. } => self.stopped = true,
                _ => {}
            }
        }
        if self.stopped && !pending.is_empty() {
            let message = format!("The global setup never finished preparing its data. {}", self.stop_reason());
            let error = TestError { message, ..TestError::default() };
            ready.extend(pending.iter().map(|&id| (id, Some(error.clone()))));
        }
        ready
    }
}
