//! Test outcomes, terminal output, the JSON report and remembered durations.

use std::{
    collections::BTreeMap,
    io::{IsTerminal, Write, stderr, stdout},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::Result;
use serde::Serialize;

use crate::run::cache_dir;
use crate::protocol::{Attempt, HostStats, Status, TestCase, TestError};

#[derive(Debug)]
pub struct Test {
    pub file: usize,
    pub case: TestCase,
    /// `path/to.spec.ts › suite › title`
    pub name: String,
    pub attempts: Vec<Attempt>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Passed,
    Flaky,
    Failed,
    Skipped,
    DidNotRun,
}

impl Test {
    pub fn outcome(&self) -> Outcome {
        match self.attempts.last() {
            None if self.case.skip => Outcome::Skipped,
            None => Outcome::DidNotRun,
            Some(last) if last.status == Status::Skipped => Outcome::Skipped,
            Some(last) if !last.ok => Outcome::Failed,
            Some(_) if self.attempts.iter().any(|attempt| !attempt.ok) => Outcome::Flaky,
            Some(_) => Outcome::Passed,
        }
    }
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub passed: usize,
    pub flaky: usize,
    pub failed: usize,
    pub skipped: usize,
    pub did_not_run: usize,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub files: usize,
    pub processes: usize,
    pub concurrency: usize,
    pub compile_ms: u64,
    pub setup_ms: u64,
    pub first_test_ms: u64,
    pub total_ms: u64,
    pub peak_concurrency: usize,
    pub backoffs: usize,
    pub lowest_concurrency: usize,
    pub crashes: usize,
    pub requests: u64,
    pub cpu_ms: f64,
    pub rss_mb: f64,
    pub max_block_ms: f64,
}

impl Stats {
    pub fn add_host(&mut self, host: &HostStats) {
        self.cpu_ms += host.cpu_ms;
        self.rss_mb += host.rss_mb;
        self.requests += host.requests;
        self.max_block_ms = self.max_block_ms.max(host.max_block_ms);
    }
}

pub struct Reporter {
    color: bool,
    live: bool,
    verbose: bool,
    quiet: bool,
    print_output: bool,
    total: usize,
    finished: usize,
    failed: usize,
    drawn: Option<Instant>,
}

impl Reporter {
    pub fn new(verbose: bool, quiet: bool, print_output: bool) -> Self {
        let plain = std::env::var_os("NO_COLOR").is_some();
        Self {
            color: stdout().is_terminal() && !plain,
            live: stderr().is_terminal() && std::env::var_os("CI").is_none() && !quiet,
            verbose,
            quiet,
            print_output,
            total: 0,
            finished: 0,
            failed: 0,
            drawn: None,
        }
    }

    fn paint(&self, code: &str, text: &str) -> String {
        if self.color { format!("\x1b[{code}m{text}\x1b[0m") } else { text.to_string() }
    }

    /// Tests of a file that was loaded later.
    pub fn add(&mut self, tests: usize) {
        self.total += tests;
    }

    pub fn begin(&mut self, total: usize, deferred: usize, stats: &Stats) {
        self.total = total;
        if self.quiet {
            return;
        }
        println!(
            "Running {total} tests from {} files, {} at once on {} process{}{}\n",
            stats.files - deferred,
            if deferred > 0 { stats.concurrency } else { stats.concurrency.min(total.max(1)) },
            stats.processes,
            if stats.processes == 1 { "" } else { "es" },
            if deferred > 0 { format!(". {deferred} more files wait for the global setup.") } else { String::new() },
        );
    }

    pub fn attempt(&mut self, test: &Test, attempt: &Attempt, retrying: bool) {
        // Below, a failure comes with its output.
        if self.print_output && (attempt.ok || self.quiet) && !attempt.output.trim().is_empty() {
            self.clear();
            println!("{}", self.paint("2", &format!("Output of {}:", test.name)));
            indent(&attempt.output, 2);
        }
        if self.quiet {
            return;
        }
        if !retrying {
            self.finished += 1;
            self.failed += usize::from(!attempt.ok);
        }
        if !attempt.ok {
            self.clear();
            let label = if retrying { "will retry" } else { "failed" };
            let seconds = attempt.duration / 1000.0;
            println!("{} {} ({label}, {seconds:.1}s)", self.paint("31", "✗"), self.paint("1", &test.name));
            for error in &attempt.errors {
                self.error(error);
            }
            if !attempt.output.trim().is_empty() {
                println!("    {}", self.paint("2", "Output of this test:"));
                indent(&attempt.output, 6);
            }
            println!();
        } else if self.verbose {
            self.clear();
            let mark = match attempt.status {
                Status::Skipped => self.paint("33", "-"),
                _ => self.paint("32", "✓"),
            };
            println!("{mark} {} ({:.1}s)", test.name, attempt.duration / 1000.0);
        }
    }

    pub fn error(&self, error: &TestError) {
        indent(&error.message, 4);
        if !error.snippet.is_empty() {
            println!();
            indent(&error.snippet, 4);
        }
        if let Some(location) = &error.location {
            println!("    {} {location}", self.paint("2", "at"));
        } else if !error.stack.is_empty() {
            indent(&error.stack, 4);
        }
    }

    pub fn notice(&mut self, text: &str) {
        self.clear();
        println!("{} {text}", self.paint("33", "!"));
    }

    pub fn progress(&mut self, running: usize) {
        if !self.live || self.drawn.is_some_and(|at| at.elapsed() < Duration::from_millis(80)) {
            return;
        }
        self.drawn = Some(Instant::now());
        let failed = if self.failed > 0 { format!(", {} failed", self.failed) } else { String::new() };
        eprint!("\r\x1b[2K{}/{} done, {running} running{failed}", self.finished, self.total);
        let _ = stderr().flush();
    }

    pub fn clear(&mut self) {
        if self.live && self.drawn.take().is_some() {
            eprint!("\r\x1b[2K");
        }
    }

    pub fn finish(&mut self, tests: &[Test], totals: &Totals, stats: &Stats) {
        self.clear();
        if self.quiet {
            return;
        }
        for test in tests.iter().filter(|test| test.outcome() == Outcome::Failed) {
            println!("{} {}", self.paint("31", "failed"), test.name);
        }
        for test in tests.iter().filter(|test| test.outcome() == Outcome::Flaky) {
            println!("{} {}", self.paint("33", "flaky"), test.name);
        }
        let mut parts = vec![self.paint("32", &format!("{} passed", totals.passed))];
        for (count, label, code) in [
            (totals.failed, "failed", "31"),
            (totals.flaky, "flaky", "33"),
            (totals.skipped, "skipped", "2"),
            (totals.did_not_run, "did not run", "33"),
        ] {
            if count > 0 {
                parts.push(self.paint(code, &format!("{count} {label}")));
            }
        }
        println!("{} in {:.1}s", parts.join(", "), stats.total_ms as f64 / 1000.0);

        let mut details = format!(
            "First test after {:.1}s. At most {} at once. CPU {:.1}s, memory {:.0} MB.",
            stats.first_test_ms as f64 / 1000.0,
            stats.peak_concurrency,
            stats.cpu_ms / 1000.0,
            stats.rss_mb,
        );
        if stats.setup_ms > 0 {
            details += &format!(" Global setup {:.1}s.", stats.setup_ms as f64 / 1000.0);
        }
        if stats.backoffs > 0 {
            details += &format!(
                "\nThe backend reported overload. Concurrency was cut {} time{}, to {} at the lowest.",
                stats.backoffs,
                if stats.backoffs == 1 { "" } else { "s" },
                stats.lowest_concurrency,
            );
        }
        if stats.max_block_ms > 1000.0 {
            details += &format!(
                "\nA test kept its process busy for {:.1}s, which delays others. Consider `exclusive` for CPU-heavy tests.",
                stats.max_block_ms / 1000.0,
            );
        }
        if let Some((seconds, names)) = tail(tests, stats) {
            details += &format!("\nFewer than half of the slots were busy for the last {seconds:.1}s, which were spent on:");
            for name in names {
                details += &format!("\n  {name}");
            }
        }
        println!("{}", self.paint("2", &details));
    }
}

/// The end of the run in which a few long tests kept it open, if that is worth mentioning.
fn tail(tests: &[Test], stats: &Stats) -> Option<(f64, Vec<String>)> {
    let mut runs: Vec<(f64, f64, &Test)> = tests
        .iter()
        .flat_map(|test| test.attempts.iter().map(move |attempt| (attempt, test)))
        .filter(|(attempt, _)| attempt.started_at > 0.0)
        .map(|(attempt, test)| (attempt.started_at, attempt.started_at + attempt.duration, test))
        .collect();
    runs.sort_by(|a, b| b.1.total_cmp(&a.1));
    // Going back from the end, more and more tests are still running.
    let half = stats.peak_concurrency / 2;
    let (first, last) = (runs.iter().map(|run| run.0).min_by(f64::total_cmp)?, runs.first()?.1);
    let from = runs.get(half)?.1;
    let seconds = (last - from) / 1000.0;
    if stats.peak_concurrency < 8 || seconds < 3.0 || last - from < (last - first) * 0.2 {
        return None;
    }
    let names = runs.iter().take(3).map(|(start, end, test)| format!("{:.1}s {}", (end - start) / 1000.0, test.name)).collect();
    Some((seconds, names))
}

fn indent(text: &str, width: usize) {
    for line in printable(text.trim_end(), on_ci()).lines() {
        println!("{:width$}{line}", "");
    }
}

/// Whether what we print is searched for commands, by GitHub Actions or Azure Pipelines.
pub fn on_ci() -> bool {
    ["GITHUB_ACTIONS", "TF_BUILD"].iter().any(|name| std::env::var_os(name).is_some())
}

/// Text that may come from a server, made safe to print. Colors stay. Other control characters
/// could rewrite the screen, and on CI a line could be taken for a command.
pub fn printable(text: &str, on_ci: bool) -> String {
    let mut clean = String::with_capacity(text.len());
    let mut colored = false;
    let mut rest = text;
    while let Some(char) = rest.chars().next() {
        let length = if char == '\x1b' { color_length(rest) } else { None };
        if let Some(length) = length {
            colored = true;
            clean.push_str(&rest[..length]);
            rest = &rest[length..];
            continue;
        }
        if !char.is_control() || matches!(char, '\n' | '\t') {
            clean.push(char);
        }
        rest = &rest[char.len_utf8()..];
    }
    if colored {
        clean.push_str("\x1b[0m");
    }
    if on_ci { without_commands(&clean) } else { clean }
}

/// The length of the color sequence that the text starts with, such as `ESC [ 1 ; 31 m`.
fn color_length(text: &str) -> Option<usize> {
    let codes = text.strip_prefix("\x1b[")?;
    let end = codes.find(|char: char| !char.is_ascii_digit() && !matches!(char, ';' | ':'))?;
    codes[end..].starts_with('m').then_some("\x1b[".len() + end + 1)
}

/// An invisible space breaks up the markers `::command::`, `##[command]` and `##vso[command]`.
fn without_commands(text: &str) -> String {
    let lines: Vec<String> = text
        .split('\n')
        .map(|line| {
            let line = line.replace("##[", "#\u{200b}#[").replace("##vso[", "#\u{200b}#vso[");
            let start = line.len() - line.trim_start().len();
            if line[start..].starts_with("::") { format!("{}:\u{200b}{}", &line[..start], &line[start + 1..]) } else { line }
        })
        .collect();
    lines.join("\n")
}

pub fn totals(tests: &[Test]) -> Totals {
    let mut totals = Totals::default();
    for test in tests {
        *match test.outcome() {
            Outcome::Passed => &mut totals.passed,
            Outcome::Flaky => &mut totals.flaky,
            Outcome::Failed => &mut totals.failed,
            Outcome::Skipped => &mut totals.skipped,
            Outcome::DidNotRun => &mut totals.did_not_run,
        } += 1;
    }
    totals
}

pub fn write_json(
    path: &Path,
    files: &[String],
    tests: &[Test],
    totals: &Totals,
    stats: &Stats,
    errors: &[TestError],
) -> Result<()> {
    let tests: Vec<_> = tests
        .iter()
        .map(|test| {
            serde_json::json!({
                "file": files[test.file],
                "line": test.case.line,
                "titles": test.case.titles,
                "tags": test.case.tags,
                "outcome": test.outcome(),
                "attempts": test.attempts,
            })
        })
        .collect();
    let report = serde_json::json!({ "totals": totals, "stats": stats, "errors": errors, "tests": tests });
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_vec_pretty(&report)?)?;
    Ok(())
}

