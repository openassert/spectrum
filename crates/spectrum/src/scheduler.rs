//! Decides which test runs next and where. Holds no I/O, so every rule here is unit tested.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    time::{Duration, Instant},
};

use crate::config::Backoff;

const WINDOW: Duration = Duration::from_secs(2);
const MIN_CUT_INTERVAL: Duration = Duration::from_millis(500);

/// Which processes a test may run on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    /// Many tests per process.
    Shared,
    /// Declared CPU-heavy: one test at a time in the whole run.
    Exclusive,
    /// Was running when a process died: one test per process, so the culprit can be told apart.
    Quarantine,
}

/// Tests that run in order on one slot. Usually a single test.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unit {
    pub file: usize,
    /// Empty when the file itself still has to be loaded.
    pub tests: Vec<usize>,
    /// Duration in earlier runs, in milliseconds.
    pub estimate: Option<u64>,
    pub limits: Vec<usize>,
    pub lane: Lane,
    pub serial: bool,
    pub retry: u32,
}

#[derive(Debug)]
pub struct Assignment {
    pub run: u64,
    pub host: usize,
    pub slot: usize,
    pub unit: Unit,
}

#[derive(Debug, Default)]
struct Slot {
    busy: bool,
    loaded: HashSet<usize>,
    state: State,
}

/// Only matters if slots have to be prepared before they can run anything.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum State {
    #[default]
    Cold,
    Preparing,
    Ready,
}

#[derive(Debug)]
struct Host {
    slots: Vec<Slot>,
    lane: Lane,
    alive: bool,
}

impl Host {
    fn active(&self) -> usize {
        self.slots.iter().filter(|slot| slot.busy).count()
    }

    fn preparing(&self) -> usize {
        self.slots.iter().filter(|slot| slot.state == State::Preparing).count()
    }
}

#[derive(Debug)]
struct Limit {
    max: usize,
    active: usize,
}

/// File and position of a test.
pub type Key = (usize, usize);

/// Answers of a rule that the project wrote itself. Without an answer a unit does not start.
#[derive(Debug, Default)]
struct Rule {
    allowed: HashSet<Key>,
    /// Asked again once something has changed.
    refused: HashSet<Key>,
    refused_at: Option<Instant>,
}

/// The rule may look at more than the running tests, so refused ones are asked again after a while.
const ASK_AGAIN: Duration = Duration::from_millis(500);

impl Unit {
    fn key(&self) -> Key {
        (self.file, self.tests.first().copied().unwrap_or_default())
    }
}

#[derive(Debug)]
pub struct Scheduler {
    queue: VecDeque<Unit>,
    running: HashMap<u64, Assignment>,
    hosts: Vec<Host>,
    limits: Vec<Limit>,
    backoff: Backoff,
    max: usize,
    /// Current ceiling. Falls when the backend is overloaded and climbs back slowly.
    target: f64,
    active: usize,
    next_run: u64,
    pushbacks: VecDeque<Instant>,
    last_cut: Option<Instant>,
    last_recovery: Option<Instant>,
    rule: Option<Rule>,
    /// Whether slots have to be prepared.
    prepares: bool,
    pub peak: usize,
    pub cuts: usize,
    pub lowest: usize,
}

impl Scheduler {
    pub fn new(concurrency: usize, limits: &[usize], backoff: Backoff) -> Self {
        Self {
            queue: VecDeque::new(),
            running: HashMap::new(),
            hosts: vec![],
            limits: limits.iter().map(|&max| Limit { max, active: 0 }).collect(),
            backoff,
            max: concurrency,
            target: concurrency as f64,
            active: 0,
            next_run: 0,
            pushbacks: VecDeque::new(),
            last_cut: None,
            last_recovery: None,
            rule: None,
            prepares: false,
            peak: 0,
            cuts: 0,
            lowest: concurrency,
        }
    }

