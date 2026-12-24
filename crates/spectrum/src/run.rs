//! The run loop: compile, collect tests, execute them, report.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc::{Receiver, RecvTimeoutError, channel},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use serde::Serialize;

use crate::{
    compile::{Compiler, Module},
    config::{Cli, Config},
    discover,
    global::GlobalHooks,
    hosts::{Event, Hosts, Role},
    protocol::{Attempt, Command, Deferred, Message, Status, TestCase, TestError},
    report::{self, History, Reporter, Stats, Test},
    scheduler::{Lane, Scheduler, Unit},
};

const TICK: Duration = Duration::from_millis(100);
/// A test that was running in this many crashed processes is taken to be the cause.
const MAX_CRASHES: usize = 2;
const MAX_REPLACEMENTS: usize = 20;
const EXIT_GRACE: Duration = Duration::from_secs(30);

/// Everything a Node process needs, written once per run.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest<'a> {
    root: &'a Path,
    config: &'a Config,
    globals: &'a std::collections::BTreeSet<String>,
    modules: &'a BTreeMap<PathBuf, Module>,
}

struct Runner<'a> {
    config: &'a Config,
    paths: Vec<String>,
    names: Vec<String>,
    hosts: Hosts,
    events: Receiver<Event>,
    scheduler: Scheduler,
    reporter: Reporter,
    stats: Stats,
    tests: Vec<Test>,
    /// (file, ordinal) to index in `tests`.
    index: HashMap<(usize, usize), usize>,
    crashes: HashMap<usize, usize>,
    /// Tests of a run that already reported a result.
    reported: HashMap<u64, HashSet<usize>>,
    errors: Vec<TestError>,
    interrupts: Arc<AtomicUsize>,
    interrupted: bool,
    global: Option<GlobalHooks>,
    /// Files that wait for the global setup, with the work they still wait for.
    deferred: BTreeMap<usize, HashSet<usize>>,
    only: bool,
    started: Instant,
}

