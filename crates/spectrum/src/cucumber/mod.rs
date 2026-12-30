//! Cucumber features: reads and selects scenarios, and finds the step definitions they need.

mod expression;
mod gherkin;
mod matcher;
mod tags;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
};

use anyhow::{Result, anyhow, bail};
use rayon::prelude::*;
use regress::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use self::{expression::Parameters, gherkin::{Pickle, PickleStep}, matcher::{Definition, Matcher}, tags::Tags};
use crate::{
    config::Config,
    discover,
    protocol::{TestCase, TestError},
    scheduler::Key,
};

/// What project code imports to define steps.
pub const LIBRARY: &str = "@cucumber/cucumber";

/// What the Node side found when it loaded all step definitions once.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Support {
    pub definitions: Vec<Definition>,
    /// Name and sources of all parameter types.
    pub parameters: Vec<(String, Vec<String>)>,
    /// Files with more than steps, such as hooks, which every scenario needs.
    pub always: Vec<usize>,
    /// Whether the project has its own rule for what may run at the same time.
    pub ruled: bool,
    /// Everything about steps and hooks that formatters may ask for.
    pub details: Option<Value>,
}

struct Feature {
    /// Relative to the root.
    path: String,
    /// The file as it is. Only kept for formatters.
    source: String,
    /// The whole document as JSON, for hooks.
    document: String,
    pickles: Vec<Pickle>,
    /// Titles of each scenario, with numbers for examples that are named alike.
    titles: Vec<Vec<String>>,
    /// The scenarios that were asked for.
    selected: Vec<usize>,
}

pub struct Suite {
    features: Vec<Feature>,
    imports: Vec<String>,
    retried: Tags,
    /// Position of every definition that fits a text, once the definitions are known.
    steps: HashMap<String, Vec<Definition>>,
    always: Vec<String>,
    details: Option<Value>,
}

/// What formatters learn before the first scenario starts.
#[derive(Debug, Serialize)]
pub struct Overview<'a> {
    support: &'a Option<Value>,
    /// Those with selected scenarios.
    features: Vec<Contents<'a>>,
    /// In the order of the tests.
    scenarios: Vec<Place<'a>>,
}

#[derive(Debug, Serialize)]
struct Contents<'a> {
    path: &'a str,
    source: &'a str,
    document: &'a str,
    pickles: &'a [Pickle],
}

#[derive(Debug, Serialize)]
struct Place<'a> {
    pickle: &'a str,
    /// Positions of the definitions that match each step.
    definitions: Vec<Vec<usize>>,
}

/// A scenario that runs or could start, for the project's own rule.
#[derive(Debug, Serialize)]
pub struct Candidate<'a> {
    key: Key,
    /// Only the first time.
    pickle: Option<&'a Pickle>,
}

/// A step and the definitions that match it. Exactly one is right.
#[derive(Debug, Serialize)]
pub struct Step<'a> {
    keyword: &'a str,
    line: u32,
    /// File and key of each definition.
    definitions: Vec<(&'a str, &'a str)>,
}

/// Everything a slot needs to run a scenario.
#[derive(Debug, Serialize)]
pub struct Scenario<'a> {
    id: String,
    path: &'a str,
    titles: &'a [String],
    document: &'a str,
    pickle: &'a Pickle,
    steps: Vec<Step<'a>>,
    always: &'a [String],
    retries: u32,
}

