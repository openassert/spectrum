//! Turns Cucumber Expressions such as `I have {int} cucumber(s)` into regular expressions, with
//! the same rules as Cucumber's own library.

use std::{collections::HashMap, iter::Peekable, str::Chars};

/// The source of every parameter type, as one group.
pub struct Parameters(HashMap<String, String>);

impl Parameters {
    pub fn new(types: &[(String, Vec<String>)]) -> Self {
        Self(types.iter().map(|(name, sources)| (name.clone(), group(sources))).collect())
    }
}

fn group(sources: &[String]) -> String {
    match sources {
        [only] => format!("({only})"),
        _ => format!("((?:{}))", sources.join(")|(?:")),
    }
}

/// Part of an alternative, and whether it is optional.
type Part = (bool, String);

struct Reader<'e> {
    chars: Peekable<Chars<'e>>,
    parameters: &'e Parameters,
    unknown: Option<String>,
}

pub enum Source {
    /// Of the regular expression for a Cucumber Expression.
    Regex(String),
    /// The expression is fine, but nobody defined this parameter type.
    UnknownType(String),
}

/// Fails if the expression breaks the rules.
pub fn source(expression: &str, parameters: &Parameters) -> Result<Source, String> {
    let mut reader = Reader { chars: expression.chars().peekable(), parameters, unknown: None };
    let mut source = String::from("^");
    while reader.chars.peek().is_some() {
        source.push_str(&reader.word()?);
        // Alternatives reach from one space to the next, or to a parameter.
        while reader.chars.next_if_eq(&' ').is_some() {
            source.push(' ');
        }
    }
    source.push('$');
    Ok(reader.unknown.map_or(Source::Regex(source), Source::UnknownType))
}

impl Reader<'_> {
    /// Everything up to the next space.
    fn word(&mut self) -> Result<String, String> {
        let mut source = String::new();
        let mut alternatives: Vec<Vec<Part>> = vec![vec![]];
        loop {
            let next = self.chars.peek().copied();
            if matches!(next, None | Some(' ' | '{')) {
                source.push_str(&joined(&alternatives)?);
                alternatives = vec![vec![]];
                if next != Some('{') {
                    return Ok(source);
                }
                source.push_str(&self.parameter()?);
                continue;
            }
            let current = alternatives.last_mut().expect("starts with one");
            match self.chars.next().expect("just seen") {
                '/' => alternatives.push(vec![]),
                '(' => current.push((true, self.optional()?)),
                char => {
                    let text = self.text(char)?;
                    current.push((false, text));
                }
            }
        }
    }

    /// One character, which may be escaped.
    fn text(&mut self, char: char) -> Result<String, String> {
        let char = if char == '\\' {
            match self.chars.next() {
                Some(next) if matches!(next, '\\' | '/' | '{' | '}' | '(' | ')' | ' ') => next,
                Some(next) => return Err(format!("`\\{next}` is not an escape, only \\ / {{ }} ( ) and spaces can be escaped")),
                None => return Err("it ends with a `\\` that escapes nothing".into()),
            }
        } else {
            char
        };
        let special = matches!(char, '\\' | '^' | '[' | '(' | '{' | '$' | '.' | '|' | '?' | '*' | '+' | '}' | ')' | ']');
        Ok(if special { format!("\\{char}") } else { char.to_string() })
    }

    fn optional(&mut self) -> Result<String, String> {
        let mut source = String::new();
        loop {
            match self.chars.next() {
                Some(')') if source.is_empty() => return Err("an optional part is empty".into()),
                Some(')') => return Ok(format!("(?:{source})?")),
                Some('(') => return Err("an optional part contains another one".into()),
                Some('{') => return Err("an optional part contains a parameter".into()),
                Some('/') => return Err("an optional part contains a `/`".into()),
                Some(char) => source.push_str(&self.text(char)?),
                None => return Err("a `)` is missing".into()),
            }
        }
    }

    fn parameter(&mut self) -> Result<String, String> {
        self.chars.next();
        let mut name = String::new();
        loop {
            match self.chars.next() {
                Some('}') => break,
                Some('\\') => name.extend(self.chars.next()),
                Some(char @ ('{' | '(' | ')' | '/')) => return Err(format!("a parameter type cannot have a `{char}` in its name")),
                Some(char) => name.push(char),
                None => return Err("a `}` is missing".into()),
            }
        }
        let source = self.parameters.0.get(&name).cloned();
        if source.is_none() {
            self.unknown.get_or_insert(name);
        }
        Ok(source.unwrap_or_default())
    }
}

fn joined(alternatives: &[Vec<Part>]) -> Result<String, String> {
    let join = |parts: &Vec<Part>| parts.iter().map(|(_, source)| source.as_str()).collect::<String>();
    if let [only] = alternatives {
        return Ok(join(only));
    }
    for parts in alternatives {
        if parts.is_empty() {
            return Err("an alternative is empty".into());
        }
        if parts.iter().all(|(optional, _)| *optional) {
            return Err("an alternative is entirely optional".into());
        }
    }
    Ok(format!("(?:{})", alternatives.iter().map(join).collect::<Vec<_>>().join("|")))
}
