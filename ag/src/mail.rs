//! The fleet's pi-daemon A2A mailboxes (`pi-daemon.a2a`): which agents have
//! unread mail held for their next turn, whether a wake is scheduled, and whether the
//! agent is idle or working.
//!
//! Read every unarchived session's `pi-daemon.a2a` document in bounded
//! batches. A zero `mailPending` count says nothing about settled mail.
//!
//! Actions go over `/chord` as well: `wake` submits a turn to a session that
//! holds unread mail (so pi-daemon's `watchMail` delivers every non-expired
//! held message into that turn); `cancel` and `cancel_all` run `/mail cancel`
//! via `conversation.command` without waking an idle agent.
use crate::{
    Error, Result,
    chord::{Chord, Details, Pace},
    config::Host,
    paratenic::{self, Endpoint},
    switchboard::{Receipt, SendReceipt},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

pub use crate::chord::MAX_TARGETS;
/// Most held messages included per mailbox (matches pi-daemon `MAX_MAIL_HELD`).
pub const MAX_HELD_SHOWN: usize = 64;
/// Most settled (read/canceled/expired) messages included per mailbox.
pub const MAX_RECENT_SETTLED: usize = 16;
/// Characters of a message's text included in the fleet board preview.
pub const MAX_PREVIEW_CHARS: usize = 420;
/// Longest optional note attached to a wake action.
pub const MAX_NOTE_CHARS: usize = 500;
/// Actions supported by [`ActInput`].
pub const ACTIONS: [&str; 3] = ["wake", "cancel", "cancel_all"];

const A2A_DOC_KIND: &str = "pi-daemon.a2a";
const A2A_DOC_VERSION: u64 = 1;
const NODE_TIMEOUT: Duration = Duration::from_secs(60);
const RETRY_MS: u64 = 60_000;

// ---------------------------------------------------------------------------
// The model.

/// One A2A message in a session's mailbox, as shown on the board.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MailItem {
    pub id: String,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub message_id: String,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub context_id: String,
    /// Sender's claimed name, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// Sender's claimed card URL, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_url: Option<String>,
    /// Sender's session id on this host, when its card named one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_session: Option<String>,
    /// Arrival time, ms since epoch.
    pub at_ms: u64,
    /// Last state change, ms since epoch.
    pub updated_at_ms: u64,
    /// A held message past this time is never delivered.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    /// `now`, `soon` or `next-turn`. Only a held `soon` can have a scheduled wake.
    pub deliver: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake_at_ms: Option<u64>,
    /// Immediate delivery or a held message with a scheduled wake.
    pub wakes: bool,
    /// `held`, `read`, `canceled`, or `expired`.
    pub state: String,
    /// Message text preview (up to [`MAX_PREVIEW_CHARS`] characters).
    pub text: String,
    /// True when `text` was truncated; fetch the full message via `ag mail show`
    /// or `GET /api/mail/message`.
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    pub more: bool,
    /// UTF-8 byte length of the full message text.
    pub bytes: usize,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub reference_task_ids: Vec<String>,
}

/// One full message read on demand (`ag mail show`, `GET /api/mail/message`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MailMessageDetail {
    /// `HOST/SESSION`.
    pub session: String,
    pub host: String,
    pub session_id: String,
    pub session_title: String,
    pub working: bool,
    pub id: String,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub message_id: String,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub context_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_session: Option<String>,
    pub at_ms: u64,
    pub updated_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    pub deliver: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake_at_ms: Option<u64>,
    pub wakes: bool,
    pub state: String,
    /// Full untruncated message text (control and bidi characters cleaned).
    pub text: String,
    pub bytes: usize,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub reference_task_ids: Vec<String>,
}

/// One session's active A2A mailbox.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Mailbox {
    /// `HOST/SESSION`: how an action addresses it.
    pub key: String,
    pub host: String,
    pub id: String,
    pub title: String,
    pub profile: String,
    pub cwd: String,
    /// True while the session has a run under way.
    pub working: bool,
    pub active_at_ms: u64,
    /// Unread held messages (non-expired) waiting for this session's next turn.
    pub pending: usize,
    /// True when the agent is idle AND has unread held mail waiting.
    pub idle_pending: bool,
    /// Messages that already entered the conversation.
    pub read: usize,
    pub canceled: usize,
    pub expired: usize,
    /// Total tasks kept in the session's `pi-daemon.a2a` document.
    pub total: usize,
    /// Kept tasks that had `deliver == "now"` (waking).
    pub waking_count: usize,
    /// Held tasks that will not start a turn themselves, including untimed `soon`.
    pub non_waking_pending: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oldest_pending_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newest_pending_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_mail_at_ms: Option<u64>,
    /// Distinct sender names among currently held messages (newest first, up to 8).
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub senders: Vec<String>,
    /// All held messages (newest first, up to 64) followed by recent settled
    /// messages (newest first, up to 16).
    pub items: Vec<MailItem>,
}
impl Mailbox {
    /// A held message's time has come: it expires, or it wakes its agent.
    fn due(&self, now_ms: u64) -> bool {
        self.items.iter().any(|item| {
            item.state == "held"
                && [item.expires_at_ms, item.wake_at_ms]
                    .iter()
                    .flatten()
                    .any(|at| *at <= now_ms)
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MailNode {
    pub host: String,
    /// `ok`, `offline` (not reachable: quiet), `error`, or `none` (no pi-daemon configured).
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub mailboxes: usize,
    pub pending: usize,
    pub idle_pending: usize,
    /// Mailbox documents the node could not read.
    pub skipped: usize,
    #[serde(default)]
    pub unchecked: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct MailBoard {
    pub nodes: Vec<MailNode>,
    /// Sorted: idle with unread first, then working with unread, then recent
    /// read mail; newest pending / mail first within each tier.
    pub mailboxes: Vec<Mailbox>,
    /// Total unread held messages across the fleet.
    pub pending: usize,
    /// Unread held messages sitting in idle agents.
    pub idle_pending: usize,
    /// Mailboxes with at least one unread held message.
    pub waiting_mailboxes: usize,
    /// Idle mailboxes with at least one unread held message.
    pub idle_mailboxes: usize,
    pub observed_ms: u64,
    pub observed_at: String,
}

/// One message target for bulk cancel.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TaskRef {
    /// `HOST/SESSION`.
    pub session: String,
    pub task_id: String,
}

/// Act on mailboxes or held messages: `wake`, `cancel`, or `cancel_all`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ActInput {
    /// Target `HOST/SESSION` keys (required for `wake` and `cancel_all`, and
    /// for single-item `cancel` when `items` is empty).
    #[serde(default)]
    pub sessions: Vec<String>,
    /// `wake` (deliver held mail now), `cancel` (cancel one or more held
    /// messages without waking), or `cancel_all` (cancel every held message in
    /// the named sessions without waking).
    pub action: String,
    /// Specific held task id: prioritizes that task on `wake` (single session)
    /// or cancels that task on `cancel` (single session).
    #[serde(default)]
    pub task_id: Option<String>,
    /// Explicit `(session, task_id)` pairs for bulk `cancel`.
    #[serde(default)]
    pub items: Vec<TaskRef>,
    /// Optional short note included when waking an agent (never logged).
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub confirmed: bool,
}

/// MCP/service input for `ag_mail`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MailInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
}

/// MCP/service input for `ag_mail_show`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MailShowInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// `HOST/SESSION`, `HOST/TITLE`, or a unique title.
    pub session: String,
    /// Full task id or unique prefix.
    pub task_id: String,
}

/// MCP/service input for `ag_mail_act`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MailActInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// `HOST/SESSION`, `HOST/TITLE`, or unique titles.
    #[serde(default)]
    pub sessions: Vec<String>,
    /// Act on every idle mailbox with unread held mail (for `wake` only).
    #[serde(default)]
    pub all_idle: bool,
    /// `wake`, `cancel`, or `cancel_all`.
    pub action: String,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub items: Vec<TaskRef>,
    #[serde(default)]
    pub note: Option<String>,
    /// Required: waking starts an agent turn, canceling drops unread mail.
    #[serde(default)]
    pub confirmed: bool,
}

