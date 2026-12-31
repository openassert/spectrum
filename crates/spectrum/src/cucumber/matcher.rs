//! Finds the definitions for the text of a step.
//!
//! Every definition is filed under the rarest word that its steps must contain, so a text is only
//! compared with a few of them, also when there are thousands.

use std::{collections::HashMap, sync::OnceLock};

use oxc::{
    allocator::Allocator,
    regular_expression::{
        LiteralParser, Options,
        ast::{BoundaryAssertionKind, Disjunction, Term},
    },
};
use rayon::prelude::*;
use regress::Regex;
use serde::Deserialize;

use super::expression::{self, Parameters, Source};

/// A step definition as the Node side saw it.
#[derive(Debug, Clone, Deserialize)]
pub struct Definition {
    /// Position in the list of imported files.
    pub file: usize,
    /// How the Node side finds it again.
    pub key: String,
    pub source: String,
    /// Only regular expressions have flags. Anything else is a Cucumber Expression.
    pub flags: Option<String>,
    /// Position in the list of all definitions.
    #[serde(skip)]
    pub position: usize,
}

struct Entry {
    definition: Definition,
    source: String,
    /// Compiled on first use, since most runs need few of them.
    regex: OnceLock<Result<Regex, String>>,
}

pub struct Matcher {
    entries: Vec<Entry>,
    by_word: HashMap<String, Vec<usize>>,
    /// Those without such a word.
    always: Vec<usize>,
    /// Definitions that cannot match anything, with the parameter type that nobody defined.
    pub left_out: Vec<(Definition, String)>,
}

impl Matcher {
    /// Fails with the position and the problem of a definition that is not valid.
    pub fn new(definitions: Vec<Definition>, parameters: &Parameters) -> Result<Self, (Definition, String)> {
        let (prepared, left_out): (Vec<_>, Vec<_>) = definitions
            .into_par_iter()
            .enumerate()
            .map(|(position, definition)| {
                let definition = Definition { position, ..definition };
                let source = match definition.flags {
                    Some(_) => definition.source.clone(),
                    None => match expression::source(&definition.source, parameters).map_err(|problem| (definition.clone(), problem))? {
                        Source::Regex(source) => source,
                        Source::UnknownType(name) => return Ok(Err((definition, name))),
                    },
                };
                let words = required_words(&source, definition.flags.as_deref().unwrap_or_default());
                Ok(Ok((Entry { definition, source, regex: OnceLock::new() }, words)))
            })
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .partition(Result::is_ok);
        let prepared: Vec<(Entry, Vec<String>)> = prepared.into_iter().filter_map(Result::ok).collect();
        let left_out = left_out.into_iter().filter_map(Result::err).collect();
        let mut uses: HashMap<&str, usize> = HashMap::new();
        for word in prepared.iter().flat_map(|(_, words)| words) {
            *uses.entry(word).or_default() += 1;
        }
        let mut by_word: HashMap<String, Vec<usize>> = HashMap::new();
        let mut always = vec![];
        for (position, (_, words)) in prepared.iter().enumerate() {
            match words.iter().min_by_key(|word| uses[word.as_str()]) {
                Some(word) => by_word.entry(word.clone()).or_default().push(position),
                None => always.push(position),
            }
        }
        Ok(Self { entries: prepared.into_iter().map(|(entry, _)| entry).collect(), by_word, always, left_out })
    }

    /// All definitions that match, in the order in which they were made.
    pub fn find(&self, text: &str) -> Result<Vec<&Definition>, (&Definition, String)> {
        let filed = text.split(' ').filter_map(|word| self.by_word.get(word)).flatten();
        let mut candidates: Vec<usize> = self.always.iter().chain(filed).copied().collect();
        candidates.sort_unstable();
        candidates.dedup();
        let mut found = vec![];
        for Entry { definition, source, regex } in candidates.into_iter().map(|position| &self.entries[position]) {
            let flags = definition.flags.as_deref().unwrap_or_default();
            let regex = regex.get_or_init(|| Regex::with_flags(source, flags).map_err(|error| error.to_string()));
            if regex.as_ref().map_err(|problem| (definition, problem.clone()))?.find(text).is_some() {
                found.push(definition);
            }
        }
        Ok(found)
    }
}

/// Stands for text that is not known.
const GAP: char = '\0';

/// Words between spaces that every match contains.
fn required_words(source: &str, flags: &str) -> Vec<String> {
    let allocator = Allocator::default();
    if flags.contains('i') {
        return vec![];
    }
    let Ok(pattern) = LiteralParser::new(&allocator, source, Some(flags), Options::default()).parse() else { return vec![] };
    let mut text = String::from(GAP);
    collect(&pattern.body, &mut text);
    text.push(GAP);
    text.split(' ').filter(|word| !word.is_empty() && !word.contains(GAP)).map(String::from).collect()
}

