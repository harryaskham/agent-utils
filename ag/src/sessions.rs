//! The fleet's pi-daemon sessions and the runtime settings each one keeps:
//! its model and thinking level, how full its context is and where it
//! compacts, and whether it paints visual thoughts. Read over each node's
//! `/chord` (`sessions.list` with models, `session.usage`, module state).
//!
//! A change is the session's own: `conversation.configure` for the model and
//! thinking level, `conversation.compact`, and agent-utils' `/context` and
//! `/thoughts` commands. A command is submitted only to a session that lists
//! it, so it never reaches an agent as a prompt.
use crate::{
    Error, Result,
    chord::{Chord, Details, MAX_BATCH, Pace},
    config::Host,
    paratenic::{self, Endpoint},
    stopped::{self, Ending, Stopped},
    switchboard::{Receipt, SendReceipt, agent_key},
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
/// Characters of a visual-thoughts style.
pub const MAX_STYLE: usize = 300;
/// A context limit is at least this many tokens (agent-utils' own floor).
pub const MIN_LIMIT: u64 = 20_000;
/// The longest title a session is given.
pub const MAX_TITLE: usize = 200;
/// The longest message sent to sessions.
pub const MAX_MESSAGE: usize = 8_000;
/// What an action is: see [`ActInput`].
pub const ACTIONS: [&str; 7] = [
    "message", "continue", "leave", "stop", "jobs", "archive", "rename",
];
/// Sessions of one node asked for what a rule wants to know of them (their
/// model, what they hold) in one go: each is answered by its own worker.
pub const RULE_READS: usize = 48;
/// Turns read of one node on each watched read, to say how an agent stopped:
/// a whole turn can be most of a megabyte.
const ENDINGS_EVERY_READ: usize = 6;
/// Turns asked for at once.
const ENDINGS_AT_ONCE: usize = 3;
const NODE_TIMEOUT: Duration = Duration::from_secs(60);
/// A node that failed is not tried again before this, and then briefly.
const RETRY_MS: u64 = 60_000;
/// A profile's models and commands are read again after this.
const CATALOGUE_MS: u64 = 5 * 60_000;
/// Recheck unchanged measurements after at least this many dashboard reads.
const USAGE_EVERY: u64 = 6;
/// The receipt of a change to what was so already.
const ALREADY: &str = "already so";
/// Why an undo leaves a session as it is.
const CHANGED: &str = "it has changed since, or can't be read";
const STATE_KIND: &str = "pi-daemon.module-state";
/// The module state of agent-utils' `visual-thoughts.mjs` and `context-limit.mjs`.
const THOUGHTS_STATE: &str = "visual-thoughts";
const CONTEXT_STATE: &str = "context-limit";
const CACOPHONY_STATE: &str = "cacophony";
const REGISTER: &str = "caco-agent-register";
const DEREGISTER: &str = "caco-agent-deregister";
/// Module commands a change may send.
pub const COMMANDS: [&str; 4] = ["context", "thoughts", REGISTER, DEREGISTER];
/// Thinking levels pi-daemon knows; a model has some of them.
pub const THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// ---------------------------------------------------------------------------
// The model.

/// A model a node's sessions can run.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Model {
    /// `provider/model`.
    pub id: String,
    pub name: String,
    /// The thinking levels it has.
    pub thinking: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<u64>,
}

/// A session's context: how full it is and where it compacts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Context {
    /// Tokens in it now; none when unmeasured (right after a compaction).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    /// The model's window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<u64>,
    /// Where the session compacts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compact_at: Option<u64>,
    /// The session's own limit (`/context`), when it set one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
}

/// A session's visual thoughts (`/thoughts`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Thoughts {
    /// `on`, `off` or `auto` (the node's own setting decides).
    pub choice: String,
    /// The session's own style; empty: none, whatever the node's settings say.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    /// What else the session set for itself (`/thoughts <setting> <value>`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub own: Vec<String>,
}
impl Default for Thoughts {
    fn default() -> Self {
        Self {
            choice: "auto".into(),
            style: None,
            own: vec![],
        }
    }
}

/// What a session is to Cacophony.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Cacophony {
    /// `visiting` (registered from the session: `/caco-agent-register`, or
    /// its first run), `managed` (Cacophony's own agent: Cacophony keeps its
    /// own record of the agent's model, which a change made here does not
    /// touch), or `deregistered` (the operator removed its registration: it
    /// stays unregistered until it is registered again).
    pub kind: String,
    /// The agent's id (`visiting-…`).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub agent: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub project: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Session {
    /// `HOST/SESSION`: how a change addresses it.
    pub key: String,
    pub host: String,
    pub id: String,
    pub title: String,
    pub profile: String,
    pub cwd: String,
    /// The project its directory belongs to: `owner/repo` where its remote
    /// says one, else the checkout's root.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub project: String,
    /// The agent is working now.
    pub working: bool,
    pub active_at_ms: u64,
    /// Working or active within the configured Recent window.
    #[serde(default)]
    pub recent: bool,
    /// It stopped short: why, and its last words. None: it works, it
    /// finished, or its last turn has not been read (`endings_pending`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<Stopped>,
    /// `provider/model`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    /// Per-session settings have not yet been read from the worker.
    #[serde(default)]
    pub settings_pending: bool,
    /// The token measurement is not available yet.
    #[serde(default)]
    pub context_pending: bool,
    pub context: Context,
    pub thoughts: Thoughts,
    /// None: it is no Cacophony agent, and nothing says it should stay so.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cacophony: Option<Cacophony>,
    /// The module commands its profile has, of `context`, `thoughts`,
    /// `caco-agent-register` and `caco-agent-deregister`.
    pub commands: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Node {
    pub host: String,
    /// `ok`, `offline` (not reachable: quiet), `error`, or `none` (no pi-daemon configured).
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Sessions listed.
    pub sessions: usize,
    /// Legacy count; idle sessions are no longer skipped.
    pub skipped: usize,
    /// The models its sessions can run, by id (see [`Sessions::models`]).
    pub models: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Sessions {
    pub nodes: Vec<Node>,
    /// By node, then title.
    pub sessions: Vec<Session>,
    /// Every model some node lists.
    pub models: Vec<Model>,
    pub working: usize,
    /// Agents that stopped lately whose last turn has not been read yet.
    #[serde(default)]
    pub endings_pending: usize,
    /// A rule was asked for: sessions it can't tell yet, as their model or
    /// what they hold has not been read.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub untold: usize,
    /// The optional Recent filter, never a limit on discovery.
    pub window_minutes: u64,
    pub observed_ms: u64,
    pub observed_at: String,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

// ---------------------------------------------------------------------------
// What pi-daemon and the modules say.

fn number(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(n) => n
            .as_u64()
            .or_else(|| n.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64)),
        _ => None,
    }
}

fn row_text(row: &Value, key: &str) -> String {
    row.get(key)
        .and_then(Value::as_str)
        .map(|s| crate::terminal_text(s).chars().take(240).collect())
        .unwrap_or_default()
}

/// `provider/model` → its parts.
pub fn model_parts(id: &str) -> Result<(&str, &str)> {
    id.split_once('/')
        .filter(|(provider, model)| {
            !provider.is_empty()
                && !model.is_empty()
                && id.len() <= 200
                && !id.chars().any(|c| c.is_control() || c.is_whitespace())
        })
        .ok_or_else(|| Error::Invalid(format!("a model is PROVIDER/MODEL: {id:?}")))
}

/// A catalogue row's model as `provider/model`: pi-daemon gives the text, or
/// `{provider, modelId}`.
pub fn model_ref(value: Option<&Value>) -> Option<String> {
    let id = match value? {
        Value::String(text) => text.trim().to_owned(),
        Value::Object(map) => format!(
            "{}/{}",
            map.get("provider").and_then(Value::as_str)?,
            map.get("modelId").and_then(Value::as_str)?
        ),
        _ => return None,
    };
    model_parts(&id).is_ok().then_some(id)
}

/// `session.models`: the models a session can run.
pub fn models_from(result: &Value) -> Vec<Model> {
    result
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let id = model_ref(Some(item))?;
            Some(Model {
                name: row_text(item, "name"),
                thinking: item
                    .get("thinkingLevels")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|level| THINKING_LEVELS.contains(level))
                    .map(str::to_owned)
                    .collect(),
                window: number(item.get("contextWindow")).filter(|w| *w > 0),
                id,
            })
        })
        .collect()
}

/// `session.usage`: the context as measured, its window and where it compacts.
pub fn context_from(usage: &Value) -> Context {
    let context = usage.get("context");
    let measured = context.and_then(|c| c.get("state")).and_then(Value::as_str) == Some("measured");
    Context {
        tokens: number(context.and_then(|c| c.get("tokens"))).filter(|_| measured),
        window: number(context.and_then(|c| c.get("contextWindow"))).filter(|w| *w > 0),
        compact_at: number(usage.get("compaction").and_then(|c| c.get("compactAt")))
            .filter(|at| *at > 0),
        limit: None,
    }
}

/// The session's own limit in `context-limit`'s module state.
pub fn limit_from(state: &Value) -> Option<u64> {
    number(state.get("values").and_then(|v| v.get("limit"))).filter(|limit| *limit > 0)
}

/// `visual-thoughts`' module state: the session's choice and its own settings.
/// Settings saved before the module's first reset (no `epoch`) are dropped, as
/// the module drops them.
pub fn thoughts_from(state: &Value) -> Thoughts {
    let Some(saved) = state.get("values").and_then(|v| v.get("settings")) else {
        return Thoughts::default();
    };
    let choice = match saved.get("choice").and_then(Value::as_str) {
        Some(choice @ ("on" | "off" | "auto")) => choice,
        _ => match saved.get("enabled").and_then(Value::as_bool) {
            Some(true) => "on",
            Some(false) => "off",
            None => "auto",
        },
    };
    let own = saved
        .get("overrides")
        .and_then(Value::as_object)
        .filter(|_| number(saved.get("epoch")).unwrap_or(0) >= 1);
    let style = own
        .and_then(|map| map.get("style"))
        .and_then(Value::as_str)
        .map(|s| crate::terminal_text(s).chars().take(MAX_STYLE).collect());
    let mut rest: Vec<String> = own
        .into_iter()
        .flat_map(|map| map.keys())
        .filter(|key| key.as_str() != "style" && key.len() <= 64)
        .map(|key| crate::terminal_text(key))
        .take(32)
        .collect();
    rest.sort();
    Thoughts {
        choice: choice.to_owned(),
        style,
        own: rest,
    }
}