// ---------------------------------------------------------------------------
// Parsing and sanitization.

fn number(value: Option<&Value>) -> Option<u64> {
    value.and_then(|v| {
        v.as_u64()
            .or_else(|| v.as_f64().filter(|n| *n >= 0.0).map(|n| n as u64))
    })
}

fn row_text(row: &Value, key: &str) -> String {
    row.get(key)
        .and_then(Value::as_str)
        .map(crate::terminal_text)
        .unwrap_or_default()
}

fn is_bidi_control(c: char) -> bool {
    matches!(
        c,
        '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
}

/// Clean message text for terminal and browser display: keep newlines and tabs,
/// turn other control characters and Unicode bidi overrides into spaces (mirroring
/// pi-daemon's `mailWords`).
pub fn sanitize_mail_text(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c == '\n' || c == '\t' {
                c
            } else if c == '\r' || c.is_control() || is_bidi_control(c) {
                ' '
            } else {
                c
            }
        })
        .collect()
}

fn preview(text: &str, max_chars: usize) -> (String, bool) {
    let mut out = String::new();
    let mut chars = text.chars();
    for _ in 0..max_chars {
        let Some(c) = chars.next() else {
            return (out, false);
        };
        out.push(c);
    }
    if chars.next().is_none() {
        return (out, false);
    }
    if let Some(cut) = out.rfind(char::is_whitespace) {
        if cut > max_chars / 2 {
            out.truncate(cut);
        }
    }
    let trimmed = out.trim_end();
    let cleaned = trimmed
        .strip_suffix("\n-")
        .or_else(|| trimmed.strip_suffix("\n*"))
        .unwrap_or(trimmed)
        .trim_end();
    let mut final_out = cleaned.to_owned();
    final_out.push('…');
    (final_out, true)
}

/// A task id safe to put into `/mail cancel <id>`: ASCII identifier chars only,
/// never whitespace, shell metacharacters, or controls.
pub fn is_safe_task_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

#[derive(Clone, Debug)]
struct ParsedTask {
    n: u64,
    item: MailItem,
    full_text: String,
}

fn parse_tasks(doc: &Value, now_ms: u64) -> Vec<ParsedTask> {
    let Some(tasks) = doc.get("tasks").and_then(Value::as_object) else {
        return vec![];
    };
    let mut out = Vec::with_capacity(tasks.len());
    for (map_key, raw) in tasks {
        let Some(obj) = raw.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(map_key)
            .to_owned();
        if id.is_empty() {
            continue;
        }
        let n = number(obj.get("n")).unwrap_or(0);
        let at_ms = number(obj.get("at")).unwrap_or(0);
        let updated_at_ms = number(obj.get("updatedAt")).unwrap_or(at_ms);
        let expires_at_ms = number(obj.get("expiresAt")).filter(|&t| t > 0);
        let deliver = match obj.get("deliver").and_then(Value::as_str) {
            Some("now") => "now",
            Some("next-turn") => "next-turn",
            Some("soon") => "soon",
            None => "now",
            _ => "unknown",
        };
        let ended = obj.get("ended").and_then(Value::as_str);
        let has_submission = obj.get("submission").is_some_and(|v| !v.is_null());
        let state = match ended {
            Some("canceled") => "canceled",
            Some("expired") => "expired",
            _ if has_submission => "read",
            _ if expires_at_ms.is_some_and(|t| t <= now_ms) => "expired",
            _ => "held",
        };
        // Unlike ListTasks, the raw Chord record can retain wakeAt after delivery.
        let wake_at_ms =
            number(obj.get("wakeAt")).filter(|&t| state == "held" && deliver == "soon" && t > 0);
        let from_obj = obj.get("from").and_then(Value::as_object);
        let clean_opt = |key: &str, max: usize| -> Option<String> {
            from_obj
                .and_then(|f| f.get(key))
                .and_then(Value::as_str)
                .map(|s| {
                    crate::terminal_text(s.trim())
                        .chars()
                        .take(max)
                        .collect::<String>()
                })
                .filter(|s| !s.is_empty())
        };
        let raw_text = obj.get("text").and_then(Value::as_str).unwrap_or("");
        let bytes = raw_text.len();
        let full_text = sanitize_mail_text(raw_text);
        let (shown, more) = preview(&full_text, MAX_PREVIEW_CHARS);
        let reference_task_ids = obj
            .get("referenceTaskIds")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .take(16)
            .map(crate::terminal_text)
            .collect();
        out.push(ParsedTask {
            n,
            item: MailItem {
                id: crate::terminal_text(&id),
                message_id: row_text(raw, "messageId"),
                context_id: row_text(raw, "contextId"),
                from: clean_opt("name", 200),
                from_url: clean_opt("url", 512),
                from_session: clean_opt("session", 128),
                at_ms,
                updated_at_ms,
                expires_at_ms,
                deliver: deliver.to_owned(),
                wake_at_ms,
                wakes: deliver == "now" || wake_at_ms.is_some(),
                state: state.to_owned(),
                text: shown,
                more,
                bytes,
                reference_task_ids,
            },
            full_text,
        });
    }
    // Newest arrival first.
    out.sort_by(|a, b| b.n.cmp(&a.n).then_with(|| b.item.at_ms.cmp(&a.item.at_ms)));
    out
}

