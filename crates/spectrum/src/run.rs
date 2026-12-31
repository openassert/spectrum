//! The run loop: compile, collect tests, execute them, report.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc::{Receiver, RecvTimeoutError, channel},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail};
use serde::Serialize;

use crate::{
    compile::{Compiler, Module, Origin, PACKAGE},
    config::{Cli, Config},
    cucumber::{self, Suite},
    discover::{self, Filter},
    global::{Environment, GlobalHooks},
    hosts::{Event, Hosts, Role, abort},
    protocol::{Attempt, Command, Deferred, Message, Status, TestCase, TestError},
    report::{self, History, Reporter, Stats, Test},
    reporters::Reporters,
    scheduler::{Key, Lane, Scheduler, Unit},
};

const TICK: Duration = Duration::from_millis(100);
/// How many tests start before a short pause. Without it, hundreds of first requests reach the backend at the
/// same instant, and the system it runs on may refuse connections that it has no time to accept.
const BURST: usize = 64;
const BURST_PAUSE: Duration = Duration::from_millis(5);
/// A test that was running in this many crashed processes is taken to be the cause.
const MAX_CRASHES: usize = 2;
const MAX_REPLACEMENTS: usize = 20;
const EXIT_GRACE: Duration = Duration::from_secs(30);
/// Signals to stop that arrive within this time belong together.
const SAME_REQUEST: Duration = Duration::from_secs(1);

/// The process that answers for the project's own rule about what may run at the same time.
const RULE_HOST: usize = 0;
/// How many scenarios it is asked about at once.
const CANDIDATES: usize = 64;

/// Everything a Node process needs, written once per run.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest<'a> {
    root: &'a Path,
    config: &'a Config,
    globals: &'a std::collections::BTreeSet<String>,
    modules: &'a BTreeMap<PathBuf, Module>,
    /// The file with what leads back to the sources.
    maps: &'a Path,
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
    reporters: Option<Reporters>,
    /// Files that are being loaded while tests already run.
    loading: usize,
    /// Only for Cucumber features.
    suite: Option<Suite>,
    root: PathBuf,
    /// Set when a rule of the project decides what may start.
    rule: Option<Rule>,
    /// A test failed for good, and that is enough.
    stopped: bool,
    started: Instant,
}

#[derive(Default)]
struct Rule {
    /// It has not answered yet.
    asked: bool,
    /// Scenarios it knows already.
    known: HashSet<Key>,
    warned: bool,
}