/// The Cacophony agent a session is by where it runs: Cacophony runs each
/// agent as the session named by its id, in
/// `…/.cacophony/agents/PROJECT/ID/checkout`. Both agree, or it is someone's
/// own session in an agent's checkout.
pub fn managed(cwd: &str, id: &str) -> Option<Cacophony> {
    let (_, rest) = cwd.rsplit_once("/.cacophony/agents/")?;
    let mut parts = rest.trim_end_matches('/').split('/');
    let (project, agent, checkout) = (parts.next()?, parts.next()?, parts.next()?);
    (parts.next().is_none() && checkout == "checkout" && !project.is_empty() && agent == id).then(
        || Cacophony {
            kind: "managed".into(),
            project: project.to_owned(),
            agent: agent.to_owned(),
        },
    )
}

/// What a session is to Cacophony, from the cacophony module's state: the
/// visitor it registered as (`identity`), the managed agent its variables
/// name (`agent`), or that the operator deregistered it (`deregistered`).
/// Without any of them, what its directory says ([`managed`]).
pub fn cacophony_from(state: &Value, cwd: &str, id: &str) -> Option<Cacophony> {
    let values = state.get("values");
    let text = |of: Option<&Value>, key: &str| -> String {
        of.and_then(|v| v.get(key))
            .and_then(Value::as_str)
            .map(|t| crate::terminal_text(t.trim()).chars().take(120).collect())
            .unwrap_or_default()
    };
    let part = |key: &str| values.and_then(|v| v.get(key)).filter(|v| v.is_object());
    let named = |kind: &str, of: Option<&Value>| {
        Some(Cacophony {
            kind: kind.into(),
            agent: text(of, "agentId"),
            project: text(of, "project"),
        })
        .filter(|c| !c.agent.is_empty())
    };
    // A receipt belongs to the session it names.
    let identity = part("identity").filter(|i| {
        i.get("sessionId")
            .and_then(Value::as_str)
            .is_none_or(|s| s == id)
    });
    named("visiting", identity)
        .or_else(|| named("managed", part("agent")))
        .or_else(|| managed(cwd, id))
        .or_else(|| {
            part("deregistered").map(|_| Cacophony {
                kind: "deregistered".into(),
                ..Cacophony::default()
            })
        })
}

/// A context limit as `/context` takes it: `500k`, `1.2m`, `350000`; `off`
/// (also `none`, `0`) removes it.
pub fn parse_limit(text: &str) -> Result<Option<u64>> {
    let value = text.trim().to_ascii_lowercase();
    if matches!(value.as_str(), "off" | "none" | "0") {
        return Ok(None);
    }
    let not = || Error::Invalid(format!("not a context limit: {text:?} (500k, 1.2m or off)"));
    let (digits, unit) = match value.strip_suffix('k') {
        Some(digits) => (digits, 1_000.0),
        None => match value.strip_suffix('m') {
            Some(digits) => (digits, 1_000_000.0),
            None => (value.as_str(), 1.0),
        },
    };
    let digits = digits.trim_end();
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return Err(not());
    }
    let limit = (digits.parse::<f64>().map_err(|_| not())? * unit).round();
    if !limit.is_finite() || limit < MIN_LIMIT as f64 || limit > 1e10 {
        return Err(Error::Invalid(format!(
            "a context limit is at least {} tokens",
            format_tokens(MIN_LIMIT)
        )));
    }
    Ok(Some(limit as u64))
}

/// 500000 → `500k`, 1200000 → `1.2M`.
pub fn format_tokens(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        let text = format!("{:.2}", tokens as f64 / 1_000_000.0);
        format!("{}M", text.trim_end_matches('0').trim_end_matches('.'))
    } else if tokens >= 1_000 {
        format!("{}k", (tokens as f64 / 1_000.0).round() as u64)
    } else {
        tokens.to_string()
    }
}

// ---------------------------------------------------------------------------
// A change.

/// What to change, for which sessions. Each field left out stays as it is.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SetInput {
    /// Sessions to change: `HOST/SESSION` keys (as [`Sessions`] lists them).
    pub sessions: Vec<String>,
    /// `provider/model`, one of the node's models.
    pub model: Option<String>,
    /// A thinking level the model has: off, minimal, low, medium, high, xhigh, max.
    pub thinking: Option<String>,
    /// The context limit: `500k`, `1.2m`; `off` removes it.
    pub context: Option<String>,
    /// Compact the conversation now.
    pub compact: bool,
    /// Visual thoughts: `on`, `off` or `auto`.
    pub thoughts: Option<String>,
    /// The session's visual-thoughts style; empty: none.
    pub thoughts_style: Option<String>,
    /// `register` (as a Cacophony visiting agent, in the project its
    /// checkout's git remotes match) or `deregister` (it then stays
    /// unregistered until registered again).
    pub cacophony: Option<String>,
    /// Required: this changes what agents on other machines run on and cost.
    pub confirmed: bool,
}

/// One part of a change, as it is applied to a session.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Configure {
        model: Option<String>,
        thinking: Option<String>,
    },
    Context(Option<u64>),
    Thoughts(String),
    Style(String),
    /// Register as a Cacophony visiting agent (true), or deregister.
    Cacophony(bool),
    Compact,
    /// End the turn in progress.
    Stop,
    /// Stop its background jobs.
    Jobs,
    Archive,
    /// Undoes [`Step::Archive`].
    Unarchive,
    Rename(String),
    /// "continue", to an agent that is not working.
    Continue,
    /// Leave it as it stopped: pi-daemon's read mark, until it next works.
    Leave,
    /// A message for the agent; `steer`: a working agent reads it at its
    /// next step, else after its turn.
    Message {
        text: String,
        steer: bool,
    },
}
impl Step {
    /// How a receipt names it: the command as sent, or what was set.
    pub fn text(&self) -> String {
        match self {
            Step::Configure { model, thinking } => [
                model.as_ref().map(|m| format!("model {m}")),
                thinking.as_ref().map(|t| format!("thinking {t}")),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" · "),
            Step::Context(Some(limit)) => format!("/context {limit}"),
            Step::Context(None) => "/context off".into(),
            Step::Thoughts(choice) => format!("/thoughts {choice}"),
            Step::Style(style) if style.is_empty() => "/thoughts style none".into(),
            Step::Style(style) => format!("/thoughts style {style}"),
            Step::Cacophony(true) => format!("/{REGISTER}"),
            Step::Cacophony(false) => format!("/{DEREGISTER}"),
            Step::Compact => "compact".into(),
            Step::Stop => "stop".into(),
            Step::Jobs => "/jobs kill all".into(),
            Step::Archive => "archive".into(),
            Step::Unarchive => "bring back from the archive".into(),
            Step::Rename(title) => format!("rename {title}"),
            Step::Continue => "continue".into(),
            Step::Leave => "leave".into(),
            Step::Message { .. } => "message".into(),
        }
    }
    /// The slash command a message names, if it starts with one.
    fn slash(&self) -> Option<&str> {
        match self {
            Step::Message { text, .. } => text
                .strip_prefix('/')
                .map(|rest| rest.split_whitespace().next().unwrap_or_default()),
            _ => None,
        }
    }
    /// The module command it submits, if it is one.
    fn command(&self) -> Option<&'static str> {
        match self {
            Step::Context(_) => Some("context"),
            Step::Thoughts(_) | Step::Style(_) => Some("thoughts"),
            Step::Cacophony(true) => Some(REGISTER),
            Step::Cacophony(false) => Some(DEREGISTER),
            _ => None,
        }
    }
}

/// The parts of a change, in the order they are applied: the model and
/// thinking level, the context limit, visual thoughts, the Cacophony
/// registration, then compaction.
pub fn steps(input: &SetInput) -> Result<Vec<Step>> {
    if input.sessions.is_empty() || input.sessions.len() > MAX_TARGETS {
        return Err(Error::Invalid(format!("address 1–{MAX_TARGETS} sessions")));
    }
    for key in &input.sessions {
        agent_key(key)?;
    }
    let mut out = vec![];
    let model = input.model.as_deref().map(str::trim);
    if let Some(model) = model {
        model_parts(model)?;
    }
    let thinking = input.thinking.as_deref().map(str::trim);
    if let Some(level) = thinking {
        if !THINKING_LEVELS.contains(&level) {
            return Err(Error::Invalid(format!(
                "thinking is one of {}",
                THINKING_LEVELS.join(", ")
            )));
        }
    }
    if model.is_some() || thinking.is_some() {
        out.push(Step::Configure {
            model: model.map(str::to_owned),
            thinking: thinking.map(str::to_owned),
        });
    }
    if let Some(limit) = &input.context {
        out.push(Step::Context(parse_limit(limit)?));
    }
    if let Some(choice) = input.thoughts.as_deref().map(str::trim) {
        if !matches!(choice, "on" | "off" | "auto") {
            return Err(Error::Invalid("thoughts is on, off or auto".into()));
        }
        out.push(Step::Thoughts(choice.to_owned()));
    }
    if let Some(style) = &input.thoughts_style {
        // As the command reads it: words, one space apart.
        let style = style.split_whitespace().collect::<Vec<_>>().join(" ");
        if style.chars().count() > MAX_STYLE || style.chars().any(char::is_control) {
            return Err(Error::Invalid(format!(
                "a style is one line of at most {MAX_STYLE} characters"
            )));
        }
        // `none` is how the command spells no style.
        out.push(Step::Style(
            if matches!(
                style.to_ascii_lowercase().as_str(),
                "none" | "off" | "clear" | "-"
            ) {
                String::new()
            } else {
                style
            },
        ));
    }
    match input.cacophony.as_deref().map(str::trim) {
        None => {}
        Some("register") => out.push(Step::Cacophony(true)),
        Some("deregister") => out.push(Step::Cacophony(false)),
        Some(_) => return Err(Error::Invalid("cacophony is register or deregister".into())),
    }
    if input.compact {
        out.push(Step::Compact);
    }
    if out.is_empty() {
        return Err(Error::Invalid(
            "nothing to change: give model, thinking, context, thoughts, thoughts_style, cacophony or compact"
                .into(),
        ));
    }
    Ok(out)
}

/// Something to do to sessions that is not a setting.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct ActInput {
    /// Sessions to address: `HOST/SESSION` keys (as [`Sessions`] lists them).
    pub sessions: Vec<String>,
    /// `message` (send `text` to their agents), `continue` (tell one that
    /// stopped to go on; refused by one that works), `leave` (it may stay
    /// stopped: not shown first until it next works), `stop` (end the turn in
    /// progress), `jobs` (stop their background jobs), `archive`, `rename`
    /// (one session, to `title`), or `undo` (the change `text` names, or the
    /// last; no sessions).
    pub action: String,
    /// `message`: what to send. Text starting with a session's own command
    /// (`/loop 10m …`, a skill, a prompt template) runs it there.
    pub text: Option<String>,
    /// `message`, to an agent that is working: `steer` (the default: it reads
    /// it at its next step) or `queue` (after its turn).
    pub when_busy: Option<String>,
    /// `rename`: the new title.
    pub title: Option<String>,
    /// Required: this interrupts or instructs agents on other machines.
    pub confirmed: bool,
}

