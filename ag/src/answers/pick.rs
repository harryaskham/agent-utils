//! Whom something said aloud is for: the agent that has just spoken, the one
//! it opens with the name of, or nobody that can be told. Pure: what was heard
//! and who is known go in, one decision comes out.
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Words begun this long after an agent stopped may still answer it.
pub const WINDOW_MS: u64 = 30_000;
/// Two agents that both spoke within this long of the words: either could be
/// meant.
const CLOSE_MS: u64 = 8_000;
/// Agents a question to the classifier lists: with nothing to take turns, many
/// can speak at once.
pub const MAX_CANDIDATES: usize = 8;
/// Words of a name, at most.
const MAX_NAME_WORDS: usize = 12;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Agent {
    pub host: String,
    pub session: String,
    pub title: String,
}
impl Agent {
    pub fn is(&self, other: &Agent) -> bool {
        self.host == other.host && self.session == other.session
    }
}

/// One agent's speech, as it was played.
#[derive(Clone, Debug, PartialEq)]
pub struct Voice {
    pub agent: Agent,
    pub began: u64,
    /// `None`: still speaking.
    pub ended: Option<u64>,
    /// What the agent wrote (it may have been said in other words).
    pub text: String,
    /// The player was seen playing it; else its times are estimates.
    pub played: bool,
}

/// What was said in one go, of one or more transcript records.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Said {
    pub text: String,
    pub began: u64,
    pub ended: u64,
}