    pub fn add_host(&mut self, slots: usize, lane: Lane) -> usize {
        let slots = (0..slots).map(|_| Slot::default()).collect();
        self.hosts.push(Host { slots, lane, alive: true });
        self.hosts.len() - 1
    }

    pub fn mark_loaded(&mut self, host: usize, slot: usize, file: usize) {
        self.hosts[host].slots[slot].loaded.insert(file);
    }

    /// Longest first, so that no long test starts last. Unknown tests may be long, so they lead.
    /// Retries stay in front, and so do files, because nobody knows yet what is in them.
    pub fn enqueue(&mut self, units: Vec<Unit>) {
        self.queue.extend(units);
        self.queue.make_contiguous().sort_by_key(|unit| {
            let urgent = unit.retry > 0 || unit.tests.is_empty();
            (!urgent, std::cmp::Reverse(unit.estimate.unwrap_or(u64::MAX)))
        });
    }

    /// Retries go first: they are the most likely to keep the run open.
    pub fn requeue(&mut self, unit: Unit) {
        self.queue.push_front(unit);
    }

    pub fn next(&mut self) -> Option<Assignment> {
        let position = self.queue.iter().position(|unit| {
            self.rule.as_ref().is_none_or(|rule| rule.allowed.contains(&unit.key())) && self.fits(unit)
        })?;
        let unit = self.queue.remove(position)?;
        if let Some(rule) = &mut self.rule {
            rule.allowed.remove(&unit.key());
        }
        let (host, slot) = self.place(&unit)?;

        let state = &mut self.hosts[host].slots[slot];
        state.busy = true;
        state.loaded.insert(unit.file);
        for &limit in &unit.limits {
            self.limits[limit].active += 1;
        }
        if unit.lane == Lane::Shared {
            self.active += 1;
            self.peak = self.peak.max(self.active);
        }
        self.next_run += 1;
        let assignment = Assignment { run: self.next_run, host, slot, unit };
        self.running.insert(
            assignment.run,
            Assignment { run: assignment.run, host, slot, unit: assignment.unit.clone() },
        );
        Some(assignment)
    }

    /// Whether a unit could start now.
    fn fits(&self, unit: &Unit) -> bool {
        (unit.lane != Lane::Shared || self.active < self.target as usize)
            && unit.limits.iter().all(|&limit| self.limits[limit].active < self.limits[limit].max)
            && self.place(unit).is_some()
    }

    /// From now on, only slots that were prepared run anything.
    pub fn use_preparation(&mut self) {
        self.prepares = true;
    }

    /// Picks cold slots, so that everything that may start has one, and returns them. Preparing can take long, for
    /// example if it waits for a browser. So nothing is assigned to a slot before, and whoever is ready first gets
    /// the longest test.
    pub fn start_preparing(&mut self, most: usize) -> Vec<(usize, usize)> {
        let mut chosen = vec![];
        for lane in [Lane::Shared, Lane::Exclusive, Lane::Quarantine].into_iter().filter(|_| self.prepares) {
            let waiting = self.queue.iter().filter(|unit| unit.lane == lane).count();
            let room = if lane == Lane::Shared { (self.target as usize).saturating_sub(self.active) } else { usize::MAX };
            let warm = |host: &Host| host.slots.iter().filter(|slot| slot.state != State::Cold).count();
            let hosts = || self.hosts.iter().filter(|host| host.alive && host.lane == lane);
            let free = hosts().map(|host| warm(host) - host.active()).sum();
            for _ in free..waiting.min(room) {
                let hosts = self.hosts.iter_mut().enumerate().filter(|(_, host)| host.alive && host.lane == lane);
                let next = hosts.filter(|(_, host)| warm(host) < host.slots.len()).min_by_key(|(_, host)| warm(host));
                let Some((host, state)) = next.filter(|_| chosen.len() < most) else { break };
                let slot = state.slots.iter().position(|slot| slot.state == State::Cold).expect("one is left");
                state.slots[slot].state = State::Preparing;
                chosen.push((host, slot));
            }
        }
        chosen
    }