/// What an action comes to: one step, checked.
pub fn actions(input: &ActInput) -> Result<Vec<Step>> {
    if input.sessions.is_empty() || input.sessions.len() > MAX_TARGETS {
        return Err(Error::Invalid(format!("address 1–{MAX_TARGETS} sessions")));
    }
    for key in &input.sessions {
        agent_key(key)?;
    }
    let action = input.action.trim();
    let only = |field: &str, given: bool, with: &str| match given && action != with {
        true => Err(Error::Invalid(format!("{field} goes with action {with}"))),
        false => Ok(()),
    };
    only("text", input.text.is_some(), "message")?;
    only("when_busy", input.when_busy.is_some(), "message")?;
    only("title", input.title.is_some(), "rename")?;
    Ok(vec![match action {
        "continue" => Step::Continue,
        "leave" => Step::Leave,
        "stop" => Step::Stop,
        "jobs" => Step::Jobs,
        "archive" => Step::Archive,
        "rename" => {
            if input.sessions.len() != 1 {
                return Err(Error::Invalid("rename one session at a time".into()));
            }
            let title = input
                .title
                .as_deref()
                .unwrap_or_default()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if title.is_empty()
                || title.chars().count() > MAX_TITLE
                || title.chars().any(char::is_control)
            {
                return Err(Error::Invalid(format!(
                    "a title is one line of 1–{MAX_TITLE} characters"
                )));
            }
            Step::Rename(title)
        }
        "message" => {
            let text = input.text.as_deref().unwrap_or_default().trim();
            if text.is_empty() || text.chars().count() > MAX_MESSAGE || text.contains('\0') {
                return Err(Error::Invalid(format!(
                    "a message is 1–{MAX_MESSAGE} characters of text"
                )));
            }
            if text.starts_with('!') {
                return Err(Error::Invalid(
                    "a message cannot start with !: shell commands are not sent".into(),
                ));
            }
            let steer = match input.when_busy.as_deref().map(str::trim) {
                None | Some("steer") => true,
                Some("queue") => false,
                Some(_) => return Err(Error::Invalid("when_busy is steer or queue".into())),
            };
            Step::Message {
                text: text.to_owned(),
                steer,
            }
        }
        _ => {
            return Err(Error::Invalid(format!(
                "action is one of {}",
                ACTIONS.join(", ")
            )));
        }
    }])
}

/// Whether what a command answered says it refused.
fn refused(command: &str, notices: &[String]) -> bool {
    notices.iter().any(|notice| match command {
        "context" => notice.starts_with("Not a limit") || notice.starts_with("A context limit"),
        REGISTER | DEREGISTER => {
            notice.contains(" failed: ")
                || notice.starts_with("Usage:")
                || notice.starts_with("Cacophony is disabled")
                || notice.contains(" needs pi-daemon")
                || notice.starts_with("This session is a managed")
        }
        _ => {
            notice.starts_with("/thoughts:")
                || notice.starts_with("Usage:")
                || notice.starts_with("visual thoughts: no session")
        }
    })
}

/// What a command said (`notices`), bounded and safe to print.
fn notices_of(result: &Value) -> Vec<String> {
    result
        .get("notices")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(8)
        .map(|n| crate::terminal_text(n).chars().take(2000).collect())
        .collect()
}

fn request_id() -> String {
    format!("ag-sessions-{}", uuid::Uuid::new_v4().simple())
}

/// A session a change addresses, as last read.
#[derive(Clone, Debug)]
struct Target {
    key: String,
    id: String,
    profile: String,
    model: Option<String>,
    thinking: Option<String>,
    /// What it is to Cacophony: `visiting`, `managed`, `deregistered`.
    cacophony: Option<String>,
}
impl Target {
    fn managed(&self) -> bool {
        self.cacophony.as_deref() == Some("managed")
    }
}

fn receipt(target: &Target, step: &Step, outcome: Result<Vec<String>>) -> Receipt {
    let (ok, notices, error) = match outcome {
        Ok(notices) => (true, notices, None),
        Err(error) => (false, vec![], Some(error.to_string())),
    };
    Receipt {
        agent: target.key.clone(),
        text: step.text(),
        ok,
        notices,
        error,
    }
}

/// The model and thinking level a change comes to for one session, checked
/// against what its profile can run; `None`: it is already there.
fn configure(
    target: &Target,
    model: Option<&str>,
    thinking: Option<&str>,
    models: &[Model],
) -> Result<Option<Value>> {
    let wanted = model.or(target.model.as_deref());
    let entry = wanted.and_then(|id| models.iter().find(|m| m.id == id));
    if let Some(model) = model {
        if entry.is_none() {
            return Err(Error::Invalid(format!(
                "{model} is not a model of its {} profile there",
                target.profile
            )));
        }
    }
    if let (Some(level), Some(entry)) = (thinking, entry) {
        if !entry.thinking.is_empty() && !entry.thinking.iter().any(|l| l == level) {
            return Err(Error::Invalid(format!(
                "{} has no thinking level {level} ({})",
                entry.id,
                entry.thinking.join(", ")
            )));
        }
    }
    let same_model = model.is_none_or(|m| target.model.as_deref() == Some(m));
    let same_level = thinking.is_none_or(|t| target.thinking.as_deref() == Some(t));
    if same_model && same_level {
        return Ok(None);
    }
    let mut change = json!({ "sessionId": target.id });
    if let Some(model) = model.filter(|_| !same_model) {
        let (provider, id) = model_parts(model)?;
        change["model"] = json!({ "provider": provider, "modelId": id });
    }
    if let Some(level) = thinking.filter(|_| !same_level) {
        change["thinkingLevel"] = json!(level);
    }
    Ok(Some(change))
}

/// Apply a change to one node's sessions on one connection: each session in
/// turn, each part in order. A part that fails does not stop the others.
async fn set_node(endpoint: &Endpoint, targets: &[Target], steps: &[Step]) -> Vec<Receipt> {
    let all_failed = |error: String| -> Vec<Receipt> {
        targets
            .iter()
            .flat_map(|target| {
                steps
                    .iter()
                    .map(|step| receipt(target, step, Err(Error::Transport(error.clone()))))
            })
            .collect()
    };
    let mut chord = match Chord::connect(endpoint).await {
        Ok(chord) => chord,
        Err(error) => return all_failed(error.to_string()),
    };
    // What each profile can run, when a model or thinking level changes.
    let mut models: HashMap<String, std::result::Result<Vec<Model>, String>> = HashMap::new();
    if steps.iter().any(|s| matches!(s, Step::Configure { .. })) {
        for target in targets {
            if models.contains_key(&target.profile) {
                continue;
            }
            let listed = chord
                .call("session.models", json!({ "sessionId": target.id }))
                .await
                .map(|result| models_from(&result))
                .map_err(|e| format!("cannot read its models: {e}"));
            models.insert(target.profile.clone(), listed);
        }
    }
    let commands = steps
        .iter()
        .any(|s| s.command().is_some() || s.slash().is_some());
    let mut receipts = vec![];
    for target in targets {
        // A command goes only where the session lists it.
        let listed = match commands {
            true => Some(
                chord
                    .command_kinds(&target.id)
                    .await
                    .map_err(|e| format!("cannot read its commands: {e}")),
            ),
            false => None,
        };
        for step in steps {
            let outcome = match step {
                Step::Configure { model, thinking } => match &models[&target.profile] {
                    Err(error) => Err(Error::Transport(error.clone())),
                    Ok(models) => {
                        match configure(target, model.as_deref(), thinking.as_deref(), models) {
                            Err(error) => Err(error),
                            Ok(None) => Ok(vec![ALREADY.to_owned()]),
                            Ok(Some(change)) => chord
                                .call("conversation.configure", change)
                                .await
                                .map(|_| match (target.managed(), model) {
                                    (true, Some(_)) => {
                                        vec!["Cacophony still records its old model".to_owned()]
                                    }
                                    _ => vec![],
                                }),
                        }
                    }
                },
                Step::Compact => chord
                    .call("conversation.compact", json!({ "sessionId": target.id }))
                    .await
                    .map(|_| vec!["compaction started".to_owned()]),
                Step::Stop => chord
                    .call("conversation.abort", json!({ "sessionId": target.id }))
                    .await
                    .map(|_| vec![]),
                // pi-daemon's own command: it runs whatever the session is doing.
                Step::Jobs => chord
                    .call(
                        "conversation.command",
                        json!({ "sessionId": target.id, "requestId": request_id(), "text": step.text() }),
                    )
                    .await
                    .map(|result| notices_of(&result)),
                Step::Archive => chord
                    .call(
                        "session.mark",
                        json!({ "sessionId": target.id, "isArchived": true }),
                    )
                    .await
                    .map(|_| vec![]),
                Step::Unarchive => chord
                    .call(
                        "session.mark",
                        json!({ "sessionId": target.id, "isArchived": false }),
                    )
                    .await
                    .map(|_| vec![]),
                // Whoever got there first has it working: nothing is added.
                Step::Continue => chord
                    .call(
                        "conversation.submit",
                        json!({
                            "sessionId": target.id,
                            "requestId": request_id(),
                            "content": "continue",
                            "whenBusy": "reject",
                        }),
                    )
                    .await
                    .map(|_| vec![])
                    .map_err(|error| match error.to_string() {
                        said if said.contains("is busy") => {
                            Error::Invalid("it is already working".into())
                        }
                        _ => error,
                    }),
                Step::Leave => chord
                    .call(
                        "session.mark",
                        json!({ "sessionId": target.id, "isRead": true }),
                    )
                    .await
                    .map(|_| vec![]),
                Step::Rename(title) => chord
                    .call(
                        "session.rename",
                        json!({ "sessionId": target.id, "title": title }),
                    )
                    .await
                    .map(|_| vec![]),
                Step::Message { text, steer } => {
                    // Text that starts with a slash runs a command where the
                    // session has one of its own by that name (a module's, a
                    // skill, a prompt template); pi-daemon's own are not sent
                    // (they would reach the agent as text), nor are unknown
                    // ones (a mistyped command is no message).
                    let allowed = match (step.slash(), listed.as_ref()) {
                        (None, _) => Ok(()),
                        (Some(_), None) => Err(Error::Transport("its commands were not read".into())),
                        (Some(_), Some(Err(error))) => Err(Error::Transport(error.clone())),
                        (Some(name), Some(Ok(kinds))) => match kinds.get(name).map(String::as_str) {
                            None => Err(Error::Invalid(format!(
                                "/{name} is not a command in that session"
                            ))),
                            Some("builtin") => Err(Error::Invalid(format!(
                                "/{name} is pi-daemon's own command: it is not sent as a message"
                            ))),
                            Some(_) => Ok(()),
                        },
                    };
                    match allowed {
                        Err(error) => Err(error),
                        Ok(()) => chord
                            .call(
                                "conversation.submit",
                                json!({
                                    "sessionId": target.id,
                                    "requestId": request_id(),
                                    "content": text,
                                    "whenBusy": if *steer { "steer" } else { "followUp" },
                                }),
                            )
                            .await
                            .map(|result| notices_of(&result)),
                    }
                }
                // Cacophony's own agents are neither registered nor
                // deregistered from their sessions.
                Step::Cacophony(true) if target.managed() => {
                    Ok(vec!["a managed Cacophony agent already".to_owned()])
                }
                Step::Cacophony(false) if target.managed() => Err(Error::Invalid(
                    "a managed Cacophony agent is not deregistered here".into(),
                )),
                step => {
                    let name = step.command().expect("a module command");
                    match listed.as_ref().expect("commands were read") {
                        Err(error) => Err(Error::Transport(error.clone())),
                        Ok(listed) if !listed.contains_key(name) => Err(Error::Invalid(format!(
                            "/{name} is not a command in that session"
                        ))),
                        Ok(_) => chord
                            .run_command(&target.id, &step.text(), &request_id())
                            .await
                            .and_then(|notices| match refused(name, &notices) {
                                true => Err(Error::Invalid(
                                    notices.first().cloned().unwrap_or_default(),
                                )),
                                false => Ok(notices),
                            }),
                    }
                }
            };
            receipts.push(receipt(target, step, outcome));
        }
    }
    chord.close().await;
    receipts
}

