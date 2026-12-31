//! Reads feature files into the documents and scenarios ("pickles") that Cucumber's own parser
//! produces, because hooks receive both.

use std::{
    collections::HashMap,
    sync::{LazyLock, atomic::{AtomicUsize, Ordering}},
};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Location {
    pub line: u32,
    pub column: u32,
}

#[derive(Debug, Serialize)]
pub struct Document {
    pub uri: String,
    pub feature: Option<Feature>,
    pub comments: Vec<Comment>,
}

#[derive(Debug, Serialize)]
pub struct Comment {
    location: Location,
    text: String,
}

#[derive(Debug, Serialize)]
pub struct Feature {
    tags: Vec<Tag>,
    location: Location,
    language: String,
    keyword: String,
    pub name: String,
    description: String,
    children: Vec<Child>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum Child {
    Background(Background),
    Rule(Rule),
    Scenario(Scenario),
}

#[derive(Debug, Clone, Serialize)]
struct Tag {
    location: Location,
    name: String,
    id: String,
}

#[derive(Debug, Serialize)]
struct Background {
    id: String,
    location: Location,
    keyword: String,
    name: String,
    description: String,
    steps: Vec<Step>,
}

#[derive(Debug, Serialize)]
struct Rule {
    id: String,
    location: Location,
    tags: Vec<Tag>,
    keyword: String,
    name: String,
    description: String,
    children: Vec<Child>,
}

#[derive(Debug, Serialize)]
struct Scenario {
    id: String,
    tags: Vec<Tag>,
    location: Location,
    keyword: String,
    name: String,
    description: String,
    steps: Vec<Step>,
    examples: Vec<Examples>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Examples {
    id: String,
    tags: Vec<Tag>,
    location: Location,
    keyword: String,
    name: String,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    table_header: Option<Row>,
    table_body: Vec<Row>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
enum KeywordType {
    Unknown,
    Context,
    Action,
    Outcome,
    Conjunction,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    id: String,
    location: Location,
    keyword: String,
    keyword_type: KeywordType,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_table: Option<DataTable>,
    #[serde(skip_serializing_if = "Option::is_none")]
    doc_string: Option<DocString>,
}

#[derive(Debug, Serialize)]
struct DataTable {
    location: Location,
    rows: Vec<Row>,
}

#[derive(Debug, Serialize)]
struct Row {
    id: String,
    location: Location,
    cells: Vec<Cell>,
}

#[derive(Debug, Serialize)]
struct Cell {
    location: Location,
    value: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocString {
    location: Location,
    content: String,
    delimiter: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    media_type: Option<String>,
}

/// A scenario as it runs: with background steps, and with the values of one example row.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pickle {
    pub id: String,
    pub uri: String,
    pub location: Location,
    pub ast_node_ids: Vec<String>,
    pub tags: Vec<PickleTag>,
    pub name: String,
    pub language: String,
    pub steps: Vec<PickleStep>,
    #[serde(skip)]
    pub rule: Option<String>,
    #[serde(skip)]
    pub title_line: u32,
    /// Which row of an outline this is, counted over all of its tables.
    #[serde(skip)]
    pub example: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickleTag {
    pub name: String,
    ast_node_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickleStep {
    id: String,
    pub text: String,
    #[serde(rename = "type")]
    kind: KeywordType,
    #[serde(skip_serializing_if = "PickleArguments::is_empty")]
    argument: PickleArguments,
    ast_node_ids: Vec<String>,
    #[serde(skip)]
    pub keyword: String,
    #[serde(skip)]
    pub line: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PickleArguments {
    #[serde(skip_serializing_if = "Option::is_none")]
    data_table: Option<PickleTable>,
    #[serde(skip_serializing_if = "Option::is_none")]
    doc_string: Option<PickleDocString>,
}

impl PickleArguments {
    fn is_empty(&self) -> bool {
        self.data_table.is_none() && self.doc_string.is_none()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PickleTable {
    /// Which one it is, counted from 1. Only if there are both.
    #[serde(skip_serializing_if = "Option::is_none")]
    argument_index: Option<u8>,
    rows: Vec<PickleRow>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PickleDocString {
    #[serde(skip_serializing_if = "Option::is_none")]
    argument_index: Option<u8>,
    content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    media_type: Option<String>,
}

#[derive(Debug, Serialize)]
struct PickleRow {
    cells: Vec<PickleCell>,
}

#[derive(Debug, Serialize)]
struct PickleCell {
    value: String,
}

/// The keywords of one language.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Dialect {
    feature: Vec<String>,
    background: Vec<String>,
    rule: Vec<String>,
    scenario: Vec<String>,
    scenario_outline: Vec<String>,
    examples: Vec<String>,
    given: Vec<String>,
    when: Vec<String>,
    then: Vec<String>,
    and: Vec<String>,
    but: Vec<String>,
}

/// From https://github.com/cucumber/gherkin
static LANGUAGES: LazyLock<HashMap<String, Dialect>> =
    LazyLock::new(|| serde_json::from_str(include_str!("languages.json")).expect("checked by a test"));

impl Dialect {
    fn step<'k>(&'k self, line: &str) -> Option<(&'k str, KeywordType)> {
        let groups = [
            (&self.given, KeywordType::Context),
            (&self.when, KeywordType::Action),
            (&self.then, KeywordType::Outcome),
            (&self.and, KeywordType::Conjunction),
            (&self.but, KeywordType::Conjunction),
        ];
        let found = groups.iter().flat_map(|(words, kind)| words.iter().map(|word| (word.as_str(), *kind)));
        let fitting: Vec<_> = found.filter(|(word, _)| line.starts_with(word)).collect();
        let longest = fitting.iter().map(|(word, _)| word.len()).max()?;
        let mut same = fitting.into_iter().filter(|(word, _)| word.len() == longest);
        let (word, kind) = same.next()?;
        // `*` and a few words in other languages stand for more than one keyword.
        Some((word, if same.next().is_some() { KeywordType::Unknown } else { kind }))
    }
}

fn title<'k>(words: &'k [String], line: &str) -> Option<(&'k str, String)> {
    words.iter().find_map(|word| {
        let rest = line.strip_prefix(word.as_str())?.strip_prefix(':')?;
        Some((word.as_str(), rest.trim().to_string()))
    })
}

fn is_language(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|char| char.is_ascii_alphabetic() || matches!(char, '-' | '_'))
}

struct Line<'t> {
    number: u32,
    text: &'t str,
    trimmed: &'t str,
    indent: u32,
}

impl Line<'_> {
    fn location(&self) -> Location {
        self.at(self.indent + 1)
    }

    fn at(&self, column: u32) -> Location {
        Location { line: self.number, column }
    }
}

/// What a line can start.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Start {
    Tags,
    Background,
    Rule,
    Scenario,
    Examples,
    Step,
    Table,
    Other,
    End,
}

struct Parser<'t> {
    lines: Vec<Line<'t>>,
    position: usize,
    dialect: &'static Dialect,
    language: String,
    comments: Vec<Comment>,
}

/// Unique in the whole run, because projects use them as keys.
fn id() -> String {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    NEXT.fetch_add(1, Ordering::Relaxed).to_string()
}

pub fn parse(uri: &str, text: &str) -> Result<Document, String> {
    let lines = text.strip_prefix('\u{feff}').unwrap_or(text).lines().zip(1..).map(|(text, number)| {
        let trimmed = text.trim_start();
        Line { number, text, trimmed, indent: text[..text.len() - trimmed.len()].chars().count() as u32 }
    });
    let mut parser = Parser {
        lines: lines.collect(),
        position: 0,
        dialect: &LANGUAGES["en"],
        language: "en".into(),
        comments: vec![],
    };
    let feature = parser.feature().map_err(|(line, message)| format!("{uri}:{line}: {message}"))?;
    Ok(Document { uri: uri.into(), feature, comments: parser.comments })
}

type Parsed<T> = Result<T, (u32, String)>;

impl<'t> Parser<'t> {
    fn line(&self) -> Option<&Line<'t>> {
        self.lines.get(self.position)
    }

