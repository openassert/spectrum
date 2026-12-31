//! `spectrum.config.json` plus command-line overrides.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    str::FromStr,
};

use anyhow::{Context, Result, bail};
use clap::Parser;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Parser, Debug, Default)]
#[command(name = "spectrum", version, about = "A fast, concurrent runner for API and UI tests")]
pub struct Cli {
    /// Only run these files, or those whose path contains the text. A line selects what it declares, as in `a.spec.ts:12`
    pub filters: Vec<String>,
    /// Project root
    #[arg(long, default_value = ".")]
    pub root: PathBuf,
    /// Config file, relative to the root [default: spectrum.config.json]
    #[arg(short, long)]
    pub config: Option<PathBuf>,
    /// Only run tests matching this JavaScript regular expression
    #[arg(short, long)]
    pub grep: Option<String>,
    /// Skip tests matching this JavaScript regular expression
    #[arg(short = 'G', long)]
    pub grep_invert: Option<String>,
    /// Only run scenarios that fit this tag expression, instead of the one from the config
    #[arg(short, long, value_name = "EXPRESSION")]
    pub tags: Option<String>,
    /// How many tests may run at once, over all processes
    #[arg(short = 'j', long)]
    pub concurrency: Option<usize>,
    /// How many Node processes share those tests
    #[arg(short, long)]
    pub processes: Option<usize>,
    /// Retries per failed test
    #[arg(long)]
    pub retries: Option<u32>,
    /// Start no more tests after the first one that failed for good
    #[arg(long)]
    pub fail_fast: bool,
    /// Fail when a test is marked with `.only`
    #[arg(long)]
    pub forbid_only: bool,
    /// Only run one part of the tests, as in `2/3`, so that several machines can share them
    #[arg(long, value_name = "PART/PARTS")]
    pub shard: Option<Shard>,
    /// Test timeout in milliseconds
    #[arg(long)]
    pub timeout: Option<u64>,
    /// Write a JSON report to this path
    #[arg(long, value_name = "PATH")]
    pub json: Option<PathBuf>,
    /// Where to save attachments of failed tests, instead of the folder from the config
    #[arg(long, value_name = "PATH")]
    pub output_dir: Option<PathBuf>,
    /// List the selected tests without running them. Together with `--json` also as a file
    #[arg(long)]
    pub list: bool,
    /// Print every test as it finishes
    #[arg(short, long)]
    pub verbose: bool,
    /// Leave results to the reporters from the config
    #[arg(short, long, conflicts_with = "verbose")]
    pub quiet: bool,
    /// Print what each test wrote once it ends, also if it passed and with --quiet
    #[arg(long)]
    pub print_output: bool,
    /// Succeed when no test is selected
    #[arg(long)]
    pub pass_with_no_tests: bool,
}

/// One of several equal parts of all tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Shard {
    pub current: usize,
    pub total: usize,
}

impl FromStr for Shard {
    type Err = String;

    fn from_str(text: &str) -> Result<Self, String> {
        let parts = text.split_once('/').and_then(|(current, total)| Some((current.parse().ok()?, total.parse().ok()?)));
        match parts {
            Some((current, total)) if (1..=total).contains(&current) => Ok(Self { current, total }),
            _ => Err("expected something like 2/3, with a first number from 1 to the second one".into()),
        }
    }
}

impl Shard {
    /// Deals out tests like cards. That keeps parts even, and long files do not end up in one part.
    pub fn takes(self, position: usize) -> bool {
        position % self.total == self.current - 1
    }
}

/// Where a test or a group of tests is declared.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Position {
    pub line: u32,
    pub column: Option<u32>,
}

/// Caps how many matching tests run at once, for example tests that share a small user pool.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limit {
    pub grep: String,
    pub max: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Backoff {
    pub enabled: bool,
    /// Response statuses that mean the backend is overloaded.
    pub statuses: Vec<u16>,
    /// How many of those within two seconds trigger a slowdown.
    pub threshold: usize,
    /// Concurrency never drops below this.
    pub min: usize,
}

impl Default for Backoff {
    fn default() -> Self {
        Self { enabled: true, statuses: vec![429, 503], threshold: 3, min: 4 }
    }
}

