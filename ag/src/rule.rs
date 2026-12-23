//! Which sessions a rule picks: `model:neon idle:>14d name:*(imported)`.
//! Every term has to hold; `-` before one turns it round, a comma gives
//! alternatives, quotes keep spaces. A word without a name is looked for in
//! the title, node, model, directory and project, as the filter always did.
//! What is not known of a session (its model, before its worker was asked)
//! is never guessed: see [`Rule::matches`].
use crate::{Error, Result, sessions::Session};

/// The names a term may have, for `--help` and a mistyped one.
pub const NAMES: [&str; 10] = [
    "model", "idle", "name", "node", "project", "state", "context", "thinking", "thoughts",
    "profile",
];
const STATES: [&str; 5] = ["working", "idle", "stopped", "failed", "asked"];

#[derive(Clone, Debug, PartialEq)]
pub struct Rule {
    terms: Vec<Term>,
    text: String,
}

#[derive(Clone, Debug, PartialEq)]
struct Term {
    not: bool,
    /// Any of these.
    any: Vec<Test>,
}

#[derive(Clone, Debug, PartialEq)]
enum Test {
    Word(String),
    Model(Pattern),
    Name(Pattern),
    Node(Pattern),
    Project(Pattern),
    Profile(Pattern),
    Thinking(String),
    /// Its own choice of visual thoughts; `auto`: it follows the default.
    Thoughts(String),
    State(String),
    /// Milliseconds since it last worked.
    Idle(Bound),
    /// Tokens it holds now.
    Context(Bound),
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Bound {
    Over(u64),
    Under(u64),
}
impl Bound {
    fn holds(self, value: u64) -> bool {
        match self {
            Bound::Over(than) => value > than,
            Bound::Under(than) => value < than,
        }
    }
}

/// Text to find, in any case. With `*` it is the whole value, else (where
/// `part`) any part of it.
#[derive(Clone, Debug, PartialEq)]
struct Pattern {
    text: String,
    part: bool,
}
impl Pattern {
    fn new(text: &str, part: bool) -> Self {
        Self {
            text: text.to_lowercase(),
            part: part && !text.contains('*'),
        }
    }
    fn holds(&self, value: &str) -> bool {
        let value = value.to_lowercase();
        if self.part {
            return value.contains(&self.text);
        }
        let mut pieces = self.text.split('*');
        let first = pieces.next().unwrap_or_default();
        let Some(mut rest) = value.strip_prefix(first) else {
            return false;
        };
        let mut pieces: Vec<&str> = pieces.collect();
        let Some(last) = pieces.pop() else {
            return rest.is_empty();
        };
        for piece in pieces {
            match rest.find(piece) {
                Some(at) => rest = &rest[at + piece.len()..],
                None => return false,
            }
        }
        rest.len() >= last.len() && rest.ends_with(last)
    }
}

/// `14d`, `36h`, `90m`, `2w` in milliseconds.
fn age(text: &str) -> Option<u64> {
    let unit = text.chars().last()?;
    let each = match unit {
        'm' => 60_000.0,
        'h' => 3_600_000.0,
        'd' => 86_400_000.0,
        'w' => 7.0 * 86_400_000.0,
        _ => return None,
    };
    let n: f64 = text[..text.len() - 1].parse().ok()?;
    (n.is_finite() && (0.0..1e6).contains(&n)).then_some((n * each) as u64)
}

/// `200k`, `1.2m`, `50000`.
fn tokens(text: &str) -> Option<u64> {
    let (digits, each) = match text.chars().last()?.to_ascii_lowercase() {
        'k' => (&text[..text.len() - 1], 1e3),
        'm' => (&text[..text.len() - 1], 1e6),
        _ => (text, 1.0),
    };
    let n: f64 = digits.parse().ok()?;
    (n.is_finite() && (0.0..1e9).contains(&n)).then_some((n * each) as u64)
}

/// `>14d`, `<1h`; without a sign, at least that much.
fn bound(text: &str, read: impl Fn(&str) -> Option<u64>) -> Option<Bound> {
    match text.strip_prefix('<') {
        Some(value) => read(value).map(Bound::Under),
        None => read(text.strip_prefix('>').unwrap_or(text)).map(Bound::Over),
    }
}

/// A rule's words: split at spaces outside quotes; `(quoted from the start)`.
fn words(text: &str) -> Result<Vec<(String, bool)>> {
    let mut out = vec![];
    let (mut word, mut quoted, mut whole) = (String::new(), false, false);
    for c in text.chars() {
        match c {
            '"' | '“' | '”' => {
                whole |= word.is_empty() && !quoted;
                quoted = !quoted;
            }
            c if c.is_whitespace() && !quoted => {
                if !word.is_empty() {
                    out.push((std::mem::take(&mut word), whole));
                }
                whole = false;
            }
            c => word.push(c),
        }
    }
    if quoted {
        return Err(Error::Invalid("a quote is not closed".into()));
    }
    if !word.is_empty() {
        out.push((word, whole));
    }
    Ok(out)
}

impl Rule {
    pub fn parse(text: &str) -> Result<Self> {
        let mut terms = vec![];
        for (word, whole) in words(text)? {
            // Quoted from its start, it is text whatever is in it.
            let (not, rest) = match word.strip_prefix('-') {
                Some(rest) if !whole && !rest.is_empty() => (true, rest),
                _ => (false, word.as_str()),
            };
            let named = rest.split_once(':').filter(|(name, _)| {
                !whole && !name.is_empty() && name.chars().all(|c| c.is_ascii_alphabetic())
            });
            let any = match named {
                None => vec![Test::Word(rest.to_lowercase())],
                Some((name, value)) => {
                    let name = name.to_ascii_lowercase();
                    let values: Vec<&str> = value.split(',').filter(|v| !v.is_empty()).collect();
                    if values.is_empty() {
                        return Err(Error::Invalid(format!("{name}: what?")));
                    }
                    values
                        .into_iter()
                        .map(|value| Self::test(&name, value))
                        .collect::<Result<_>>()?
                }
            };
            terms.push(Term { not, any });
        }
        Ok(Self {
            terms,
            text: text.trim().to_owned(),
        })
    }