    fn start(&self, line: &Line) -> Start {
        let (text, dialect) = (line.trimmed, self.dialect);
        if text.starts_with('@') {
            Start::Tags
        } else if text.starts_with('|') {
            Start::Table
        } else if title(&dialect.scenario, text).or_else(|| title(&dialect.scenario_outline, text)).is_some() {
            Start::Scenario
        } else if title(&dialect.examples, text).is_some() {
            Start::Examples
        } else if title(&dialect.background, text).is_some() {
            Start::Background
        } else if title(&dialect.rule, text).is_some() {
            Start::Rule
        } else if dialect.step(text).is_some() {
            Start::Step
        } else {
            Start::Other
        }
    }

    /// Goes to the next line with content.
    fn next(&mut self) -> Start {
        while let Some(line) = self.lines.get(self.position) {
            if line.trimmed.starts_with('#') {
                self.comments.push(Comment { location: line.at(1), text: line.text.into() });
            } else if !line.trimmed.is_empty() {
                return self.start(line);
            }
            self.position += 1;
        }
        Start::End
    }

    /// Like `next`, but looks past tags to see what they belong to. Does not move.
    fn upcoming(&self) -> Start {
        let mut lines = self.lines[self.position..].iter();
        lines
            .find(|line| !line.trimmed.is_empty() && !line.trimmed.starts_with(['#', '@']))
            .map_or(Start::End, |line| self.start(line))
    }