fn build_mailbox(host: &str, row: &Value, doc: &Value, now_ms: u64) -> Option<Mailbox> {
    let id = row.get("id").and_then(Value::as_str)?;
    let parsed = parse_tasks(doc, now_ms);
    if parsed.is_empty() {
        return None;
    }
    let working = is_working(row);
    let title = session_title(row, id);
    let profile = row_text(row, "profile");
    let cwd = row_text(row, "cwd");
    let active_at_ms = number(row.get("activeAt")).unwrap_or(0);

    let mut held: Vec<MailItem> = vec![];
    let mut settled: Vec<MailItem> = vec![];
    let mut read = 0usize;
    let mut canceled = 0usize;
    let mut expired = 0usize;
    let mut waking_count = 0usize;
    let mut non_waking_pending = 0usize;
    let mut oldest_pending_at_ms: Option<u64> = None;
    let mut newest_pending_at_ms: Option<u64> = None;
    let mut last_mail_at_ms: Option<u64> = None;
    let mut senders: Vec<String> = vec![];

    for task in parsed {
        let item = task.item;
        if item.deliver == "now" {
            waking_count += 1;
        }
        if item.at_ms > 0 {
            last_mail_at_ms = Some(last_mail_at_ms.map_or(item.at_ms, |m| m.max(item.at_ms)));
        }
        match item.state.as_str() {
            "held" => {
                if !item.wakes {
                    non_waking_pending += 1;
                }
                if item.at_ms > 0 {
                    oldest_pending_at_ms =
                        Some(oldest_pending_at_ms.map_or(item.at_ms, |m| m.min(item.at_ms)));
                    newest_pending_at_ms =
                        Some(newest_pending_at_ms.map_or(item.at_ms, |m| m.max(item.at_ms)));
                }
                if let Some(sender) = &item.from {
                    if senders.len() < 8 && !senders.iter().any(|s| s == sender) {
                        senders.push(sender.clone());
                    }
                }
                held.push(item);
            }
            "read" => {
                read += 1;
                settled.push(item);
            }
            "canceled" => {
                canceled += 1;
                settled.push(item);
            }
            "expired" => {
                expired += 1;
                settled.push(item);
            }
            _ => settled.push(item),
        }
    }

    let pending = held.len();
    let total = pending + read + canceled + expired;
    held.truncate(MAX_HELD_SHOWN);
    settled.truncate(MAX_RECENT_SETTLED);
    let mut items = held;
    items.extend(settled);

    Some(Mailbox {
        key: format!("{host}/{id}"),
        host: host.to_owned(),
        id: id.to_owned(),
        title,
        profile,
        cwd,
        working,
        active_at_ms,
        pending,
        idle_pending: pending > 0 && !working,
        read,
        canceled,
        expired,
        total,
        waking_count,
        non_waking_pending,
        oldest_pending_at_ms,
        newest_pending_at_ms,
        last_mail_at_ms,
        senders,
        items,
    })
}