/// Runs Cucumber features instead of spec files. The names are those of Cucumber's own configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Cucumber {
    /// Patterns for feature files.
    pub paths: Vec<String>,
    /// Patterns for files with step definitions and hooks. They are loaded in this order.
    pub import: Vec<String>,
    /// Like `import`, for projects that run as CommonJS: packages are then found and loaded as by `require`.
    pub require: Vec<String>,
    /// Only run scenarios that fit this tag expression.
    pub tags: String,
    /// Only retry scenarios that fit this tag expression.
    pub retry_tag_filter: String,
    pub world_parameters: Value,
    /// Cucumber's own formatters and those written for it: `"name"`, `"name:file"` or `["name", "file"]`.
    pub format: Vec<Format>,
    /// Their options, or the path of a module that exports them, for options that JSON cannot express.
    pub format_options: Value,
}

impl Default for Cucumber {
    fn default() -> Self {
        Self {
            paths: vec!["features/**/*.feature".into()],
            import: vec![],
            require: vec![],
            tags: String::new(),
            retry_tag_filter: String::new(),
            world_parameters: Value::Object(serde_json::Map::new()),
            format: vec![],
            format_options: Value::Object(serde_json::Map::new()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "FormatEntry")]
pub struct Format {
    pub name: String,
    /// The file it writes to, instead of the terminal.
    pub target: Option<String>,
    /// Filled in if the name leads to a file. Cucumber's own formatters go before packages of the same name.
    pub path: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum FormatEntry {
    Text(String),
    Single((String,)),
    Pair(String, String),
}

impl TryFrom<FormatEntry> for Format {
    type Error = String;

    fn try_from(entry: FormatEntry) -> Result<Self, String> {
        let (name, target) = match entry {
            FormatEntry::Single((name,)) => (name, String::new()),
            FormatEntry::Pair(name, target) => (name, target),
            FormatEntry::Text(text) => {
                let problem = || format!("Cannot read the format `{text}`. Put parts that contain a colon in double quotes.");
                let (name, rest) = format_part(&text).ok_or_else(problem)?;
                let (target, rest) = match rest.strip_prefix(':') {
                    Some(rest) => format_part(rest).ok_or_else(problem)?,
                    None => ("", rest),
                };
                if !rest.is_empty() {
                    return Err(problem());
                }
                (name.to_string(), target.to_string())
            }
        };
        Ok(Self { name, target: Some(target).filter(|target| !target.is_empty()), path: None })
    }
}

/// The text up to a colon, or in quotes, and what follows.
fn format_part(text: &str) -> Option<(&str, &str)> {
    match text.strip_prefix('"') {
        Some(quoted) => quoted.split_once('"'),
        None => Some(text.split_at(text.find(':').unwrap_or(text.len()))),
    }
}

/// `"./reporter.ts"` or `["package", { "option": 1 }]`, as in Playwright.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(from = "ReporterEntry")]
pub struct ReporterConfig {
    pub name: String,
    pub options: Value,
    /// Filled in once the name is resolved.
    pub path: PathBuf,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ReporterEntry {
    Name(String),
    Single((String,)),
    WithOptions(String, Value),
}

impl From<ReporterEntry> for ReporterConfig {
    fn from(entry: ReporterEntry) -> Self {
        let (name, options) = match entry {
            ReporterEntry::Name(name) | ReporterEntry::Single((name,)) => (name, Value::Object(serde_json::Map::new())),
            ReporterEntry::WithOptions(name, options) => (name, options),
        };
        Self { name, options, path: PathBuf::new() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    #[serde(rename = "$schema", skip_serializing)]
    pub schema: Option<String>,
    pub test_dir: PathBuf,
    pub test_match: Vec<String>,
    pub concurrency: usize,
    pub processes: Option<usize>,
    pub timeout: u64,
    pub expect_timeout: u64,
    /// Bytes a response may have, also once it is decompressed. 0 means no limit.
    pub max_response_size: u64,
    pub retries: u32,
    pub grep: Option<String>,
    pub grep_invert: Option<String>,
    pub limits: Vec<Limit>,
    /// Tests matching this expression run alone in a separate process (CPU-heavy work).
    pub exclusive: Option<String>,
    /// Starts no more tests after the first one that failed for good.
    pub fail_fast: bool,
    /// Fails when a test is marked with `.only`.
    pub forbid_only: bool,
    #[serde(skip_deserializing)]
    pub shard: Option<Shard>,
    /// Spec files of which only some lines were asked for.
    #[serde(skip_deserializing)]
    pub lines: BTreeMap<PathBuf, Vec<Position>>,
    /// The spec or feature files that were asked for. Only filled in for the global setup.
    #[serde(skip_deserializing)]
    pub files: Vec<PathBuf>,
    pub backoff: Backoff,
    /// Import specifiers to replace. The value `@openassert/spectrum` means the runner's own API.
    pub alias: BTreeMap<String, String>,
    /// Modules that are only imported by a computed path, which the compiler cannot follow.
    pub include: Vec<String>,
    /// Project modules that all slots share instead of getting their own copy.
    pub shared: Vec<String>,
    /// Fixture options applied to every test, like `test.use()`.
    #[serde(rename = "use")]
    pub use_options: serde_json::Map<String, Value>,
    /// Modules that every process imports once, before its first spec file.
    pub preload: Vec<PathBuf>,
    /// File that runs before any spec file is loaded.
    pub global_setup: Option<PathBuf>,
    /// File that runs after the last test.
    pub global_teardown: Option<PathBuf>,
    /// Classes that follow the run, with Playwright's reporter interface.
    pub reporter: Vec<ReporterConfig>,
    /// Leaves results to the reporters.
    pub quiet: bool,
    /// Prints what each test wrote, not only that of failed ones.
    pub print_output: bool,
    pub pass_with_no_tests: bool,
    #[serde(skip_deserializing)]
    pub version: &'static str,
    pub output_dir: PathBuf,
    /// A process that stays silent this long is considered stuck and replaced.
    pub hang_timeout: u64,
    pub cucumber: Option<Cucumber>,
    /// Node executable. Defaults to the one that started the `spectrum` command.
    pub node: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            schema: None,
            test_dir: ".".into(),
            test_match: vec!["**/*.{spec,test}.{ts,mts,js,mjs}".into()],
            concurrency: 64,
            processes: None,
            timeout: 30_000,
            expect_timeout: 5_000,
            max_response_size: 100 * 1024 * 1024,
            retries: 0,
            grep: None,
            grep_invert: None,
            limits: vec![],
            exclusive: None,
            fail_fast: false,
            forbid_only: false,
            shard: None,
            lines: BTreeMap::new(),
            files: vec![],
            backoff: Backoff::default(),
            alias: BTreeMap::new(),
            include: vec![],
            shared: vec![],
            use_options: serde_json::Map::new(),
            preload: vec![],
            global_setup: None,
            global_teardown: None,
            reporter: vec![],
            quiet: false,
            print_output: false,
            pass_with_no_tests: false,
            version: env!("CARGO_PKG_VERSION"),
            output_dir: "test-results".into(),
            hang_timeout: 60_000,
            cucumber: None,
            node: None,
        }
    }
}

impl Config {
    pub fn load(cli: &Cli) -> Result<(PathBuf, Self)> {
        let root = dunce::canonicalize(&cli.root)
            .with_context(|| format!("Root {} does not exist", cli.root.display()))?;
        let file = root.join(cli.config.as_deref().unwrap_or(Path::new("spectrum.config.json")));
        let mut config = if file.exists() {
            let text = std::fs::read_to_string(&file)?;
            serde_json::from_str(&text).with_context(|| format!("Invalid config {}", file.display()))?
        } else if cli.config.is_some() {
            bail!("Config {} does not exist", file.display());
        } else {
            Self::default()
        };

        if let Some(value) = cli.concurrency {
            config.concurrency = value;
        }
        if let Some(value) = cli.retries {
            config.retries = value;
        }
        if let Some(value) = cli.timeout {
            config.timeout = value;
        }
        config.quiet |= cli.quiet;
        config.print_output |= cli.print_output;
        config.fail_fast |= cli.fail_fast;
        config.forbid_only |= cli.forbid_only;
        config.shard = cli.shard;
        if let Some(path) = &cli.output_dir {
            config.output_dir.clone_from(path);
        }
        config.pass_with_no_tests |= cli.pass_with_no_tests;
        if let Some(tags) = &cli.tags {
            let Some(cucumber) = &mut config.cucumber else { bail!("--tags selects scenarios, but the config has no \"cucumber\" part. Use --grep for tests.") };
            cucumber.tags.clone_from(tags);
        }
        if let Some(cucumber) = &mut config.cucumber {
            if cucumber.import.is_empty() && cucumber.require.is_empty() {
                cucumber.import.push(format!("features/{}", crate::cucumber::STEP_FILES));
            }
            let own = format!("{}/cucumber", crate::compile::PACKAGE);
            config.alias.entry(crate::cucumber::LIBRARY.into()).or_insert(own);
            // Two reports in one terminal are hard to read.
            config.quiet |= !cli.verbose && cucumber.format.iter().any(|format| format.target.is_none());
        }
        config.processes = cli.processes.or(config.processes);
        config.grep = cli.grep.clone().or(config.grep);
        config.grep_invert = cli.grep_invert.clone().or(config.grep_invert);

        if config.concurrency == 0 || config.processes == Some(0) {
            bail!("concurrency and processes must be at least 1");
        }
        if let Some(limit) = config.limits.iter().find(|limit| limit.max == 0) {
            bail!("Limit for {:?} must allow at least one test", limit.grep);
        }
        config.backoff.min = config.backoff.min.clamp(1, config.concurrency);
        config.test_dir = dunce::canonicalize(root.join(&config.test_dir))
            .with_context(|| format!("testDir {} does not exist", config.test_dir.display()))?;
        let setup = config.global_setup.iter_mut().map(|path| ("globalSetup", path));
        let teardown = config.global_teardown.iter_mut().map(|path| ("globalTeardown", path));
        let preload = config.preload.iter_mut().map(|path| ("preload", path));
        for (name, path) in setup.chain(teardown).chain(preload) {
            *path = dunce::canonicalize(root.join(&*path))
                .with_context(|| format!("{name} {} does not exist", path.display()))?;
        }
        config.output_dir = root.join(&config.output_dir);
        Ok((root, config))
    }

    pub fn node(&self) -> String {
        self.node.clone().or_else(|| std::env::var("SPECTRUM_NODE").ok()).unwrap_or_else(|| "node".into())
    }

    /// One process handles many waiting tests, so processes follow CPU cores rather than tests.
    pub fn process_count(&self, tests: usize) -> usize {
        let cores = std::thread::available_parallelism().map_or(4, usize::from);
        let wanted = self.processes.unwrap_or_else(|| self.concurrency.div_ceil(24).min(cores));
        wanted.min(self.concurrency).min(tests.max(1))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn shards_share_all_tests_evenly() {
        let shards: Vec<Shard> = ["1/3", "2/3", "3/3"].iter().map(|text| text.parse().unwrap()).collect();
        for position in 0..10 {
            assert_eq!(shards.iter().filter(|shard| shard.takes(position)).count(), 1);
        }
        for text in ["", "1", "0/2", "3/2", "1/0", "a/b", "-1/2"] {
            assert!(text.parse::<Shard>().is_err(), "{text}");
        }
    }

    #[test]
    fn formats_are_read_like_cucumber_does() {
        for (entry, name, target) in [
            (json!("summary"), "summary", None),
            (json!("html:out/report.html"), "html", Some("out/report.html")),
            (json!(r#""file:///a.js":"C:\out.txt""#), "file:///a.js", Some(r"C:\out.txt")),
            (json!(r#""C:\a.js""#), r"C:\a.js", None),
            (json!(["./a.js"]), "./a.js", None),
            (json!(["./a:b.js", "c:d"]), "./a:b.js", Some("c:d")),
        ] {
            let expected = Format { name: name.into(), target: target.map(String::from), path: None };
            assert_eq!(serde_json::from_value::<Format>(entry.clone()).unwrap(), expected, "{entry}");
        }
        for text in ["a:b:c", r#""a"#, r#""a"b"#] {
            assert!(serde_json::from_value::<Format>(json!(text)).is_err(), "{text}");
        }
    }
}