    fn unexpected<T>(&self, expected: &str) -> Parsed<T> {
        match self.line() {
            Some(line) => Err((line.number, format!("Expected {expected}, but found `{}`", line.trimmed.trim_end()))),
            None => Err((self.lines.len() as u32, format!("Expected {expected}, but the file ends here"))),
        }
    }

    fn feature(&mut self) -> Parsed<Option<Feature>> {
        self.read_language()?;
        if self.next() == Start::End {
            return Ok(None);
        }
        let tags = self.tags()?;
        self.next();
        let dialect = self.dialect;
        let Some((keyword, name)) = self.line().and_then(|line| title(&dialect.feature, line.trimmed)) else {
            return self.unexpected("a feature");
        };
        let location = self.lines[self.position].location();
        self.position += 1;
        let description = self.description(&[Start::Tags, Start::Background, Start::Rule, Start::Scenario]);
        let mut children = self.children()?;
        while self.upcoming() == Start::Rule {
            let tags = self.tags()?;
            let (location, keyword, name) = self.title(&dialect.rule);
            let description = self.description(&[Start::Tags, Start::Background, Start::Rule, Start::Scenario]);
            children.push(Child::Rule(Rule { id: id(), location, tags, keyword, name, description, children: self.children()? }));
        }
        if self.next() != Start::End {
            return self.unexpected("a scenario or a rule");
        }
        let language = self.language.clone();
        Ok(Some(Feature { tags, location, language, keyword: keyword.into(), name, description, children }))
    }

    /// `# language: fr` may stand above everything else.
    fn read_language(&mut self) -> Parsed<()> {
        while let Some(line) = self.lines.get(self.position) {
            let comment = line.trimmed.strip_prefix('#');
            let named = comment.and_then(|text| text.trim_start().strip_prefix("language")?.trim_start().strip_prefix(':'));
            if let Some(name) = named.map(str::trim).filter(|name| is_language(name)) {
                self.dialect = LANGUAGES.get(name).ok_or_else(|| (line.number, format!("Unknown language `{name}`")))?;
                self.language = name.into();
                self.position += 1;
                return Ok(());
            }
            if comment.is_some() {
                self.comments.push(Comment { location: line.at(1), text: line.text.into() });
            } else if !line.trimmed.is_empty() {
                return Ok(());
            }
            self.position += 1;
        }
        Ok(())
    }