/// Format epoch milliseconds as an RFC 3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
pub fn rfc3339_ms(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn is_working(row: &Value) -> bool {
    row.get("liveWork").and_then(Value::as_bool) == Some(true)
        || number(row.get("working")).unwrap_or(0) > 0
}

fn session_title(row: &Value, id: &str) -> String {
    for key in ["title", "name"] {
        let value = row_text(row, key);
        if !value.trim().is_empty() {
            return value.trim().to_owned();
        }
    }
    id.to_owned()
}

fn mail_doc_request(session_id: &str) -> (&'static str, Value) {
    (
        "session.document",
        json!({
            "sessionId": session_id,
            "kind": A2A_DOC_KIND,
            "version": A2A_DOC_VERSION,
            "scope": "session",
        }),
    )
}

fn request_id() -> String {
    format!("ag-mail-{}", uuid::Uuid::new_v4().simple())
}

// ---------------------------------------------------------------------------
// Reading a node and the fleet.

#[derive(Clone, Default)]
struct NodeRead {
    host: String,
    state: String,
    error: Option<String>,
    mailboxes: Vec<Mailbox>,
    skipped: usize,
    unchecked: usize,
}

struct Link {
    details: Details<Option<Mailbox>>,
    chord: Option<Chord>,
    retry_ms: u64,
    last: NodeRead,
}

pub struct MailFleet {
    targets: Vec<(Host, Option<Endpoint>)>,
    links: tokio::sync::Mutex<HashMap<String, Link>>,
    latest: Mutex<Option<Arc<MailBoard>>>,
}

fn guard<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

async fn read_link(
    link: &mut Link,
    endpoint: &Endpoint,
    now_ms: u64,
    pace: Option<Pace>,
) -> Result<(Vec<Mailbox>, usize, usize)> {
    if link.chord.is_none() {
        link.chord = Some(if link.retry_ms > 0 {
            Chord::reconnect(endpoint).await?
        } else {
            Chord::connect(endpoint).await?
        });
    }
    let chord = link.chord.as_mut().expect("connected");
    let host = link.last.host.clone();

    let mut inspect = chord.sessions(false).await?;
    inspect.retain(|row| row["isArchived"] != true);
    let selected = link.details.plan(
        &inspect,
        if pace.is_some() { 96 } else { usize::MAX },
        pace.unwrap_or(Pace::ASKED),
        |row, old| {
            let waiting = row["mailPending"].as_u64().unwrap_or(0) > 0;
            match old {
                None => waiting,
                Some(None) => false,
                // Held mail stands until its row's count moves, or a time in it comes.
                Some(Some(m)) => m.pending > 0 && (!waiting || m.due(now_ms)),
            }
        },
    );
    let replies = chord
        .batch(
            selected
                .iter()
                .map(|row| mail_doc_request(row["id"].as_str().unwrap()))
                .collect(),
        )
        .await?;
    for (row, reply) in selected.into_iter().zip(replies) {
        let value = reply
            .ok()
            .map(|res| build_mailbox(&host, row, &res["value"], now_ms));
        link.details.record(row, value);
    }
    let (mut skipped, mut unchecked) = (0, 0);
    let mut mailboxes = vec![];
    for row in &inspect {
        let id = row["id"].as_str().unwrap();
        match link.details.get(id) {
            None if link.details.attempted(id) => skipped += 1,
            None => unchecked += 1,
            Some(None) => (),
            Some(Some(m)) => {
                let mut m = m.clone();
                m.title = session_title(row, id);
                m.working = is_working(row);
                m.idle_pending = !m.working && m.pending > 0;
                m.active_at_ms = number(row.get("activeAt")).unwrap_or(0);
                mailboxes.push(m);
            }
        }
    }
    Ok((mailboxes, skipped, unchecked))
}

fn assemble(nodes: Vec<NodeRead>, now_ms: u64) -> MailBoard {
    let mut out_nodes = Vec::with_capacity(nodes.len());
    let mut mailboxes = vec![];
    for n in nodes {
        let pending: usize = n.mailboxes.iter().map(|m| m.pending).sum();
        let idle_pending: usize = n
            .mailboxes
            .iter()
            .filter(|m| m.idle_pending)
            .map(|m| m.pending)
            .sum();
        out_nodes.push(MailNode {
            host: n.host,
            state: n.state,
            error: n.error,
            mailboxes: n.mailboxes.len(),
            pending,
            idle_pending,
            skipped: n.skipped,
            unchecked: n.unchecked,
        });
        mailboxes.extend(n.mailboxes);
    }
    out_nodes.sort_by(|a, b| a.host.cmp(&b.host));
    mailboxes.sort_by(|a, b| {
        b.idle_pending
            .cmp(&a.idle_pending)
            .then_with(|| (b.pending > 0).cmp(&(a.pending > 0)))
            .then_with(|| {
                b.newest_pending_at_ms
                    .or(b.last_mail_at_ms)
                    .unwrap_or(0)
                    .cmp(&a.newest_pending_at_ms.or(a.last_mail_at_ms).unwrap_or(0))
            })
            .then_with(|| a.host.cmp(&b.host))
            .then_with(|| a.title.cmp(&b.title))
    });
    let pending = mailboxes.iter().map(|m| m.pending).sum();
    let idle_pending = mailboxes
        .iter()
        .filter(|m| m.idle_pending)
        .map(|m| m.pending)
        .sum();
    let waiting_mailboxes = mailboxes.iter().filter(|m| m.pending > 0).count();
    let idle_mailboxes = mailboxes.iter().filter(|m| m.idle_pending).count();
    MailBoard {
        nodes: out_nodes,
        mailboxes,
        pending,
        idle_pending,
        waiting_mailboxes,
        idle_mailboxes,
        observed_ms: now_ms,
        observed_at: rfc3339_ms(now_ms),
    }
}

impl MailFleet {
    pub fn new(targets: Vec<(Host, Option<Endpoint>)>) -> Self {
        Self {
            targets,
            links: tokio::sync::Mutex::new(HashMap::new()),
            latest: Mutex::new(None),
        }
    }

    pub fn latest(&self) -> Option<Arc<MailBoard>> {
        guard(&self.latest).clone()
    }

    pub async fn refresh(&self) -> Arc<MailBoard> {
        self.read(None, true).await
    }
    /// Without a pace every mailbox is read. With `phones` false they are left
    /// alone, and said to be as they were last read.
    pub(crate) async fn read(&self, pace: Option<Pace>, phones: bool) -> Arc<MailBoard> {
        let now_ms = crate::doctor::now_ms();
        let mut links = self.links.lock().await;
        let mut active: Vec<(Host, Option<Endpoint>, Link)> =
            Vec::with_capacity(self.targets.len());
        for (host, endpoint) in &self.targets {
            let link = links.remove(&host.name).unwrap_or_else(|| Link {
                details: Details::default(),
                chord: None,
                retry_ms: 0,
                last: NodeRead {
                    host: host.name.clone(),
                    state: "offline".into(),
                    ..NodeRead::default()
                },
            });
            active.push((host.clone(), endpoint.clone(), link));
        }
        drop(links);

        let futures = active
            .into_iter()
            .map(|(host, endpoint, mut link)| async move {
                let Some(endpoint) = endpoint else {
                    link.last = NodeRead {
                        host: host.name.clone(),
                        state: "none".into(),
                        ..NodeRead::default()
                    };
                    return (host.name, link);
                };
                if link.retry_ms > now_ms || (host.mobile() && !phones) {
                    return (host.name, link);
                }
                // A kept connection is dead once nobody has watched for half a
                // minute, or its daemon restarted: one that fails is opened
                // again at once, or every node would be gone for a minute.
                let kept = link.chord.is_some();
                let mut outcome = tokio::time::timeout(
                    NODE_TIMEOUT,
                    read_link(&mut link, &endpoint, now_ms, pace),
                )
                .await;
                if kept && matches!(outcome, Ok(Err(_))) {
                    link.chord = None;
                    outcome = tokio::time::timeout(
                        NODE_TIMEOUT,
                        read_link(&mut link, &endpoint, now_ms, pace),
                    )
                    .await;
                }
                let outcome =
                    outcome.unwrap_or_else(|_| Err(Error::Transport("mail read timed out".into())));
                match outcome {
                    Ok((mailboxes, skipped, unchecked)) => {
                        link.retry_ms = 0;
                        link.last = NodeRead {
                            host: host.name.clone(),
                            state: "ok".into(),
                            error: None,
                            mailboxes,
                            skipped,
                            unchecked,
                        };
                    }
                    Err(error) => {
                        if let Some(chord) = link.chord.take() {
                            chord.close().await;
                        }
                        let message = error.to_string();
                        let offline = paratenic::offline_reason(&message);
                        link.retry_ms = now_ms + RETRY_MS;
                        link.last = NodeRead {
                            host: host.name.clone(),
                            state: if offline.is_some() {
                                "offline"
                            } else {
                                "error"
                            }
                            .into(),
                            error: Some(offline.map(str::to_owned).unwrap_or(message)),
                            mailboxes: vec![],
                            skipped: 0,
                            unchecked: 0,
                        };
                    }
                }
                (host.name, link)
            });

        let finished = futures_util::future::join_all(futures).await;
        let mut reads = Vec::with_capacity(finished.len());
        let mut links = self.links.lock().await;
        for (name, link) in finished {
            reads.push(link.last.clone());
            links.insert(name, link);
        }
        drop(links);

        let board = Arc::new(assemble(reads, now_ms));
        *guard(&self.latest) = Some(board.clone());
        board
    }

    fn endpoint_for(&self, host: &str) -> Result<Endpoint> {
        self.targets
            .iter()
            .find(|(h, _)| h.name == host)
            .ok_or_else(|| Error::Invalid(format!("unknown host: {host}")))?
            .1
            .clone()
            .ok_or_else(|| Error::Config(format!("{host} has no pi-daemon endpoint")))
    }

    /// Read one full untruncated message (`HOST/SESSION`, `task_id` or unique prefix).
    pub async fn show(&self, session_key: &str, task_id: &str) -> Result<MailMessageDetail> {
        let task_id = task_id.trim();
        if !is_safe_task_id(task_id) {
            return Err(Error::Invalid(
                "task_id must be a non-empty task id without spaces or controls".into(),
            ));
        }
        let (host, session_id) = split_key(session_key)?;
        let endpoint = self.endpoint_for(host)?;
        let now_ms = crate::doctor::now_ms();
        let mut chord = Chord::connect(&endpoint).await?;
        let res = chord
            .call(
                "session.document",
                json!({
                    "sessionId": session_id,
                    "kind": A2A_DOC_KIND,
                    "version": A2A_DOC_VERSION,
                    "scope": "session",
                }),
            )
            .await;
        let list_res = chord.sessions(false).await;
        chord.close().await;

        let doc_val = res?;
        let doc = doc_val.get("value").unwrap_or(&Value::Null);
        let parsed = parse_tasks(doc, now_ms);
        let matched = find_task(&parsed, task_id)?;

        let (session_title, working) = list_res
            .ok()
            .and_then(|items| {
                items
                    .iter()
                    .find(|r| r["id"] == session_id)
                    .map(|r| (session_title(r, session_id), is_working(r)))
            })
            .unwrap_or_else(|| {
                self.latest()
                    .and_then(|b| {
                        b.mailboxes
                            .iter()
                            .find(|m| m.key == session_key)
                            .map(|m| (m.title.clone(), m.working))
                    })
                    .unwrap_or_else(|| (session_id.to_owned(), false))
            });

        let item = &matched.item;
        Ok(MailMessageDetail {
            session: format!("{host}/{session_id}"),
            host: host.to_owned(),
            session_id: session_id.to_owned(),
            session_title,
            working,
            id: item.id.clone(),
            message_id: item.message_id.clone(),
            context_id: item.context_id.clone(),
            from: item.from.clone(),
            from_url: item.from_url.clone(),
            from_session: item.from_session.clone(),
            at_ms: item.at_ms,
            updated_at_ms: item.updated_at_ms,
            expires_at_ms: item.expires_at_ms,
            deliver: item.deliver.clone(),
            wake_at_ms: item.wake_at_ms,
            wakes: item.wakes,
            state: item.state.clone(),
            text: matched.full_text.clone(),
            bytes: item.bytes,
            reference_task_ids: item.reference_task_ids.clone(),
        })
    }

    /// Wake idle mailboxes (delivering held mail now) or cancel held mail.
    pub async fn act(&self, input: &ActInput) -> Result<SendReceipt> {
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required to wake agents or cancel held mail".into(),
            ));
        }
        if !ACTIONS.contains(&input.action.as_str()) {
            return Err(Error::Invalid(format!(
                "action must be one of {}",
                ACTIONS.join(", ")
            )));
        }
        let note = match &input.note {
            Some(raw) if !raw.trim().is_empty() => {
                let clean = raw.trim();
                if clean.chars().count() > MAX_NOTE_CHARS {
                    return Err(Error::Invalid(format!(
                        "note is at most {MAX_NOTE_CHARS} characters"
                    )));
                }
                if clean
                    .chars()
                    .any(|c| (c.is_control() && c != '\n' && c != '\t') || is_bidi_control(c))
                {
                    return Err(Error::Invalid(
                        "note cannot contain control characters".into(),
                    ));
                }
                Some(clean.to_owned())
            }
            _ => None,
        };

        let now_ms = crate::doctor::now_ms();
        let receipts = match input.action.as_str() {
            "wake" => {
                let sessions = dedup_sessions(&input.sessions)?;
                if let Some(tid) = &input.task_id {
                    if !is_safe_task_id(tid.trim()) {
                        return Err(Error::Invalid("invalid task_id".into()));
                    }
                    if sessions.len() != 1 {
                        return Err(Error::Invalid(
                            "task_id on wake applies to one session".into(),
                        ));
                    }
                }
                self.wake_sessions(&sessions, input.task_id.as_deref(), note.as_deref(), now_ms)
                    .await
            }
            "cancel" => {
                let refs = collect_cancel_refs(input)?;
                self.cancel_tasks(&refs).await
            }
            "cancel_all" => {
                let sessions = dedup_sessions(&input.sessions)?;
                self.cancel_all_held(&sessions, now_ms).await
            }
            _ => unreachable!(),
        };

        let sent = receipts.iter().filter(|r| r.ok).count();
        let failed = receipts.len() - sent;
        Ok(SendReceipt {
            receipts,
            sent,
            failed,
            undo: None,
        })
    }

    async fn wake_sessions(
        &self,
        sessions: &[String],
        task_id: Option<&str>,
        note: Option<&str>,
        now_ms: u64,
    ) -> Vec<Receipt> {
        let by_host = group_by_host(sessions);
        let futures = by_host.into_iter().map(|(host, keys)| async move {
            let endpoint = match self.endpoint_for(&host) {
                Ok(ep) => ep,
                Err(error) => {
                    return keys
                        .into_iter()
                        .map(|(key, _)| fail_receipt(key, "wake", error.to_string()))
                        .collect();
                }
            };
            let mut chord = match Chord::connect(&endpoint).await {
                Ok(c) => c,
                Err(error) => {
                    return keys
                        .into_iter()
                        .map(|(key, _)| fail_receipt(key, "wake", error.to_string()))
                        .collect();
                }
            };
            let mut out = Vec::with_capacity(keys.len());
            for (key, sid) in keys {
                // Re-read the mailbox first so we never wake an agent whose
                // held mail was already delivered, canceled or expired.
                let doc = match chord
                    .call(
                        "session.document",
                        json!({
                            "sessionId": sid,
                            "kind": A2A_DOC_KIND,
                            "version": A2A_DOC_VERSION,
                            "scope": "session",
                        }),
                    )
                    .await
                {
                    Ok(v) => v.get("value").cloned().unwrap_or(Value::Null),
                    Err(e) => {
                        out.push(fail_receipt(key, "wake", e.to_string()));
                        continue;
                    }
                };
                let parsed = parse_tasks(&doc, now_ms);
                let held: Vec<&ParsedTask> =
                    parsed.iter().filter(|t| t.item.state == "held").collect();
                if held.is_empty() {
                    out.push(fail_receipt(key, "wake", "no held mail waiting".into()));
                    continue;
                }
                let focus = if let Some(wanted) = task_id {
                    match find_task(&parsed, wanted.trim()) {
                        Ok(task) if task.item.state == "held" => Some(task),
                        Ok(task) => {
                            out.push(fail_receipt(
                                key,
                                "wake",
                                format!("message is already {}", task.item.state),
                            ));
                            continue;
                        }
                        Err(e) => {
                            out.push(fail_receipt(key, "wake", e.to_string()));
                            continue;
                        }
                    }
                } else {
                    None
                };

                let prompt = wake_prompt(held.len(), focus, note);
                let submit = chord
                    .call(
                        "conversation.submit",
                        json!({
                            "sessionId": sid,
                            "content": prompt,
                            "whenBusy": "steer",
                            "requestId": request_id(),
                        }),
                    )
                    .await;
                match submit {
                    Ok(_) => {
                        let count = held.len();
                        let label = if count == 1 {
                            "1 held message".to_owned()
                        } else {
                            format!("{count} held messages")
                        };
                        out.push(Receipt {
                            agent: key,
                            text: "wake".into(),
                            ok: true,
                            notices: vec![format!("Woke mailbox ({label})")],
                            error: None,
                        });
                    }
                    Err(e) => out.push(fail_receipt(key, "wake", e.to_string())),
                }
            }
            chord.close().await;
            out
        });
        futures_util::future::join_all(futures)
            .await
            .into_iter()
            .flatten()
            .collect()
    }

    async fn cancel_tasks(&self, refs: &[TaskRef]) -> Vec<Receipt> {
        let mut by_host: HashMap<String, Vec<(String, String, String)>> = HashMap::new();
        let mut bad = vec![];
        for r in refs {
            match split_key(&r.session) {
                Ok((host, sid)) => by_host.entry(host.to_owned()).or_default().push((
                    r.session.clone(),
                    sid.to_owned(),
                    r.task_id.trim().to_owned(),
                )),
                Err(e) => bad.push(fail_receipt(r.session.clone(), "cancel", e.to_string())),
            }
        }
        let futures = by_host.into_iter().map(|(host, items)| async move {
            let endpoint = match self.endpoint_for(&host) {
                Ok(ep) => ep,
                Err(error) => {
                    return items
                        .into_iter()
                        .map(|(key, _, tid)| {
                            fail_receipt(
                                key,
                                &format!("cancel {}", short_id(&tid)),
                                error.to_string(),
                            )
                        })
                        .collect();
                }
            };
            let mut chord = match Chord::connect(&endpoint).await {
                Ok(c) => c,
                Err(error) => {
                    return items
                        .into_iter()
                        .map(|(key, _, tid)| {
                            fail_receipt(
                                key,
                                &format!("cancel {}", short_id(&tid)),
                                error.to_string(),
                            )
                        })
                        .collect();
                }
            };
            let mut has_mail_cmd: HashMap<String, bool> = HashMap::new();
            let mut out = Vec::with_capacity(items.len());
            for (key, sid, tid) in items {
                let label = format!("cancel {}", short_id(&tid));
                let allowed = match has_mail_cmd.get(&sid) {
                    Some(&ok) => ok,
                    None => {
                        let ok = chord
                            .commands(&sid)
                            .await
                            .map(|cmds| cmds.contains("mail"))
                            .unwrap_or(false);
                        has_mail_cmd.insert(sid.clone(), ok);
                        ok
                    }
                };
                if !allowed {
                    out.push(fail_receipt(
                        key,
                        &label,
                        "/mail is not a command in that session".into(),
                    ));
                    continue;
                }
                let res = chord
                    .call(
                        "conversation.command",
                        json!({
                            "sessionId": sid,
                            "requestId": request_id(),
                            "text": format!("/mail cancel {tid}"),
                        }),
                    )
                    .await;
                out.push(parse_cancel_reply(key, &label, res));
            }
            chord.close().await;
            out
        });
        let mut out = bad;
        for batch in futures_util::future::join_all(futures).await {
            out.extend(batch);
        }
        out
    }

    async fn cancel_all_held(&self, sessions: &[String], now_ms: u64) -> Vec<Receipt> {
        let by_host = group_by_host(sessions);
        let futures = by_host.into_iter().map(|(host, keys)| async move {
            let endpoint = match self.endpoint_for(&host) {
                Ok(ep) => ep,
                Err(error) => {
                    return keys
                        .into_iter()
                        .map(|(key, _)| fail_receipt(key, "cancel_all", error.to_string()))
                        .collect();
                }
            };
            let mut chord = match Chord::connect(&endpoint).await {
                Ok(c) => c,
                Err(error) => {
                    return keys
                        .into_iter()
                        .map(|(key, _)| fail_receipt(key, "cancel_all", error.to_string()))
                        .collect();
                }
            };
            let mut out = Vec::with_capacity(keys.len());
            for (key, sid) in keys {
                let allowed = chord
                    .commands(&sid)
                    .await
                    .map(|cmds| cmds.contains("mail"))
                    .unwrap_or(false);
                if !allowed {
                    out.push(fail_receipt(
                        key,
                        "cancel_all",
                        "/mail is not a command in that session".into(),
                    ));
                    continue;
                }
                let doc = match chord
                    .call(
                        "session.document",
                        json!({
                            "sessionId": sid,
                            "kind": A2A_DOC_KIND,
                            "version": A2A_DOC_VERSION,
                            "scope": "session",
                        }),
                    )
                    .await
                {
                    Ok(v) => v.get("value").cloned().unwrap_or(Value::Null),
                    Err(e) => {
                        out.push(fail_receipt(key, "cancel_all", e.to_string()));
                        continue;
                    }
                };
                let held_ids: Vec<String> = parse_tasks(&doc, now_ms)
                    .into_iter()
                    .filter(|t| t.item.state == "held" && is_safe_task_id(&t.item.id))
                    .map(|t| t.item.id)
                    .collect();
                if held_ids.is_empty() {
                    out.push(fail_receipt(
                        key,
                        "cancel_all",
                        "no held mail waiting".into(),
                    ));
                    continue;
                }
                let mut canceled = 0usize;
                let mut errs = vec![];
                for tid in &held_ids {
                    let res = chord
                        .call(
                            "conversation.command",
                            json!({
                                "sessionId": sid,
                                "requestId": request_id(),
                                "text": format!("/mail cancel {tid}"),
                            }),
                        )
                        .await;
                    let r = parse_cancel_reply(key.clone(), "cancel", res);
                    if r.ok {
                        canceled += 1;
                    } else if let Some(err) = r.error {
                        errs.push(err);
                    }
                }
                if errs.is_empty() {
                    let label = if canceled == 1 {
                        "Canceled 1 held message".to_owned()
                    } else {
                        format!("Canceled {canceled} held messages")
                    };
                    out.push(Receipt {
                        agent: key,
                        text: "cancel_all".into(),
                        ok: true,
                        notices: vec![label],
                        error: None,
                    });
                } else {
                    out.push(Receipt {
                        agent: key,
                        text: "cancel_all".into(),
                        ok: canceled > 0 && errs.is_empty(),
                        notices: if canceled > 0 {
                            vec![format!("Canceled {canceled} of {}", held_ids.len())]
                        } else {
                            vec![]
                        },
                        error: Some(errs.into_iter().take(3).collect::<Vec<_>>().join("; ")),
                    });
                }
            }
            chord.close().await;
            out
        });
        futures_util::future::join_all(futures)
            .await
            .into_iter()
            .flatten()
            .collect()
    }
}

