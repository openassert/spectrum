//! Test outcomes, terminal output, the JSON report and remembered durations.

use std::{
    collections::BTreeMap,
    io::{IsTerminal, Write, stderr, stdout},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::Result;
use serde::Serialize;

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
    total: usize,
    finished: usize,
    failed: usize,
    drawn: Option<Instant>,
}

impl Reporter {
    pub fn new(verbose: bool) -> Self {
        let plain = std::env::var_os("NO_COLOR").is_some();
        Self {
            color: stdout().is_terminal() && !plain,
            live: stderr().is_terminal() && std::env::var_os("CI").is_none(),
            verbose,
            total: 0,
            finished: 0,
            failed: 0,
            drawn: None,
        }
    }

    fn paint(&self, code: &str, text: &str) -> String {
        if self.color { format!("\x1b[{code}m{text}\x1b[0m") } else { text.to_string() }
    }

    pub fn begin(&mut self, total: usize, stats: &Stats) {
        self.total = total;
        println!(
            "Running {total} tests from {} files, {} at once on {} process{}\n",
            stats.files,
            stats.concurrency.min(total.max(1)),
            stats.processes,
            if stats.processes == 1 { "" } else { "es" },
        );
    }

    pub fn attempt(&mut self, test: &Test, attempt: &Attempt, retrying: bool) {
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
        println!("{}", self.paint("2", &details));
    }
}

fn indent(text: &str, width: usize) {
    for line in text.trim_end().lines() {
        println!("{:width$}{line}", "");
    }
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

/// Durations of earlier runs. Losing this file only costs scheduling quality.
pub struct History {
    path: PathBuf,
    durations: BTreeMap<String, u64>,
}

impl History {
    pub fn load(root: &Path) -> Self {
        let path = root.join(".spectrum/durations.json");
        let durations =
            std::fs::read(&path).ok().and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
        Self { path, durations }
    }

    pub fn get(&self, name: &str) -> Option<u64> {
        self.durations.get(name).copied()
    }

    pub fn save(mut self, tests: &[Test]) {
        for test in tests {
            if let Some(attempt) = test.attempts.iter().rfind(|a| a.status == Status::Passed) {
                self.durations.insert(test.name.clone(), attempt.duration.round() as u64);
            }
        }
        let saved = std::fs::create_dir_all(self.path.parent().expect("path has a parent"))
            .and_then(|()| std::fs::write(&self.path, serde_json::to_vec(&self.durations).unwrap_or_default()));
        if let Err(error) = saved {
            eprintln!("spectrum: could not remember test durations: {error}");
        }
    }
}