    /// Reads the title that the current line is known to be, possibly after comments.
    fn title(&mut self, words: &[String]) -> (Location, String, String) {
        self.next();
        let line = &self.lines[self.position];
        let (keyword, name) = title(words, line.trimmed).unwrap_or_default();
        let result = (line.location(), keyword.to_string(), name);
        self.position += 1;
        result
    }

    fn description(&mut self, end: &[Start]) -> String {
        self.next();
        let mut text = vec![];
        while let Some(line) = self.lines.get(self.position) {
            if line.trimmed.starts_with('#') {
                self.comments.push(Comment { location: line.at(1), text: line.text.into() });
            } else if end.contains(&self.start(line)) {
                break;
            } else {
                text.push(line.text);
            }
            self.position += 1;
        }
        while text.last().is_some_and(|line| line.trim().is_empty()) {
            text.pop();
        }
        text.join("\n")
    }

    fn tags(&mut self) -> Parsed<Vec<Tag>> {
        let mut tags = vec![];
        while self.next() == Start::Tags {
            let line = &self.lines[self.position];
            let end = line.trimmed.char_indices().zip(line.trimmed.chars().skip(1));
            let comment = end.into_iter().find(|((_, char), next)| char.is_whitespace() && *next == '#').map(|((at, _), _)| at);
            let mut column = line.indent + 1;
            for item in line.trimmed[..comment.unwrap_or(line.trimmed.len())].split('@') {
                let name = item.trim_end();
                if name.is_empty() {
                    continue;
                }
                if name.contains(char::is_whitespace) {
                    return Err((line.number, format!("A tag may not contain whitespace: `@{name}`")));
                }
                tags.push(Tag { location: line.at(column), name: format!("@{name}"), id: id() });
                column += item.chars().count() as u32 + 1;
            }
            self.position += 1;
        }
        Ok(tags)
    }

    /// A background and scenarios, up to the next rule.
    fn children(&mut self) -> Parsed<Vec<Child>> {
        let dialect = self.dialect;
        let mut children = vec![];
        if self.next() == Start::Background {
            let (location, keyword, name) = self.title(&dialect.background);
            let description = self.description(&[Start::Tags, Start::Rule, Start::Scenario, Start::Step]);
            let steps = self.steps()?;
            children.push(Child::Background(Background { id: id(), location, keyword, name, description, steps }));
        }
        while self.upcoming() == Start::Scenario {
            children.push(Child::Scenario(self.scenario()?));
        }
        Ok(children)
    }

    fn scenario(&mut self) -> Parsed<Scenario> {
        let dialect = self.dialect;
        let tags = self.tags()?;
        self.next();
        let plain = title(&dialect.scenario, self.lines[self.position].trimmed).is_some();
        let (location, keyword, name) = self.title(if plain { &dialect.scenario } else { &dialect.scenario_outline });
        let after = [Start::Tags, Start::Rule, Start::Scenario, Start::Examples];
        let description = self.description(&[&after[..], &[Start::Step]].concat());
        let steps = self.steps()?;
        let mut examples = vec![];
        while self.upcoming() == Start::Examples {
            let tags = self.tags()?;
            let (location, keyword, name) = self.title(&dialect.examples);
            let description = self.description(&[&after[..], &[Start::Table]].concat());
            let mut rows = self.rows()?.into_iter();
            let table_header = rows.next();
            examples.push(Examples {
                id: id(), tags, location, keyword, name, description, table_header, table_body: rows.collect(),
            });
        }
        let next = self.next();
        if next == Start::End || matches!(self.upcoming(), Start::Rule | Start::Scenario) {
            return Ok(Scenario { id: id(), tags, location, keyword, name, description, steps, examples });
        }
        if next == Start::Tags {
            self.tags()?;
            return self.unexpected("a scenario, a rule or examples below these tags");
        }
        self.unexpected(if examples.is_empty() { "a step" } else { "a table row or a scenario" })
    }

