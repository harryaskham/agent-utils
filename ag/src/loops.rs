//! Loops, schedules and goals running inside pi-daemon sessions: agent-utils'
//! `loop.mjs` keeps each session's `/loop`, `/after`, `/cron` and `/goal` in the
//! session's `agent-utils.loops` Durable document. `ag` reads them over each
//! node's pi-daemon `/chord` (`sessions.list`, then `session.document`), for a
//! rough, periodic overview of what automation runs where.
//!
//! [`send`] stops one, or resumes a paused goal, with the session's own
//! command (`/loop stop N`, `/after cancel N`, `/cron stop N`, `/goal stop N`,
//! `/goal resume N`).
//!
//! A monthly schedule or a paused goal can outlive any activity window.
use crate::{
    Error, Result,
    chord::{Chord, Details, Pace},
    config::Host,
    paratenic::{self, Endpoint, NodeEndpoints},
    switchboard::{Receipt, agent_key},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

/// Characters of a prompt or goal kept.
const MAX_PROMPT: usize = 240;
/// One node's whole read, at most.
const NODE_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct LoopsInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
}

/// One live loop, schedule or goal.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct LoopItem {
    /// The session's number for it (`/loop stop N`).
    pub number: u64,
    /// `loop` (every interval), `after` (once), `cron` or `goal`.
    pub kind: String,
    /// The prompt it sends (a goal: its text), shortened.
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interval_secs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    /// When it next fires (milliseconds since the epoch); none for a goal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    /// A goal's nudges so far, and its limit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nudges: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_nudges: Option<u64>,
    /// A goal that is not being nudged, and why: `its nudge limit` (until it
    /// is resumed), `interrupted`, `a run failed`, `its task ended`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<String>,
    /// Delivered as a steer while the agent is busy (else a follow-up).
    pub steer: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct SessionLoops {
    pub session_id: String,
    pub title: String,
    pub cwd: String,
    pub profile: String,
    /// The agent is working now.
    pub working: bool,
    pub archived: bool,
    pub active_at_ms: u64,
    pub loops: Vec<LoopItem>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct NodeLoops {
    /// The node (its pi-daemon).
    pub host: String,
    /// `ok`, `offline` (not reachable: quiet), `error`, or `none` (no pi-daemon configured).
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Only sessions with live loops, most recently active first.
    pub sessions: Vec<SessionLoops>,
    /// Sessions whose loops were read, and documents that could not be.
    pub read: usize,
    pub unreadable: usize,
    #[serde(default)]
    pub unchecked: usize,
    /// Legacy count; no age or row cutoff.
    pub skipped: usize,
    pub observed_at: String,
    /// Every session the catalogue listed, as (id, title): the read's
    /// by-product, by which `ag dash` names speech. Not part of the output.
    #[serde(skip)]
    pub titles: Vec<(String, String)>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct FleetLoops {
    pub nodes: Vec<NodeLoops>,
    /// Live loops and schedules (`loop`, `after`, `cron`), and goals.
    pub loops: usize,
    pub goals: usize,
    /// Zero means the whole catalogue.
    pub window_ms: u64,
    pub observed_at: String,
}

fn shorten(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= MAX_PROMPT {
        return flat;
    }
    let mut out: String = flat.chars().take(MAX_PROMPT - 1).collect();
    out.push('…');
    out
}

fn number(value: &Value) -> Option<u64> {
    match value {
        Value::Number(n) => n
            .as_u64()
            .or_else(|| n.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64)),
        _ => None,
    }
}

/// The next tick of an interval loop after `now`: `startedAt + k × interval`
/// (as agent-utils' `nextFireAt`: missed ticks are skipped).
pub fn next_fire_at(started_at: u64, interval_ms: u64, now: u64) -> u64 {
    if interval_ms == 0 || started_at + interval_ms > now {
        return started_at + interval_ms;
    }
    started_at + ((now - started_at) / interval_ms + 1) * interval_ms
}

/// A loops document's live entries, by number.
pub fn loops_from_document(doc: &Value, now: u64) -> Vec<LoopItem> {
    let Some(entries) = doc.get("loops").and_then(Value::as_object) else {
        return vec![];
    };
    let mut items: Vec<LoopItem> = entries
        .iter()
        .filter_map(|(key, entry)| {
            let index = key.parse::<u64>().ok()?;
            if entry.get("stopped").and_then(Value::as_bool) == Some(true) {
                return None;
            }
            let kind = entry
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("loop")
                .to_owned();
            let text = |name: &str| entry.get(name).and_then(Value::as_str).map(str::to_owned);
            let started_at_ms = entry.get("startedAt").and_then(number);
            let interval_secs = entry
                .get("intervalSecs")
                .and_then(number)
                .filter(|s| *s > 0);
            let next_at_ms = match kind.as_str() {
                "after" | "cron" => entry.get("nextAt").and_then(number),
                "goal" => None,
                _ => match (started_at_ms, interval_secs) {
                    (Some(start), Some(secs)) => Some(next_fire_at(start, secs * 1000, now)),
                    _ => None,
                },
            };
            let cron = entry.get("cron");
            Some(LoopItem {
                number: index,
                prompt: shorten(&text("prompt").unwrap_or_default()),
                interval_secs: (kind == "loop").then_some(interval_secs).flatten(),
                cron: cron
                    .and_then(|c| c.get("expression"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                time_zone: cron
                    .and_then(|c| c.get("timeZone"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                next_at_ms,
                started_at_ms,
                nudges: (kind == "goal").then(|| entry.get("nudges").and_then(number).unwrap_or(0)),
                max_nudges: (kind == "goal")
                    .then(|| entry.get("maxNudges").and_then(number))
                    .flatten(),
                paused: (kind == "goal")
                    .then(|| text("paused"))
                    .flatten()
                    .map(|why| crate::terminal_text(&why).chars().take(80).collect()),
                steer: text("deliverAs").as_deref() == Some("steer"),
                kind,
            })
        })
        .collect();
    items.sort_by_key(|item| item.number);
    items
}

/// What one node's catalogue and documents gave.
struct NodeRead {
    sessions: Vec<SessionLoops>,
    read: usize,
    unreadable: usize,
    unchecked: usize,
    titles: Vec<(String, String)>,
}

type Cache = Details<Vec<LoopItem>>;
pub(crate) type Caches = std::collections::HashMap<String, Cache>;

async fn read_node(
    endpoint: &Endpoint,
    now: u64,
    cache: &mut Cache,
    pace: Option<Pace>,
) -> Result<NodeRead> {
    let mut chord = Chord::connect(endpoint).await?;
    let result = async {
        let mut rows = chord.sessions(false).await?;
        // What each session is called now (`/name` renames the title).
        let titles = rows
            .iter()
            .filter_map(|row| {
                let id = row.get("id").and_then(Value::as_str)?;
                let title = row.get("title").and_then(Value::as_str)?.trim();
                (!id.is_empty() && !title.is_empty()).then(|| (id.to_owned(), title.to_owned()))
            })
            .collect();
        // The catalogue is also the source of historical TTS titles.
        // Preserve those names without opening archived sessions.
        rows.retain(|r| r["isArchived"] != true || r["liveWork"] == true);
        // A live loop, schedule or goal keeps its session's store open itself:
        // reading it at each round opens nothing, and misses nothing its own
        // timer or a command does to it.
        let selected = cache.plan(
            &rows,
            if pace.is_some() { 96 } else { usize::MAX },
            pace.unwrap_or(Pace::ASKED),
            |_, items| items.is_some_and(|v| v.iter().any(|item| item.paused.is_none())),
        );
        let requests = selected
            .iter()
            .map(|row| {
                (
                    "session.document",
                    json!({
                        "sessionId": row["id"],
                        "kind": "agent-utils.loops",
                        "version": 1,
                        "scope": "session",
                    }),
                )
            })
            .collect();
        let docs = chord.batch(requests).await?;
        for (row, reply) in selected.into_iter().zip(docs) {
            cache.record(
                row,
                reply.ok().map(|d| loops_from_document(&d["value"], now)),
            );
        }
        let (mut read, mut unreadable, mut unchecked) = (0, 0, 0);
        let mut sessions = vec![];
        for row in &rows {
            let id = row["id"].as_str().unwrap();
            let Some(mut loops) = cache.get(id).cloned() else {
                if cache.attempted(id) {
                    unreadable += 1;
                } else {
                    unchecked += 1;
                }
                continue;
            };
            read += 1;
            for item in &mut loops {
                if let (Some(start), Some(secs)) = (item.started_at_ms, item.interval_secs) {
                    item.next_at_ms = Some(next_fire_at(start, secs * 1000, now));
                }
            }
            if loops.is_empty() {
                continue;
            }
            let text = |name: &str| {
                row.get(name)
                    .and_then(Value::as_str)
                    .map(crate::terminal_text)
                    .unwrap_or_default()
            };
            sessions.push(SessionLoops {
                session_id: id.to_owned(),
                title: text("title"),
                cwd: text("cwd"),
                profile: text("profile"),
                working: row.get("liveWork").and_then(Value::as_bool) == Some(true),
                archived: row.get("isArchived").and_then(Value::as_bool) == Some(true),
                active_at_ms: row.get("activeAt").and_then(number).unwrap_or(0),
                loops,
            });
        }
        Ok(NodeRead {
            sessions,
            read,
            unreadable,
            unchecked,
            titles,
        })
    }
    .await;
    chord.close().await;
    result
}

/// One node's pi-daemon loops; failures are the node's state, never an error.
pub async fn node_loops(host: &Host, endpoint: Option<&Endpoint>, now: u64) -> NodeLoops {
    node_cached(host, endpoint, now, &mut Cache::default(), None).await
}
async fn node_cached(
    host: &Host,
    endpoint: Option<&Endpoint>,
    now: u64,
    cache: &mut Cache,
    pace: Option<Pace>,
) -> NodeLoops {
    let mut node = NodeLoops {
        host: host.name.clone(),
        observed_at: paratenic::now_rfc3339(),
        ..NodeLoops::default()
    };
    let Some(endpoint) = endpoint else {
        node.state = "none".into();
        return node;
    };
    match tokio::time::timeout(NODE_TIMEOUT, read_node(endpoint, now, cache, pace)).await {
        Ok(Ok(found)) => {
            node.state = "ok".into();
            node.sessions = found.sessions;
            node.read = found.read;
            node.unreadable = found.unreadable;
            node.unchecked = found.unchecked;
            node.titles = found.titles;
        }
        Ok(Err(error)) => {
            let message = error.to_string();
            match paratenic::offline_reason(&message) {
                Some(reason) => {
                    node.state = "offline".into();
                    node.error = Some(reason.into());
                }
                None => {
                    node.state = "error".into();
                    node.error = Some(message);
                }
            }
        }
        Err(_) => {
            node.state = "offline".into();
            node.error = Some("timed out".into());
        }
    }
    node.observed_at = paratenic::now_rfc3339();
    node
}

/// Every node's pi-daemon loops, concurrently.
pub async fn fleet_loops(targets: Vec<(Host, NodeEndpoints)>) -> FleetLoops {
    let now = crate::doctor::now_ms();
    let nodes = futures_util::future::join_all(
        targets
            .iter()
            .map(|(host, endpoints)| node_loops(host, endpoints.daemon.as_ref(), now)),
    )
    .await;
    assemble(nodes)
}

/// Read these agents (`HOST/SESSION`) again at the next sweep.
pub(crate) fn forget(caches: &mut Caches, agents: &std::collections::HashSet<String>) {
    for (host, id) in agents.iter().filter_map(|agent| agent.split_once('/')) {
        if let Some(cache) = caches.get_mut(host) {
            cache.invalidate(id);
        }
    }
}

/// Dash sweeps retain both known schedules and confirmed empty documents.
pub(crate) async fn watched(
    targets: &[(Host, NodeEndpoints)],
    caches: &mut Caches,
    asked: bool,
) -> FleetLoops {
    let pace = Some(Pace::standing(asked));
    let now = crate::doctor::now_ms();
    let reads = targets.iter().map(|(host, endpoints)| {
        let mut cache = caches.remove(&host.name).unwrap_or_default();
        async move {
            let node = node_cached(host, endpoints.daemon.as_ref(), now, &mut cache, pace).await;
            (node, cache)
        }
    });
    let nodes = futures_util::future::join_all(reads)
        .await
        .into_iter()
        .map(|(node, cache)| {
            caches.insert(node.host.clone(), cache);
            node
        })
        .collect();
    assemble(nodes)
}
pub(crate) fn assemble(nodes: Vec<NodeLoops>) -> FleetLoops {
    let all = nodes
        .iter()
        .flat_map(|n| &n.sessions)
        .flat_map(|s| &s.loops);
    let goals = all.clone().filter(|item| item.kind == "goal").count();
    let loops = all.count() - goals;
    FleetLoops {
        nodes,
        loops,
        goals,
        window_ms: 0,
        observed_at: paratenic::now_rfc3339(),
    }
}

// ---------------------------------------------------------------------------
// Control.

/// Stop a loop, schedule or goal, or resume a paused goal.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct LoopsSendInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// The session: `HOST/SESSION`, as `ag loops` lists it.
    pub agent: String,
    /// The loop's number in that session.
    pub number: u64,
    /// `stop`, or `resume` for a paused goal.
    pub action: String,
    /// Required: this changes what an agent on another machine is asked to do.
    pub confirmed: bool,
}

/// The session's command that does `action` to a loop of this kind.
pub fn command_text(kind: &str, number: u64, action: &str) -> Result<String> {
    match (action, kind) {
        ("stop", "goal") => Ok(format!("/goal stop {number}")),
        ("stop", "cron") => Ok(format!("/cron stop {number}")),
        ("stop", "after") => Ok(format!("/after cancel {number}")),
        ("stop", _) => Ok(format!("/loop stop {number}")),
        ("resume", "goal") => Ok(format!("/goal resume {number}")),
        ("resume", _) => Err(Error::Invalid("only a paused goal is resumed".into())),
        _ => Err(Error::Invalid("action is stop or resume".into())),
    }
}

fn loop_request() -> String {
    format!("ag-loops-{}", uuid::Uuid::new_v4().simple())
}

/// Stop or resume loop `number` of a session, with the session's own
/// command. Its kind is read first, and the command goes only where the
/// session lists it; what the session answered is the receipt.
pub async fn send(endpoint: &Endpoint, input: &LoopsSendInput) -> Result<Receipt> {
    if !input.confirmed {
        return Err(Error::Invalid(
            "confirmed=true is required: this changes what an agent is asked to do".into(),
        ));
    }
    let (_, session) = agent_key(&input.agent)?;
    command_text("loop", input.number, &input.action)
        .or_else(|_| command_text("goal", input.number, &input.action))?;
    let mut chord = Chord::connect(endpoint).await?;
    let result = async {
        let params = json!({
            "sessionId": session,
            "kind": "agent-utils.loops",
            "version": 1,
            "scope": "session",
        });
        let doc = chord.call("session.document", params).await?;
        let found = doc
            .get("value")
            .map(|value| loops_from_document(value, crate::doctor::now_ms()))
            .unwrap_or_default()
            .into_iter()
            .find(|item| item.number == input.number)
            .ok_or_else(|| Error::Invalid(format!("no live loop #{} there", input.number)))?;
        if input.action == "resume" && found.paused.is_none() {
            return Err(Error::Invalid(format!(
                "goal #{} is not paused",
                input.number
            )));
        }
        let text = command_text(&found.kind, input.number, &input.action)?;
        let name = text[1..].split(' ').next().unwrap_or_default();
        if !chord.commands(session).await?.contains(name) {
            return Err(Error::Invalid(format!(
                "/{name} is not a command in that session"
            )));
        }
        let notices = chord.run_command(session, &text, &loop_request()).await?;
        // "No loop #3 found.", "No open goal #3.", "Invalid id".
        let refused = notices.iter().any(|notice| {
            notice.starts_with("No ")
                || notice.starts_with("Invalid")
                || notice.contains(" needs pi-daemon")
        });
        Ok(Receipt {
            agent: input.agent.clone(),
            error: refused.then(|| notices.first().cloned().unwrap_or_default()),
            ok: !refused,
            notices,
            text,
        })
    }
    .await;
    chord.close().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_loops_document_reads_as_its_live_loops_schedules_and_goals() {
        let doc = json!({
            "last": 5,
            "loops": {
                "1": { "taskId": "1", "prompt": "Check  the\ninbox", "intervalSecs": 300, "deliverAs": "steer", "startedAt": 1_000_000, "conversationId": 1 },
                "2": { "taskId": "2", "kind": "cron", "prompt": "/compact", "cron": { "expression": "0 9 * * 1-5", "timeZone": "Europe/London" }, "nextAt": 9_000_000, "startedAt": 1 },
                "3": { "taskId": "3", "kind": "after", "prompt": "ping", "nextAt": 2_000_000, "startedAt": 1 },
                "4": { "taskId": "4", "kind": "goal", "prompt": "all tests pass", "nudges": 3, "maxNudges": 20, "startedAt": 5 },
                "5": { "taskId": "5", "prompt": "stopped one", "intervalSecs": 60, "startedAt": 1, "stopped": true },
            }
        });
        let items = loops_from_document(&doc, 1_000_000 + 700_000);
        assert_eq!(
            items.iter().map(|i| i.number).collect::<Vec<_>>(),
            [1, 2, 3, 4]
        );
        assert_eq!(items[0].kind, "loop");
        assert_eq!(items[0].prompt, "Check the inbox");
        assert_eq!(items[0].interval_secs, Some(300));
        assert_eq!(
            items[0].next_at_ms,
            Some(1_000_000 + 900_000),
            "missed ticks are skipped"
        );
        assert!(items[0].steer);
        assert_eq!(items[1].cron.as_deref(), Some("0 9 * * 1-5"));
        assert_eq!(items[1].time_zone.as_deref(), Some("Europe/London"));
        assert_eq!(items[1].next_at_ms, Some(9_000_000));
        assert_eq!(items[1].interval_secs, None);
        assert_eq!(items[2].next_at_ms, Some(2_000_000));
        assert_eq!(items[3].kind, "goal");
        assert_eq!((items[3].nudges, items[3].max_nudges), (Some(3), Some(20)));
        assert_eq!(items[3].next_at_ms, None);
        assert_eq!(items[3].paused, None);
        let paused = loops_from_document(
            &json!({"loops": {"7": {"kind": "goal", "prompt": "ship it", "nudges": 20, "maxNudges": 20, "paused": "its nudge limit", "pausedAt": 9}}}),
            10,
        );
        assert_eq!(paused[0].paused.as_deref(), Some("its nudge limit"));
        assert!(loops_from_document(&json!({}), 0).is_empty());
        assert!(loops_from_document(&Value::Null, 0).is_empty());
    }

    #[test]
    fn long_prompts_are_shortened_and_chord_lives_beside_ahp() {
        let long = "x".repeat(1000);
        assert_eq!(shorten(&long).chars().count(), MAX_PROMPT);
        let endpoint = Endpoint {
            url: "ws://ms-mac:7463/ahp".into(),
            token_file: None,
            allow_plaintext_non_loopback: true,
            source: "pi-client".into(),
        };
        assert_eq!(
            crate::chord::chord_url(&endpoint).unwrap(),
            "ws://ms-mac:7463/chord"
        );
        assert_eq!(next_fire_at(1000, 100, 1350), 1400);
        assert_eq!(next_fire_at(1000, 100, 1050), 1100);
    }

    #[test]
    fn each_kind_is_stopped_by_its_own_command_and_only_a_goal_resumes() {
        assert_eq!(command_text("loop", 3, "stop").unwrap(), "/loop stop 3");
        assert_eq!(command_text("after", 4, "stop").unwrap(), "/after cancel 4");
        assert_eq!(command_text("cron", 5, "stop").unwrap(), "/cron stop 5");
        assert_eq!(command_text("goal", 6, "stop").unwrap(), "/goal stop 6");
        assert_eq!(command_text("goal", 6, "resume").unwrap(), "/goal resume 6");
        assert!(command_text("cron", 5, "resume").is_err());
        assert!(command_text("loop", 3, "restart").is_err());
    }
}