pub fn run(cli: &Cli) -> Result<i32> {
    let started = Instant::now();
    let started_at = SystemTime::now();
    let (root, mut config) = Config::load(cli)?;
    let filters: Vec<Filter> = cli.filters.iter().map(|text| Filter::parse(&root, text)).collect();
    let (files, imports) = if config.cucumber.is_some() {
        cucumber::files(&root, &config, &filters)?
    } else {
        let mut lines = BTreeMap::new();
        let files = discover::spec_files(&config, &filters, &mut lines)?;
        config.lines = lines;
        (files, vec![])
    };
    if config.global_setup.is_some() {
        config.files.clone_from(&files);
    }
    if files.is_empty() && !config.pass_with_no_tests {
        bail!("No spec files found in {}", config.test_dir.display());
    }

    let runtime = runtime_dir(&root)?;
    let shared = discover::glob_set(&config.shared)?;
    let alias = config.alias.clone();
    let compiler = Compiler::new(&root, &runtime, &alias, shared);
    if cli.list {
        config.reporter.clear();
    }
    for reporter in &mut config.reporter {
        reporter.path = compiler
            .entry(&reporter.name)
            .with_context(|| format!("Reporter {} is neither a file nor an installed package", reporter.name))?;
    }
    let mut reporter_files: Vec<PathBuf> = config.reporter.iter().map(|reporter| reporter.path.clone()).collect();
    if let Some(cucumber) = &mut config.cucumber {
        if cli.list {
            cucumber.format.clear();
        }
        for format in &mut cucumber.format {
            format.path = compiler.entry(&format.name);
            reporter_files.extend(format.path.clone());
        }
        if let Some(name) = cucumber.format_options.as_str().filter(|_| !cucumber.format.is_empty()) {
            let path = compiler.entry(name).with_context(|| format!("formatOptions {name} is neither a file nor an installed package"))?;
            cucumber.format_options = path.to_string_lossy().into();
            reporter_files.push(path);
        }
    }
    let config = config;
    // Listing only loads spec files. Nobody expects it to create users or start servers.
    let global_files: Vec<PathBuf> = [&config.global_setup, &config.global_teardown]
        .into_iter()
        .flatten()
        .filter(|_| !cli.list)
        .cloned()
        .collect();
    let included = discover::find(&root, &config.include)?;
    let entries = if config.cucumber.is_some() { &imports } else { &files };
    let entries = [entries.as_slice(), &global_files, &included, &config.preload, &reporter_files].concat();
    let (graph, suite) = rayon::join(
        || compiler.graph(&entries),
        || config.cucumber.is_some().then(|| Suite::load(&root, &config, &files, &imports, &filters)).transpose(),
    );
    let suite = suite?;
    if !graph.errors.is_empty() {
        for error in &graph.errors {
            eprintln!("{error}\n");
        }
        bail!("{} file{} could not be compiled", graph.errors.len(), if graph.errors.len() == 1 { "" } else { "s" });
    }

    let work = cache_dir(&root);
    std::fs::create_dir_all(&work)?;
    let manifest = work.join(format!("manifest-{}.json", std::process::id()));
    let maps = manifest.with_extension("maps.json");
    let _cleanup = [RemoveOnDrop(manifest.clone()), RemoveOnDrop(maps.clone())];
    let content = Manifest {
        root: &root,
        config: &config,
        globals: &graph.globals,
        modules: &graph.modules,
        maps: &maps,
    };
    let sources: BTreeMap<&PathBuf, &Origin> = graph.modules.iter().map(|(path, module)| (path, &module.origin)).collect();
    let (written, maps_written) = rayon::join(
        || std::fs::write(&manifest, serde_json::to_vec(&content)?),
        || std::fs::write(&maps, serde_json::to_vec(&sources)?),
    );
    written.and(maps_written).context("Cannot write the manifest")?;
    drop(graph);

    let interrupts = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&interrupts);
    let mut last: Option<Instant> = None;
    ctrlc::set_handler(move || {
        // Whoever stops a whole group of processes may well signal this one twice, which is not a second request.
        if last.is_none_or(|last| last.elapsed() > SAME_REQUEST) {
            last = Some(Instant::now());
            counter.fetch_add(1, Ordering::SeqCst);
        }
    })?;

    let start_hosts = |role| -> Result<(Hosts, Receiver<Event>)> {
        let (sender, events) = channel();
        let bootstrap = runtime.join("bootstrap.js");
        let hosts = Hosts::new(role, config.node(), root.clone(), bootstrap, manifest.clone(), sender, Arc::clone(&interrupts))?;
        Ok((hosts, events))
    };
    let (mut hosts, events) = start_hosts(Role::Tests)?;
    let mut reporter = Reporter::new(cli.verbose, config.quiet, config.print_output);
    let compile_ms = started.elapsed().as_millis() as u64;
    let mut global = None;
    let mut deferred = BTreeMap::new();
    let mut environment = Environment::new();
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
        environment = outcome.environment;
        deferred = deferred_files(&root, &files, &outcome.deferred)?;
        if let Some(suite) = &suite {
            deferred.retain(|&file, _| suite.is_selected(file));
        }
        global = Some(hooks);
    }
    // They start after the setup and beside the tests, so they cost no time and see its environment.
    let mut reporters = None;
    if !reporter_files.is_empty() || config.cucumber.as_ref().is_some_and(|cucumber| !cucumber.format.is_empty()) {
        let (mut reporter_hosts, reporter_events) = start_hosts(Role::Reporters)?;
        reporter_hosts.set_environment(environment.clone());
        if config.quiet {
            reporter_hosts.write_directly();
        }
        reporters = Some(Reporters::start(reporter_hosts, reporter_events, Arc::clone(&interrupts))?);
    }
    hosts.set_environment(environment);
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
            files: suite.as_ref().map_or(files.len(), Suite::files),
            processes: config.process_count(suite.as_ref().map_or(files.len(), Suite::selected)),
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
        reporters,
        loading: 0,
        suite,
        root: root.clone(),
        rule: None,
        stopped: false,
        started,
    };
    if cli.list {
        runner.collect()?;
        for test in &runner.tests {
            println!("{}", test.name);
        }
        println!("{} tests in {} files", runner.tests.len(), runner.stats.files);
        if let Some(suite) = runner.suite.as_ref().filter(|_| runner.errors.is_empty()) {
            runner.errors.extend(suite.problems(&root));
        }
        for error in &runner.errors {
            runner.reporter.error(error);
        }
        if let Some(path) = &cli.json {
            runner.write_json(path)?;
        }
        if config.global_setup.is_some() && !runner.errors.is_empty() {
            runner.reporter.notice("--list does not run the global setup, so files that need its data cannot load.");
        }
        let nothing = runner.tests.is_empty() && !config.pass_with_no_tests;
        return Ok(i32::from(nothing || !runner.errors.is_empty()));
    }

    // Whatever happens to the tests, what the setup created must be cleaned up.
    let result = runner.run_tests(&root);
    runner.hosts.stop();
    if let Some(mut hooks) = runner.global.take().filter(|_| runner.interrupts.load(Ordering::SeqCst) < 2) {
        // A teardown may read what reporters wrote.
        runner.settle_reporters();
        let outcome = hooks.run(&Command::Teardown, &mut runner.reporter);
        for error in outcome.errors {
            runner.add_error(error);
        }
    }
    let status = runner.end_reporters(result.as_ref().err(), started_at);
    if let Err(error) = result {
        for error in &runner.errors {
            runner.reporter.error(error);
        }
        return Err(error);
    }
    runner.finish(cli, status.as_deref())
}