    fn steps(&mut self) -> Parsed<Vec<Step>> {
        let mut steps = vec![];
        while self.next() == Start::Step {
            let line = &self.lines[self.position];
            let Some((keyword, keyword_type)) = self.dialect.step(line.trimmed) else { break };
            let (location, text) = (line.location(), line.trimmed[keyword.len()..].trim().to_string());
            self.position += 1;
            // One of each, in either order.
            let mut rows = self.rows()?;
            let doc_string = self.doc_string()?;
            if rows.is_empty() && doc_string.is_some() {
                rows = self.rows()?;
            }
            let data_table = rows.first().map(|row| row.location).map(|location| DataTable { location, rows });
            steps.push(Step { id: id(), location, keyword: keyword.into(), keyword_type, text, data_table, doc_string });
        }
        Ok(steps)
    }

    fn rows(&mut self) -> Parsed<Vec<Row>> {
        let mut rows: Vec<Row> = vec![];
        while self.next() == Start::Table {
            let line = &self.lines[self.position];
            let cells = cells(line);
            if rows.first().is_some_and(|first| first.cells.len() != cells.len()) {
                return Err((line.number, "This row has another number of cells than the first one".into()));
            }
            rows.push(Row { id: id(), location: line.location(), cells });
            self.position += 1;
        }
        Ok(rows)
    }

    fn doc_string(&mut self) -> Parsed<Option<DocString>> {
        self.next();
        let Some(line) = self.line() else { return Ok(None) };
        let Some(delimiter) = ["\"\"\"", "```"].into_iter().find(|mark| line.trimmed.starts_with(mark)) else { return Ok(None) };
        let (location, indent, first) = (line.location(), line.indent, line.number);
        let media_type = Some(line.trimmed[delimiter.len()..].trim()).filter(|text| !text.is_empty()).map(String::from);
        let escaped: String = delimiter.chars().flat_map(|char| ['\\', char]).collect();
        let mut content = vec![];
        loop {
            self.position += 1;
            let Some(line) = self.line() else { return Err((first, "This text has no end".into())) };
            if line.trimmed.starts_with(delimiter) {
                break;
            }
            // The text is as far to the left as its quotes.
            let text = if indent > line.indent {
                line.trimmed
            } else {
                line.text.char_indices().nth(indent as usize).map_or("", |(at, _)| &line.text[at..])
            };
            content.push(text.replacen(&escaped, delimiter, 1));
        }
        self.position += 1;
        Ok(Some(DocString { location, content: content.join("\n"), delimiter, media_type }))
    }
}

fn cells(line: &Line) -> Vec<Cell> {
    // Not line breaks, which may be written as `\n`.
    let blank = |char: char| matches!(char, ' ' | '\t' | '\u{b}' | '\u{c}' | '\r' | '\u{85}' | '\u{a0}');
    let chars: Vec<char> = line.trimmed.chars().collect();
    let (mut cells, mut cell) = (vec![], String::new());
    let (mut start, mut at) = (1, 1);
    while at < chars.len() {
        match (chars[at], chars.get(at + 1)) {
            ('|', _) => {
                let value = cell.trim_start_matches(blank);
                let column = start + 1 + cell.chars().count() - value.chars().count();
                cells.push(Cell { location: line.at(line.indent + column as u32), value: value.trim_end_matches(blank).into() });
                cell.clear();
                start = at + 1;
            }
            ('\\', Some(next)) => {
                match next {
                    'n' => cell.push('\n'),
                    '|' | '\\' => cell.push(*next),
                    _ => cell.extend(['\\', *next]),
                }
                at += 1;
            }
            (char, _) => cell.push(char),
        }
        at += 1;
    }
    cells
}

/// The scenarios of a document, in the order in which Cucumber lists them.
pub fn pickles(document: &Document) -> Vec<Pickle> {
    let Some(feature) = &document.feature else { return vec![] };
    let mut compiler = Compiler { uri: &document.uri, language: &feature.language, pickles: vec![] };
    let tags: Vec<&Tag> = feature.tags.iter().collect();
    compiler.children(&feature.children, &tags, &[], None);
    compiler.pickles
}