fn short_id(id: &str) -> &str {
    let end = id.char_indices().nth(8).map_or(id.len(), |(i, _)| i);
    &id[..end]
}

fn wake_prompt(held_count: usize, focus: Option<&ParsedTask>, note: Option<&str>) -> String {
    let mut lines = vec![];
    if let Some(task) = focus {
        let who = task.item.from.as_deref().unwrap_or("an agent");
        let id8 = short_id(&task.item.id);
        if held_count == 1 {
            lines.push(format!(
                "A held A2A message from {who} (task {id8}) arrived while this session was idle and is delivered with this turn. Read and handle it."
            ));
        } else {
            lines.push(format!(
                "{held_count} held A2A messages arrived while this session was idle and are delivered with this turn. Prioritize task {id8} from {who}, and review the rest."
            ));
        }
    } else if held_count == 1 {
        lines.push(
            "A held A2A message arrived while this session was idle and is delivered with this turn. Read and handle it."
                .into(),
        );
    } else {
        lines.push(format!(
            "{held_count} held A2A messages arrived while this session was idle and are delivered with this turn. Read and handle them."
        ));
    }
    if let Some(note) = note {
        lines.push(format!("Operator note: {note}"));
    }
    lines.join("\n\n")
}

fn parse_cancel_reply(key: String, label: &str, res: Result<Value>) -> Receipt {
    match res {
        Ok(val) => {
            let output = val
                .get("output")
                .and_then(Value::as_str)
                .map(crate::terminal_text)
                .unwrap_or_default();
            let trimmed = output.trim();
            if trimmed.starts_with("Canceled ") {
                Receipt {
                    agent: key,
                    text: label.to_owned(),
                    ok: true,
                    notices: vec![trimmed.to_owned()],
                    error: None,
                }
            } else {
                let err = if trimmed.is_empty() {
                    "cancel was not confirmed by /mail".to_owned()
                } else {
                    trimmed.to_owned()
                };
                fail_receipt(key, label, err)
            }
        }
        Err(e) => fail_receipt(key, label, e.to_string()),
    }
}