// ---------------------------------------------------------------------------
// The fleet: connections and what was last read.

/// A profile's models and module commands, as last read.
struct Catalogue {
    read_ms: u64,
    models: Vec<Model>,
    commands: Vec<String>,
}

#[derive(Clone, Default)]
struct NodeRead {
    host: String,
    state: String,
    error: Option<String>,
    sessions: Vec<Session>,
    models: Vec<Model>,
    endings_pending: usize,
}

#[derive(Clone, Copy, PartialEq)]
enum Measurements<'a> {
    Selected(&'a HashSet<String>),
    Measured(&'a HashSet<String>), // Selected, and what each of them holds
    Full,                          // one-shot CLI / MCP snapshot
    Watched,                       // amortize transcript reads over dashboard updates
    Skip,                          // actions resolve against the plain catalogue only
    Endings,                       // the plain catalogue, and how every agent stopped
}

struct Usage {
    read: u64,
    active: u64,
    changed: Option<u64>,
    model: Option<String>,
    context: Context,
}

struct Link {
    /// When each session last changed, where its row says so (`changedAt`).
    changed: HashMap<String, u64>,
    chord: Option<Chord>,
    /// Not tried again before this (after a failure).
    retry_ms: u64,
    reads: u64,
    /// Recheck changed targets before filling the rest of the cache.
    dirty: HashSet<String>,
    settings: Details<Session>,
    urgent_usage: HashSet<String>,
    usage: HashMap<String, Usage>,
    // Failed reads also yield their spot to the next unmeasured session.
    failed_usage: HashMap<String, u64>,
    /// How each session's last turn ended, for the activity it was read at.
    endings: HashMap<String, (u64, Option<Ending>)>,
    catalogue: HashMap<String, Catalogue>,
    last: NodeRead,
}

pub struct Fleet {
    targets: Vec<(Host, Option<Endpoint>)>,
    window_minutes: u64,
    links: tokio::sync::Mutex<HashMap<String, Link>>,
    latest: Mutex<Option<Arc<Sessions>>>,
}

fn guard<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn document(session: &str, key: &str) -> (&'static str, Value) {
    (
        "session.document",
        json!({ "sessionId": session, "kind": STATE_KIND, "version": 1, "scope": "session", "key": key }),
    )
}

/// One node's live sessions with their settings.
async fn read_link(
    link: &mut Link,
    endpoint: &Endpoint,
    now_ms: u64,
    window_ms: u64,
    mode: Measurements<'_>,
) -> Result<(Vec<Session>, Vec<Model>)> {
    if link.chord.is_none() {
        link.chord = Some(if link.retry_ms > 0 {
            Chord::reconnect(endpoint).await?
        } else {
            Chord::connect(endpoint).await?
        });
    }
    let chord = link.chord.as_mut().expect("connected");
    link.reads += 1;
    let host = link.last.host.clone();

    // The plain catalogue, most recently active first.
    let working = |row: &Value| row.get("liveWork").and_then(Value::as_bool) == Some(true);
    const PAGE: usize = 16;
    let mut pages = HashMap::new();
    let plain = matches!(mode, Measurements::Skip | Measurements::Endings);
    let mut rows = if plain {
        chord.sessions(false).await?
    } else {
        chord.catalogue(false, PAGE * 12, Some(&mut pages)).await?
    };
    rows.retain(|row| row["isArchived"] != true);
    let id = |row: &Value| row["id"].as_str().unwrap_or_default().to_owned();
    // withModel looks up the agent *in every worker*, even for old sessions.
    // Enrich priority and rotating rows, matching by id in case a
    // row moved while we were reading. Never manufacture a cursor.
    let mut enriched = HashMap::new();
    if !plain {
        let mut chosen = match mode {
            Measurements::Selected(keys) | Measurements::Measured(keys) => rows
                .iter()
                .filter(|r| keys.contains(&format!("{host}/{}", id(r))))
                .collect(),
            _ => link.settings.plan(
                &rows,
                if mode == Measurements::Full {
                    usize::MAX
                } else {
                    32
                },
                Pace::SHOWN,
                |row, old| {
                    link.dirty.contains(row["id"].as_str().unwrap())
                        || old.is_some_and(|s| s.settings_pending)
                },
            ),
        };
        // Coalesce only adjacent chosen rows, never their archived or
        // unchanged neighbours. Cursors are opaque; sort within each page.
        chosen.sort_by_key(|row| &pages[row["id"].as_str().unwrap()]);
        let mut remaining = chosen.as_slice();
        while let Some(first) = remaining.first() {
            let (cursor, offset) = &pages[first["id"].as_str().unwrap()];
            let n = remaining
                .iter()
                .take(PAGE)
                .enumerate()
                .take_while(|(i, r)| {
                    let (other, pos) = &pages[r["id"].as_str().unwrap()];
                    other == cursor && *pos == offset + i
                })
                .count();
            let (run, rest) = remaining.split_at(n);
            remaining = rest;
            for item in chord.model_page((cursor.clone(), *offset), n).await? {
                let key = id(&item);
                if run.iter().any(|r| r["id"] == key) {
                    enriched.insert(key, item);
                }
            }
        }
    }

    // Each profile's models and commands, now and then.
    let mut profiles: Vec<(String, String)> = vec![];
    for row in rows
        .iter()
        .filter(|_| matches!(mode, Measurements::Full | Measurements::Watched))
    {
        let profile = row_text(row, "profile");
        let stale = link
            .catalogue
            .get(&profile)
            .is_none_or(|c| now_ms.saturating_sub(c.read_ms) > CATALOGUE_MS);
        if stale && !profiles.iter().any(|(name, _)| *name == profile) {
            profiles.push((profile, id(row)));
        }
    }
    for (profile, sample) in profiles {
        let models = chord
            .call("session.models", json!({ "sessionId": sample }))
            .await
            .map(|result| models_from(&result))
            .unwrap_or_default();
        let listed = chord.commands(&sample).await.unwrap_or_default();
        link.catalogue.insert(
            profile,
            Catalogue {
                read_ms: now_ms,
                models,
                commands: COMMANDS
                    .iter()
                    .filter(|name| listed.contains(**name))
                    .map(|name| (*name).to_owned())
                    .collect(),
            },
        );
    }

    // Always read settings independently of the costly transcript measurement.
    let active = |row: &Value| number(row.get("activeAt")).unwrap_or(0);
    let states = chord
        .batch(
            rows.iter()
                .filter(|row| enriched.contains_key(row["id"].as_str().unwrap()))
                .flat_map(|row| {
                    let id = row["id"].as_str().unwrap_or_default();
                    [
                        document(id, THOUGHTS_STATE),
                        document(id, CONTEXT_STATE),
                        document(id, CACOPHONY_STATE),
                    ]
                })
                .collect(),
        )
        .await?;
    let mut states = states.into_iter();
    let mut sessions = vec![];
    for row in &rows {
        let id = id(row);
        let profile = row_text(row, "profile");
        let cwd = row_text(row, "cwd");
        let fresh = enriched.get(&id);
        if let Some(detail) = fresh {
            let docs = [states.next(), states.next(), states.next()];
            let complete = docs.iter().all(|s| matches!(s, Some(Ok(_))));
            let [thoughts, limit, cacophony] = docs.map(|s| {
                s.and_then(Result::ok)
                    .and_then(|v| v.get("value").cloned())
                    .unwrap_or_default()
            });
            let settings = Session {
                model: model_ref(detail.get("model")),
                thinking: detail["thinkingLevel"]
                    .as_str()
                    .filter(|l| THINKING_LEVELS.contains(l))
                    .map(str::to_owned),
                context: Context {
                    limit: limit_from(&limit),
                    ..Context::default()
                },
                thoughts: thoughts_from(&thoughts),
                cacophony: cacophony_from(&cacophony, &cwd, &id),
                settings_pending: !complete,
                ..Session::default()
            };
            link.settings.record(row, Some(settings));
            if complete && link.dirty.remove(&id) {
                link.urgent_usage.insert(id.clone());
            }
        }
        let settings = link
            .settings
            .get(&id)
            .filter(|_| {
                !matches!(mode, Measurements::Selected(_) | Measurements::Measured(_))
                    || fresh.is_some()
            })
            .cloned()
            .unwrap_or_else(|| Session {
                settings_pending: true,
                cacophony: managed(&cwd, &id),
                ..Session::default()
            });
        let title = Some(row_text(row, "title"))
            .filter(|t| !t.is_empty())
            .or_else(|| Some(row_text(row, "name")).filter(|n| !n.is_empty()))
            .unwrap_or_else(|| id.chars().take(18).collect());
        sessions.push(Session {
            key: format!("{host}/{id}"),
            host: host.clone(),
            title,
            working: working(row),
            active_at_ms: active(row),
            recent: working(row) || now_ms.saturating_sub(active(row)) <= window_ms,
            context_pending: true,
            commands: link
                .catalogue
                .get(&profile)
                .map(|c| c.commands.clone())
                .unwrap_or_default(),
            profile,
            cwd,
            project: row["project"]["github"]
                .as_str()
                .or_else(|| row["project"]["root"].as_str())
                .unwrap_or_default()
                .to_owned(),
            id,
            ..settings
        });
    }
    sessions.sort_by(|a, b| {
        a.title
            .to_lowercase()
            .cmp(&b.title.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    link.changed = rows
        .iter()
        .filter_map(|row| Some((id(row), row["changedAt"].as_u64()?)))
        .collect();
    let live: HashSet<&String> = sessions.iter().map(|s| &s.id).collect();
    link.usage.retain(|id, _| live.contains(id));
    link.dirty.retain(|id| live.contains(id));
    link.urgent_usage.retain(|id| live.contains(id));
    link.failed_usage.retain(|id, _| live.contains(id));
    let listed: HashSet<&String> = sessions.iter().map(|s| &s.profile).collect();
    let mut models: Vec<Model> = vec![];
    for (profile, catalogue) in &link.catalogue {
        if !listed.contains(profile) {
            continue;
        }
        for model in &catalogue.models {
            if !models.iter().any(|m| m.id == model.id) {
                models.push(model.clone());
            }
        }
    }
    models.sort_by(|a, b| a.id.cmp(&b.id));
    endings(link, &rows, &mut sessions, now_ms, mode).await;
    Ok((sessions, models))
}

/// Slash commands an agent was given after its last turn, at most.
const COMMANDS_AFTER: usize = 16;

/// `turn` as the last one that is more than a slash command.
async fn before_commands(chord: &mut Chord, id: &str, turn: &mut Value) -> Result<()> {
    for _ in 0..COMMANDS_AFTER {
        let Some(before) = stopped::only_command(turn) else {
            break;
        };
        *turn = chord
            .call(
                "conversation.history",
                json!({"sessionId": id, "turns": 1, "before": before}),
            )
            .await?;
    }
    Ok(())
}

/// How the agents that are not working stopped (see [`crate::stopped`]).
/// Where pi-daemon keeps no ending of its own, the last turn is read once for
/// each time an agent stops: failed runs of any age first, then the others
/// that stopped lately, a few on each watched read.
async fn endings(
    link: &mut Link,
    rows: &[Value],
    sessions: &mut [Session],
    now_ms: u64,
    mode: Measurements<'_>,
) {
    let rows: HashMap<&str, &Value> = rows
        .iter()
        .filter_map(|row| Some((row["id"].as_str()?, row)))
        .collect();
    link.endings.retain(|id, _| rows.contains_key(id.as_str()));
    let mut due: Vec<&Session> = sessions
        .iter()
        .filter(|s| {
            let row = rows[s.id.as_str()];
            !s.working
                && row.get("ended").is_none()
                && (row["failed"] == true
                    || now_ms.saturating_sub(s.active_at_ms) < stopped::RECENT_MS)
                && link
                    .endings
                    .get(&s.id)
                    .is_none_or(|(active, _)| *active != s.active_at_ms)
        })
        .collect();
    due.sort_by_key(|s| {
        (
            rows[s.id.as_str()]["failed"] != true,
            std::cmp::Reverse(s.active_at_ms),
        )
    });
    let budget = match mode {
        Measurements::Endings => usize::MAX,
        Measurements::Watched => ENDINGS_EVERY_READ,
        _ => 0,
    };
    let all = due.len();
    due.truncate(budget);
    let mut read = 0;
    for chunk in due.chunks(ENDINGS_AT_ONCE) {
        let Some(chord) = link.chord.as_mut() else {
            break;
        };
        let requests = chunk
            .iter()
            .map(|s| {
                (
                    "conversation.history",
                    json!({"sessionId": s.id, "turns": 1}),
                )
            })
            .collect();
        let replies = chord.batch(requests).await;
        if replies.is_err() {
            link.chord = None;
        }
        // One that cannot be read is not asked again until it next works.
        let mut replies = replies.unwrap_or_default().into_iter();
        for s in chunk {
            let mut history = replies.next().and_then(Result::ok);
            if let (Some(turn), Some(chord)) = (&mut history, link.chord.as_mut())
                && before_commands(chord, &s.id, turn).await.is_err()
            {
                history = None;
            }
            let ending = history.and_then(|history| stopped::ending(&history));
            link.endings.insert(s.id.clone(), (s.active_at_ms, ending));
            read += 1;
        }
    }
    link.last.endings_pending = all - read;
    for s in sessions.iter_mut().filter(|s| !s.working) {
        let row = rows[s.id.as_str()];
        let kept = stopped::ended(row);
        let ending = kept.as_ref().or_else(|| {
            link.endings
                .get(&s.id)
                .filter(|(active, _)| *active == s.active_at_ms)
                .and_then(|(_, ending)| ending.as_ref())
        });
        s.stopped = stopped::stopped(row, ending).filter(|stop| {
            stop.kind == "failed" || now_ms.saturating_sub(s.active_at_ms) < stopped::RECENT_MS
        });
    }
}

/// session.usage rebuilds context from the transcript. A long catalogue can
/// take minutes to measure even though its models and settings read quickly.
/// Never discard those settings when an optional measurement fails.
async fn measure(link: &mut Link, sessions: &mut [Session], mode: Measurements<'_>) {
    if matches!(
        mode,
        Measurements::Skip | Measurements::Endings | Measurements::Selected(_)
    ) || link.chord.is_none()
    {
        return;
    }
    let sessions_large = sessions.len() > 32;
    let mut due = vec![];
    for (i, s) in sessions.iter_mut().enumerate() {
        let dirty = link.urgent_usage.contains(&s.id);
        if s.settings_pending {
            continue;
        }
        let cached = link.usage.get(&s.id);
        let changed = link.changed.get(&s.id).copied();
        if let Some(u) =
            cached.filter(|u| !dirty && u.active == s.active_at_ms && u.model == s.model)
        {
            s.context = Context {
                limit: s.context.limit,
                ..u.context.clone()
            };
            s.context_pending = false;
            // Measuring opens the session: only when its row says it changed.
            let stands = match changed {
                Some(_) => u.changed == changed,
                None => sessions_large || link.reads - u.read < USAGE_EVERY,
            };
            if !s.working && stands {
                continue;
            }
        }
        let attempted = link.failed_usage.get(&s.id).copied().unwrap_or(0);
        if attempted != 0 && link.reads - attempted < USAGE_EVERY {
            continue;
        }
        due.push((i, dirty, attempted.max(cached.map_or(0, |u| u.read))));
    }
    let budget = if sessions_large { 4 } else { 16 };
    if let Measurements::Measured(keys) = mode {
        due.retain(|&(i, ..)| keys.contains(&sessions[i].key));
    }
    if mode == Measurements::Watched && due.len() > budget {
        // First flight: edits and active work. Second: oldest measurements
        // (never measured first) so constant work cannot starve idle rows.
        due.sort_by_key(|&(i, dirty, read)| {
            let s = &sessions[i];
            (
                !dirty,
                !s.working,
                !s.context_pending,
                !s.recent,
                read,
                std::cmp::Reverse(s.active_at_ms),
            )
        });
        due[budget / 2..].sort_by_key(|&(_, _, read)| read);
        due.truncate(budget);
    }
    for chunk in due.chunks(MAX_BATCH) {
        let requests = chunk
            .iter()
            .map(|&(i, _, _)| ("session.usage", json!({"sessionId": sessions[i].id})))
            .collect();
        let chord = link.chord.as_mut().expect("connected");
        let Ok(replies) = chord.batch(requests).await else {
            link.chord = None;
            for &(i, _, _) in chunk {
                link.failed_usage.insert(sessions[i].id.clone(), link.reads);
            }
            break;
        };
        for (&(i, _, _), reply) in chunk.iter().zip(replies) {
            let s = &mut sessions[i];
            let Ok(value) = reply else {
                link.failed_usage.insert(s.id.clone(), link.reads);
                continue;
            };
            link.failed_usage.remove(&s.id);
            let context = context_from(&value);
            link.usage.insert(
                s.id.clone(),
                Usage {
                    read: link.reads,
                    active: s.active_at_ms,
                    changed: link.changed.get(&s.id).copied(),
                    model: s.model.clone(),
                    context: context.clone(),
                },
            );
            link.urgent_usage.remove(&s.id);
            s.context = Context {
                limit: s.context.limit,
                ..context
            };
            s.context_pending = false;
        }
    }
}

impl Fleet {
    /// All unarchived sessions; window_minutes only defines Recent.
    pub fn new(targets: Vec<(Host, Option<Endpoint>)>, window_minutes: u64) -> Self {
        Self {
            targets,
            window_minutes,
            links: tokio::sync::Mutex::new(HashMap::new()),
            latest: Mutex::new(None),
        }
    }

    /// The sessions as last read.
    pub fn latest(&self) -> Option<Arc<Sessions>> {
        guard(&self.latest).clone()
    }

    fn endpoint(&self, host: &str) -> Option<&Endpoint> {
        self.targets
            .iter()
            .find(|(h, _)| h.name == host)
            .and_then(|(_, endpoint)| endpoint.as_ref())
    }

    /// One complete snapshot, including token counts on idle sessions.
    pub async fn refresh(&self) -> Arc<Sessions> {
        self.read(Measurements::Full).await
    }

    pub async fn watched(&self) -> Arc<Sessions> {
        self.watched_focus(None, true).await
    }

    /// With `phones` false they are left alone, and shown as they were last
    /// read; not the one whose session has the focus.
    pub(crate) async fn watched_focus(&self, focus: Option<&str>, phones: bool) -> Arc<Sessions> {
        self.read_focused(Measurements::Watched, focus, phones)
            .await
    }

    pub(crate) async fn targets_for_change(&self) -> Arc<Sessions> {
        self.read(Measurements::Skip).await
    }

    /// Only the agents that stopped short, every one of them read.
    pub async fn stopped(&self) -> Sessions {
        let mut board = (*self.read(Measurements::Endings).await).clone();
        board.sessions.retain(|s| s.stopped.is_some());
        for node in &mut board.nodes {
            node.sessions = board
                .sessions
                .iter()
                .filter(|s| s.host == node.host)
                .count();
        }
        board
    }

    /// The sessions a rule picks of those last read, and how many it can't
    /// tell: nothing is read for it.
    pub fn picked(&self, rule: &crate::rule::Rule) -> (Vec<String>, usize) {
        let now = crate::doctor::now_ms();
        let (mut keys, mut untold) = (vec![], 0);
        for s in self.latest().iter().flat_map(|board| &board.sessions) {
            match rule.matches(s, now) {
                Some(true) => keys.push(s.key.clone()),
                Some(false) => {}
                None => untold += 1,
            }
        }
        (keys, untold)
    }

    /// An agent's last words, read now on a connection of its own: a person
    /// waits for them, and the fleet's read may be under way. A turn without
    /// any (a slash command, one just begun) is passed over.
    pub async fn said(&self, key: &str) -> Result<String> {
        let (host, id) = agent_key(key)?;
        let endpoint = self
            .endpoint(host)
            .ok_or_else(|| Error::Config(format!("no pi-daemon is configured for {host}")))?;
        let mut chord = Chord::connect(endpoint).await?;
        let mut page = json!({"sessionId": id, "turns": 1});
        for _ in 0..COMMANDS_AFTER {
            let turn = chord.call("conversation.history", page.clone()).await?;
            if let Some(said) = stopped::heard(&turn) {
                return Ok(said);
            }
            if turn["before"].is_null() {
                break;
            }
            page["before"] = turn["before"].clone();
        }
        Ok(String::new())
    }

    /// The sessions a rule picks. What it can't tell of some (`untold`) is
    /// read from their workers, the most recently active first, up to `reads`
    /// on each node; only those the rest of the rule does not rule out.
    pub async fn matching(&self, rule: &crate::rule::Rule, reads: usize) -> Sessions {
        let mode = match rule.asks_endings() {
            true => Measurements::Endings,
            false => Measurements::Skip,
        };
        let mut board = (*self.read(mode).await).clone();
        let now = board.observed_ms;
        let untold = |s: &Session| rule.matches(s, now).is_none();
        let mut taken: HashMap<&str, usize> = HashMap::new();
        let mut rows: Vec<&Session> = board.sessions.iter().filter(|s| untold(s)).collect();
        rows.sort_by_key(|s| std::cmp::Reverse(s.active_at_ms));
        let ask: HashSet<String> = rows
            .into_iter()
            .filter(|s| {
                let n = taken.entry(s.host.as_str()).or_default();
                *n += 1;
                *n <= reads
            })
            .map(|s| s.key.clone())
            .collect();
        if !ask.is_empty() {
            let told = self
                .read(match rule.asks_context() {
                    true => Measurements::Measured(&ask),
                    false => Measurements::Selected(&ask),
                })
                .await;
            let told: HashMap<&str, &Session> = told
                .sessions
                .iter()
                .filter(|s| ask.contains(&s.key))
                .map(|s| (s.key.as_str(), s))
                .collect();
            for s in &mut board.sessions {
                if let Some(now) = told.get(s.key.as_str()) {
                    let stopped = s.stopped.take();
                    *s = (*now).clone();
                    s.stopped = stopped;
                }
            }
        }
        board.untold = board.sessions.iter().filter(|s| untold(s)).count();
        board
            .sessions
            .retain(|s| rule.matches(s, now) == Some(true));
        board.working = board.sessions.iter().filter(|s| s.working).count();
        for node in &mut board.nodes {
            node.sessions = board
                .sessions
                .iter()
                .filter(|s| s.host == node.host)
                .count();
        }
        board
    }

    async fn read(&self, mode: Measurements<'_>) -> Arc<Sessions> {
        self.read_focused(mode, None, true).await
    }

    async fn read_focused(
        &self,
        mode: Measurements<'_>,
        focus: Option<&str>,
        phones: bool,
    ) -> Arc<Sessions> {
        let now_ms = crate::doctor::now_ms();
        let window_ms = self.window_minutes.saturating_mul(60_000);
        let mut links = self.links.lock().await;
        for (host, _) in &self.targets {
            links.entry(host.name.clone()).or_insert_with(|| Link {
                changed: HashMap::new(),
                chord: None,
                retry_ms: 0,
                reads: 0,
                dirty: HashSet::new(),
                settings: Details::default(),
                urgent_usage: HashSet::new(),
                usage: HashMap::new(),
                failed_usage: HashMap::new(),
                endings: HashMap::new(),
                catalogue: HashMap::new(),
                last: NodeRead {
                    host: host.name.clone(),
                    state: "none".into(),
                    ..NodeRead::default()
                },
            });
        }
        let focus = focus.and_then(|k| k.split_once('/'));
        if let Some((host, id)) = focus {
            if let Some(link) = links.get_mut(host) {
                link.dirty.insert(id.into());
            }
        }
        let reads = links.iter_mut().map(|(name, link)| {
            let endpoint = self.endpoint(name).cloned();
            let rests = !phones
                && focus.is_none_or(|(host, _)| host != name)
                && crate::config::mobile(&self.targets, name);
            async move {
                if rests {
                    return;
                }
                if let Measurements::Selected(keys) | Measurements::Measured(keys) = mode {
                    if !keys
                        .iter()
                        .any(|key| key.split_once('/').is_some_and(|(host, _)| host == name))
                    {
                        return;
                    }
                }
                let Some(endpoint) = endpoint else {
                    link.last.state = "none".into();
                    return;
                };
                if link.chord.is_none() && now_ms < link.retry_ms {
                    return;
                }
                // A kept connection is dead once nobody has watched for half a
                // minute, or its daemon restarted: one that fails is opened
                // again at once, or every node would be gone for a minute.
                let kept = link.chord.is_some();
                let mut read = tokio::time::timeout(
                    NODE_TIMEOUT,
                    read_link(link, &endpoint, now_ms, window_ms, mode),
                )
                .await;
                if kept && matches!(read, Ok(Err(_))) {
                    link.chord = None;
                    read = tokio::time::timeout(
                        NODE_TIMEOUT,
                        read_link(link, &endpoint, now_ms, window_ms, mode),
                    )
                    .await;
                }
                let read = read.unwrap_or_else(|_| Err(Error::Transport("timed out".into())));
                match read {
                    Ok((mut sessions, models)) => {
                        measure(link, &mut sessions, mode).await;
                        link.retry_ms = 0;
                        link.last.state = "ok".into();
                        link.last.error = None;
                        link.last.sessions = sessions;
                        link.last.models = models;
                    }
                    Err(error) => {
                        // A broken connection is not reused; what was last read is not shown as live.
                        link.chord = None;
                        link.retry_ms = now_ms + RETRY_MS;
                        link.usage.clear();
                        link.last.sessions.clear();
                        link.last.endings_pending = 0;
                        let message = error.to_string();
                        match paratenic::offline_reason(&message) {
                            Some(reason) => {
                                link.last.state = "offline".into();
                                link.last.error = Some(reason.into());
                            }
                            None => {
                                link.last.state = "error".into();
                                link.last.error = Some(message);
                            }
                        }
                    }
                }
            }
        });
        futures_util::future::join_all(reads).await;
        // Nodes in the order they are configured.
        let reads: Vec<NodeRead> = self
            .targets
            .iter()
            .filter_map(|(host, _)| links.get(&host.name).map(|link| link.last.clone()))
            .collect();
        drop(links);

        let mut models: Vec<Model> = vec![];
        for model in reads.iter().flat_map(|node| &node.models) {
            if !models.iter().any(|m| m.id == model.id) {
                models.push(model.clone());
            }
        }
        models.sort_by(|a, b| a.id.cmp(&b.id));
        let nodes = reads
            .iter()
            .map(|node| Node {
                host: node.host.clone(),
                state: node.state.clone(),
                error: node.error.clone(),
                sessions: node.sessions.len(),
                skipped: 0,
                models: node.models.iter().map(|m| m.id.clone()).collect(),
            })
            .collect();
        let endings_pending = reads.iter().map(|node| node.endings_pending).sum();
        let sessions: Vec<Session> = reads.into_iter().flat_map(|node| node.sessions).collect();
        let board = Arc::new(Sessions {
            nodes,
            working: sessions.iter().filter(|s| s.working).count(),
            endings_pending,
            untold: 0,
            sessions,
            models,
            window_minutes: self.window_minutes,
            observed_ms: now_ms,
            observed_at: paratenic::now_rfc3339(),
        });
        *guard(&self.latest) = Some(board.clone());
        board
    }

    /// Change sessions' settings (see [`steps`]): nodes at once, each node's
    /// sessions in turn. Only sessions the last read listed are addressed.
    pub async fn set(&self, input: &SetInput) -> Result<SendReceipt> {
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: this changes what agents run on and cost".into(),
            ));
        }
        let steps = steps(input)?;
        let latest = self.latest();
        let keys: HashSet<_> = input.sessions.iter().cloned().collect();
        let selected: HashSet<_> = latest
            .iter()
            .flat_map(|l| &l.sessions)
            .filter(|s| keys.contains(&s.key))
            .map(|s| s.key.clone())
            .collect();
        // Revalidate the exact targets, never infer identity or "already
        // set" from an unmeasured or cached row.
        let checked = self.read(Measurements::Selected(&selected)).await;
        let configure = steps.iter().find(|s| matches!(s, Step::Configure { .. }));
        let what = configure.map(Step::text).unwrap_or_default();
        let mut sent = self
            .apply(
                &input.sessions,
                steps.clone(),
                Some(&checked),
                Some(&selected),
            )
            .await?;
        let was = |key: &str| {
            let s = checked.sessions.iter().find(|s| s.key == key)?;
            Some(crate::undo::Was {
                key: s.key.clone(),
                profile: s.profile.clone(),
                run: Some(crate::undo::Run {
                    model: s.model.clone(),
                    thinking: s.thinking.clone(),
                    to_model: input.model.clone().or_else(|| s.model.clone()),
                    to_thinking: input.thinking.clone(),
                }),
                ..crate::undo::Was::default()
            })
        };
        let changed = sent
            .receipts
            .iter()
            .filter(|r| r.ok && !what.is_empty() && r.text == what)
            .filter(|r| r.notices.first().is_none_or(|n| n != ALREADY))
            .filter_map(|r| was(&r.agent))
            .collect();
        sent.undo = crate::undo::keep(what, changed);
        Ok(sent)
    }

    /// Put back what a change made here left behind (see [`crate::undo`]):
    /// this one, or the last. A session that has changed again since is left
    /// as it is.
    pub async fn undo(&self, id: Option<&str>) -> Result<SendReceipt> {
        let change = crate::undo::take(id)?;
        let keys: HashSet<String> = change.sessions.iter().map(|s| s.key.clone()).collect();
        let archived = change.sessions.iter().any(|s| s.archived);
        // The sessions as they are now; an archived one is not listed.
        let board = match archived {
            true => None,
            false => Some(self.read(Measurements::Selected(&keys)).await),
        };
        let mut groups: Vec<(Step, HashMap<String, Vec<Target>>)> = vec![];
        let mut out = SendReceipt::default();
        for was in &change.sessions {
            let (host, id) = agent_key(&was.key)?;
            let target = Target {
                key: was.key.clone(),
                id: id.to_owned(),
                profile: was.profile.clone(),
                model: None,
                thinking: None,
                cacophony: None,
            };
            let step = match (&was.run, &was.title) {
                (Some(run), _) => Step::Configure {
                    model: run.model.clone(),
                    thinking: run.thinking.clone(),
                },
                (_, Some((before, _))) => Step::Rename(before.clone()),
                _ => Step::Unarchive,
            };
            let now = board
                .as_ref()
                .and_then(|b| b.sessions.iter().find(|s| s.key == was.key));
            let still = match (&was.run, &was.title) {
                (Some(run), _) => now.is_some_and(|s| {
                    s.model == run.to_model
                        && (run.to_thinking.is_none() || s.thinking == run.to_thinking)
                }),
                (_, Some((_, after))) => now.is_some_and(|s| s.title == *after),
                _ => true,
            };
            if !still {
                let refused = Err(Error::Invalid(CHANGED.into()));
                out.receipts.push(receipt(&target, &step, refused));
                continue;
            }
            let at = groups.iter().position(|(known, _)| *known == step);
            let at = at.unwrap_or_else(|| {
                groups.push((step, HashMap::new()));
                groups.len() - 1
            });
            groups[at]
                .1
                .entry(host.to_owned())
                .or_default()
                .push(target);
        }
        for (step, nodes) in groups {
            let by_node: Vec<_> = nodes.into_iter().collect();
            out.receipts.extend(self.send(&by_node, &[step]).await);
        }
        // What did not get there can be tried again.
        let left = |was: &&crate::undo::Was| {
            let r = out.receipts.iter().find(|r| r.agent == was.key);
            r.is_some_and(|r| !r.ok && r.error.as_deref() != Some(CHANGED))
        };
        let left = change.sessions.iter().filter(left).cloned().collect();
        out.undo = crate::undo::keep(change.what, left);
        out.failed = out.receipts.iter().filter(|r| !r.ok).count();
        out.sent = out.receipts.len() - out.failed;
        Ok(out)
    }

    /// Message, stop, archive or rename sessions, or stop their background
    /// jobs (see [`actions`]), as [`Fleet::set`] applies a change.
    pub async fn act(&self, input: &ActInput) -> Result<SendReceipt> {
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: this interrupts or instructs agents".into(),
            ));
        }
        if input.action.trim() == "undo" {
            return self.undo(input.text.as_deref()).await;
        }
        let steps = actions(input)?;
        let latest = self.latest();
        let step = steps[0].clone();
        let mut sent = self
            .apply(&input.sessions, steps, latest.as_deref(), None)
            .await?;
        let title = match &step {
            Step::Archive => None,
            Step::Rename(title) => Some(title.clone()),
            _ => return Ok(sent),
        };
        let was = |key: &str| {
            let s = latest.iter().flat_map(|l| &l.sessions);
            let s = s.into_iter().find(|s| s.key == key)?;
            Some(crate::undo::Was {
                key: s.key.clone(),
                profile: s.profile.clone(),
                title: title.clone().map(|to| (s.title.clone(), to)),
                archived: title.is_none(),
                ..crate::undo::Was::default()
            })
        };
        let changed = sent
            .receipts
            .iter()
            .filter(|r| r.ok)
            .filter_map(|r| was(&r.agent))
            .collect();
        sent.undo = crate::undo::keep(step.text(), changed);
        Ok(sent)
    }

    async fn apply(
        &self,
        sessions: &[String],
        steps: Vec<Step>,
        latest: Option<&Sessions>,
        selected: Option<&HashSet<String>>,
    ) -> Result<SendReceipt> {
        let listed: HashMap<_, _> = latest
            .iter()
            .flat_map(|l| &l.sessions)
            .filter(|s| selected.is_none_or(|keys| keys.contains(&s.key) && !s.settings_pending))
            .map(|s| (s.key.as_str(), s))
            .collect();
        let mut by_node: Vec<(String, Vec<Target>)> = vec![];
        let mut unlisted: Vec<Receipt> = vec![];
        let mut seen = HashSet::new();
        for key in sessions.iter().filter(|key| seen.insert(*key)) {
            let (host, _) = agent_key(key)?;
            let Some(session) = listed.get(key.as_str()) else {
                unlisted.extend(steps.iter().map(|step| Receipt {
                    agent: key.clone(),
                    text: step.text(),
                    ok: false,
                    notices: vec![],
                    error: Some("not a session listed now".into()),
                }));
                continue;
            };
            let target = Target {
                key: key.clone(),
                id: session.id.clone(),
                profile: session.profile.clone(),
                model: session.model.clone(),
                thinking: session.thinking.clone(),
                cacophony: session.cacophony.as_ref().map(|c| c.kind.clone()),
            };
            match by_node.iter_mut().find(|(name, _)| name == host) {
                Some((_, targets)) => targets.push(target),
                None => by_node.push((host.to_owned(), vec![target])),
            }
        }
        let mut receipts = self.send(&by_node, &steps).await;
        receipts.extend(unlisted);
        let failed = receipts.iter().filter(|r| !r.ok).count();
        Ok(SendReceipt {
            sent: receipts.len() - failed,
            failed,
            receipts,
            undo: None,
        })
    }

    /// Send the steps to each node's sessions, the nodes at once; what was
    /// read of those sessions is forgotten.
    async fn send(&self, by_node: &[(String, Vec<Target>)], steps: &[Step]) -> Vec<Receipt> {
        let sent = by_node.iter().map(|(host, targets)| async move {
            match self.endpoint(host) {
                Some(endpoint) => set_node(endpoint, targets, steps).await,
                None => targets
                    .iter()
                    .flat_map(|target| {
                        steps.iter().map(|step| {
                            receipt(
                                target,
                                step,
                                Err(Error::Config(format!(
                                    "no pi-daemon is configured for {host}"
                                ))),
                            )
                        })
                    })
                    .collect(),
            }
        });
        let receipts: Vec<Receipt> = futures_util::future::join_all(sent)
            .await
            .into_iter()
            .flatten()
            .collect();
        let mut links = self.links.lock().await;
        for (host, targets) in by_node {
            if let Some(link) = links.get_mut(host) {
                for target in targets {
                    link.failed_usage.remove(&target.id);
                    link.settings.invalidate(&target.id);
                    link.usage.remove(&target.id);
                    link.dirty.insert(target.id.clone());
                }
            }
        }
        receipts
    }
}