struct Compiler<'d> {
    uri: &'d str,
    language: &'d str,
    pickles: Vec<Pickle>,
}

impl<'d> Compiler<'d> {
    fn children(&mut self, children: &'d [Child], tags: &[&'d Tag], background: &[&'d Step], rule: Option<&str>) {
        let mut background = background.to_vec();
        for child in children {
            match child {
                Child::Background(own) => background.extend(&own.steps),
                Child::Rule(rule) => {
                    let tags: Vec<&Tag> = tags.iter().copied().chain(&rule.tags).collect();
                    self.children(&rule.children, &tags, &background, Some(&rule.name));
                }
                Child::Scenario(scenario) => self.scenario(scenario, tags, &background, rule),
            }
        }
    }

    fn scenario(&mut self, scenario: &'d Scenario, tags: &[&'d Tag], background: &[&'d Step], rule: Option<&str>) {
        // Without steps of its own there is nothing that the background would prepare.
        let background = if scenario.steps.is_empty() { &[] } else { background };
        let tags: Vec<&Tag> = tags.iter().copied().chain(&scenario.tags).collect();
        if scenario.examples.is_empty() {
            self.pickle(scenario, &tags, background, rule, None);
        }
        let mut count = 0;
        for examples in &scenario.examples {
            let Some(header) = &examples.table_header else { continue };
            let tags: Vec<&Tag> = tags.iter().copied().chain(&examples.tags).collect();
            for row in &examples.table_body {
                count += 1;
                self.pickle(scenario, &tags, background, rule, Some((header, row, count)));
            }
        }
    }