fn fail_receipt(agent: String, text: &str, error: String) -> Receipt {
    Receipt {
        agent,
        text: text.to_owned(),
        ok: false,
        notices: vec![],
        error: Some(error),
    }
}

fn split_key(key: &str) -> Result<(&str, &str)> {
    let Some((host, sid)) = key.split_once('/') else {
        return Err(Error::Invalid(format!(
            "session must be HOST/SESSION, got {key}"
        )));
    };
    if host.is_empty() || sid.is_empty() || sid.contains('/') {
        return Err(Error::Invalid(format!(
            "session must be HOST/SESSION, got {key}"
        )));
    }
    Ok((host, sid))
}

fn dedup_sessions(raw: &[String]) -> Result<Vec<String>> {
    if raw.is_empty() {
        return Err(Error::Invalid("name at least one session".into()));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for key in raw {
        let _ = split_key(key)?;
        if seen.insert(key.clone()) {
            out.push(key.clone());
        }
    }
    if out.len() > MAX_TARGETS {
        return Err(Error::Limit(format!(
            "at most {MAX_TARGETS} sessions at once"
        )));
    }
    Ok(out)
}

fn collect_cancel_refs(input: &ActInput) -> Result<Vec<TaskRef>> {
    let mut refs: Vec<TaskRef> = vec![];
    if !input.items.is_empty() {
        for item in &input.items {
            let _ = split_key(&item.session)?;
            if !is_safe_task_id(item.task_id.trim()) {
                return Err(Error::Invalid("invalid task_id".into()));
            }
            refs.push(TaskRef {
                session: item.session.clone(),
                task_id: item.task_id.trim().to_owned(),
            });
        }
    } else if let Some(tid) = &input.task_id {
        if !is_safe_task_id(tid.trim()) {
            return Err(Error::Invalid("invalid task_id".into()));
        }
        let sessions = dedup_sessions(&input.sessions)?;
        if sessions.len() != 1 {
            return Err(Error::Invalid(
                "cancel with task_id applies to one session".into(),
            ));
        }
        refs.push(TaskRef {
            session: sessions[0].clone(),
            task_id: tid.trim().to_owned(),
        });
    } else {
        return Err(Error::Invalid(
            "cancel requires task_id (with one session) or items".into(),
        ));
    }
    if refs.len() > MAX_TARGETS {
        return Err(Error::Limit(format!(
            "at most {MAX_TARGETS} messages canceled at once"
        )));
    }
    Ok(refs)
}

fn group_by_host(sessions: &[String]) -> HashMap<String, Vec<(String, String)>> {
    let mut by_host: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for key in sessions {
        if let Ok((host, sid)) = split_key(key) {
            by_host
                .entry(host.to_owned())
                .or_default()
                .push((key.clone(), sid.to_owned()));
        }
    }
    by_host
}

fn find_task<'a>(tasks: &'a [ParsedTask], wanted: &str) -> Result<&'a ParsedTask> {
    if let Some(exact) = tasks.iter().find(|t| t.item.id == wanted) {
        return Ok(exact);
    }
    let matches: Vec<&ParsedTask> = tasks
        .iter()
        .filter(|t| t.item.id.starts_with(wanted))
        .collect();
    match matches.as_slice() {
        [one] => Ok(one),
        [] => Err(Error::Invalid(format!("no mail message {wanted}"))),
        many => Err(Error::Invalid(format!(
            "{} messages start with {wanted}; give more of the id",
            many.len()
        ))),
    }
}

