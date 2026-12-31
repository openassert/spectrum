//! Tag expressions such as `@smoke and not (@slow or @wip)`.

#[derive(Debug)]
pub enum Tags {
    All,
    Tag(String),
    Not(Box<Tags>),
    And(Box<Tags>, Box<Tags>),
    Or(Box<Tags>, Box<Tags>),
}

struct Parser {
    tokens: std::iter::Peekable<std::vec::IntoIter<Token>>,
}

#[derive(Debug, PartialEq)]
enum Token {
    Open,
    Close,
    Word(String),
}

impl Tags {
    pub fn parse(text: &str) -> Result<Self, String> {
        let fail = |problem: String| format!("Tag expression `{text}` is not valid: {problem}");
        let tokens = tokens(text).map_err(fail)?;
        if tokens.is_empty() {
            return Ok(Self::All);
        }
        let mut parser = Parser { tokens: tokens.into_iter().peekable() };
        let tags = parser.or().map_err(fail)?;
        match parser.tokens.next() {
            None => Ok(tags),
            Some(token) => Err(fail(format!("{} was not expected there", token.shown()))),
        }
    }

    pub fn matches(&self, tags: &[&str]) -> bool {
        match self {
            Self::All => true,
            Self::Tag(tag) => tags.contains(&tag.as_str()),
            Self::Not(inner) => !inner.matches(tags),
            Self::And(left, right) => left.matches(tags) && right.matches(tags),
            Self::Or(left, right) => left.matches(tags) || right.matches(tags),
        }
    }
}

fn tokens(text: &str) -> Result<Vec<Token>, String> {
    let (mut tokens, mut word) = (vec![], String::new());
    let mut chars = text.chars();
    while let Some(char) = chars.next() {
        if char == '\\' {
            match chars.next() {
                Some(next) if matches!(next, '(' | ')' | '\\') || next.is_whitespace() => word.push(next),
                next => return Err(format!("`\\{}` escapes nothing", next.map(String::from).unwrap_or_default())),
            }
            continue;
        }
        let ends = matches!(char, '(' | ')') || char.is_whitespace();
        if !ends {
            word.push(char);
        } else if !word.is_empty() {
            tokens.push(Token::Word(std::mem::take(&mut word)));
        }
        match char {
            '(' => tokens.push(Token::Open),
            ')' => tokens.push(Token::Close),
            _ => {}
        }
    }
    if !word.is_empty() {
        tokens.push(Token::Word(word));
    }
    Ok(tokens)
}

impl Token {
    fn shown(&self) -> String {
        match self {
            Self::Open => "`(`".into(),
            Self::Close => "`)`".into(),
            Self::Word(word) => format!("`{word}`"),
        }
    }
}

impl Parser {
    fn takes(&mut self, word: &str) -> bool {
        self.tokens.next_if(|token| matches!(token, Token::Word(found) if found == word)).is_some()
    }

    fn or(&mut self) -> Result<Tags, String> {
        let mut left = self.and()?;
        while self.takes("or") {
            left = Tags::Or(Box::new(left), Box::new(self.and()?));
        }
        Ok(left)
    }

    fn and(&mut self) -> Result<Tags, String> {
        let mut left = self.not()?;
        while self.takes("and") {
            left = Tags::And(Box::new(left), Box::new(self.not()?));
        }
        Ok(left)
    }

    fn not(&mut self) -> Result<Tags, String> {
        if self.takes("not") {
            return Ok(Tags::Not(Box::new(self.not()?)));
        }
        match self.tokens.next() {
            Some(Token::Open) => {
                let inner = self.or()?;
                match self.tokens.next() {
                    Some(Token::Close) => Ok(inner),
                    _ => Err("a `)` is missing".into()),
                }
            }
            Some(Token::Word(tag)) if tag != "and" && tag != "or" => Ok(Tags::Tag(tag)),
            Some(token) => Err(format!("{} was not expected there", token.shown())),
            None => Err("a tag is missing at the end".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Tags;

    #[test]
    fn selects_by_tag() {
        for (expression, tags, expected) in [
            ("", &["@a"][..], true),
            ("@a", &["@a"], true),
            ("@a", &["@ab"], false),
            ("not @a", &["@b"], true),
            ("@a or @b and @c", &["@a"], true),
            ("(@a or @b) and @c", &["@a"], false),
            ("not not @a and not(@b or @c)", &["@a"], true),
            (r"@a\(1\) and @b\ c", &["@a(1)", "@b c"], true),
        ] {
            assert_eq!(Tags::parse(expression).unwrap().matches(tags), expected, "{expression}");
        }
    }

    #[test]
    fn explains_mistakes() {
        for (expression, problem) in [
            ("@a and", "a tag is missing at the end"),
            ("@a @b", "`@b` was not expected there"),
            ("(@a or @b", "a `)` is missing"),
            ("@a)", "`)` was not expected there"),
            ("or @a", "`or` was not expected there"),
            (r"@a\b", r"`\b` escapes nothing"),
        ] {
            assert_eq!(Tags::parse(expression).unwrap_err(), format!("Tag expression `{expression}` is not valid: {problem}"));
        }
    }
}