pub fn run(cli: &Cli) -> Result<i32> {
    let started = Instant::now();
    let (root, config) = Config::load(cli)?;
    let files = discover::spec_files(&config, &cli.filters)?;
    if files.is_empty() {
        bail!("No spec files found in {}", config.test_dir.display());
    }

    let runtime = runtime_dir(&root)?;
    let shared = discover::glob_set(&config.shared)?;
    let compiler = Compiler::new(&root, &runtime, &config.alias, shared);
    // Listing only loads spec files. Nobody expects it to create users or start servers.
    let global_files: Vec<PathBuf> = [&config.global_setup, &config.global_teardown]
        .into_iter()
        .flatten()
        .filter(|_| !cli.list)
        .cloned()
        .collect();
    let included = discover::find(&root, &config.include)?;
    let graph = compiler.graph(&[files.as_slice(), &global_files, &included, &config.preload].concat());
    if !graph.errors.is_empty() {
        for error in &graph.errors {
            eprintln!("{error}\n");
        }
        bail!("{} file{} could not be compiled", graph.errors.len(), if graph.errors.len() == 1 { "" } else { "s" });
    }

    let work = cache_dir(&root);
    std::fs::create_dir_all(&work)?;
    let manifest = work.join(format!("manifest-{}.json", std::process::id()));
    let _cleanup = RemoveOnDrop(manifest.clone());
    let content = Manifest {
        root: &root,
        config: &config,
        globals: &graph.globals,
        modules: &graph.modules,
    };
    std::fs::write(&manifest, serde_json::to_vec(&content)?).context("Cannot write the manifest")?;

    let interrupts = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&interrupts);
    ctrlc::set_handler(move || {
        counter.fetch_add(1, Ordering::SeqCst);
    })?;

    let start_hosts = |role| -> Result<(Hosts, Receiver<Event>)> {
        let (sender, events) = channel();
        let bootstrap = runtime.join("bootstrap.js");
        let hosts = Hosts::new(role, config.node(), root.clone(), bootstrap, manifest.clone(), sender)?;
        Ok((hosts, events))
    };
    let (mut hosts, events) = start_hosts(Role::Tests)?;
    let mut reporter = Reporter::new(cli.verbose);
    let compile_ms = started.elapsed().as_millis() as u64;
    let mut global = None;
    let mut deferred = BTreeMap::new();
    if !global_files.is_empty() {
        let (setup_hosts, setup_events) = start_hosts(Role::Global)?;
        let mut hooks = GlobalHooks::start(setup_hosts, setup_events, Arc::clone(&interrupts))?;
        let outcome = hooks.run(&Command::Setup, &mut reporter);
        if !outcome.errors.is_empty() {
            for error in &outcome.errors {
                reporter.error(error);
            }
            return Ok(if interrupts.load(Ordering::SeqCst) > 0 { 130 } else { 2 });
        }
        hosts.set_environment(outcome.environment);
        deferred = deferred_files(&root, &files, &outcome.deferred)?;
        global = Some(hooks);
    }
    let setup_ms = started.elapsed().as_millis() as u64 - compile_ms;

    let limits: Vec<usize> = config.limits.iter().map(|limit| limit.max).collect();
    let scheduler = Scheduler::new(config.concurrency, &limits, config.backoff.clone());

    let mut runner = Runner {
        config: &config,
        paths: files.iter().map(|path| path.to_string_lossy().into_owned()).collect(),
        names: files
            .iter()
            .map(|path| path.strip_prefix(&root).unwrap_or(path).to_string_lossy().replace('\\', "/"))
            .collect(),
        hosts,
        events,
        scheduler,
        reporter,
        stats: Stats {
            files: files.len(),
            processes: config.process_count(files.len()),
            concurrency: config.concurrency,
            compile_ms,
            setup_ms: if global.is_some() { setup_ms } else { 0 },
            ..Stats::default()
        },
        tests: vec![],
        index: HashMap::new(),
        crashes: HashMap::new(),
        reported: HashMap::new(),
        errors: vec![],
        interrupts,
        interrupted: false,
        global,
        deferred,
        only: false,
        started,
    };
    if cli.list {
        runner.collect()?;
        for test in &runner.tests {
            println!("{}", test.name);
        }
        println!("{} tests in {} files", runner.tests.len(), runner.paths.len());
        for error in &runner.errors {
            runner.reporter.error(error);
        }
        if config.global_setup.is_some() && !runner.errors.is_empty() {
            runner.reporter.notice("--list does not run the global setup, so files that need its data cannot load.");
        }
        return Ok(i32::from(!runner.errors.is_empty()));
    }

    // Whatever happens to the tests, what the setup created must be cleaned up.
    let result = runner.run_tests(&root);
    runner.hosts.stop();
    if let Some(mut hooks) = runner.global.take().filter(|_| runner.interrupts.load(Ordering::SeqCst) < 2) {
        let outcome = hooks.run(&Command::Teardown, &mut runner.reporter);
        runner.errors.extend(outcome.errors);
    }
    if let Err(error) = result {
        for error in &runner.errors {
            runner.reporter.error(error);
        }
        return Err(error);
    }
    runner.finish(cli)
}