// ---------------------------------------------------------------------------
// The service's inputs.

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SessionsInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// Explicit exhaustive settings and transcript read; expensive on large nodes.
    #[serde(default)]
    pub full: bool,
    /// Only the agents that stopped short, with why and their last words
    /// (settings are not read).
    #[serde(default)]
    pub stopped: bool,
    /// Only those a rule picks (see [`crate::rule`]): `model:neon idle:>14d
    /// name:*(imported)`. Terms: model, name, node, project, profile,
    /// thinking, state (working, idle, stopped, failed, asked), idle (>14d),
    /// context (>200k), or a plain word; `-` before one excludes, a comma
    /// gives alternatives. `untold` counts those whose model could not be
    /// read.
    #[serde(default)]
    pub rule: Option<String>,
}

/// A change for sessions named as the operator would: see [`resolve`].
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SessionsSetInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// Sessions: `HOST/SESSION`, `HOST/TITLE`, or a title only one session has.
    pub sessions: Vec<String>,
    /// Every listed session of the selected nodes, instead of `sessions`.
    pub all: bool,
    /// Those a rule picks, instead of `sessions` (as `ag_sessions`' `rule`).
    /// List them first: `expect` is how many you saw.
    pub rule: Option<String>,
    /// How many sessions the rule picks: nothing changes when it is another
    /// number.
    pub expect: Option<usize>,
    /// `provider/model`, one of the node's models.
    pub model: Option<String>,
    /// A thinking level the model has: off, minimal, low, medium, high, xhigh, max.
    pub thinking: Option<String>,
    /// The context limit: `500k`, `1.2m`; `off` removes it.
    pub context: Option<String>,
    /// Compact the conversation now.
    pub compact: bool,
    /// Visual thoughts: `on`, `off` or `auto`.
    pub thoughts: Option<String>,
    /// The session's visual-thoughts style; empty: none.
    pub thoughts_style: Option<String>,
    /// `register` (as a Cacophony visiting agent) or `deregister`.
    pub cacophony: Option<String>,
    /// Required: this changes what agents on other machines run on and cost.
    pub confirmed: bool,
}