    fn test(name: &str, value: &str) -> Result<Test> {
        let wrong = |said: &str| Error::Invalid(format!("{name}:{value} is not {said}"));
        Ok(match name {
            "model" => Test::Model(Pattern::new(value, true)),
            "name" | "title" => Test::Name(Pattern::new(value, true)),
            // Named whole: ms-dev-1 is not ms-dev-10, nor ag agent-utils.
            "node" | "host" => Test::Node(Pattern::new(value, false)),
            "project" => Test::Project(Pattern::new(value, false)),
            "profile" => Test::Profile(Pattern::new(value, false)),
            "thinking" => Test::Thinking(value.to_lowercase()),
            "thoughts" => match value.to_lowercase() {
                choice if ["on", "off", "auto"].contains(&choice.as_str()) => {
                    Test::Thoughts(choice)
                }
                _ => return Err(wrong("on, off or auto")),
            },
            "state" => match value.to_lowercase() {
                state if STATES.contains(&state.as_str()) => Test::State(state),
                _ => return Err(wrong(&format!("one of {}", STATES.join(", ")))),
            },
            "idle" => Test::Idle(bound(value, age).ok_or_else(|| wrong("an age such as >14d"))?),
            "context" => {
                Test::Context(bound(value, tokens).ok_or_else(|| wrong("a size such as >200k"))?)
            }
            _ => {
                return Err(Error::Invalid(format!(
                    "no rule is named {name:?}: {}",
                    NAMES.join(", ")
                )));
            }
        })
    }

    pub fn is_empty(&self) -> bool {
        self.terms.is_empty()
    }
    pub fn text(&self) -> &str {
        &self.text
    }