impl Suite {
    /// Reads all features. `filters` are parts of paths, and may name lines as in `a.feature:12`.
    pub fn load(root: &Path, config: &Config, files: &[PathBuf], imports: &[PathBuf], filters: &[String]) -> Result<Self> {
        let cucumber = config.cucumber.as_ref().expect("only called for features");
        let parse = |text: &str| Tags::parse(text).map_err(|problem| anyhow!(problem));
        let (tags, retried) = (parse(&cucumber.tags)?, parse(&cucumber.retry_tag_filter)?);
        let regex = |text: &Option<String>| text.as_deref().map(|text| Regex::new(text).map_err(|error| anyhow!("`{text}` is not a regular expression: {error}"))).transpose();
        let (grep, grep_invert) = (regex(&config.grep)?, regex(&config.grep_invert)?);
        let lines: Vec<(&str, Vec<u32>)> = filters.iter().map(|filter| lines(filter)).collect();

        let features: Vec<Result<Feature, String>> = files
            .par_iter()
            .map(|file| {
                let path = file.strip_prefix(root).unwrap_or(file).to_string_lossy().replace('\\', "/");
                let text = std::fs::read_to_string(file).map_err(|error| format!("{path}: {error}"))?;
                let mut feature = Feature::parse(path, &text)?;
                if !cucumber.format.is_empty() {
                    feature.source = text;
                }
                let wanted: Vec<&Vec<u32>> = lines.iter().filter(|(part, _)| file.to_string_lossy().contains(part)).map(|(_, lines)| lines).collect();
                let everywhere = wanted.iter().any(|lines| lines.is_empty()) || wanted.is_empty();
                feature.selected = (0..feature.pickles.len())
                    .filter(|&ordinal| {
                        let pickle = &feature.pickles[ordinal];
                        let text = feature.text(ordinal);
                        tags.matches(&pickle.tags())
                            && (everywhere || wanted.iter().any(|lines| lines.iter().any(|&line| pickle.is_at(line))))
                            && grep.as_ref().is_none_or(|grep| grep.find(&text).is_some())
                            && grep_invert.as_ref().is_none_or(|grep| grep.find(&text).is_none())
                    })
                    .collect();
                Ok(feature)
            })
            .collect();
        let (features, problems): (Vec<_>, Vec<_>) = features.into_iter().partition(Result::is_ok);
        let problems: Vec<String> = problems.into_iter().filter_map(Result::err).collect();
        if !problems.is_empty() {
            bail!("Some features could not be read\n{}", problems.join("\n"));
        }
        Ok(Self {
            features: features.into_iter().filter_map(Result::ok).collect(),
            imports: imports.iter().map(|path| path.to_string_lossy().into_owned()).collect(),
            retried,
            steps: HashMap::new(),
            always: vec![],
            details: None,
        })
    }

    pub fn selected(&self) -> usize {
        self.features.iter().map(|feature| feature.selected.len()).sum()
    }

    /// Features with selected scenarios.
    pub fn files(&self) -> usize {
        self.features.iter().filter(|feature| !feature.selected.is_empty()).count()
    }

    pub fn imports(&self) -> &[String] {
        &self.imports
    }

    /// Files that every slot loads before its first scenario.
    pub fn always(&self) -> &[String] {
        &self.always
    }

    /// Finds the definitions for every step.
    pub fn connect(&mut self, root: &Path, support: Support) -> Result<()> {
        let name = |file: usize| Path::new(&self.imports[file]).strip_prefix(root).unwrap_or(Path::new(&self.imports[file])).display();
        let explain = |definition: &Definition, problem: &str| anyhow!("{}: the step `{}` is not valid: {problem}", name(definition.file), definition.key);
        let matcher = Matcher::new(support.definitions, &Parameters::new(&support.parameters))
            .map_err(|(definition, problem)| explain(&definition, &problem))?;
        let selected = self.features.iter().flat_map(|feature| feature.selected.iter().map(|&ordinal| &feature.pickles[ordinal]));
        let texts: HashSet<&str> = selected.flat_map(|pickle| pickle.steps.iter().map(|step| step.text.as_str())).collect();
        self.steps = texts
            .into_par_iter()
            .map(|text| match matcher.find(text) {
                Ok(found) => Ok((text.to_string(), found.into_iter().cloned().collect())),
                Err((definition, problem)) => Err(explain(definition, &problem)),
            })
            .collect::<Result<_>>()?;
        self.always = support.always.iter().map(|&file| self.imports[file].clone()).collect();
        self.details = support.details;
        Ok(())
    }

    /// Whether the Node side was asked for what formatters need.
    pub fn is_described(&self) -> bool {
        self.details.is_some()
    }

