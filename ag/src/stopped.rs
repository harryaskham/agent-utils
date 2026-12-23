//! Why an agent stopped: its last run failed, someone stopped it part-way, or
//! it ended on a question it put only in words. Pure: what pi-daemon keeps of
//! the last turn goes in, one line for the operator comes out. An agent that
//! finished, or that says it will go on once something happens, did not stop
//! short: of 192 real endings read for this, none broke a plain promise.
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// An ending older than this is read only when its run failed.
pub const RECENT_MS: u64 = 72 * 3_600_000;
/// What is kept of an agent's last words, and of a reason.
const MAX_SAID: usize = 280;
/// A question this many sentences from the end is still what it ends on.
const LAST_SENTENCES: usize = 4;
/// How Cacophony opens a flow's turn: its runner ends those sessions itself.
const FLOW_TURN: &str = "Continue typed Flow invocation";
/// The tools that ask with a question card.
const CARDS: [&str; 3] = ["async_choice", "ask_user", "interactive_choice"];
/// How an agent ends a turn with nothing to report: its last reply is this call alone.
const QUIET: &str = "end_quietly";
/// What it needs ([`Stopped::next`]).
const CONTINUE: &str = "continue";
const MODEL: &str = "model";
const REPLY: &str = "reply";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Stopped {
    /// `failed` (its last run did), `cut` (stopped part-way by someone) or
    /// `asked` (it ended on a question, in words only).
    pub kind: String,
    /// Why, for a person: "It couldn't renew its sign-in".
    pub why: String,
    /// The provider's own words, when the run failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Its last words: the question it asked, or the end of what it had said.
    pub said: String,
    pub since_ms: u64,
    /// What it needs: `continue` (a push is likely to be enough), `model`
    /// (another one: its own is not there) or `reply`.
    pub next: String,
    /// Read or left since (pi-daemon's read mark): no longer shown first.
    pub seen: bool,
}

/// How a run ended.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ending {
    how: How,
    error: String,
    words: String,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum How {
    #[default]
    Answered,
    Failed,
    Cut,
}

fn messages(entry: &Value) -> impl Iterator<Item = &Value> {
    let model = &entry["model"];
    model
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(std::slice::from_ref(model))
        .iter()
        .filter(|m| m.is_object())
}

fn text_of(message: &Value) -> String {
    match &message["content"] {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect(),
        _ => String::new(),
    }
}