/// An action for sessions named as the operator would: see [`resolve`].
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SessionsActInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// Sessions: `HOST/SESSION`, `HOST/TITLE`, or a title only one session has.
    pub sessions: Vec<String>,
    /// Every listed session of the selected nodes, instead of `sessions`
    /// (not for archive or rename).
    pub all: bool,
    /// Those a rule picks, instead of `sessions` (as `ag_sessions`' `rule`;
    /// not for rename). List them first: `expect` is how many you saw.
    pub rule: Option<String>,
    /// How many sessions the rule picks: nothing is done when it is another
    /// number.
    pub expect: Option<usize>,
    /// `message`, `continue`, `leave`, `stop`, `jobs`, `archive`, `rename`,
    /// or `undo`: put back the last change of a model, thinking level or name,
    /// or an archiving (or the one `text` names, by the `undo` of its
    /// receipt); it takes no sessions.
    pub action: String,
    /// `message`: what to send to the agents.
    pub text: Option<String>,
    /// `message`, to a working agent: `steer` (default) or `queue`.
    pub when_busy: Option<String>,
    /// `rename`: the one session's new title.
    pub title: Option<String>,
    /// Required: this interrupts or instructs agents on other machines.
    pub confirmed: bool,
}

/// The session a name means: its key, `HOST/TITLE` (or the start of its id),
/// or a title only one session has.
pub fn resolve(board: &Sessions, name: &str) -> Result<String> {
    let name = name.trim();
    if board.sessions.iter().any(|s| s.key == name) {
        return Ok(name.to_owned());
    }
    let found: Vec<&Session> = match name.split_once('/') {
        Some((host, title)) => board
            .sessions
            .iter()
            .filter(|s| s.host == host && (s.title == title || s.id.starts_with(title)))
            .collect(),
        None => board.sessions.iter().filter(|s| s.title == name).collect(),
    };
    match found.as_slice() {
        [session] => Ok(session.key.clone()),
        [] => Err(Error::Invalid(format!("no session is named {name:?}"))),
        many => Err(Error::Invalid(format!(
            "{name:?} names {} sessions: {}",
            many.len(),
            many.iter()
                .map(|s| s.key.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_pi_daemon_and_the_modules_say_reads_as_a_sessions_settings() {
        assert_eq!(
            model_ref(Some(&json!("github-copilot/claude-opus"))).as_deref(),
            Some("github-copilot/claude-opus")
        );
        assert_eq!(
            model_ref(Some(&json!({"provider": "local", "modelId": "org/model"}))).as_deref(),
            Some("local/org/model")
        );
        assert_eq!(model_ref(Some(&json!("no-provider"))), None);
        assert_eq!(model_ref(Some(&json!("a/b c"))), None);
        assert_eq!(model_ref(None), None);

        let models = models_from(&json!({"items": [
            {"provider": "p", "modelId": "big", "name": "Big", "thinkingLevels": ["off", "high", "odd"], "contextWindow": 1_000_000},
            {"provider": "p", "modelId": "small", "name": "Small"},
            {"name": "nameless"},
        ]}));
        assert_eq!(models.len(), 2);
        assert_eq!(
            (
                models[0].id.as_str(),
                models[0].thinking.as_slice(),
                models[0].window
            ),
            (
                "p/big",
                ["off".to_owned(), "high".to_owned()].as_slice(),
                Some(1_000_000)
            )
        );
        assert!(models[1].thinking.is_empty() && models[1].window.is_none());

        let context = context_from(&json!({
            "context": {"state": "measured", "tokens": 175_300, "contextWindow": 1_000_000},
            "compaction": {"compactAt": 500_000, "backgroundAt": 400_000},
        }));
        assert_eq!(
            (context.tokens, context.window, context.compact_at),
            (Some(175_300), Some(1_000_000), Some(500_000))
        );
        // Right after a compaction nothing is measured.
        let compacted = context_from(
            &json!({"context": {"state": "compacted"}, "compaction": {"compactAt": 500_000}}),
        );
        assert_eq!(
            (compacted.tokens, compacted.compact_at),
            (None, Some(500_000))
        );
        assert_eq!(context_from(&Value::Null), Context::default());

        assert_eq!(
            limit_from(&json!({"values": {"limit": 350_000, "native": "p/big"}})),
            Some(350_000)
        );
        assert_eq!(limit_from(&json!({"values": {}})), None);
        assert_eq!(limit_from(&Value::Null), None);

        assert_eq!(thoughts_from(&Value::Null), Thoughts::default());
        let thoughts = thoughts_from(&json!({"values": {"settings": {
            "choice": "on", "epoch": 1,
            "overrides": {"style": "ink on paper", "opacity": 0.4, "imageModel": "x"},
        }}}));
        assert_eq!(thoughts.choice, "on");
        assert_eq!(thoughts.style.as_deref(), Some("ink on paper"));
        assert_eq!(thoughts.own, ["imageModel", "opacity"]);
        // Saved by an older module: `enabled`, and settings it has since dropped.
        let old = thoughts_from(
            &json!({"values": {"settings": {"enabled": false, "overrides": {"style": "x"}}}}),
        );
        assert_eq!(
            (old.choice.as_str(), old.style, old.own.len()),
            ("off", None, 0)
        );

        let agent = "/home/u/.cacophony/agents/proj/agent-1/checkout";
        assert_eq!(
            managed(agent, "agent-1"),
            Some(Cacophony {
                kind: "managed".into(),
                project: "proj".into(),
                agent: "agent-1".into()
            })
        );
        // Someone's own session in an agent's checkout is not that agent.
        assert_eq!(managed(agent, "chord-abc"), None);
        assert_eq!(managed("/home/u/src/proj", "agent-1"), None);
        assert_eq!(
            managed(
                "/home/u/.cacophony/agents/proj/agent-1/checkout/sub",
                "agent-1"
            ),
            None
        );

        // What the cacophony module keeps: the visitor the session registered
        // as, the managed agent its variables name, or that it was deregistered.
        let is = |state: Value, cwd: &str| {
            cacophony_from(&state, cwd, "s1").map(|c| (c.kind, c.agent, c.project))
        };
        let own = |kind: &str, agent: &str, project: &str| {
            Some((kind.to_owned(), agent.to_owned(), project.to_owned()))
        };
        assert_eq!(
            is(
                json!({"values": {"identity": {"agentId": "visiting-abc", "project": "proj", "sessionId": "s1", "guidance": "long"}}}),
                "/work"
            ),
            own("visiting", "visiting-abc", "proj")
        );
        // Another session's receipt (a copied state) is not this one's.
        assert_eq!(
            is(
                json!({"values": {"identity": {"agentId": "visiting-abc", "project": "proj", "sessionId": "s0"}}}),
                "/work"
            ),
            None
        );
        assert_eq!(
            is(
                json!({"values": {"agent": {"agentId": "proj-dev-0", "project": "proj", "name": "dev"}}}),
                "/work"
            ),
            own("managed", "proj-dev-0", "proj")
        );
        assert_eq!(
            is(
                json!({"values": {"deregistered": {"agentId": "visiting-abc", "project": "proj", "at": 4}}}),
                "/work"
            ),
            own("deregistered", "", "")
        );
        assert_eq!(is(json!({"values": {}}), "/work"), None);
        assert_eq!(is(Value::Null, "/work"), None);
        // An older pi-daemon says nothing of a managed agent: its directory does.
        assert_eq!(
            cacophony_from(
                &Value::Null,
                "/home/u/.cacophony/agents/proj/s1/checkout",
                "s1"
            )
            .map(|c| c.kind),
            Some("managed".to_owned())
        );
    }

    #[test]
    fn limits_are_read_as_the_context_command_reads_them() {
        assert_eq!(parse_limit("500k").unwrap(), Some(500_000));
        assert_eq!(parse_limit(" 1.2M ").unwrap(), Some(1_200_000));
        assert_eq!(parse_limit("350000").unwrap(), Some(350_000));
        for off in ["off", "none", "0", " OFF "] {
            assert_eq!(parse_limit(off).unwrap(), None);
        }
        for bad in ["", "k", "abc", "12 k k", "-5k", "1e9", "5k", "19999"] {
            assert!(parse_limit(bad).is_err(), "{bad}");
        }
        assert_eq!(format_tokens(500_000), "500k");
        assert_eq!(format_tokens(1_200_000), "1.2M");
        assert_eq!(format_tokens(1_000_000), "1M");
        assert_eq!(format_tokens(175_300), "175k");
        assert_eq!(format_tokens(900), "900");
    }

    fn change(sessions: &[&str]) -> SetInput {
        SetInput {
            sessions: sessions.iter().map(|s| (*s).to_owned()).collect(),
            confirmed: true,
            ..SetInput::default()
        }
    }

    #[test]
    fn a_change_comes_to_its_parts_in_order_and_is_checked_first() {
        let all = SetInput {
            model: Some("p/big".into()),
            thinking: Some("high".into()),
            context: Some("400k".into()),
            compact: true,
            thoughts: Some("on".into()),
            thoughts_style: Some("  ink   on\tpaper ".into()),
            ..change(&["vega/s1"])
        };
        let parts = steps(&all).unwrap();
        assert_eq!(
            parts.iter().map(Step::text).collect::<Vec<_>>(),
            [
                "model p/big · thinking high",
                "/context 400000",
                "/thoughts on",
                "/thoughts style ink on paper",
                "compact"
            ]
        );
        assert_eq!(
            steps(&SetInput {
                thoughts_style: Some("None".into()),
                context: Some("off".into()),
                ..change(&["vega/s1"])
            })
            .unwrap()
            .iter()
            .map(Step::text)
            .collect::<Vec<_>>(),
            ["/context off", "/thoughts style none"]
        );
        assert_eq!(
            steps(&SetInput {
                thoughts_style: Some(String::new()),
                ..change(&["vega/s1"])
            })
            .unwrap(),
            [Step::Style(String::new())]
        );
        let bad = [
            change(&["vega/s1"]),
            change(&[]),
            SetInput {
                compact: true,
                ..change(&["no-host"])
            },
            SetInput {
                model: Some("big".into()),
                ..change(&["vega/s1"])
            },
            SetInput {
                thinking: Some("extreme".into()),
                ..change(&["vega/s1"])
            },
            SetInput {
                context: Some("lots".into()),
                ..change(&["vega/s1"])
            },
            SetInput {
                thoughts: Some("maybe".into()),
                ..change(&["vega/s1"])
            },
            SetInput {
                thoughts_style: Some("x".repeat(MAX_STYLE + 1)),
                ..change(&["vega/s1"])
            },
        ];
        for input in bad {
            assert!(steps(&input).is_err(), "{input:?}");
        }
        let many: Vec<String> = (0..=MAX_TARGETS).map(|i| format!("vega/s{i}")).collect();
        assert!(
            steps(&SetInput {
                sessions: many,
                compact: true,
                ..SetInput::default()
            })
            .is_err()
        );
    }

    #[test]
    fn a_model_change_is_checked_against_what_the_profile_can_run() {
        let models = models_from(&json!({"items": [
            {"provider": "p", "modelId": "big", "thinkingLevels": ["off", "high", "xhigh"]},
            {"provider": "p", "modelId": "small", "thinkingLevels": ["off", "low"]},
            {"provider": "p", "modelId": "plain"},
        ]}));
        let target = Target {
            key: "vega/s1".into(),
            id: "s1".into(),
            profile: "personal".into(),
            model: Some("p/big".into()),
            thinking: Some("high".into()),
            cacophony: None,
        };
        // Already there: nothing is sent.
        assert_eq!(
            configure(&target, Some("p/big"), Some("high"), &models).unwrap(),
            None
        );
        assert_eq!(
            configure(&target, None, Some("high"), &models).unwrap(),
            None
        );
        // Only what changes is sent.
        assert_eq!(
            configure(&target, Some("p/big"), Some("xhigh"), &models).unwrap(),
            Some(json!({"sessionId": "s1", "thinkingLevel": "xhigh"}))
        );
        assert_eq!(
            configure(&target, Some("p/small"), None, &models).unwrap(),
            Some(json!({"sessionId": "s1", "model": {"provider": "p", "modelId": "small"}}))
        );
        assert_eq!(
            configure(&target, Some("p/small"), Some("low"), &models).unwrap(),
            Some(
                json!({"sessionId": "s1", "model": {"provider": "p", "modelId": "small"}, "thinkingLevel": "low"})
            )
        );
        // A model the profile lacks, and a level the model lacks.
        let unknown = configure(&target, Some("p/other"), None, &models).unwrap_err();
        assert!(
            unknown
                .to_string()
                .contains("not a model of its personal profile")
        );
        let level = configure(&target, Some("p/small"), Some("xhigh"), &models).unwrap_err();
        assert!(
            level
                .to_string()
                .contains("no thinking level xhigh (off, low)")
        );
        assert!(configure(&target, None, Some("low"), &models).is_err());
        // A model that lists no levels takes any.
        assert!(
            configure(&target, Some("p/plain"), Some("max"), &models)
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn a_name_means_one_session_or_says_which() {
        let session = |host: &str, id: &str, title: &str| Session {
            key: format!("{host}/{id}"),
            host: host.into(),
            id: id.into(),
            title: title.into(),
            ..Session::default()
        };
        let board = Sessions {
            sessions: vec![
                session("vega", "chord-aa11", "planner"),
                session("vega", "chord-bb22", "builder"),
                session("lyra", "chord-cc33", "builder"),
            ],
            ..Sessions::default()
        };
        assert_eq!(
            resolve(&board, "vega/chord-aa11").unwrap(),
            "vega/chord-aa11"
        );
        assert_eq!(resolve(&board, "planner").unwrap(), "vega/chord-aa11");
        assert_eq!(resolve(&board, "lyra/builder").unwrap(), "lyra/chord-cc33");
        assert_eq!(resolve(&board, "vega/chord-bb").unwrap(), "vega/chord-bb22");
        let both = resolve(&board, "builder").unwrap_err().to_string();
        assert!(both.contains("names 2 sessions") && both.contains("lyra/chord-cc33"));
        assert!(resolve(&board, "nobody").is_err());
    }

    #[test]
    fn a_refusal_is_told_from_an_answer() {
        assert!(refused(
            "context",
            &["A context limit for big must be under its window of 200k tokens.".into()]
        ));
        assert!(!refused(
            "context",
            &["This session compacts when its context passes 400k tokens.".into()]
        ));
        assert!(refused(
            "thoughts",
            &["/thoughts: unknown setting 'stile'".into()]
        ));
        assert!(!refused(
            "thoughts",
            &["visual thoughts: style = ink (this session)".into()]
        ));
    }
}
