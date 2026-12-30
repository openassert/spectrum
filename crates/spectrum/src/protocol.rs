//! Newline-delimited JSON exchanged with Node processes over a loopback socket.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    cucumber::{Candidate, Scenario, Support},
    scheduler::Key,
};

#[derive(Debug, Serialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Command<'a> {
    /// Evaluate a spec file and report its tests. `run` is set once tests are already running.
    Load { run: Option<u64>, file: usize, path: &'a str, slot: usize },
    /// Run tests of one file, in order, on one slot.
    Run { run: u64, file: usize, path: &'a str, slot: usize, tests: &'a [usize], retry: u32, serial: bool },
    /// Load all modules with step definitions once and report what they define.
    Support { files: &'a [String] },
    /// Load hooks and run those that every slot needs once, before it gets its first scenario.
    Prepare { slot: usize, always: &'a [String] },
    /// Run a scenario on one slot.
    Scenario { run: u64, ordinal: usize, slot: usize, retry: u32, scenario: Scenario<'a> },
    /// Ask the project's own rule which scenarios may start beside those that are running.
    MayStart { candidates: Vec<Candidate<'a>>, running: Vec<Candidate<'a>>, room: usize },
    /// Tear down slots and exit.
    Exit,
    /// Run the project's global setup.
    Setup,
    /// Run what the setup returned, then the project's global teardown.
    Teardown,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TestError {
    pub name: String,
    pub message: String,
    pub snippet: String,
    pub stack: String,
    pub location: Option<String>,
    pub position: Option<Value>,
}

impl TestError {
    pub fn new(message: String) -> Self {
        Self { name: "Error".into(), message, ..Self::default() }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCase {
    /// Position in the file's registration order. Identifies the test in every slot.
    pub ordinal: usize,
    pub titles: Vec<String>,
    pub tags: Vec<String>,
    pub line: u32,
    pub skip: bool,
    pub only: bool,
    /// Tests sharing a group run in order on one slot.
    pub group: Option<usize>,
    /// The group also stops at its first failure and retries as a whole.
    pub serial: bool,
    pub limits: Vec<usize>,
    pub exclusive: bool,
    pub retries: Option<u32>,
    /// What only reporters need, passed on as it is.
    #[serde(default)]
    pub detail: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Passed,
    Failed,
    TimedOut,
    Skipped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub status: Status,
    /// False when `test.fail()` expected a failure and the test passed, and for real failures.
    pub ok: bool,
    /// Milliseconds since the epoch.
    #[serde(default)]
    pub started_at: f64,
    pub duration: f64,
    #[serde(default)]
    pub errors: Vec<TestError>,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub steps: Vec<Value>,
    #[serde(default)]
    pub annotations: Vec<Value>,
    #[serde(default)]
    pub attachments: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_status: Option<Status>,
    /// Another attempt could not end differently.
    #[serde(default, skip_serializing)]
    pub conclusive: bool,
    /// What happened in each step, for formatters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HostStats {
    pub cpu_ms: f64,
    pub rss_mb: f64,
    pub max_block_ms: f64,
    pub requests: u64,
}

/// Spec files that the global setup holds back until some data is ready.
#[derive(Debug, Clone, Deserialize)]
pub struct Deferred {
    pub id: usize,
    /// Paths, or patterns relative to the root.
    pub files: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Message {
    Hello { token: String, host: usize, epoch: u64 },
    Loaded { run: Option<u64>, file: usize, tests: Vec<TestCase>, error: Option<TestError> },
    Support { support: Option<Support>, error: Option<TestError> },
    /// The slot can run scenarios. If something went wrong, its next scenario tells.
    Prepared { slot: usize },
    /// Which candidates may start, and which not. Others were not needed.
    Decided {
        #[serde(default)]
        allowed: Vec<Key>,
        #[serde(default)]
        refused: Vec<Key>,
        error: Option<TestError>,
    },
    /// Only sent when there are reporters.
    Started {
        run: u64,
        ordinal: usize,
        worker: usize,
        started_at: f64,
        /// Of this attempt, for formatters.
        id: Option<String>,
    },
    /// Hooks that ran once for a slot, for formatters.
    RunHooks { hooks: Value },
    Result { run: u64, ordinal: usize, attempt: Attempt },
    Done { run: u64 },
    /// The backend answered with an overload status.
    Pushback,
    /// An error that belongs to no test.
    Stray { error: TestError },
    Ping,
    Bye { stats: HostStats },
    /// The global setup or teardown ended.
    Finished {
        errors: Vec<TestError>,
        #[serde(default)]
        environment: BTreeMap<String, Option<String>>,
        #[serde(default)]
        deferred: Vec<Deferred>,
        /// The status that reporters settled on.
        status: Option<String>,
        /// What reporters answer: `load`, `settle` or `end`.
        #[serde(default)]
        to: String,
    },
    /// What deferred files were waiting for is there, or will never come.
    Ready { id: usize, error: Option<TestError> },
}