    fn pickle(&mut self, scenario: &Scenario, tags: &[&Tag], background: &[&Step], rule: Option<&str>, example: Option<(&Row, &Row, usize)>) {
        let fill = |text: &str| {
            let Some((header, row, _)) = example else { return text.to_string() };
            header.cells.iter().zip(&row.cells).fold(text.to_string(), |text, (name, cell)| {
                text.replace(&format!("<{}>", name.value), &cell.value)
            })
        };
        let row_id = example.map(|(_, row, _)| row.id.clone());
        let mut last = KeywordType::Unknown;
        let own = scenario.steps.iter().map(|step| (step, true));
        let steps = background.iter().map(|step| (*step, false)).chain(own).map(|(step, own)| {
            if step.keyword_type != KeywordType::Conjunction {
                last = step.keyword_type;
            }
            let fill = |text: &str| if own { fill(text) } else { text.to_string() };
            let both = step.data_table.as_ref().zip(step.doc_string.as_ref());
            let table_first = both.map(|(table, text)| table.location.line < text.location.line);
            let data_table = step.data_table.as_ref().map(|table| PickleTable {
                argument_index: table_first.map(|first| if first { 1 } else { 2 }),
                rows: table.rows.iter().map(|row| PickleRow {
                    cells: row.cells.iter().map(|cell| PickleCell { value: fill(&cell.value) }).collect(),
                }).collect(),
            });
            let doc_string = step.doc_string.as_ref().map(|text| PickleDocString {
                argument_index: table_first.map(|first| if first { 2 } else { 1 }),
                content: fill(&text.content),
                media_type: text.media_type.as_deref().map(fill),
            });
            PickleStep {
                id: id(),
                text: fill(&step.text),
                kind: last,
                argument: PickleArguments { data_table, doc_string },
                ast_node_ids: std::iter::once(step.id.clone()).chain(row_id.clone().filter(|_| own)).collect(),
                keyword: step.keyword.clone(),
                line: step.location.line,
            }
        });
        let steps = steps.collect();
        self.pickles.push(Pickle {
            id: id(),
            uri: self.uri.into(),
            location: example.map_or(scenario.location, |(_, row, _)| row.location),
            ast_node_ids: std::iter::once(scenario.id.clone()).chain(row_id).collect(),
            tags: tags.iter().map(|tag| PickleTag { name: tag.name.clone(), ast_node_id: tag.id.clone() }).collect(),
            name: fill(&scenario.name),
            language: self.language.into(),
            steps,
            rule: rule.map(String::from),
            title_line: scenario.location.line,
            example: example.map(|(_, _, count)| count),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pickles_of(text: &str) -> Vec<Pickle> {
        pickles(&parse("a.feature", text).unwrap())
    }

    #[test]
    fn every_language_has_all_keywords() {
        assert!(LANGUAGES.len() > 70);
        for (name, dialect) in LANGUAGES.iter() {
            for words in [&dialect.feature, &dialect.background, &dialect.scenario, &dialect.scenario_outline, &dialect.examples, &dialect.given] {
                assert!(!words.is_empty(), "{name}");
            }
        }
        let found = pickles_of("# language: fr\n@x\nFonctionnalité: f\n  Contexte:\n    Soit a\n  Scénario: s\n    Quand b\n    Et que c\n    * d");
        let steps: Vec<_> = found[0].steps.iter().map(|step| (step.keyword.as_str(), step.text.as_str(), step.kind)).collect();
        assert_eq!(steps, [
            ("Soit ", "a", KeywordType::Context),
            ("Quand ", "b", KeywordType::Action),
            ("Et que ", "c", KeywordType::Action),
            ("* ", "d", KeywordType::Unknown),
        ]);
    }

    #[test]
    fn examples_fill_steps_and_arguments() {
        let found = pickles_of(
            "@f\nFeature: f\n  Rule: r\n    @s\n    Scenario Outline: <a> and <b>\n      Given <a>\n        | <b> | x\\|<a>\\n |\n      When text\n        \"\"\"<a>\n          <b>\n        \"\"\"\n      @e\n      Examples:\n        | a | b |\n        | 1 | $1 |\n        | <b> | 2 |",
        );
        let shown = serde_json::to_value(&found[1]).unwrap();
        assert_eq!(found.iter().map(|pickle| (pickle.name.as_str(), pickle.location.line)).collect::<Vec<_>>(), [("1 and $1", 15), ("2 and 2", 16)]);
        assert_eq!(shown["tags"].as_array().unwrap().iter().map(|tag| tag["name"].as_str().unwrap()).collect::<Vec<_>>(), ["@f", "@s", "@e"]);
        assert_eq!(shown["steps"][0]["argument"]["dataTable"]["rows"][0]["cells"][1]["value"], "x|2\n");
        assert_eq!(shown["steps"][1]["argument"]["docString"], serde_json::json!({ "content": "  2", "mediaType": "2" }));
        assert_eq!(found[1].rule.as_deref(), Some("r"));
    }

    #[test]
    fn explains_mistakes() {
        for (text, problem) in [
            ("Given x", "1: Expected a feature, but found `Given x`"),
            ("Feature: f\n  Scenario: s\n    Given x\n    Gven y", "4: Expected a step, but found `Gven y`"),
            ("Feature: f\n  Scenario: s\n    Given x\n      | a |\n      | b | c |", "5: This row has another number of cells than the first one"),
            ("Feature: f\n  Scenario: s\n    Given x\n    \"\"\"\n    open", "4: This text has no end"),
            ("Feature: f\n  Scenario: s\n    Given x\n      | a |\n    ```\n    ```\n      | b |", "7: Expected a step, but found `| b |`"),
            ("Feature: f\n  Scenario: s\n  @tag", "3: Expected a scenario, a rule or examples below these tags, but the file ends here"),
            ("@a b\nFeature: f", "1: A tag may not contain whitespace: `@a b`"),
            ("# language: xx\nFeature: f", "1: Unknown language `xx`"),
        ] {
            assert_eq!(parse("a.feature", text).unwrap_err(), format!("a.feature:{problem}"));
        }
    }
}