    pub fn prepared(&mut self, host: usize, slot: usize) {
        self.hosts[host].slots[slot].state = State::Ready;
    }

    pub fn is_preparing(&self, host: usize) -> bool {
        self.hosts[host].preparing() > 0
    }

    /// From now on, `decide` has to allow every unit before it starts.
    pub fn use_rule(&mut self) {
        self.rule = Some(Rule::default());
    }

    /// Units that could start if the rule allows it, and how many of them there is room for.
    pub fn undecided(&mut self, most: usize, now: Instant) -> (Vec<Key>, usize) {
        let Some(rule) = &mut self.rule else { return (vec![], 0) };
        if rule.refused_at.is_some_and(|at| now.duration_since(at) >= ASK_AGAIN) {
            rule.refused.clear();
            rule.refused_at = None;
        }
        let rule = self.rule.as_ref().expect("just used");
        let room = (self.target as usize).saturating_sub(self.active + rule.allowed.len());
        if room == 0 {
            return (vec![], 0);
        }
        let open = self.queue.iter().filter(|unit| {
            let key = unit.key();
            !rule.allowed.contains(&key) && !rule.refused.contains(&key) && self.fits(unit)
        });
        (open.map(Unit::key).take(most).collect(), room)
    }

    /// Returns whether a unit had to be started against the rule, because nothing else could ever run.
    pub fn decide(&mut self, allowed: &[Key], refused: &[Key], now: Instant) -> bool {
        let idle = self.running.is_empty();
        let Some(rule) = &mut self.rule else { return false };
        rule.allowed.extend(allowed);
        rule.refused.extend(refused);
        rule.refused_at.get_or_insert(now);
        let stuck = idle && rule.allowed.is_empty() && self.queue.iter().all(|unit| rule.refused.contains(&unit.key()));
        if let Some(first) = self.queue.front().filter(|_| stuck) {
            rule.allowed.insert(first.key());
        }
        stuck && !self.queue.is_empty()
    }

    /// Everything that runs or is about to.
    pub fn started(&self) -> Vec<Key> {
        let allowed = self.rule.iter().flat_map(|rule| rule.allowed.iter().copied());
        self.running.values().map(|assignment| assignment.unit.key()).chain(allowed).collect()
    }

    /// The least busy process, and in it a slot that already loaded the file if there is one.
    fn place(&self, unit: &Unit) -> Option<(usize, usize)> {
        let is_free = |slot: &Slot| !slot.busy && (!self.prepares || slot.state == State::Ready);
        let (host, state) = self
            .hosts
            .iter()
            .enumerate()
            .filter(|(_, host)| host.alive && host.lane == unit.lane)
            .filter(|(_, host)| host.slots.iter().any(is_free))
            .min_by_key(|(_, host)| {
                let warm = host.slots.iter().any(|slot| is_free(slot) && slot.loaded.contains(&unit.file));
                (host.active().saturating_sub(usize::from(warm)), !warm)
            })?;
        let (slot, _) = state
            .slots
            .iter()
            .enumerate()
            .filter(|(_, slot)| is_free(slot))
            .min_by_key(|(_, slot)| (!slot.loaded.contains(&unit.file), slot.loaded.is_empty()))?;
        Some((host, slot))
    }

    pub fn unit(&self, run: u64) -> Option<&Unit> {
        self.running.get(&run).map(|assignment| &assignment.unit)
    }

    pub fn finish(&mut self, run: u64) -> Option<Unit> {
        let Assignment { host, slot, unit, .. } = self.running.remove(&run)?;
        if let Some(rule) = &mut self.rule {
            rule.refused.clear();
        }
        self.hosts[host].slots[slot].busy = false;
        for &limit in &unit.limits {
            self.limits[limit].active -= 1;
        }
        if unit.lane == Lane::Shared {
            self.active -= 1;
        }
        Some(unit)
    }