impl Runner<'_> {
    fn run_tests(&mut self, root: &Path) -> Result<()> {
        self.collect()?;
        if self.interrupted {
            return Ok(());
        }
        let history = History::load(root);
        self.execute(&history)?;
        self.shut_down();
        history.save(&self.tests);
        Ok(())
    }

    fn start_hosts(&mut self) -> Result<()> {
        let (concurrency, processes) = (self.config.concurrency, self.stats.processes);
        self.hosts.listen()?;
        for host in 0..processes {
            // Spread the remainder, so that slots add up to the requested concurrency.
            let slots = concurrency / processes + usize::from(host < concurrency % processes);
            self.hosts.start(slots)?;
            self.scheduler.add_host(slots, Lane::Shared);
            self.scheduler.host_starting(host);
        }
        Ok(())
    }

    /// Loads every spec file once.
    fn collect(&mut self) -> Result<()> {
        self.start_hosts()?;
        let hosts = self.hosts.len();
        let immediate: Vec<usize> = (0..self.paths.len()).filter(|file| !self.deferred.contains_key(file)).collect();
        let mut waiting = immediate.len();
        let mut results: BTreeMap<usize, Vec<TestCase>> = BTreeMap::new();
        let mut broken: BTreeMap<String, (TestError, Vec<usize>)> = BTreeMap::new();
        while waiting > 0 {
            if self.interrupts.load(Ordering::SeqCst) > 0 {
                self.interrupted = true;
                return Ok(());
            }
            match self.events.recv_timeout(TICK) {
                Ok(Event::Connected { host, epoch, stream }) if self.hosts.is_current(host, epoch) => {
                    self.hosts.connected(host, stream);
                    self.scheduler.host_ready(host);
                    // One slot loads everything, so that shared imports are evaluated only once.
                    // Other slots load what they need while the first tests already run.
                    for &file in immediate.iter().skip(host).step_by(hosts) {
                        self.hosts.send(host, &Command::Load { run: None, file, path: &self.paths[file], slot: 0 });
                        self.scheduler.mark_loaded(host, 0, file);
                    }
                }
                Ok(Event::Message { host, message, .. }) => {
                    self.hosts.seen(host);
                    match message {
                        Message::Loaded { file, tests, error, .. } => {
                            waiting -= 1;
                            results.insert(file, tests);
                            if let Some(error) = error {
                                broken.entry(error.message.clone()).or_insert((error, vec![])).1.push(file);
                            }
                        }
                        Message::Stray { error } => self.errors.push(error),
                        _ => {}
                    }
                }
                Ok(Event::Gone { host, epoch }) if self.hosts.is_current(host, epoch) => {
                    let status = self.hosts.reap(host);
                    bail!("A Node process stopped while loading spec files ({status})\n{}", self.hosts.output(host));
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => bail!("Lost all Node processes"),
            }
            for host in 0..hosts {
                if self.hosts.silent_for(host) > Duration::from_millis(self.config.hang_timeout) {
                    bail!("A Node process stopped responding while loading spec files\n{}", self.hosts.output(host));
                }
            }
        }

        // One broken module can stop hundreds of files from loading. Report it once.
        for (error, mut files) in broken.into_values() {
            files.sort_unstable();
            self.not_loaded(&files, error);
        }

        self.only = results.values().flatten().any(|case| case.only);
        for (file, cases) in results {
            self.add_tests(file, cases);
        }
        Ok(())
    }

    fn add_tests(&mut self, file: usize, cases: Vec<TestCase>) {
        for case in cases.into_iter().filter(|case| !self.only || case.only) {
            let name = format!("{} › {}", self.names[file], case.titles.join(" › "));
            self.index.insert((file, case.ordinal), self.tests.len());
            self.tests.push(Test { file, case, name, attempts: vec![] });
        }
    }

    fn execute(&mut self, history: &History) -> Result<()> {
        self.reporter.begin(self.tests.len(), self.deferred.len(), &self.stats);
        self.enqueue_tests(0, history)?;

        while !self.scheduler.is_idle() || !self.deferred.is_empty() {
            self.interrupt();
            self.release_deferred();
            while let Some(next) = self.scheduler.next() {
                if self.stats.first_test_ms == 0 {
                    self.stats.first_test_ms = self.started.elapsed().as_millis() as u64;
                }
                if !self.scheduler.was_busy(next.host) {
                    self.hosts.seen(next.host);
                }
                let (run, file, slot) = (next.run, next.unit.file, next.slot);
                let path = &self.paths[file];
                let command = if next.unit.tests.is_empty() {
                    Command::Load { run: Some(run), file, path, slot }
                } else {
                    let Unit { tests, retry, serial, .. } = &next.unit;
                    Command::Run { run, file, path, slot, tests, retry: *retry, serial: *serial }
                };
                self.hosts.send(next.host, &command);
            }
            match self.events.recv_timeout(TICK) {
                Ok(event) => {
                    self.handle(event, history)?;
                    // Take everything that is ready before scheduling again.
                    while let Ok(event) = self.events.try_recv() {
                        self.handle(event, history)?;
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => bail!("Lost all Node processes"),
            }
            self.scheduler.recover(Instant::now());
            self.replace_stuck_hosts()?;
            self.reporter.progress(self.scheduler.running());
        }
        Ok(())
    }

    /// Loads files whose data has arrived. Loading is work for a free slot, like a test.
    fn release_deferred(&mut self) {
        let Some(global) = self.global.as_mut().filter(|_| !self.deferred.is_empty()) else { return };
        let pending: Vec<usize> = self.deferred.values().flatten().copied().collect::<HashSet<_>>().into_iter().collect();
        for (id, error) in global.ready(&pending) {
            let files: Vec<usize> = self.deferred.iter().filter(|(_, needs)| needs.contains(&id)).map(|(&file, _)| file).collect();
            if let Some(error) = error {
                self.deferred.retain(|file, _| !files.contains(file));
                self.not_loaded(&files, error);
                continue;
            }
            for file in files {
                let needs = self.deferred.get_mut(&file).expect("listed above");
                needs.remove(&id);
                if needs.is_empty() {
                    self.deferred.remove(&file);
                    self.scheduler.enqueue(vec![Unit {
                        file,
                        tests: vec![],
                        estimate: None,
                        limits: vec![],
                        lane: Lane::Shared,
                        serial: false,
                        retry: 0,
                    }]);
                }
            }
        }
    }

    fn not_loaded(&mut self, files: &[usize], mut error: TestError) {
        let Some(&first) = files.first() else { return };
        let subject = match files.len() {
            1 => self.names[first].clone(),
            2 => format!("{} and 1 other file", self.names[first]),
            count => format!("{} and {} other files", self.names[first], count - 1),
        };
        error.message = format!("{subject} could not be loaded\n{}", error.message);
        self.errors.push(error);
    }

    /// Queues the tests from this position on.
    fn enqueue_tests(&mut self, from: usize, history: &History) -> Result<()> {
        let units = self.units(from, history);
        if units.iter().any(|unit| unit.lane == Lane::Exclusive) && self.scheduler.hosts_in(Lane::Exclusive) == 0 {
            self.add_single_host(Lane::Exclusive)?;
        }
        self.scheduler.enqueue(units);
        Ok(())
    }

    /// Groups run as one unit. Every other test is a unit of its own.
    fn units(&self, from: usize, history: &History) -> Vec<Unit> {
        let mut units: Vec<Unit> = vec![];
        let mut groups: HashMap<(usize, usize), usize> = HashMap::new();
        for test in self.tests[from..].iter().filter(|test| !test.case.skip) {
            let case = &test.case;
            let estimate = history.get(&test.name);
            if let Some(&position) = case.group.and_then(|group| groups.get(&(test.file, group))) {
                let unit = &mut units[position];
                unit.tests.push(case.ordinal);
                unit.estimate = unit.estimate.zip(estimate).map(|(a, b)| a + b);
                if case.exclusive {
                    unit.lane = Lane::Exclusive;
                }
                unit.serial |= case.serial;
                unit.limits.extend(case.limits.iter().filter(|limit| !unit.limits.contains(limit)).copied().collect::<Vec<_>>());
                continue;
            }
            if let Some(group) = case.group {
                groups.insert((test.file, group), units.len());
            }
            units.push(Unit {
                file: test.file,
                tests: vec![case.ordinal],
                estimate,
                limits: case.limits.clone(),
                lane: if case.exclusive { Lane::Exclusive } else { Lane::Shared },
                serial: case.serial,
                retry: 0,
            });
        }
        units
    }

    fn handle(&mut self, event: Event, history: &History) -> Result<()> {
        match event {
            Event::Connected { host, epoch, stream } if self.hosts.is_current(host, epoch) => {
                self.hosts.connected(host, stream);
                self.scheduler.host_ready(host);
            }
            Event::Gone { host, epoch } if self.hosts.is_current(host, epoch) => {
                let status = self.hosts.reap(host);
                self.lost(host, &format!("the process stopped ({status})"))?;
            }
            Event::Message { host, epoch, message } if self.hosts.is_current(host, epoch) => {
                self.hosts.seen(host);
                if let Message::Loaded { run: Some(run), file, tests, error } = message {
                    self.scheduler.finish(run);
                    if let Some(error) = error {
                        self.not_loaded(&[file], error);
                    }
                    let from = self.tests.len();
                    self.add_tests(file, tests);
                    self.reporter.add(self.tests.len() - from);
                    if !self.interrupted {
                        self.enqueue_tests(from, history)?;
                    }
                } else {
                    self.message(message);
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn message(&mut self, message: Message) {
        match message {
            Message::Result { run, ordinal, attempt } => {
                let Some(unit) = self.scheduler.unit(run) else { return };
                let (file, retry) = (unit.file, unit.retry);
                self.reported.entry(run).or_default().insert(ordinal);
                self.record(file, ordinal, attempt, retry);
            }
            Message::Done { run } => {
                self.reported.remove(&run);
                let Some(unit) = self.scheduler.finish(run) else { return };
                self.retry(unit);
            }
            Message::Pushback => self.scheduler.pushback(Instant::now()),
            Message::Stray { error } => {
                self.reporter.notice("An error happened outside of any test");
                self.reporter.error(&error);
                self.errors.push(error);
            }
            Message::Bye { stats } => self.stats.add_host(&stats),
            Message::Hello { .. } | Message::Loaded { .. } | Message::Ping => {}
            Message::Finished { .. } | Message::Ready { .. } => {}
        }
    }

    fn record(&mut self, file: usize, ordinal: usize, attempt: Attempt, retry: u32) {
        let index = self.index[&(file, ordinal)];
        let retrying = !attempt.ok && retry < self.retries(index) && !self.interrupted;
        let test = &mut self.tests[index];
        test.attempts.push(attempt);
        let test = &self.tests[index];
        self.reporter.attempt(test, test.attempts.last().expect("just pushed"), retrying);
    }

    fn retries(&self, index: usize) -> u32 {
        self.tests[index].case.retries.unwrap_or(self.config.retries)
    }

    fn retry(&mut self, mut unit: Unit) {
        let failed: Vec<usize> = unit
            .tests
            .iter()
            .copied()
            .filter(|&ordinal| {
                let index = self.index[&(unit.file, ordinal)];
                unit.retry < self.retries(index)
                    && self.tests[index].attempts.last().is_some_and(|attempt| !attempt.ok)
            })
            .collect();
        if failed.is_empty() || self.interrupted {
            return;
        }
        if !unit.serial {
            unit.tests = failed;
        }
        unit.retry += 1;
        self.scheduler.requeue(unit);
    }

    fn add_single_host(&mut self, lane: Lane) -> Result<()> {
        let host = self.hosts.start(1)?;
        self.scheduler.add_host(1, lane);
        self.scheduler.host_starting(host);
        Ok(())
    }

    /// Replaces a dead process. Its unfinished tests run again, each in a process of its own, so
    /// that a second loss points at one test.
    fn lost(&mut self, host: usize, reason: &str) -> Result<()> {
        self.stats.crashes += 1;
        let output = self.hosts.output(host);
        if self.stats.crashes > MAX_REPLACEMENTS {
            bail!("Too many Node processes were lost. Last one: {reason}\n{output}");
        }
        let units = self.scheduler.host_lost(host);
        let cores = std::thread::available_parallelism().map_or(4, usize::from);
        let quarantine = units.iter().filter(|(_, unit)| unit.lane == Lane::Shared).count().min(cores);
        while self.scheduler.hosts_in(Lane::Quarantine) < quarantine && !self.interrupted {
            self.add_single_host(Lane::Quarantine)?;
        }
        self.reporter.notice(&format!("Replacing a Node process: {reason}. {} running test{} will run again alone.", units.len(), if units.len() == 1 { "" } else { "s" }));
        for (run, mut unit) in units {
            if unit.tests.is_empty() {
                // A file that takes its process down twice is the likely cause.
                unit.retry += 1;
                if unit.retry as usize >= MAX_CRASHES {
                    let message = format!("Its process was lost: {reason}\n{output}");
                    self.not_loaded(&[unit.file], TestError { message, ..TestError::default() });
                } else if !self.interrupted {
                    unit.lane = Lane::Quarantine;
                    self.scheduler.requeue(unit);
                }
                continue;
            }
            let reported = self.reported.remove(&run).unwrap_or_default();
            // The first test without a result was running. Later ones in the unit had not started.
            let Some(&suspect) = unit.tests.iter().find(|ordinal| !reported.contains(ordinal)) else {
                self.retry(unit);
                continue;
            };
            let index = self.index[&(unit.file, suspect)];
            let crashes = self.crashes.entry(index).or_default();
            *crashes += 1;
            if *crashes >= MAX_CRASHES {
                let message = format!("This test was running each time a process was lost: {reason}\n{output}");
                let attempt = Attempt {
                    status: Status::Failed,
                    ok: false,
                    started_at: 0.0,
                    duration: 0.0,
                    errors: vec![TestError { message, ..TestError::default() }],
                    output: String::new(),
                    steps: vec![],
                    annotations: vec![],
                    attachments: vec![],
                };
                self.record(unit.file, suspect, attempt, u32::MAX);
                unit.tests.retain(|&ordinal| ordinal != suspect && !reported.contains(&ordinal));
                if unit.tests.is_empty() || unit.serial {
                    continue;
                }
            } else if !unit.serial {
                unit.tests.retain(|ordinal| !reported.contains(ordinal));
            }
            if !self.interrupted {
                if unit.lane == Lane::Shared {
                    unit.lane = Lane::Quarantine;
                }
                self.scheduler.requeue(unit);
            }
        }
        self.hosts.restart(host)
    }

    fn replace_stuck_hosts(&mut self) -> Result<()> {
        let limit = Duration::from_millis(self.config.hang_timeout);
        for host in 0..self.hosts.len() {
            if self.scheduler.is_busy(host) && self.hosts.silent_for(host) > limit {
                self.hosts.kill(host);
                self.lost(host, &format!("it did not respond for {}s", limit.as_secs_f32()))?;
            }
        }
        Ok(())
    }

    /// The first Ctrl-C lets running tests finish, so that they can clean up after themselves.
    fn interrupt(&mut self) {
        let count = self.interrupts.load(Ordering::SeqCst);
        if count > 0 && !self.interrupted {
            self.interrupted = true;
            self.scheduler.clear_queue();
            self.deferred.clear();
            self.reporter.notice("Stopping. Running tests may finish and clean up. Press Ctrl-C again to stop now.");
        }
        if count > 1 {
            for host in 0..self.hosts.len() {
                self.hosts.kill(host);
            }
            std::process::exit(130);
        }
    }

    /// Lets processes tear down worker fixtures and report what they used.
    fn shut_down(&mut self) {
        self.reporter.clear();
        let mut waiting: HashSet<usize> = (0..self.hosts.len()).filter(|&host| self.hosts.is_connected(host)).collect();
        for host in 0..self.hosts.len() {
            self.hosts.send(host, &Command::Exit);
        }
        let deadline = Instant::now() + EXIT_GRACE;
        while !waiting.is_empty() && Instant::now() < deadline && self.interrupts.load(Ordering::SeqCst) < 2 {
            match self.events.recv_timeout(TICK) {
                Ok(Event::Gone { host, epoch }) if self.hosts.is_current(host, epoch) => {
                    waiting.remove(&host);
                }
                Ok(Event::Message { host, epoch, message }) if self.hosts.is_current(host, epoch) => {
                    if matches!(message, Message::Bye { .. }) {
                        waiting.remove(&host);
                    }
                    self.message(message);
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        if !waiting.is_empty() {
            self.reporter.notice(&format!("{} of the Node processes did not finish teardown and had to be stopped", waiting.len()));
        }
    }

    fn finish(mut self, cli: &Cli) -> Result<i32> {
        self.stats.total_ms = self.started.elapsed().as_millis() as u64;
        self.stats.peak_concurrency = self.scheduler.peak;
        self.stats.backoffs = self.scheduler.cuts;
        self.stats.lowest_concurrency = self.scheduler.lowest;
        let totals = report::totals(&self.tests);
        for error in &self.errors {
            self.reporter.error(error);
        }
        self.reporter.finish(&self.tests, &totals, &self.stats);
        if let Some(path) = &cli.json {
            report::write_json(path, &self.names, &self.tests, &totals, &self.stats, &self.errors)
                .with_context(|| format!("Cannot write {}", path.display()))?;
        }
        if self.interrupted {
            return Ok(130);
        }
        if self.tests.is_empty() && self.errors.is_empty() {
            println!("No tests matched");
            return Ok(1);
        }
        Ok(i32::from(totals.failed > 0 || !self.errors.is_empty()))
    }
}

/// Which spec files wait for which work of the global setup.
fn deferred_files(root: &Path, files: &[PathBuf], work: &[Deferred]) -> Result<BTreeMap<usize, HashSet<usize>>> {
    let mut waiting: BTreeMap<usize, HashSet<usize>> = BTreeMap::new();
    for Deferred { id, files: patterns } in work {
        let (absolute, relative): (Vec<_>, Vec<_>) = patterns.iter().cloned().partition(|pattern| Path::new(pattern).is_absolute());
        let absolute: HashSet<PathBuf> = absolute.iter().filter_map(|path| std::fs::canonicalize(path).ok()).collect();
        let relative = discover::glob_set(&relative)?;
        for (index, file) in files.iter().enumerate() {
            if absolute.contains(file) || file.strip_prefix(root).is_ok_and(|path| relative.is_match(path)) {
                waiting.entry(index).or_default().insert(*id);
            }
        }
    }
    Ok(waiting)
}

/// Projects already ignore `node_modules`, so nothing new shows up in their version control.
pub fn cache_dir(root: &Path) -> PathBuf {
    let modules = root.join("node_modules");
    if modules.is_dir() { modules.join(".cache/spectrum") } else { root.join(".spectrum") }
}

/// The JavaScript half of the runner: from the project's installation, or next to a dev build.
fn runtime_dir(root: &Path) -> Result<PathBuf> {
    let configured = std::env::var_os("SPECTRUM_RUNTIME").map(PathBuf::from);
    let installed = root.ancestors().map(|directory| directory.join("node_modules/spectrum/dist"));
    let development = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/spectrum/dist");
    configured
        .into_iter()
        .chain(installed)
        .chain([development])
        .find_map(|path| std::fs::canonicalize(path).ok().filter(|path| path.join("host.js").exists()))
        .context("Cannot find the `spectrum` package. Install it in this project.")
}

struct RemoveOnDrop(PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