/// Whether a reply only ends its turn quietly: it finished, with nothing to say.
fn ends_quietly(reply: &Value) -> bool {
    let mut calls = reply["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "toolCall")
        .peekable();
    calls.peek().is_some() && calls.all(|b| b["name"] == QUIET)
}

/// Whether what this turn asks is not for the operator to find here: another
/// agent or a tool began it, or it asked with a question card (Choices).
fn asks_elsewhere(entries: &[Value]) -> bool {
    let from = entries
        .iter()
        .rfind(|e| messages(e).any(|m| m["role"] == "user"))
        .and_then(|e| e["data"]["origin"]["kind"].as_str());
    matches!(from, Some("agent" | "tool"))
        || entries.iter().flat_map(messages).any(|m| {
            m["content"].as_array().into_iter().flatten().any(|b| {
                b["type"] == "toolCall"
                    && b["name"].as_str().is_some_and(|name| {
                        CARDS.contains(&name)
                            || name == "codemode"
                                && b["arguments"]["code"].as_str().is_some_and(|code| {
                                    CARDS.iter().any(|c| code.contains(&format!("tools.{c}(")))
                                })
                    })
            })
        })
}

/// Where a turn that is only a slash command begins: what the agent last did
/// is before it. (`/tts` and the like leave a turn of their own.)
pub fn only_command(history: &Value) -> Option<u64> {
    let entries = history["entries"].as_array()?;
    let commands = history["running"] != true
        && !entries.is_empty()
        && entries
            .iter()
            .all(|e| e["data"]["piDaemonCommand"].is_object());
    commands.then(|| history["before"].as_u64()).flatten()
}

/// How the last turn of `conversation.history` ended. None: a run is going,
/// it never answered, or its runner ends it (a Cacophony flow's worker).
pub fn ending(history: &Value) -> Option<Ending> {
    if history["running"] == true {
        return None;
    }
    let entries = history["entries"].as_array()?;
    let all: Vec<&Value> = entries.iter().flat_map(messages).collect();
    if all
        .iter()
        .rfind(|m| m["role"] == "user")
        .is_some_and(|m| text_of(m).trim_start().starts_with(FLOW_TURN))
    {
        return None;
    }
    let replies = all.iter().rev().filter(|m| m["role"] == "assistant");
    let last = *replies.clone().next()?;
    let how = match last["stopReason"].as_str().unwrap_or_default() {
        "error" => How::Failed,
        "toolUse" if ends_quietly(last) => return Some(Ending::default()),
        // Stopped while a tool ran, it leaves the call as its last reply.
        "aborted" | "toolUse" => How::Cut,
        _ if asks_elsewhere(entries) => return Some(Ending::default()),
        _ => How::Answered,
    };
    Some(Ending {
        how,
        error: last["errorMessage"].as_str().unwrap_or_default().to_owned(),
        words: replies
            .map(|m| text_of(m))
            .find(|t| !t.trim().is_empty())
            .unwrap_or_default(),
    })
}

/// The end of what an agent last said in a turn of `conversation.history`, as
/// it would be read out: no code, no table, whole sentences.
pub fn heard(history: &Value) -> Option<String> {
    let entries = history["entries"].as_array()?;
    let all: Vec<&Value> = entries.iter().flat_map(messages).collect();
    let said = all
        .iter()
        .rev()
        .filter(|m| m["role"] == "assistant")
        .map(|m| last_words(&text_of(m)))
        .find(|t| !t.is_empty())?;
    Some(clip(&crate::terminal_text(&said)))
}

/// What the catalogue row says of the ending by itself, where pi-daemon keeps
/// it (`ended`): nothing else has to be read.
pub fn ended(row: &Value) -> Option<Ending> {
    let ended = row.get("ended")?;
    Some(Ending {
        how: match ended["how"].as_str()? {
            "failed" => How::Failed,
            "aborted" => How::Cut,
            _ => How::Answered,
        },
        error: ended["message"].as_str().unwrap_or_default().to_owned(),
        words: ended["tail"].as_str().unwrap_or_default().to_owned(),
    })
}

/// What the operator is told of a session that is not working; None: nothing
/// is wrong with how it ended. The row's `failed` mark covers the whole
/// session, a side chat or a subagent too: where its own conversation ended
/// with an answer, that stands.
pub fn stopped(row: &Value, ending: Option<&Ending>) -> Option<Stopped> {
    let failed = row["failed"] == true;
    let how = match ending.map(|e| e.how) {
        // A model that never answered leaves no reply to say so.
        None | Some(How::Cut) if failed => How::Failed,
        Some(how) => how,
        None => return None,
    };
    let words = ending.map(|e| e.words.as_str()).unwrap_or_default();
    let error = ending.map(|e| e.error.trim()).unwrap_or_default();
    let (kind, why, next, said) = match how {
        How::Failed => {
            let (why, next) = reason(error);
            ("failed", why.to_owned(), next, last_words(words))
        }
        How::Cut => (
            "cut",
            "It was stopped part-way".to_owned(),
            CONTINUE,
            last_words(words),
        ),
        How::Answered => (
            "asked",
            "It asked you, but only in words".to_owned(),
            REPLY,
            question(words)?,
        ),
    };
    let said = match said.is_empty() {
        // A run that failed at once said nothing: what it said before then.
        true => row["said"].as_str().map(plain).unwrap_or_default(),
        false => said,
    };
    Some(Stopped {
        kind: kind.into(),
        why,
        error: (!error.is_empty()).then(|| clip(&crate::terminal_text(error))),
        said: clip(&crate::terminal_text(&said)),
        since_ms: row["activeAt"].as_u64().unwrap_or(0),
        next: next.into(),
        seen: row["isRead"] == true,
    })
}

/// A provider's error as a person would say it, and what it needs.
fn reason(error: &str) -> (&'static str, &'static str) {
    const KNOWN: [(&[&str], &str, &str); 8] = [
        (
            &["credential store", "lock file", "token refresh"],
            "It couldn't renew its sign-in",
            CONTINUE,
        ),
        (
            &[
                "content_filter",
                "flagged",
                "usage policy",
                "content policy",
                "violative",
            ],
            "The model's safety filter refused what it was asked",
            REPLY,
        ),
        (
            &[
                "model_not_supported",
                "model is not supported",
                "not configured",
                "no model is available",
                "model not found",
            ],
            "Its model isn't available",
            MODEL,
        ),
        (
            &["too large", "too long", "context_length", "maximum context"],
            "What it sent the model was too large",
            REPLY,
        ),
        (
            &["rate limit", "too many requests", "429", "quota"],
            "The model's provider turned it away for now",
            CONTINUE,
        ),
        (
            &["does not belong to this connection"],
            "Its connection to the model was lost",
            CONTINUE,
        ),
        (
            &["invalid_request_body", "invalid request body"],
            "The model refused what it was sent",
            CONTINUE,
        ),
        (
            &[
                "timed out",
                "timeout",
                "econnreset",
                "socket",
                "network",
                "fetch failed",
                "overloaded",
                "502",
                "503",
                "504",
                "529",
            ],
            "The model stopped answering part-way",
            CONTINUE,
        ),
    ];
    let error = error.to_ascii_lowercase();
    KNOWN
        .iter()
        .find(|(words, ..)| words.iter().any(|w| error.contains(w)))
        .map_or(("Its last run failed", CONTINUE), |(_, why, next)| {
            (why, next)
        })
}

/// A reply as plain text: no code, table, list mark, emphasis or link target.
fn plain(text: &str) -> String {
    let mut out: Vec<String> = vec![];
    let mut fenced = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("```") || line.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced || line.starts_with('|') || line.is_empty() {
            continue;
        }
        let line = line.trim_start_matches(['#', '>']).trim_start();
        let line = line
            .strip_prefix("- ")
            .or_else(|| line.strip_prefix("* "))
            .or_else(|| line.strip_prefix("+ "))
            .or_else(|| {
                let digits =
                    line.len() - line.trim_start_matches(|c: char| c.is_ascii_digit()).len();
                (1..=3).contains(&digits).then_some(())?;
                line[digits..]
                    .strip_prefix(". ")
                    .or_else(|| line[digits..].strip_prefix(") "))
            })
            .unwrap_or(line);
        out.push(unmarked(line));
    }
    out.join("\n")
}