    /// Releases everything a dead process was running and returns those runs.
    pub fn host_lost(&mut self, host: usize) -> Vec<(u64, Unit)> {
        let mut runs: Vec<u64> =
            self.running.values().filter(|assignment| assignment.host == host).map(|a| a.run).collect();
        runs.sort_unstable();
        let units = runs.into_iter().filter_map(|run| Some((run, self.finish(run)?))).collect();
        self.hosts[host].alive = false;
        for slot in &mut self.hosts[host].slots {
            slot.loaded.clear();
            slot.state = State::Cold;
        }
        units
    }

    pub fn hosts_in(&self, lane: Lane) -> usize {
        self.hosts.iter().filter(|host| host.lane == lane).count()
    }

    /// Holds work back until `host_ready`.
    pub fn host_starting(&mut self, host: usize) {
        self.hosts[host].alive = false;
    }

    pub fn host_ready(&mut self, host: usize) {
        self.hosts[host].alive = true;
    }

    /// Whether the host runs anything besides what was assigned last.
    pub fn was_busy(&self, host: usize) -> bool {
        self.hosts[host].active() > 1
    }

    pub fn is_busy(&self, host: usize) -> bool {
        self.hosts[host].active() > 0 || self.is_preparing(host)
    }

    pub fn pushback(&mut self, now: Instant) {
        if !self.backoff.enabled {
            return;
        }
        self.pushbacks.push_back(now);
        while self.pushbacks.front().is_some_and(|&at| now.duration_since(at) > WINDOW) {
            self.pushbacks.pop_front();
        }
        // Judge a cut only after it took effect, which needs running tests to finish.
        let settled = self
            .last_cut
            .is_none_or(|at| now.duration_since(at) >= MIN_CUT_INTERVAL && self.active <= self.target as usize);
        if self.pushbacks.len() >= self.backoff.threshold && settled {
            // Cut from what is really running. The ceiling may be far above it near the end.
            let from = self.target.min(self.active.max(1) as f64);
            self.target = (from * 0.7).max(self.backoff.min as f64);
            self.lowest = self.lowest.min(self.target as usize);
            self.cuts += 1;
            self.last_cut = Some(now);
            self.last_recovery = Some(now);
            self.pushbacks.clear();
        }
    }

    /// Regains 5% of the full ceiling per quiet second.
    pub fn recover(&mut self, now: Instant) {
        let quiet = self.last_cut.is_some_and(|at| now.duration_since(at) >= WINDOW)
            && self.pushbacks.back().is_none_or(|&at| now.duration_since(at) >= WINDOW);
        if let Some(last) = self.last_recovery.filter(|_| quiet && self.target < self.max as f64) {
            let gained = now.duration_since(last).as_secs_f64() * self.max as f64 * 0.05;
            self.target = (self.target + gained).min(self.max as f64);
        }
        self.last_recovery = Some(now);
    }

    pub fn clear_queue(&mut self) -> Vec<Unit> {
        self.queue.drain(..).collect()
    }

    pub fn running(&self) -> usize {
        self.running.len()
    }