impl Runner<'_> {
    fn run_tests(&mut self, root: &Path) -> Result<()> {
        self.collect()?;
        if self.interrupted {
            return Ok(());
        }
        if let Some(reporters) = &mut self.reporters {
            let errors = reporters.loaded(&mut self.reporter);
            if !errors.is_empty() {
                // Nobody would see the results, so do not run anything.
                self.reporters = None;
                self.errors.extend(errors);
                bail!("The reporters could not be started");
            }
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

    /// Loads all step definitions, and finds those that the scenarios need.
    fn collect_scenarios(&mut self) -> Result<()> {
        self.start_hosts()?;
        // All processes load them, so that each is warm when its first scenario arrives. The first answer is enough.
        let support = loop {
            if self.interrupts.load(Ordering::SeqCst) > 0 {
                self.interrupted = true;
                return Ok(());
            }
            let suite = self.suite.as_ref().expect("only called for features");
            match self.events.recv_timeout(TICK) {
                Ok(Event::Connected { host, epoch, stream }) if self.hosts.is_current(host, epoch) => {
                    self.hosts.connected(host, stream);
                    self.scheduler.host_ready(host);
                    self.hosts.send(host, &Command::Support { files: suite.imports() });
                }
                Ok(Event::Message { host, message, .. }) => {
                    self.hosts.seen(host);
                    match message {
                        Message::Support { support: Some(support), .. } => break support,
                        Message::Support { error, .. } => {
                            let mut error = error.unwrap_or_default();
                            error.message = format!("The step definitions could not be loaded\n{}", error.message);
                            self.add_error(error);
                            // Without definitions there is nothing to run once their data arrives.
                            self.deferred.clear();
                            return Ok(());
                        }
                        Message::Stray { error } => self.add_error(error),
                        _ => {}
                    }
                }
                Ok(Event::Gone { host, epoch }) if self.hosts.is_current(host, epoch) => {
                    let status = self.hosts.reap(host);
                    bail!("A Node process stopped while loading step definitions ({status})\n{}", self.hosts.output(host));
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => bail!("Lost all Node processes"),
            }
            if let Some(host) = (0..self.hosts.len()).find(|&host| self.hosts.silent_for(host) > Duration::from_millis(self.config.hang_timeout)) {
                bail!("A Node process stopped responding while loading step definitions\n{}", self.hosts.output(host));
            }
        };
        if support.ruled {
            self.rule = Some(Rule::default());
            self.scheduler.use_rule();
        }
        self.scheduler.use_preparation();
        let suite = self.suite.as_mut().expect("only called for features");
        suite.connect(&self.root, support)?;
        suite.left_out(&self.root).iter().for_each(|text| self.reporter.notice(text));
        let immediate = (0..self.paths.len()).filter(|file| !self.deferred.contains_key(file));
        let cases: Vec<_> = immediate.map(|file| Ok((file, suite.cases(file, self.config)?))).collect::<Result<_>>()?;
        for (file, cases) in cases {
            self.add_tests(file, cases);
        }
        Ok(())
    }

    /// Loads every spec file once.
    fn collect(&mut self) -> Result<()> {
        if self.suite.is_some() {
            return self.collect_scenarios();
        }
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
                        Message::Stray { error } => self.add_error(error),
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
        if self.only && self.config.forbid_only {
            // What is left out may be broken, so the others do not even start.
            bail!("`.only` is not allowed in this run, because it leaves out all other tests");
        }
        Ok(())
    }

    fn add_tests(&mut self, file: usize, cases: Vec<TestCase>) {
        if self.config.forbid_only {
            for case in cases.iter().filter(|case| case.only) {
                let path = case.detail["path"].as_str().map(|path| Path::new(path).strip_prefix(&self.root).unwrap_or(Path::new(path)).display().to_string());
                let path = path.unwrap_or_else(|| self.names[file].clone());
                self.add_error(TestError::new(format!("{path}:{}: `.only` is not allowed: {}", case.line, case.titles.join(" › "))));
            }
        }
        // Tests of a group stay together. Files that are loaded later must not change what a shard gets.
        let mut groups: HashMap<usize, usize> = HashMap::new();
        let mut next = file;
        for case in cases.into_iter().filter(|case| !self.only || case.only) {
            let position = case.group.and_then(|group| groups.get(&group).copied()).unwrap_or(next);
            next += usize::from(position == next);
            if let Some(group) = case.group {
                groups.insert(group, position);
            }
            // Scenarios are dealt out before this.
            if self.suite.is_none() && self.config.shard.is_some_and(|shard| !shard.takes(position)) {
                continue;
            }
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
            self.release_deferred(history)?;
            self.announce_tests();
            let mut started = self.prepare_slots();
            self.ask_rule();
            while started < BURST && let Some(next) = self.scheduler.next() {
                started += 1;
                if self.stats.first_test_ms == 0 {
                    self.stats.first_test_ms = self.started.elapsed().as_millis() as u64;
                }
                if !self.scheduler.was_busy(next.host) {
                    self.hosts.seen(next.host);
                }
                let (run, file, slot) = (next.run, next.unit.file, next.slot);
                let path = &self.paths[file];
                let command = if let Some(suite) = &self.suite {
                    let (ordinal, retry) = (next.unit.tests[0], next.unit.retry);
                    let retries = self.retries(self.index[&(file, ordinal)]);
                    Command::Scenario { run, ordinal, slot, retry, scenario: suite.scenario(file, ordinal, retries) }
                } else if next.unit.tests.is_empty() {
                    Command::Load { run: Some(run), file, path, slot }
                } else {
                    let Unit { tests, retry, serial, .. } = &next.unit;
                    Command::Run { run, file, path, slot, tests, retry: *retry, serial: *serial }
                };
                self.hosts.send(next.host, &command);
            }
            if started == BURST {
                std::thread::sleep(BURST_PAUSE);
            }
            match self.events.recv_timeout(if started == BURST { Duration::ZERO } else { TICK }) {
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

    /// Returns how many slots begin to prepare themselves.
    fn prepare_slots(&mut self) -> usize {
        let Some(suite) = &self.suite else { return 0 };
        let slots = self.scheduler.start_preparing(BURST);
        for &(host, slot) in &slots {
            self.hosts.send(host, &Command::Prepare { slot, always: suite.always() });
        }
        slots.len()
    }

    fn ask_rule(&mut self) {
        let (Some(rule), Some(suite)) = (self.rule.as_mut().filter(|rule| !rule.asked), &self.suite) else { return };
        let (open, room) = self.scheduler.undecided(CANDIDATES, Instant::now());
        if open.is_empty() || !self.hosts.is_connected(RULE_HOST) {
            return;
        }
        let mut describe = |keys: Vec<Key>| keys.into_iter().map(|key| suite.candidate(key, !rule.known.insert(key))).collect();
        let (candidates, running) = (describe(open), describe(self.scheduler.started()));
        self.hosts.send(RULE_HOST, &Command::MayStart { candidates, running, room });
        rule.asked = true;
    }

    /// Loads files whose data has arrived. Loading is work for a free slot, like a test.
    fn release_deferred(&mut self, history: &History) -> Result<()> {
        let Some(global) = self.global.as_mut().filter(|_| !self.deferred.is_empty()) else { return Ok(()) };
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
                    if let Some(suite) = &self.suite {
                        let cases = suite.cases(file, self.config)?;
                        self.add_late_tests(file, cases, history)?;
                        continue;
                    }
                    self.loading += 1;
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
        Ok(())
    }

    fn add_late_tests(&mut self, file: usize, cases: Vec<TestCase>, history: &History) -> Result<()> {
        let from = self.tests.len();
        self.add_tests(file, cases);
        self.reporter.add(self.tests.len() - from);
        if self.is_ending() { Ok(()) } else { self.enqueue_tests(from, history) }
    }

    fn add_error(&mut self, error: TestError) {
        if let Some(reporters) = &self.reporters {
            reporters.error(&error);
        }
        self.errors.push(error);
    }

    /// Reporters learn about all tests at once, so this waits for files that are loaded later.
    fn announce_tests(&mut self) {
        let ready = self.deferred.is_empty() && self.loading == 0;
        if let Some(reporters) = self.reporters.as_mut().filter(|reporters| ready && !reporters.begun) {
            let overview = self.suite.as_ref().filter(|suite| suite.is_described());
            let overview = overview.map(|suite| suite.overview(self.tests.iter().map(|test| (test.file, test.case.ordinal))));
            reporters.begin(&self.tests, &self.paths, self.config.retries, overview);
        }
    }

    fn settle_reporters(&mut self) {
        // An interrupted run ends before all files are loaded.
        self.deferred.clear();
        self.loading = 0;
        self.announce_tests();
        if let Some(reporters) = &mut self.reporters {
            self.errors.extend(reporters.settle(&mut self.reporter));
        }
    }

    /// Returns the status if a reporter changed it.
    fn end_reporters(&mut self, failure: Option<&anyhow::Error>, started_at: SystemTime) -> Option<String> {
        self.reporters.as_ref()?;
        if let (Some(failure), Some(reporters)) = (failure, &self.reporters) {
            reporters.error(&TestError::new(format!("{failure:#}")));
        }
        self.settle_reporters();
        let nothing = self.tests.is_empty() && !self.config.pass_with_no_tests;
        let failed = failure.is_some() || !self.errors.is_empty() || nothing || report::totals(&self.tests).failed > 0;
        let status = if self.interrupted { "interrupted" } else if failed { "failed" } else { "passed" };
        let started_at = started_at.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0;
        let duration = self.started.elapsed().as_millis() as u64;
        self.reporter.clear();
        let answer = self.reporters.as_mut()?.end(status, started_at, duration, &mut self.reporter);
        self.errors.extend(answer.errors);
        answer.status.filter(|changed| changed != status)
    }

    fn not_loaded(&mut self, files: &[usize], mut error: TestError) {
        let Some(&first) = files.first() else { return };
        let subject = match files.len() {
            1 => self.names[first].clone(),
            2 => format!("{} and 1 other file", self.names[first]),
            count => format!("{} and {} other files", self.names[first], count - 1),
        };
        error.message = format!("{subject} could not be loaded\n{}", error.message);
        self.add_error(error);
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
                if let (RULE_HOST, Some(rule), Some(suite)) = (host, &mut self.rule, &self.suite) {
                    // A new process knows neither the rule nor the scenarios.
                    *rule = Rule::default();
                    self.hosts.send(host, &Command::Support { files: suite.imports() });
                }
            }
            Event::Gone { host, epoch } if self.hosts.is_current(host, epoch) => {
                let status = self.hosts.reap(host);
                self.lost(host, &format!("the process stopped ({status})"))?;
            }
            Event::Message { host, epoch, message } if self.hosts.is_current(host, epoch) => {
                self.hosts.seen(host);
                if let Message::Prepared { slot } = message {
                    self.scheduler.prepared(host, slot);
                } else if let Message::Decided { allowed, refused, error } = message {
                    if let Some(error) = error {
                        self.add_error(error);
                        bail!("The rule from setParallelCanAssign failed");
                    }
                    let Some(rule) = &mut self.rule else { return Ok(()) };
                    rule.asked = false;
                    if self.scheduler.decide(&allowed, &refused, Instant::now()) && !std::mem::replace(&mut rule.warned, true) {
                        self.reporter.notice("The rule from setParallelCanAssign allowed no scenario while none was running. One was started anyway.");
                    }
                } else if let Message::Loaded { run: Some(run), file, tests, error } = message {
                    self.scheduler.finish(run);
                    self.loading = self.loading.saturating_sub(1);
                    if let Some(error) = error {
                        self.not_loaded(&[file], error);
                    }
                    self.add_late_tests(file, tests, history)?;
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
            Message::Started { run, ordinal, worker, started_at, id } => {
                let Some(unit) = self.scheduler.unit(run) else { return };
                let test = self.index[&(unit.file, ordinal)];
                if let Some(reporters) = &self.reporters {
                    reporters.started(test, unit.retry, worker, started_at, id.as_deref());
                }
            }
            Message::Result { run, ordinal, attempt } => {
                let Some(unit) = self.scheduler.unit(run) else { return };
                let (file, retry) = (unit.file, unit.retry);
                self.reported.entry(run).or_default().insert(ordinal);
                self.record(file, ordinal, attempt, retry);
            }
            Message::Done { run } => {
                let reported = self.reported.remove(&run).unwrap_or_default();
                let Some(unit) = self.scheduler.finish(run) else { return };
                if let Some(reporters) = &self.reporters {
                    for ordinal in unit.tests.iter().filter(|ordinal| !reported.contains(ordinal)) {
                        reporters.unreached(self.index[&(unit.file, *ordinal)], unit.retry);
                    }
                }
                self.retry(unit);
            }
            Message::RunHooks { hooks } => {
                if let Some(reporters) = &self.reporters {
                    reporters.run_hooks(&hooks);
                }
            }
            Message::Pushback => self.scheduler.pushback(Instant::now()),
            Message::Stray { error } => {
                self.reporter.notice("An error happened outside of any test");
                self.reporter.error(&error);
                self.add_error(error);
            }
            Message::Bye { stats } => self.stats.add_host(&stats),
            Message::Hello { .. } | Message::Loaded { .. } | Message::Support { .. } | Message::Decided { .. } | Message::Prepared { .. } | Message::Ping => {}
            Message::Finished { .. } | Message::Ready { .. } => {}
        }
    }

    fn record(&mut self, file: usize, ordinal: usize, mut attempt: Attempt, retry: u32) {
        let index = self.index[&(file, ordinal)];
        let retrying = !attempt.ok && !attempt.conclusive && retry < self.retries(index) && !self.is_ending();
        if let Some(reporters) = &self.reporters {
            let shown = if retry == u32::MAX { self.tests[index].attempts.len() as u32 } else { retry };
            reporters.result(index, shown, &attempt, retrying);
        }
        attempt.trace = None;
        // Reporters get the content of attachments. Our own report refers to files.
        for attachment in &mut attempt.attachments {
            if let Some(attachment) = attachment.as_object_mut() {
                attachment.remove("body");
            }
        }
        if self.config.fail_fast && !attempt.ok && !retrying && !self.stopped {
            self.stopped = true;
            self.skip_the_rest();
        }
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
                    && self.tests[index].attempts.last().is_some_and(|attempt| !attempt.ok && !attempt.conclusive)
            })
            .collect();
        if failed.is_empty() || self.is_ending() {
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
        while self.scheduler.hosts_in(Lane::Quarantine) < quarantine && !self.is_ending() {
            self.add_single_host(Lane::Quarantine)?;
        }
        self.reporter.notice(&format!("Replacing a Node process: {reason}. {} running test{} will run again alone.", units.len(), if units.len() == 1 { "" } else { "s" }));
        for (run, mut unit) in units {
            if unit.tests.is_empty() {
                // A file that takes its process down twice is the likely cause.
                unit.retry += 1;
                if unit.retry as usize >= MAX_CRASHES {
                    let message = format!("Its process was lost: {reason}\n{output}");
                    self.loading = self.loading.saturating_sub(1);
                    self.not_loaded(&[unit.file], TestError::new(message));
                } else if !self.is_ending() {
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
                    errors: vec![TestError::new(message)],
                    output: String::new(),
                    steps: vec![],
                    annotations: vec![],
                    attachments: vec![],
                    expected_status: None,
                    conclusive: true,
                    trace: None,
                };
                self.record(unit.file, suspect, attempt, u32::MAX);
                unit.tests.retain(|&ordinal| ordinal != suspect && !reported.contains(&ordinal));
                if unit.tests.is_empty() || unit.serial {
                    continue;
                }
            } else if !unit.serial {
                unit.tests.retain(|ordinal| !reported.contains(ordinal));
            }
            if !self.is_ending() {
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
            self.skip_the_rest();
            self.reporter.notice("Stopping. Running tests may finish and clean up. Press Ctrl-C again to stop now.");
        }
        if count > 1 {
            abort();
        }
    }

    /// Only what runs already may finish.
    fn is_ending(&self) -> bool {
        self.interrupted || self.stopped
    }

    fn skip_the_rest(&mut self) {
        self.scheduler.clear_queue();
        self.deferred.clear();
        self.loading = 0;
    }

    /// Lets processes tear down worker fixtures and report what they used.
    fn shut_down(&mut self) {
        self.reporter.clear();
        let mut waiting: HashSet<usize> = (0..self.hosts.len()).filter(|&host| self.hosts.is_connected(host)).collect();
        for host in 0..self.hosts.len() {
            self.hosts.send(host, &Command::Exit);
        }
        let mut deadline = Instant::now() + EXIT_GRACE;
        let hang = Duration::from_millis(self.config.hang_timeout);
        while !waiting.is_empty() && Instant::now() < deadline && self.interrupts.load(Ordering::SeqCst) < 2 {
            // Slots that were not needed in the end may still wait for something that they have to give back.
            if waiting.iter().any(|&host| self.scheduler.is_preparing(host) && self.hosts.silent_for(host) < hang) {
                deadline = Instant::now() + EXIT_GRACE;
            }
            match self.events.recv_timeout(TICK) {
                Ok(Event::Gone { host, epoch }) if self.hosts.is_current(host, epoch) => {
                    waiting.remove(&host);
                }
                Ok(Event::Message { host, epoch, message }) if self.hosts.is_current(host, epoch) => {
                    self.hosts.seen(host);
                    match message {
                        Message::Bye { .. } => _ = waiting.remove(&host),
                        Message::Prepared { slot } => self.scheduler.prepared(host, slot),
                        _ => {}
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

    fn write_json(&self, path: &Path) -> Result<()> {
        report::write_json(path, &self.names, &self.tests, &report::totals(&self.tests), &self.stats, &self.errors)
            .with_context(|| format!("Cannot write {}", path.display()))
    }

    fn finish(mut self, cli: &Cli, status: Option<&str>) -> Result<i32> {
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
            self.write_json(path)?;
        }
        if self.interrupted {
            return Ok(130);
        }
        if let Some(status) = status {
            return Ok(i32::from(status != "passed"));
        }
        if self.tests.is_empty() && self.errors.is_empty() {
            println!("No tests matched");
            return Ok(i32::from(!self.config.pass_with_no_tests));
        }
        Ok(i32::from(totals.failed > 0 || !self.errors.is_empty()))
    }
}

/// Which spec files wait for which work of the global setup.
fn deferred_files(root: &Path, files: &[PathBuf], work: &[Deferred]) -> Result<BTreeMap<usize, HashSet<usize>>> {
    let mut waiting: BTreeMap<usize, HashSet<usize>> = BTreeMap::new();
    for Deferred { id, files: patterns } in work {
        let (absolute, relative): (Vec<_>, Vec<_>) = patterns.iter().cloned().partition(|pattern| Path::new(pattern).is_absolute());
        let absolute: HashSet<PathBuf> = absolute.iter().filter_map(|path| dunce::canonicalize(path).ok()).collect();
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

/// The JavaScript half of the runner: from the project's installation, or next to a debug build.
/// Released binaries must not look at the path they were built in, which anyone may own elsewhere.
fn runtime_dir(root: &Path) -> Result<PathBuf> {
    let configured = std::env::var_os("SPECTRUM_RUNTIME").map(PathBuf::from);
    let installed = root.ancestors().map(|directory| directory.join("node_modules").join(PACKAGE).join("dist"));
    #[cfg(debug_assertions)]
    let development = Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/spectrum/dist"));
    #[cfg(not(debug_assertions))]
    let development: Option<PathBuf> = None;
    configured
        .into_iter()
        .chain(installed)
        .chain(development)
        .find_map(|path| dunce::canonicalize(path).ok().filter(|path| path.join("host.js").exists()))
        .with_context(|| format!("Cannot find the {PACKAGE} package. Install it in this project."))
}

struct RemoveOnDrop(PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