const REMEMBERED_RUNS: usize = 5;

/// Durations of the last few runs. Losing this file only costs scheduling quality.
pub struct History {
    path: PathBuf,
    durations: BTreeMap<String, Vec<u64>>,
}

impl History {
    pub fn load(root: &Path) -> Self {
        let path = cache_dir(root).join("durations.json");
        let durations =
            std::fs::read(&path).ok().and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
        Self { path, durations }
    }

    /// The longest of them. The same test may be quick on one backend and slow on another, and
    /// starting it too early costs nothing, while starting it too late prolongs the run.
    pub fn get(&self, name: &str) -> Option<u64> {
        self.durations.get(name)?.iter().max().copied()
    }

    fn remember(&mut self, name: &str, duration: u64) {
        let durations = self.durations.entry(name.to_string()).or_default();
        durations.push(duration);
        let excess = durations.len().saturating_sub(REMEMBERED_RUNS);
        durations.drain(..excess);
    }

    pub fn save(mut self, tests: &[Test]) {
        for test in tests {
            if let Some(attempt) = test.attempts.iter().rfind(|a| a.status == Status::Passed) {
                self.remember(&test.name, attempt.duration.round() as u64);
            }
        }
        let saved = std::fs::create_dir_all(self.path.parent().expect("path has a parent"))
            .and_then(|()| std::fs::write(&self.path, serde_json::to_vec(&self.durations).unwrap_or_default()));
        if let Err(error) = saved {
            eprintln!("spectrum: could not remember test durations: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn printed_text_keeps_colors_but_controls_nothing() {
        assert_eq!(printable("a\tb\n\x1b[1;31mred", false), "a\tb\n\x1b[1;31mred\x1b[0m");
        assert_eq!(printable("\x1b]0;title\x07 \x1b[2J\rover\u{9b}2J é", false), "]0;title [2Jover2J é");
        assert_eq!(printable("\x1b[", false), "[");
        assert_eq!(printable("\x1b[31", false), "[31");
        assert_eq!(printable("::error::x", false), "::error::x");
    }

    #[test]
    fn printed_text_holds_no_commands_on_ci() {
        for text in ["::error::x", "a\n  ::error::x", "\r::error::x", ":\r:error::x"] {
            assert!(!printable(text, true).lines().any(|line| line.trim_start().starts_with("::")), "{text:?}");
        }
        assert!(!printable("a ##[error]x", true).contains("##["));
        assert!(!printable("a ##vso[task.x]y", true).contains("##vso["));
        assert_eq!(printable("std::fmt", true), "std::fmt");
    }

    #[test]
    fn a_quick_run_does_not_hide_that_a_test_can_be_slow() {
        let mut history = History { path: PathBuf::new(), durations: BTreeMap::new() };
        assert_eq!(history.get("test"), None);
        history.remember("test", 121_000);
        history.remember("test", 600);
        assert_eq!(history.get("test"), Some(121_000));
        (0..REMEMBERED_RUNS).for_each(|_| history.remember("test", 700));
        assert_eq!(history.get("test"), Some(700), "it has been quick for long enough");
    }
}