/// Resolve `HOST/SESSION`, `HOST/TITLE`, or a unique title against a board.
pub fn resolve(board: &MailBoard, name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(Error::Invalid("session name cannot be empty".into()));
    }
    if let Some(mb) = board.mailboxes.iter().find(|m| m.key == name) {
        return Ok(mb.key.clone());
    }
    if let Some((host, title)) = name.split_once('/') {
        let hits: Vec<&Mailbox> = board
            .mailboxes
            .iter()
            .filter(|m| m.host == host && (m.id == title || m.title.eq_ignore_ascii_case(title)))
            .collect();
        return match hits.as_slice() {
            [one] => Ok(one.key.clone()),
            [] => Ok(name.to_owned()),
            many => Err(Error::Invalid(format!(
                "{name} matches {} mailboxes on {host}; use HOST/SESSION",
                many.len()
            ))),
        };
    }
    let hits: Vec<&Mailbox> = board
        .mailboxes
        .iter()
        .filter(|m| m.title.eq_ignore_ascii_case(name) || m.id == name)
        .collect();
    match hits.as_slice() {
        [one] => Ok(one.key.clone()),
        [] => Err(Error::Invalid(format!("no active mailbox named {name}"))),
        many => Err(Error::Invalid(format!(
            "{name} matches {} mailboxes ({}); use HOST/SESSION",
            many.len(),
            many.iter()
                .map(|m| m.key.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_classifies_held_expired_canceled_and_read_correctly() {
        let now = 2_000_000;
        let doc = json!({
            "next": 6,
            "tasks": {
                "t1": {"id": "t1", "n": 1, "at": 1_000_000, "updatedAt": 1_000_000, "deliver": "now", "submission": 4, "text": "waking read", "from": {"name": "ctrl"}},
                "t2": {"id": "t2", "n": 2, "at": 1_200_000, "updatedAt": 1_200_000, "deliver": "next-turn", "text": "still held", "from": {"name": "planner"}},
                "t3": {"id": "t3", "n": 3, "at": 1_300_000, "updatedAt": 1_300_000, "deliver": "next-turn", "expiresAt": 1_500_000, "text": "past expiry", "from": {"name": "cron"}},
                "t4": {"id": "t4", "n": 4, "at": 1_400_000, "updatedAt": 1_400_000, "deliver": "next-turn", "ended": "canceled", "text": "dropped", "from": {"name": "spam"}},
                "t5": {"id": "t5", "n": 5, "at": 1_900_000, "updatedAt": 1_900_000, "deliver": "next-turn", "expiresAt": 2_500_000, "text": "future expiry", "from": {"name": "builder"}},
            }
        });
        let row = json!({"id": "chord-1", "title": "notes", "profile": "personal", "cwd": "/work/notes", "activeAt": 1_000_000, "liveWork": false});
        let mb = build_mailbox("vega", &row, &doc, now).expect("mailbox");
        assert_eq!(mb.pending, 2);
        assert!(mb.idle_pending);
        assert_eq!(mb.non_waking_pending, 2);
        assert_eq!(mb.waking_count, 1);
        assert_eq!(mb.read, 1);
        assert_eq!(mb.canceled, 1);
        assert_eq!(mb.expired, 1);
        assert_eq!(mb.total, 5);
        assert_eq!(mb.oldest_pending_at_ms, Some(1_200_000));
        assert_eq!(mb.newest_pending_at_ms, Some(1_900_000));
        assert_eq!(mb.senders, vec!["builder", "planner"]);
        // Held items come first, newest first.
        assert_eq!(mb.items[0].id, "t5");
        assert_eq!(mb.items[0].state, "held");
        assert_eq!(mb.items[1].id, "t2");
        assert_eq!(mb.items[1].state, "held");
    }

    #[test]
    fn sanitize_strips_controls_and_bidi_while_keeping_newlines_and_tabs() {
        let dirty = "hello\x1b[31m\tworld\nline\u{202E}two\x07";
        let clean = sanitize_mail_text(dirty);
        assert_eq!(clean, "hello [31m\tworld\nline two ");
    }

    #[test]
    fn safe_task_id_rejects_spaces_slashes_and_controls() {
        assert!(is_safe_task_id("af9d4b20-73dd-41b2-af2f-4024899601c2"));
        assert!(!is_safe_task_id(""));
        assert!(!is_safe_task_id("id with space"));
        assert!(!is_safe_task_id("id\n/other"));
        assert!(!is_safe_task_id("../etc"));
    }
}