    /// Whether it asks how sessions stopped, which is read separately.
    pub fn asks_endings(&self) -> bool {
        self.tests()
            .any(|test| matches!(test, Test::State(s) if s != "working" && s != "idle"))
    }
    /// Whether it asks what sessions hold: measured one by one.
    pub fn asks_context(&self) -> bool {
        self.tests().any(|test| matches!(test, Test::Context(_)))
    }
    fn tests(&self) -> impl Iterator<Item = &Test> {
        self.terms.iter().flat_map(|term| &term.any)
    }

    /// Whether it picks a session. None: that hangs on something not read of
    /// it yet, so it is neither picked nor passed over.
    pub fn matches(&self, session: &Session, now_ms: u64) -> Option<bool> {
        let mut known = true;
        for term in &self.terms {
            let mut found = Some(false);
            for test in &term.any {
                match test.holds(session, now_ms) {
                    Some(true) => {
                        found = Some(true);
                        break;
                    }
                    None => found = None,
                    Some(false) => {}
                }
            }
            match found {
                Some(found) if found == term.not => return Some(false),
                Some(_) => {}
                None => known = false,
            }
        }
        known.then_some(true)
    }
}

impl Test {
    fn holds(&self, s: &Session, now_ms: u64) -> Option<bool> {
        let model = || match (&s.model, s.settings_pending) {
            (Some(model), _) => Some(model.as_str()),
            (None, true) => None,
            (None, false) => Some(""),
        };
        Some(match self {
            Test::Word(word) => {
                let has = |text: &str| text.to_lowercase().contains(word);
                let agent = s.cacophony.as_ref();
                if [&s.title, &s.host, &s.id, &s.cwd, &s.project]
                    .into_iter()
                    .any(|t| has(t))
                    || agent.is_some_and(|c| has(&c.project) || has(&c.agent))
                {
                    return Some(true);
                }
                has(model()?)
            }
            Test::Model(pattern) => {
                let model = model()?;
                let id = model.split_once('/').map_or(model, |(_, id)| id);
                pattern.holds(model) || pattern.holds(id)
            }
            Test::Name(pattern) => pattern.holds(&s.title),
            Test::Node(pattern) => pattern.holds(&s.host),
            Test::Profile(pattern) => pattern.holds(&s.profile),
            Test::Project(pattern) => {
                let last = |path: &str| path.rsplit('/').next().unwrap_or_default().to_owned();
                [
                    s.project.clone(),
                    last(&s.project),
                    last(&s.cwd),
                    s.cacophony
                        .as_ref()
                        .map(|c| c.project.clone())
                        .unwrap_or_default(),
                ]
                .iter()
                .any(|name| !name.is_empty() && pattern.holds(name))
            }
            Test::Thinking(level) => match (&s.thinking, s.settings_pending) {
                (Some(has), _) => has == level,
                (None, true) => return None,
                (None, false) => false,
            },
            Test::Thoughts(_) if s.settings_pending => return None,
            Test::Thoughts(choice) => s.thoughts.choice == *choice,
            Test::State(state) => {
                let stopped = s.stopped.as_ref();
                match state.as_str() {
                    "working" => s.working,
                    "idle" => !s.working,
                    "stopped" => stopped.is_some_and(|stop| stop.kind != "asked"),
                    kind => stopped.is_some_and(|stop| stop.kind == kind),
                }
            }
            // One at work is not idle, however long ago it began.
            Test::Idle(bound) => !s.working && bound.holds(now_ms.saturating_sub(s.active_at_ms)),
            Test::Context(bound) => match (s.context.tokens, s.context_pending) {
                (Some(tokens), _) => bound.holds(tokens),
                (None, true) => return None,
                (None, false) => false,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::{Cacophony, Context};

    const DAY: u64 = 86_400_000;
    const NOW: u64 = 100 * DAY;
    fn session(title: &str, model: &str, idle_days: u64) -> Session {
        Session {
            title: title.into(),
            host: "ms-dev-1".into(),
            id: "chord-1a2b".into(),
            cwd: "/work/tools".into(),
            project: "harryaskham/agent-utils".into(),
            profile: "personal".into(),
            model: Some(model.into()),
            thinking: Some("high".into()),
            active_at_ms: NOW - idle_days * DAY,
            context: Context {
                tokens: Some(180_000),
                ..Context::default()
            },
            ..Session::default()
        }
    }
    fn picks(rule: &str, session: &Session) -> bool {
        Rule::parse(rule).unwrap().matches(session, NOW) == Some(true)
    }

    #[test]
    fn every_term_has_to_hold() {
        let s = session("planner (imported)", "github-copilot/gpt-6-neon", 20);
        for (rule, yes) in [
            ("model:neon", true),
            ("model:neon idle:>14d name:*(imported)", true),
            ("model:neon idle:>30d", false),
            ("model:astra", false),
            ("model:astra,neon", true),
            ("model:gpt-6-neon", true),
            ("model:gpt-6*", true),
            ("model:github-copilot/*", true),
            ("model:neo*", false),
            ("-model:neon", false),
            ("-model:astra -name:*(imported)", false),
            ("name:planner", true),
            ("name:planner*", true),
            ("name:*planner", false),
            ("name:p*(imp*)", true),
            ("NAME:Planner", true),
            ("node:ms-dev-1", true),
            ("node:ms-dev", false),
            ("node:ms-dev-*,helsinki", true),
            ("project:tools", true),
            ("project:tool*", true),
            ("project:fin", false),
            ("project:too", false),
            ("project:agent-utils", true),
            ("project:harryaskham/*", true),
            ("context:>150k", true),
            ("context:<150k", false),
            ("context:180000", false),
            ("thinking:high", true),
            ("profile:personal", true),
            ("state:idle", true),
            ("state:working", false),
            ("idle:<21d", true),
            ("idle:480h", false),
            ("idle:2w", true),
            ("planner neon", true),
            ("planner -neon", false),
            ("\"planner (imp\"", true),
            ("name:\"planner (imported)\"", true),
            ("chord-1a", true),
            ("", true),
        ] {
            assert_eq!(picks(rule, &s), yes, "{rule}");
        }
        let mut busy = s.clone();
        busy.working = true;
        assert!(!picks("idle:>1d", &busy) && picks("state:working", &busy));
        busy.cacophony = Some(Cacophony {
            kind: "visiting".into(),
            agent: "visiting-9f".into(),
            project: "paratenic".into(),
        });
        assert!(picks("project:paratenic visiting-9f", &busy));
    }

    /// A model not read yet neither matches nor fails to: `-model:` must not
    /// take it for one that runs on something else.
    #[test]
    fn what_was_not_read_is_unknown() {
        let mut s = session("planner", "", 20);
        s.model = None;
        s.settings_pending = true;
        let says = |rule: &str, s: &Session| Rule::parse(rule).unwrap().matches(s, NOW);
        assert_eq!(says("model:neon", &s), None);
        assert_eq!(says("-model:neon", &s), None);
        assert_eq!(says("neon", &s), None);
        assert_eq!(says("planner", &s), Some(true));
        // Decided by what is known: no worker has to be asked for its model.
        assert_eq!(says("model:neon idle:>30d", &s), Some(false));
        assert_eq!(says("model:neon name:other", &s), Some(false));
        s.settings_pending = false;
        assert_eq!(says("model:neon", &s), Some(false));
        s.context = Context::default();
        s.context_pending = true;
        assert_eq!(says("context:>1k", &s), None);
    }

    #[test]
    fn a_mistyped_rule_is_refused_not_taken_for_text() {
        for rule in [
            "modle:neon",
            "-modle:neon",
            "idle:14",
            "idle:soon",
            "state:lazy",
            "context:lots",
            "model:",
            "name:\"open",
        ] {
            assert!(Rule::parse(rule).is_err(), "{rule}");
        }
        // Quoted, it is text.
        assert!(Rule::parse("\"modle:neon\"").is_ok());
        assert!(Rule::parse("  ").unwrap().is_empty());
    }
}