/// One line without emphasis and code marks, and a link as its words.
fn unmarked(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(at) = rest.find('[') {
        let link = rest[at + 1..].find("](").and_then(|middle| {
            let target = &rest[at + 1 + middle + 2..];
            Some((
                &rest[at + 1..at + 1 + middle],
                &target[target.find(')')? + 1..],
            ))
        });
        match link {
            Some((words, after)) => {
                out.push_str(&rest[..at]);
                out.push_str(words);
                rest = after;
            }
            None => {
                out.push_str(&rest[..=at]);
                rest = &rest[at + 1..];
            }
        }
    }
    out.push_str(rest);
    out.replace(['*', '`'], "").trim().to_owned()
}

/// Its sentences, in order; a line ends one.
fn sentences(text: &str) -> Vec<String> {
    let mut out = vec![];
    for line in plain(text).lines() {
        let mut sentence = String::new();
        for word in line.split_whitespace() {
            // One that ends before this word: "…done. Next" and not "e.g. the".
            let ended = sentence.trim_end_matches(['"', '”', '’', ')']);
            if ended.ends_with(['.', '!', '?', ':', '…'])
                && word
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_uppercase() || c.is_ascii_digit() || "“\"(".contains(c))
            {
                out.push(std::mem::take(&mut sentence));
            }
            if !sentence.is_empty() {
                sentence.push(' ');
            }
            sentence.push_str(word);
        }
        if !sentence.is_empty() {
            out.push(sentence);
        }
    }
    out
}

/// The question a reply ends on, if it does: the last one of its last few
/// sentences, or a last sentence that leaves the next step to the reader.
fn question(words: &str) -> Option<String> {
    let all = sentences(words);
    let last = &all[all.len().saturating_sub(LAST_SENTENCES)..];
    if let Some(asked) = last
        .iter()
        .rfind(|s| s.trim_end_matches(['"', '”', ')']).ends_with('?'))
    {
        return Some(asked.clone());
    }
    const LEFT: [&str; 14] = [
        "tell me which",
        "tell me what",
        "tell me whether",
        "tell me if you",
        "let me know which",
        "let me know whether",
        "let me know if you",
        "your call",
        "say the word",
        "waiting on your",
        "waiting for your",
        "need your answer",
        "need your decision",
        "up to you",
    ];
    const NOT: [&str; 7] = [
        "nothing",
        "nobody",
        "no one",
        "don't",
        "doesn't",
        "isn't",
        "not waiting",
    ];
    let end = last.last()?;
    let low = end.to_lowercase().replace('’', "'");
    (LEFT.iter().any(|p| low.contains(p)) && !NOT.iter().any(|p| low.contains(p)))
        .then(|| end.clone())
}

/// The end of what it said: its last sentences, as many as fit a line.
fn last_words(words: &str) -> String {
    let all = sentences(words);
    let mut from = all.len();
    let mut length = 0;
    while from > 0 {
        length += all[from - 1].chars().count() + 1;
        if from < all.len() && length > MAX_SAID / 2 {
            break;
        }
        from -= 1;
    }
    all[from..].join(" ")
}