    /// `tests` are positions of features and of scenarios in them.
    pub fn overview(&self, tests: impl Iterator<Item = (usize, usize)>) -> Overview<'_> {
        let features = self.features.iter().filter(|feature| !feature.selected.is_empty());
        let scenarios = tests.map(|(file, ordinal)| {
            let pickle = &self.features[file].pickles[ordinal];
            let positions = |step: &PickleStep| self.steps[&step.text].iter().map(|found| found.position).collect();
            Place { pickle: &pickle.id, definitions: pickle.steps.iter().map(positions).collect() }
        });
        Overview {
            support: &self.details,
            features: features.map(|Feature { path, source, document, pickles, .. }| Contents { path, source, document, pickles }).collect(),
            scenarios: scenarios.collect(),
        }
    }

    /// The selected scenarios of a feature, as tests.
    pub fn cases(&self, file: usize, config: &Config) -> Result<Vec<TestCase>> {
        let compile = |text: &str| Regex::new(text).map_err(|error| anyhow!("`{text}` is not a regular expression: {error}"));
        let limits: Vec<Regex> = config.limits.iter().map(|limit| compile(&limit.grep)).collect::<Result<_>>()?;
        let exclusive = config.exclusive.as_deref().map(compile).transpose()?;
        let feature = &self.features[file];
        Ok(feature.selected.iter().map(|&ordinal| {
            let (pickle, titles, text) = (&feature.pickles[ordinal], &feature.titles[ordinal], feature.text(ordinal));
            let suites = titles[..titles.len() - 1].iter().map(|title| json!({ "title": title, "line": 1, "column": 1 }));
            TestCase {
                ordinal,
                titles: titles.clone(),
                tags: pickle.tags().into_iter().map(String::from).collect(),
                line: pickle.location.line,
                skip: false,
                only: false,
                group: None,
                serial: false,
                limits: (0..limits.len()).filter(|&limit| limits[limit].find(&text).is_some()).collect(),
                exclusive: exclusive.as_ref().is_some_and(|exclusive| exclusive.find(&text).is_some()),
                retries: (!self.retried.matches(&pickle.tags())).then_some(0),
                detail: json!({
                    "id": feature.id(ordinal),
                    "column": pickle.location.column,
                    "suites": suites.collect::<Vec<_>>(),
                    "annotations": [],
                    "timeout": 0,
                    "expectedStatus": "passed",
                }),
            }
        }).collect())
    }

    pub fn candidate(&self, key: Key, known: bool) -> Candidate<'_> {
        Candidate { key, pickle: (!known).then(|| &self.features[key.0].pickles[key.1]) }
    }

    pub fn scenario(&self, file: usize, ordinal: usize, retries: u32) -> Scenario<'_> {
        let feature = &self.features[file];
        let pickle = &feature.pickles[ordinal];
        let steps = pickle.steps.iter().map(|step| Step {
            keyword: &step.keyword,
            line: step.line,
            definitions: self.steps[&step.text].iter().map(|found| (self.imports[found.file].as_str(), found.key.as_str())).collect(),
        });
        Scenario {
            id: feature.id(ordinal),
            path: &feature.path,
            titles: &feature.titles[ordinal],
            document: &feature.document,
            pickle,
            steps: steps.collect(),
            always: &self.always,
            retries,
        }
    }

    /// Steps of selected scenarios that cannot run, each once.
    pub fn problems(&self, root: &Path) -> Vec<TestError> {
        let mut problems: BTreeMap<(usize, u32), String> = BTreeMap::new();
        for (file, feature) in self.features.iter().enumerate() {
            for step in feature.selected.iter().flat_map(|&ordinal| &feature.pickles[ordinal].steps) {
                let found = &self.steps[&step.text];
                let problem = match &found[..] {
                    [_] => continue,
                    [] => "has no definition".to_string(),
                    _ => {
                        let places = found.iter().map(|each| {
                            let path = Path::new(&self.imports[each.file]);
                            format!("\n  `{}` in {}", each.key, path.strip_prefix(root).unwrap_or(path).display())
                        });
                        format!("matches more than one definition:{}", places.collect::<String>())
                    }
                };
                problems.entry((file, step.line)).or_insert_with(|| format!("{}:{}: `{}{}` {problem}", feature.path, step.line, step.keyword, step.text));
            }
        }
        problems.into_values().map(TestError::new).collect()
    }
}