/// An agent the words may answer.
#[derive(Clone, Debug, PartialEq)]
pub struct Candidate {
    pub agent: Agent,
    pub text: String,
    /// From the end of its speech to the start of the words; negative: they
    /// began while it was speaking.
    pub gap_ms: i64,
    pub played: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Decision {
    /// The words open with this agent's name. `moved`: they only say that what
    /// was said before was for it ("No, Harbour"); `rest` counts the words that
    /// follow the name.
    Named {
        agent: Agent,
        moved: bool,
        rest: usize,
    },
    /// Several agents have the name they open with.
    SharedName(usize),
    /// These have just spoken, the latest first.
    Reply(Vec<Candidate>),
    /// No agent was named and none has just spoken.
    Nobody,
}

const NUMBERS: [&str; 13] = [
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve",
];
/// Words that say nothing about which speech they came from.
const COMMON: [&str; 60] = [
    "the", "and", "for", "just", "will", "your", "but", "you", "this", "that", "from", "with",
    "can", "could", "please", "have", "there", "are", "about", "when", "what", "need", "get",
    "make", "they", "would", "like", "also", "was", "were", "has", "had", "not", "its", "it's",
    "then", "than", "now", "one", "all", "any", "how", "who", "why", "out", "our", "his", "her",
    "their", "them", "some", "into", "been", "being", "should", "did", "does", "yes", "let", "so",
];
const CALLS: [&str; 9] = [
    "hey", "hi", "hello", "yo", "ask", "tell", "ping", "message", "agent",
];
const FILLERS: [&str; 10] = [
    "um", "uh", "er", "so", "right", "well", "and", "okay", "ok", "please",
];
/// How words begin that hand earlier ones to someone else, the longest first.
const MOVES: [&[&str]; 9] = [
    &["no", "that", "was", "for"],
    &["no", "that", "s", "for"],
    &["no", "not", "you"],
    &["no", "i", "meant"],
    &["that", "was", "for"],
    &["that", "s", "for"],
    &["not", "you"],
    &["i", "meant"],
    &["no"],
];

/// A name or a word as it is said: lower case, letters and digits only, small
/// numbers as digits (as Dispatch matches names).
fn spoken(text: &str) -> String {
    let mut out = String::new();
    let mut lower = false;
    for c in text.chars() {
        if c.is_alphanumeric() {
            if c.is_uppercase() && lower {
                out.push(' ');
            }
            lower = c.is_lowercase();
            out.extend(c.to_lowercase());
        } else {
            lower = false;
            out.push(' ');
        }
    }
    out.split_whitespace()
        .map(|w| match NUMBERS.iter().position(|n| *n == w) {
            Some(i) => i.to_string(),
            None => w.to_owned(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

struct Word {
    text: String,
    /// A comma, a full stop or a dash follows.
    stop: bool,
}
fn words(text: &str) -> Vec<Word> {
    let mut out: Vec<Word> = vec![];
    for raw in text.split_whitespace() {
        let stop = raw.ends_with([',', '.', '!', '?', ':', ';', '-', '–', '—', '…']);
        let said = spoken(raw);
        if !said.is_empty() {
            out.extend(said.split(' ').map(|w| Word {
                text: w.to_owned(),
                stop: false,
            }));
        }
        if stop && let Some(last) = out.last_mut() {
            last.stop = true;
        }
    }
    out
}
pub fn count_words(text: &str) -> usize {
    words(text).len()
}

/// What an agent can be called: its title, and the part before a ` · `, a dash
/// or a bar ("harbour · nightly" is "harbour").
fn names(title: &str) -> Vec<String> {
    let first = [" · ", " — ", " – ", " - ", " | "]
        .iter()
        .filter_map(|cut| title.split_once(cut).map(|(head, _)| head))
        .min_by_key(|head| head.len());
    let mut out = vec![];
    for name in [Some(title), first].into_iter().flatten() {
        let name = spoken(name).replace(' ', "");
        if name.chars().count() >= 3
            && !name.chars().all(|c| c.is_ascii_digit())
            && name != "untitled"
            && !out.contains(&name)
        {
            out.push(name);
        }
    }
    out
}

enum Called {
    Nobody,
    One(Agent, bool, usize),
    Several(usize),
}

/// The agent the words open with the name of. A name of one word counts only
/// where it is set off ("Harbour, …", "hey Harbour …"): otherwise it is as
/// likely an ordinary word.
fn called(text: &str, known: &[Agent], recent: &HashSet<(&str, &str)>) -> Called {
    let said = words(text);
    let mut at = 0;
    let begins = |mark: &[&str]| {
        said.len() > mark.len() && mark.iter().zip(&said).all(|(m, w)| w.text == *m)
    };
    let mark = MOVES.iter().find(|mark| begins(mark));
    at += mark.map_or(0, |m| m.len());
    let mut direct = mark.is_some_and(|m| m.len() > 1);
    for _ in 0..3 {
        match said.get(at) {
            Some(w) if CALLS.contains(&w.text.as_str()) => direct = true,
            Some(w) if FILLERS.contains(&w.text.as_str()) => {}
            _ => break,
        }
        at += 1;
    }
    let mut by_name: HashMap<String, Vec<&Agent>> = HashMap::new();
    for agent in known {
        for name in names(&agent.title) {
            let of = by_name.entry(name).or_default();
            if !of.iter().any(|a| a.is(agent)) {
                of.push(agent);
            }
        }
    }
    let mut key = String::new();
    let mut found = None;
    for (i, word) in said.iter().enumerate().skip(at).take(MAX_NAME_WORDS) {
        key.push_str(&word.text);
        if let Some(agents) = by_name.get(&key) {
            found = Some((i, agents));
        }
    }
    let Some((end, agents)) = found else {
        return Called::Nobody;
    };
    let set_off = said[end].stop || end + 1 == said.len();
    // "No, Harbour isn't ready" answers a question; "No, Harbour." does not.
    let only_no = mark.is_some_and(|m| m.len() == 1);
    if !(set_off || (!only_no && (direct || end > at))) {
        return Called::Nobody;
    }
    let rest = said.len() - 1 - end;
    let near: Vec<_> = agents
        .iter()
        .filter(|a| recent.contains(&(a.host.as_str(), a.session.as_str())))
        .collect();
    match (agents.len(), near.len()) {
        (1, _) => Called::One(agents[0].clone(), mark.is_some(), rest),
        (_, 1) => Called::One((*near[0]).clone(), mark.is_some(), rest),
        (n, _) => Called::Several(n),
    }
}

/// Whether these words, said while a message waits to go, only take it back.
pub fn refusal(text: &str) -> bool {
    let said = spoken(text);
    let bare = said.strip_prefix("no ").unwrap_or(&said);
    [
        "no",
        "no no",
        "stop",
        "stop it",
        "stop that",
        "cancel",
        "cancel it",
        "cancel that",
        "don t",
        "don t send",
        "don t send it",
        "don t send that",
        "not that",
        "never mind",
        "nevermind",
        "scrap that",
        "forget it",
        "forget that",
    ]
    .contains(&bare)
}

/// Who the words are for. `voices` are what agents have said lately, in any
/// order; `known` is every agent that can be named.
pub fn decide(said: &Said, voices: &[Voice], known: &[Agent]) -> Decision {
    let recent: HashSet<_> = voices
        .iter()
        .map(|v| (v.agent.host.as_str(), v.agent.session.as_str()))
        .collect();
    match called(&said.text, known, &recent) {
        Called::One(agent, moved, rest) => return Decision::Named { agent, moved, rest },
        Called::Several(n) => return Decision::SharedName(n),
        Called::Nobody => {}
    }
    let mut heard: Vec<_> = voices.iter().filter(|v| v.began <= said.began).collect();
    heard.sort_by_key(|v| std::cmp::Reverse(v.began));
    let mut before: Vec<Candidate> = heard
        .into_iter()
        .map(|v| Candidate {
            agent: v.agent.clone(),
            text: v.text.clone(),
            gap_ms: match v.ended {
                Some(ended) => said.began as i64 - ended as i64,
                None => -1,
            },
            played: v.played,
        })
        .filter(|c| c.gap_ms <= WINDOW_MS as i64)
        .collect();
    // Of those still speaking, the one that began last comes first.
    before.sort_by_key(|c| c.gap_ms);
    let mut candidates: Vec<Candidate> = vec![];
    for c in before {
        if !candidates.iter().any(|k| k.agent.is(&c.agent)) {
            candidates.push(c);
        }
    }
    candidates.truncate(MAX_CANDIDATES);
    match candidates.is_empty() {
        true => Decision::Nobody,
        false => Decision::Reply(candidates),
    }
}

/// Without a classifier: the last speaker, unless another spoke so close
/// before that it could be meant as well.
pub fn last_speaker(candidates: &[Candidate]) -> Option<&Candidate> {
    match candidates {
        [only] => Some(only),
        [last, next, ..] if next.gap_ms > CLOSE_MS as i64 => Some(last),
        _ => None,
    }
}

/// Whether a record is an agent's own voice in the microphone: it was heard
/// while the agent spoke, and says mostly what the agent did.
pub fn echo(said: &Said, voices: &[Voice]) -> bool {
    let content = |text: &str| -> HashSet<String> {
        spoken(text)
            .split(' ')
            .filter(|w| w.chars().count() > 2 && !COMMON.contains(w))
            .map(str::to_owned)
            .collect()
    };
    let mine = content(&said.text);
    if mine.len() < 3 {
        return false;
    }
    voices.iter().any(|v| {
        // Estimated times are off by as much as a rewrite takes.
        let slack = if v.played { 1_500 } else { 20_000 };
        v.began <= said.ended + slack
            && v.ended.is_none_or(|ended| ended + slack >= said.began)
            && mine.intersection(&content(&v.text)).count() * 5 >= mine.len() * 3
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn agent(session: &str, title: &str) -> Agent {
        Agent {
            host: "alpha".into(),
            session: session.into(),
            title: title.into(),
        }
    }
    fn voice(session: &str, title: &str, began: u64, ended: Option<u64>, text: &str) -> Voice {
        Voice {
            agent: agent(session, title),
            began,
            ended,
            text: text.into(),
            played: true,
        }
    }
    fn said(text: &str) -> Said {
        Said {
            text: text.into(),
            began: 100_000,
            ended: 102_000,
        }
    }
    fn fleet() -> Vec<Agent> {
        vec![
            agent("h", "Harbour · nightly"),
            agent("o", "harbour-orbs"),
            agent("s", "suplex-site"),
            agent("t", "test"),
            agent("d1", "docs"),
            agent("d2", "docs"),
            agent("n", "ms-dev-3 lane two"),
        ]
    }
    fn named(text: &str) -> Option<(String, bool)> {
        match decide(&said(text), &[], &fleet()) {
            Decision::Named { agent, moved, .. } => Some((agent.session, moved)),
            _ => None,
        }
    }

    #[test]
    fn a_name_counts_where_it_is_how_the_words_begin() {
        let to = |s: &str| Some((s.to_owned(), false));
        assert_eq!(named("Harbour, how's yours going?"), to("h"));
        assert_eq!(named("Hey harbour can you rebase that"), to("h"));
        assert_eq!(named("Okay, tell Harbour to wait"), to("h"));
        // The longest name wins, however it was written down.
        assert_eq!(named("Harbour orbs how is yours going"), to("o"));
        assert_eq!(named("Suplex site. Cut the first minute."), to("s"));
        assert_eq!(named("MS dev three lane 2, carry on"), to("n"));
        // An ordinary word that is also a name, or a name further on.
        assert_eq!(named("Test it on the phone first"), None);
        assert_eq!(named("Test, stop"), to("t"));
        assert_eq!(named("I think Harbour, of all of them, is ready"), None);
        assert_eq!(named("Harbour is nearly finished"), None);
        assert_eq!(named(""), None);
    }

    #[test]
    fn a_no_and_a_name_move_what_was_said_before() {
        let moved = |s: &str| Some((s.to_owned(), true));
        assert_eq!(named("No, Harbour."), moved("h"));
        assert_eq!(named("no harbour orbs"), moved("o"));
        assert_eq!(named("I meant Suplex site"), moved("s"));
        assert_eq!(named("That's for Harbour please"), moved("h"));
        assert_eq!(named("Not you, Harbour, the login goes first"), moved("h"));
        // An answer about it is no move.
        assert_eq!(named("No, Harbour isn't ready"), None);
        assert_eq!(named("No, leave it"), None);
        assert_eq!(named("No"), None);
    }

    #[test]
    fn a_refusal_is_only_that() {
        for no in [
            "No.",
            "No, no!",
            "Stop.",
            "No, don't send that.",
            "Never mind",
        ] {
            assert!(refusal(no), "{no}");
        }
        for other in [
            "",
            "No, Harbour.",
            "Stop the build",
            "No, the second one",
            "Yes",
        ] {
            assert!(!refusal(other), "{other}");
        }
    }

    #[test]
    fn a_shared_name_is_the_one_that_spoke_or_nobody() {
        assert_eq!(
            decide(&said("Docs, ship it"), &[], &fleet()),
            Decision::SharedName(2)
        );
        let spoke = [voice("d2", "docs", 10_000, Some(12_000), "Done.")];
        assert_eq!(
            decide(&said("Docs, ship it"), &spoke, &fleet()),
            Decision::Named {
                agent: agent("d2", "docs"),
                moved: false,
                rest: 2
            }
        );
    }

    #[test]
    fn a_reply_lists_who_has_just_spoken_the_latest_first() {
        let voices = [
            voice("h", "Harbour", 60_000, Some(69_000), "Too long ago."),
            voice("s", "suplex-site", 88_000, Some(94_000), "Nobody moves."),
            voice("o", "harbour-orbs", 94_500, Some(98_500), "All green."),
            voice("o", "harbour-orbs", 80_000, Some(85_000), "Building."),
            voice("t", "test", 101_000, None, "It began after the words did."),
        ];
        let Decision::Reply(list) = decide(&said("Cut the first minute then"), &voices, &fleet())
        else {
            panic!()
        };
        let shown: Vec<_> = list
            .iter()
            .map(|c| (c.agent.session.as_str(), c.gap_ms))
            .collect();
        assert_eq!(shown, [("o", 1_500), ("s", 6_000)]);
        // Both were close: the rule alone cannot say which.
        assert_eq!(last_speaker(&list), None);
        assert_eq!(last_speaker(&list[..1]).unwrap().agent.session, "o");
        let mut apart = list.clone();
        apart[1].gap_ms = 20_000;
        assert_eq!(last_speaker(&apart).unwrap().agent.session, "o");
        assert_eq!(
            decide(&said("Dinner at seven"), &voices[..1], &fleet()),
            Decision::Nobody
        );
        // Still speaking: he talked over it.
        let over = [voice("h", "Harbour", 95_000, None, "And another thing")];
        let Decision::Reply(list) = decide(&said("stop there"), &over, &[]) else {
            panic!()
        };
        assert_eq!(list[0].gap_ms, -1);
    }

    #[test]
    fn an_agents_own_voice_is_not_a_reply() {
        let mut v = voice(
            "s",
            "suplex-site",
            95_000,
            Some(101_500),
            "In the front-page film, nobody does anything until halfway.",
        );
        let heard = said("The front page film nobody does anything until halfway");
        assert!(echo(&heard, std::slice::from_ref(&v)));
        // The same words later are his.
        v.ended = Some(97_000);
        assert!(!echo(&heard, std::slice::from_ref(&v)));
        v.ended = Some(101_500);
        assert!(!echo(
            &said("Cut the first minute of the film then"),
            std::slice::from_ref(&v)
        ));
        assert!(!echo(&said("Stop"), &[v]));
    }
}