fn clip(text: &str) -> String {
    if text.chars().count() <= MAX_SAID {
        return text.to_owned();
    }
    let cut: String = text.chars().take(MAX_SAID - 1).collect();
    let word = cut.rfind(' ').filter(|at| *at > cut.len() / 2);
    format!("{}…", &cut[..word.unwrap_or(cut.len())])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn turn(replies: &[Value]) -> Value {
        let mut entries =
            vec![json!({"kind": "pi.user", "model": [{"role": "user", "content": "Go on"}]})];
        entries.extend(
            replies
                .iter()
                .map(|r| json!({"kind": "pi.assistant", "model": [r]})),
        );
        json!({"running": false, "entries": entries})
    }
    fn reply(stop: &str, text: &str) -> Value {
        json!({"role": "assistant", "stopReason": stop, "content": [{"type": "text", "text": text}]})
    }
    fn told(row: Value, history: &Value) -> Option<Stopped> {
        stopped(&row, ending(history).as_ref())
    }

    #[test]
    fn a_failed_run_says_why_and_what_it_had_said() {
        let mut failed = reply("error", "");
        failed["errorMessage"] = json!(
            "Credential store modify failed for github-copilot: Lock file is already being held"
        );
        let history = turn(&[
            reply("toolUse", "The tests pass. I'll open the pull request."),
            failed.clone(),
        ]);
        let got = told(json!({"failed": true, "activeAt": 7}), &history).unwrap();
        assert_eq!(
            (
                got.kind.as_str(),
                got.why.as_str(),
                got.next.as_str(),
                got.since_ms
            ),
            ("failed", "It couldn't renew its sign-in", CONTINUE, 7)
        );
        assert_eq!(got.said, "The tests pass. I'll open the pull request.");
        assert!(got.error.unwrap().contains("Lock file"));

        // It failed at once: what it said the turn before, from the catalogue.
        let got = told(
            json!({"failed": true, "said": "**Both** builds are green."}),
            &turn(&[failed]),
        )
        .unwrap();
        assert_eq!(got.said, "Both builds are green.");
        // A model that never answered leaves only its tool calls; the mark says why.
        let cut = turn(&[reply("toolUse", "Checking.")]);
        assert_eq!(told(json!({"failed": true}), &cut).unwrap().kind, "failed");
        // A side chat failed: the agent itself had finished.
        let done = turn(&[reply("stop", "It is merged.")]);
        assert_eq!(told(json!({"failed": true}), &done), None);
        // Known by its mark alone until the turn has been read.
        let got = stopped(&json!({"failed": true, "isRead": true}), None).unwrap();
        assert_eq!((got.why.as_str(), got.seen), ("Its last run failed", true));
    }

    #[test]
    fn some_failures_need_more_than_a_push() {
        for (error, next) in [
            (
                "github-copilot API error (400): {\"code\":\"model_not_supported\"}",
                MODEL,
            ),
            ("Provider is not configured: openrouter", MODEL),
            ("Provider finish_reason: content_filter", REPLY),
            (
                "This request triggered restrictions on violative cyber content",
                REPLY,
            ),
            ("The combined audio input is too large.", REPLY),
            ("input item ID does not belong to this connection", CONTINUE),
            ("fetch failed", CONTINUE),
            ("something new", CONTINUE),
        ] {
            assert_eq!(reason(error).1, next, "{error}");
        }
    }

    #[test]
    fn one_stopped_part_way_is_told_from_one_that_finished_and_from_a_flows_worker() {
        for stop in ["aborted", "toolUse"] {
            let got = told(json!({}), &turn(&[reply(stop, "Checking the build.")])).unwrap();
            assert_eq!((got.kind.as_str(), got.next.as_str()), ("cut", CONTINUE));
        }
        assert_eq!(
            told(json!({}), &turn(&[reply("stop", "It is merged.")])),
            None
        );
        let mut flow = turn(&[reply("toolUse", "Checking the inbox.")]);
        flow["entries"][0]["model"][0]["content"] =
            json!("Continue typed Flow invocation flow-01/scout/1 from directed inbox message m");
        assert_eq!(told(json!({}), &flow), None);
        let mut running = turn(&[reply("toolUse", "Checking.")]);
        running["running"] = json!(true);
        assert_eq!(told(json!({}), &running), None);
        assert_eq!(told(json!({}), &json!({"entries": []})), None);
    }

    #[test]
    fn one_that_ended_its_turn_quietly_did_not_stop_short() {
        let calls = |names: &[&str]| {
            let calls = names.iter().map(|n| json!({"type": "toolCall", "name": n}));
            json!({"role": "assistant", "stopReason": "toolUse", "content": calls.collect::<Vec<_>>()})
        };
        let after = |last: Value| turn(&[reply("toolUse", "Should I look at the inbox?"), last]);
        assert_eq!(told(json!({}), &after(calls(&["end_quietly"]))), None);
        for names in [&["bash"][..], &["bash", "end_quietly"]] {
            let got = told(json!({}), &after(calls(names))).unwrap();
            assert_eq!(got.kind, "cut", "{names:?}");
        }
        // Its run failed all the same: that is told.
        let failed = told(json!({"failed": true}), &after(calls(&["bash"]))).unwrap();
        assert_eq!(failed.kind, "failed");
    }

    /// Endings as agents wrote them on 22 December 2026, shortened.
    #[test]
    fn a_question_in_words_is_found_and_a_conditional_promise_is_not_one() {
        let asks = |text: &str| told(json!({}), &turn(&[reply("stop", text)])).map(|s| s.said);
        for (text, said) in [
            (
                "**This won't work in Pi yet.** `/tts voice=reverb` would still send it to Azure. Do you want me to add named voices to `/tts`?",
                "Do you want me to add named voices to /tts?",
            ),
            (
                "Two questions for you:\n- Should films wait their turn?\n- May an agent rent that Mac mini, at the price we noted?\n\nThe mock-ups use made-up data.",
                "May an agent rent that Mac mini, at the price we noted?",
            ),
            (
                "The six follow-ups are still unfiled; tell me which ones you want as beads.",
                "The six follow-ups are still unfiled; tell me which ones you want as beads.",
            ),
            (
                "**Still your call:** should I remove the 973 leftovers from `state.json`? I'd back the file up first and keep the other six. Leaving them does no harm.",
                "Should I remove",
            ),
        ] {
            let got = asks(text).unwrap_or_default();
            assert!(
                got.to_lowercase().contains(&said.to_lowercase()),
                "{text}: {got}"
            );
        }
        for text in [
            "I'll start the next full run when Android says the tests are fixed. Nothing needs a decision from you.",
            "The build is still going. I'll run the comparison as soon as it's done.",
            "You don't need to do anything now; I'll tell you when the change is ready.",
            "Nothing new on #7308.",
            "Checks passed.\n```sh\nwhat --is this?\n```",
            "",
        ] {
            assert_eq!(asks(text), None, "{text}");
        }
    }

    #[test]
    fn a_question_to_another_agent_or_on_a_card_is_not_told_here() {
        let mut asked = turn(&[reply("stop", "Shall I merge it?")]);
        assert_eq!(told(json!({}), &asked).unwrap().kind, "asked");
        asked["entries"][0]["data"] = json!({"origin": {"kind": "agent"}});
        assert_eq!(told(json!({}), &asked), None);
        for call in [
            json!({"type": "toolCall", "name": "async_choice", "arguments": {}}),
            json!({"type": "toolCall", "name": "codemode", "arguments": {"code": "await tools.ask_user({})"}}),
        ] {
            let card = json!({"role": "assistant", "stopReason": "toolUse", "content": [call]});
            let history = turn(&[card, reply("stop", "Shall I merge it?")]);
            assert_eq!(told(json!({}), &history), None);
        }
    }

    #[test]
    fn what_pi_daemon_keeps_of_an_ending_reads_the_same() {
        let row = json!({"activeAt": 9, "ended": {"how": "answered", "tail": "Shall I go ahead with 1, 3 and 5?"}});
        let got = stopped(&row, ended(&row).as_ref()).unwrap();
        assert_eq!(
            (got.kind.as_str(), got.said.as_str()),
            ("asked", "Shall I go ahead with 1, 3 and 5?")
        );
        let row = json!({"failed": true, "ended": {"how": "failed", "message": "fetch failed", "tail": "Halfway there."}});
        assert_eq!(
            stopped(&row, ended(&row).as_ref()).unwrap().why,
            "The model stopped answering part-way"
        );
        assert_eq!(ended(&json!({})), None);
    }

    #[test]
    fn words_are_plain_and_bounded() {
        assert_eq!(
            plain(
                "## Done\n1. **See** [the `page`](https://e.com/a)\n| a | b |\n> [ ] left [as is"
            ),
            "Done\nSee the page\n[ ] left [as is"
        );
        let long = "word ".repeat(200);
        let got = told(json!({}), &turn(&[reply("aborted", &long)])).unwrap();
        assert!(got.said.chars().count() <= MAX_SAID && got.said.ends_with('…'));
    }
}