fn collect(disjunction: &Disjunction, text: &mut String) {
    let [only] = &disjunction.body[..] else { return text.push(GAP) };
    for term in &only.body {
        match term {
            Term::Character(character) => text.push(char::from_u32(character.value).unwrap_or(GAP)),
            Term::CapturingGroup(group) => collect(&group.body, text),
            Term::IgnoreGroup(group) if group.modifiers.is_none() => collect(&group.body, text),
            // The text begins or ends here, which is as good as a space.
            Term::BoundaryAssertion(boundary) if matches!(boundary.kind, BoundaryAssertionKind::Start | BoundaryAssertionKind::End) => {
                text.push(' ');
            }
            _ => text.push(GAP),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matcher(patterns: &[(&str, Option<&str>)]) -> Result<Matcher, String> {
        let definitions = patterns.iter().map(|(source, flags)| Definition {
            file: 0, key: source.to_string(), source: source.to_string(), flags: flags.map(String::from), position: 0,
        });
        let types = [
            ("", &[".*"][..]),
            ("int", &[r"-?\d+", r"\d+"]),
            ("float", &[r"[-+]?(?:\d+(?:\.\d+)?|\.\d+)"]),
            ("word", &[r"[^\s]+"]),
            ("string", &[r#""([^"\\]*(\\.[^"\\]*)*)"|'([^'\\]*(\\.[^'\\]*)*)'"#]),
            ("color", &["red", "dark (?:red|blue)"]),
        ];
        let types = types.map(|(name, sources)| (name.to_string(), sources.iter().map(ToString::to_string).collect()));
        Matcher::new(definitions.collect(), &Parameters::new(&types)).map_err(|(definition, problem)| format!("{}: {problem}", definition.key))
    }

    #[test]
    fn matches_like_cucumber() {
        for (pattern, flags, matching, others) in [
            ("I have {int} cucumber(s)", None, &["I have 1 cucumber", "I have -5 cucumbers"][..], &["I have 1.5 cucumbers", "Now I have 1 cucumber"][..]),
            ("the mice/rats/cat(s) eat", None, &["the mice eat", "the rats eat", "the cats eat"], &["the eat", "the mice/rats eat"]),
            ("I say {string}", None, &["I say \"a \\\" b\"", "I say 'x'", "I say \"\""], &["I say x"]),
            ("it costs {float}{word}", None, &["it costs 1.5€", "it costs .5e"], &["it costs €"]),
            (r"100% \(or \/ and\) \{more}.", None, &["100% (or / and) {more}."], &["100% (or / and) {more}x"]),
            ("a {color} apple/pear {}", None, &["a red apple x y", "a dark blue pear "], &["a blue pear x"]),
            ("^I (?:open|close) the (.*)$", Some(""), &["I open the door", "I close the "], &["I see the door", "so I open the door"]),
            ("see \"([^\"]*)\"", Some(""), &["I see \"it\" now"], &["I see it"]),
            ("^HELLO", Some("i"), &["hello there"], &["oh hello"]),
            (r"^(?<n>\d+) (?=items)(?!items!)", Some(""), &["3 items"], &["3 items!", "٣ items"]),
            ("^one|two$", Some(""), &["one more", "not two"], &["two more"]),
        ] {
            let matcher = matcher(&[(pattern, flags)]).unwrap();
            for (texts, expected) in [(matching, 1), (others, 0)] {
                for text in texts {
                    assert_eq!(matcher.find(text).unwrap().len(), expected, "{pattern} against {text}");
                }
            }
        }
    }

    #[test]
    fn finds_every_definition_in_order() {
        let matcher = matcher(&[("I open the {word}", None), ("I open", Some("")), ("I close the door", None), ("^I open the door$", Some(""))]).unwrap();
        let found: Vec<_> = matcher.find("I open the door").unwrap().iter().map(|definition| definition.key.clone()).collect();
        assert_eq!(found, ["I open the {word}", "I open", "^I open the door$"]);
    }

    #[test]
    fn explains_expressions_that_are_not_valid() {
        for (expression, problem) in [
            ("a {int", "a `}` is missing"),
            ("a {shape} {int", "a `}` is missing"),
            ("a (b", "a `)` is missing"),
            ("a ()", "an optional part is empty"),
            ("a (b {int})", "an optional part contains a parameter"),
            ("a/ b", "an alternative is empty"),
            ("{color}/green", "an alternative is empty"),
            ("(a)/b", "an alternative is entirely optional"),
            (r"a \b", r"`\b` is not an escape, only \ / { } ( ) and spaces can be escaped"),
        ] {
            assert_eq!(matcher(&[(expression, None)]).err(), Some(format!("{expression}: {problem}")));
        }
    }

    #[test]
    fn leaves_out_what_needs_an_unknown_type() {
        let matcher = matcher(&[("a {shape} or {form}", None), ("a {word} or {word}", None)]).unwrap();
        let left_out: Vec<_> = matcher.left_out.iter().map(|(definition, name)| (definition.position, name.as_str())).collect();
        assert_eq!(left_out, [(0, "shape")]);
        assert_eq!(matcher.find("a b or c").unwrap().iter().map(|found| found.position).collect::<Vec<_>>(), [1]);
    }

    #[test]
    fn required_words_are_whole_words() {
        for (source, flags, words) in [
            ("^I open the (.*) door$", "", &["I", "open", "the", "door"][..]),
            ("open the door", "", &["the"]),
            ("^a(?: b)? c (d e) f+ g$", "", &["c", "d", "e", "g"]),
            ("^a|b$", "", &[]),
            ("^a b$", "i", &[]),
        ] {
            assert_eq!(required_words(source, flags), words, "{source}");
        }
    }
}