impl Feature {
    fn parse(path: String, text: &str) -> Result<Self, String> {
        let document = gherkin::parse(&path, text)?;
        let pickles = gherkin::pickles(&document);
        let name = document.feature.as_ref().map(|feature| feature.name.clone()).unwrap_or_default();
        let mut uses: HashMap<(&Option<String>, &str), usize> = HashMap::new();
        for pickle in &pickles {
            *uses.entry((&pickle.rule, &pickle.name)).or_default() += 1;
        }
        let titles = pickles.iter().map(|pickle| {
            let repeated = uses[&(&pickle.rule, pickle.name.as_str())] > 1;
            let title = match pickle.example.filter(|_| repeated) {
                Some(example) => format!("{} (example {example})", pickle.name),
                None => pickle.name.clone(),
            };
            [Some(&name), pickle.rule.as_ref()].into_iter().flatten().filter(|title| !title.is_empty()).cloned().chain([title]).collect()
        });
        let titles = titles.collect();
        let document = serde_json::to_string(&document).expect("documents always serialize");
        Ok(Self { path, source: String::new(), document, pickles, titles, selected: vec![] })
    }

    /// What filters look at: the path, the titles and the tags.
    fn text(&self, ordinal: usize) -> String {
        let mut text = format!("{} {}", self.path, self.titles[ordinal].join(" "));
        for tag in self.pickles[ordinal].tags() {
            text.push(' ');
            text.push_str(tag);
        }
        text
    }

    /// The same in every run. FNV-1a, because the standard library's hashes may change.
    fn id(&self, ordinal: usize) -> String {
        let own = self.titles[..ordinal].iter().filter(|titles| **titles == self.titles[ordinal]).count();
        let key = format!("{}\0{}\0{own}", self.path, self.titles[ordinal].join("\0"));
        let hash = key.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3));
        format!("{hash:016x}")
    }
}

impl Pickle {
    fn tags(&self) -> Vec<&str> {
        self.tags.iter().map(|tag| tag.name.as_str()).collect()
    }

    /// Whether a line names this scenario: its title, or the row of its example.
    fn is_at(&self, line: u32) -> bool {
        self.location.line == line || self.title_line == line
    }
}

/// Splits `a.feature:12:30` into the path and the lines.
fn lines(filter: &str) -> (&str, Vec<u32>) {
    let mut path = filter;
    let mut lines = vec![];
    while let Some((rest, line)) = path.rsplit_once(':') {
        let Ok(line) = line.parse() else { break };
        lines.push(line);
        path = rest;
    }
    (path, lines)
}

/// Whether a filter from the command line fits a path.
pub fn is_wanted(path: &Path, filters: &[String]) -> bool {
    filters.is_empty() || filters.iter().any(|filter| path.to_string_lossy().contains(lines(filter).0))
}

/// Feature files and modules with step definitions, in the order of their patterns.
pub fn files(root: &Path, config: &Config, filters: &[String]) -> Result<(Vec<PathBuf>, Vec<PathBuf>)> {
    let cucumber = config.cucumber.as_ref().expect("only called for features");
    let mut features = discover::in_order(root, &cucumber.paths)?;
    if features.is_empty() && !config.pass_with_no_tests {
        bail!("No feature files found for {}", cucumber.paths.join(", "));
    }
    features.retain(|path| is_wanted(path, filters));
    if features.is_empty() && !config.pass_with_no_tests {
        bail!("No feature file fits {}", filters.join(", "));
    }
    let patterns = [cucumber.require.as_slice(), &cucumber.import].concat();
    let imports = discover::in_order(root, &patterns)?;
    if imports.is_empty() {
        bail!("No step definitions found for {}. Set \"import\" or \"require\" in the \"cucumber\" part of the config.", patterns.join(", "));
    }
    Ok((features, imports))
}