    pub fn is_idle(&self) -> bool {
        self.queue.is_empty() && self.running.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit(file: usize, estimate: Option<u64>) -> Unit {
        Unit { file, tests: vec![0], estimate, limits: vec![], lane: Lane::Shared, serial: false, retry: 0 }
    }

    fn scheduler(concurrency: usize, hosts: usize, limits: &[usize]) -> Scheduler {
        let mut scheduler = Scheduler::new(concurrency, limits, Backoff::default());
        for _ in 0..hosts {
            scheduler.add_host(concurrency.div_ceil(hosts), Lane::Shared);
        }
        scheduler
    }

    fn drain(scheduler: &mut Scheduler) -> Vec<Assignment> {
        std::iter::from_fn(|| scheduler.next()).collect()
    }

    #[test]
    fn starts_unknown_then_longest_tests_first() {
        let mut s = scheduler(1, 1, &[]);
        s.enqueue(vec![unit(0, Some(5)), unit(1, Some(900)), unit(2, None), unit(3, Some(40))]);
        let mut order = vec![];
        while let Some(next) = s.next() {
            order.push(next.unit.file);
            s.finish(next.run);
        }
        assert_eq!(order, [2, 1, 3, 0]);
    }

    #[test]
    fn never_exceeds_concurrency_and_spreads_over_hosts() {
        let mut s = scheduler(6, 3, &[]);
        s.enqueue((0..20).map(|file| unit(file, None)).collect());
        let started = drain(&mut s);
        assert_eq!(started.len(), 6);
        for host in 0..3 {
            assert_eq!(started.iter().filter(|a| a.host == host).count(), 2);
        }
        let slots: HashSet<_> = started.iter().map(|a| (a.host, a.slot)).collect();
        assert_eq!(slots.len(), 6, "a slot must never run two tests");
    }

    #[test]
    fn a_full_limit_does_not_hold_back_other_tests() {
        let mut s = scheduler(4, 1, &[1]);
        let limited = |file| Unit { limits: vec![0], ..unit(file, Some(100)) };
        s.enqueue(vec![limited(0), limited(1), unit(2, Some(1)), unit(3, Some(1))]);
        let started = drain(&mut s);
        assert_eq!(started.iter().map(|a| a.unit.file).collect::<Vec<_>>(), [0, 2, 3]);
        s.finish(started[0].run);
        assert_eq!(drain(&mut s)[0].unit.file, 1);
    }

    #[test]
    fn a_rule_decides_what_starts() {
        let mut s = scheduler(3, 1, &[]);
        let now = Instant::now();
        s.use_rule();
        s.enqueue((0..5).map(|file| unit(file, None)).collect());
        assert!(s.next().is_none(), "nothing was allowed yet");
        assert_eq!(s.undecided(4, now), (vec![(0, 0), (1, 0), (2, 0), (3, 0)], 3));
        assert!(!s.decide(&[(0, 0), (2, 0)], &[(1, 0)], now));
        let started = drain(&mut s);
        assert_eq!(started.iter().map(|a| a.unit.file).collect::<Vec<_>>(), [0, 2]);
        assert_eq!(s.undecided(4, now), (vec![(3, 0), (4, 0)], 1), "a refused one waits");
        s.finish(started[0].run);
        assert_eq!(s.undecided(4, now), (vec![(1, 0), (3, 0), (4, 0)], 2), "until another one ends");
        s.decide(&[], &[(1, 0), (3, 0), (4, 0)], now);
        assert_eq!(s.undecided(4, now).0, []);
        assert_eq!(s.undecided(4, now + ASK_AGAIN).0.len(), 3, "or some time has passed");
        s.finish(started[1].run);
        assert!(s.decide(&[], &[(1, 0), (3, 0), (4, 0)], now), "nothing would ever run");
        assert_eq!(s.next().unwrap().unit.file, 1);
    }

    #[test]
    fn slots_run_nothing_before_they_are_prepared() {
        let mut s = scheduler(4, 2, &[]);
        s.use_preparation();
        s.enqueue(vec![unit(0, Some(10)), unit(1, Some(90)), unit(2, Some(50))]);
        let chosen = s.start_preparing(64);
        assert_eq!(chosen.iter().map(|(host, _)| *host).collect::<Vec<_>>(), [0, 1, 0], "one for each, spread over hosts");
        assert_eq!(s.start_preparing(64), [], "those are enough");
        assert!(s.next().is_none());
        s.prepared(1, 0);
        let first = drain(&mut s);
        assert_eq!(first.iter().map(|a| (a.unit.file, a.host)).collect::<Vec<_>>(), [(1, 1)], "the longest one gets the first slot");
        assert_eq!(s.start_preparing(64), []);
        s.finish(first[0].run);
        assert_eq!(drain(&mut s)[0].unit.file, 2, "a slot stays prepared");
        s.enqueue((3..9).map(|file| unit(file, None)).collect());
        assert_eq!(s.start_preparing(64), [(1, 1)], "the last cold slot");
        s.host_lost(1);
        s.host_ready(1);
        assert_eq!(s.start_preparing(1).len(), 1, "a new process starts cold");
        assert_eq!(s.start_preparing(64).len(), 1);
    }

    #[test]
    fn exclusive_tests_use_their_own_host_one_at_a_time() {
        let mut s = scheduler(1, 1, &[]);
        let own = s.add_host(1, Lane::Exclusive);
        s.enqueue(vec![
            unit(0, None),
            Unit { lane: Lane::Exclusive, ..unit(1, None) },
            Unit { lane: Lane::Exclusive, ..unit(2, None) },
        ]);
        let started = drain(&mut s);
        assert_eq!(started.iter().map(|a| (a.unit.file, a.host)).collect::<Vec<_>>(), [(0, 0), (1, own)]);
    }

    #[test]
    fn prefers_a_slot_that_already_loaded_the_file() {
        let mut s = scheduler(4, 1, &[]);
        s.mark_loaded(0, 2, 7);
        s.enqueue(vec![unit(7, None)]);
        assert_eq!(s.next().unwrap().slot, 2);
    }

    #[test]
    fn overload_cuts_concurrency_step_by_step_then_recovers() {
        let mut s = scheduler(100, 1, &[]);
        s.enqueue((0..300).map(|file| unit(file, None)).collect());
        let running = drain(&mut s);
        assert_eq!(running.len(), 100);
        let start = Instant::now();
        s.pushback(start);
        s.pushback(start);
        assert_eq!(s.cuts, 0, "a stray 429 is not an overload");
        for _ in 0..10 {
            s.pushback(start);
        }
        assert_eq!((s.cuts, s.target as usize), (1, 70));
        (0..5).for_each(|_| s.pushback(start + Duration::from_secs(1)));
        assert_eq!(s.cuts, 1, "the first cut has not taken effect yet");
        running.iter().take(30).for_each(|assignment| drop(s.finish(assignment.run)));
        (0..5).for_each(|_| s.pushback(start + Duration::from_secs(1)));
        assert_eq!((s.cuts, s.target as usize), (2, 49));
        s.recover(start + Duration::from_secs(2));
        assert_eq!(s.target as usize, 49, "still inside the quiet window");
        s.recover(start + Duration::from_secs(4));
        s.recover(start + Duration::from_secs(60));
        assert_eq!(s.target as usize, 100);
    }

    #[test]
    fn overload_never_goes_below_the_minimum() {
        let mut s = scheduler(5, 1, &[]);
        s.enqueue((0..5).map(|file| unit(file, None)).collect());
        drain(&mut s);
        let start = Instant::now();
        for second in 0..60 {
            (0..3).for_each(|_| s.pushback(start + Duration::from_secs(second)));
            let run = s.running.keys().copied().min();
            run.filter(|_| s.active > 1).map(|run| s.finish(run));
        }
        assert_eq!(s.target as usize, Backoff::default().min);
    }

    #[test]
    fn a_lost_host_returns_its_work_and_frees_limits() {
        let mut s = scheduler(4, 2, &[4]);
        s.enqueue((0..4).map(|file| Unit { limits: vec![0], ..unit(file, None) }).collect());
        drain(&mut s);
        let lost = s.host_lost(1);
        assert_eq!(lost.len(), 2);
        assert_eq!((s.running(), s.limits[0].active, s.active), (2, 2, 2));
        lost.into_iter().for_each(|(_, unit)| s.requeue(unit));
        assert!(s.next().is_none(), "host 0 is full and host 1 is gone");
        s.host_ready(1);
        assert_eq!(drain(&mut s).len(), 2);
    }
}
