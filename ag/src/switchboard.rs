//! The speech switchboard: which pi-daemon sessions speak through which Pulse
//! sinks (`/tts`, `/narrate`), which microphones reach which sessions (`/call`,
//! `/stt`, `/ptt`), and the commands that change them.
//!
//! Read, per node, over pi-daemon's `/chord` (as `ag loops`): the catalogue
//! (`sessions.list`), each live session's saved `/tts` and `/narrate` settings
//! (agent-utils' `tts` module state) and its voice document
//! (`agent-utils.voice`: the live call, its microphone and its speech output).
//! Read here with `pactl`: each Pulse server's sinks, sources and live streams
//! (`/tts:NAME`, `/narrate:NAME`, `/call:NAME`, …), which say who is speaking
//! or listening right now.
//!
//! A session that never set `/tts` or `/narrate` has no saved settings: it
//! follows its node's defaults, which this machine cannot read. Such a route
//! is `assumed` (Pi's settings here, `switchboard.assume`) until the session's
//! own `/tts status` and `/narrate status` are asked (a probe), which makes it
//! `reported`.
//!
//! Written with the sessions' own commands (`/tts off`, `/narrate sink=…`,
//! `/call bt`, `/call hangup`), submitted over `/chord` as any client does.
use crate::{
    Error, Result,
    chord::{Chord, Details, Pace},
    config::{Config, Host, SwitchboardConfig},
    defaults::{self, DefaultInput, DefaultReceipt, DefaultRow, FollowInput, Sinks},
    paratenic::{self, Endpoint},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

pub use crate::chord::MAX_TARGETS;
/// Characters of a command's arguments.
pub const MAX_ARGS: usize = 400;
/// Characters of a voice's or a style's name, and of a prefix or suffix.
pub const MAX_VOICE: usize = 120;
pub const MAX_AFFIX: usize = 120;
/// Departed slots retained in addition to all current agents.
const MAX_GONE: usize = 512;
/// Saved speech settings are re-read every this many reads (the voice
/// document and the catalogue every read): the module state carries the
/// session's spoken ledger, some 16 KiB.
const SPEECH_EVERY: u64 = 5;
const NODE_TIMEOUT: Duration = Duration::from_secs(60);
const PACTL_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_PACTL_BYTES: usize = 8 * 1024 * 1024;
/// A node that could not be reached is tried again after this long.
const RETRY_MS: u64 = 60_000;
const PULSE_PORT: u16 = 4713;
/// Pulse servers read at most.
const MAX_SERVERS: usize = 8;
const VOICE_KIND: &str = "agent-utils.voice";
const STATE_KIND: &str = "pi-daemon.module-state";
/// Commands the switchboard may send.
pub const COMMANDS: [&str; 5] = ["tts", "narrate", "call", "stt", "ptt"];

// ---------------------------------------------------------------------------
// The model.

/// A Pulse sink (speech out) or source (microphone in).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Port {
    /// `SERVER/NAME`.
    pub id: String,
    pub name: String,
    /// The Pulse server (`host:port`), as first named.
    pub server: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// `running`, `idle`, `suspended`; `missing` (named by settings or a
    /// session, not on the server); `unknown` (server not read).
    pub state: String,
    /// What settings use it for: `tts`, `narrate`, `choices`, `focus`,
    /// `call:ALIAS`, `default`.
    pub roles: Vec<String>,
    /// Configured or in use: shown first. The server's other ports follow.
    pub pinned: bool,
    /// Agents routed here, and those with a live stream on it now.
    pub routes: usize,
    pub live: usize,
    /// Other clients' streams on it (not agents').
    pub others: Vec<String>,
}

/// One kind of an agent's speech and where it plays.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Channel {
    pub on: bool,
    /// The sink's [`Port::id`]; none when it cannot be told.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<String>,
    /// `reported` (the session's own status), `set` (its saved settings),
    /// `call` (its live call's output) or `assumed` (the fleet's defaults).
    pub basis: String,
    /// A Pulse stream of this kind is open now.
    pub live: bool,
    /// That stream is muted in the mixer.
    pub muted: bool,
}

/// A session's live voice input.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Call {
    /// `call`, `stt` or `ptt`.
    pub kind: String,
    /// `vad` or `ptt`.
    pub mode: String,
    /// `listening`, `on-air`, `transcribing`, `armed`, `muted`, `ending`.
    pub phase: String,
    pub muted: bool,
    pub talking: bool,
    pub started_at_ms: u64,
    pub sent: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    /// The microphone's [`Port::id`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Where the session's speech plays while the call lasts, when the call
    /// has an output of its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sink: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Its capture stream is open on the Pulse server now.
    pub live: bool,
}

/// How `/tts` speaks: as a session's saved settings state it, and as a
/// change sets it (only what is given changes).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct TtsSpeech {
    /// The voice's name; `none` is the provider's own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<f64>,
    /// A speaking style, `auto` (a classifier picks each line's) or `none`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    /// Said before each message; empty for none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    /// Whether the agent's questions (`ask_user`) are spoken.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choices: Option<bool>,
    /// The rewrite profile each line goes through before it is spoken (a
    /// pipe, model or priority map named in Pi's `agentUtils.tts.rewrite.profiles`: `off`,
    /// `tts-friendly`, `summary`, …); `default` returns to settings'.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rewrite: Option<String>,
    /// Speak an update if its priority is at least this high (p0 highest).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
}

/// A rewrite profile Pi's settings name (`agentUtils.tts.rewrite.profiles`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RewriteProfile {
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

/// The profiles agent-utils builds in: lines as written, and tools' `speech`.
pub const BUILTIN_REWRITES: [(&str, &str); 2] = [
    ("off", "lines said as written"),
    (
        "tts-friendly",
        "URLs without HTTP(S), four-character commits and expanded units (tools' speech)",
    ),
];
/// Characters of a rewrite profile's name.
pub const MAX_REWRITE: usize = 40;

/// How `/narrate` speaks, as [`TtsSpeech`].
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct NarrateSpeech {
    /// `before` each tool batch, `after` it, or `both`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phases: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    /// Whether the model's reasoning summaries are preferred as its lines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_summaries: Option<bool>,
}

/// A session's own speech settings: only what it saved. A session that never
/// ran `/tts` or `/narrate` follows its node's settings and states nothing.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Speech {
    pub tts: TtsSpeech,
    pub narrate: NarrateSpeech,
}
impl Speech {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// These settings with what agent-utils does where nothing is set:
    /// questions are spoken, narration speaks before each batch and prefers
    /// reasoning summaries.
    pub fn with_builtins(mut self) -> Self {
        self.tts.choices.get_or_insert(true);
        self.tts.rewrite.get_or_insert_with(|| "off".into());
        self.tts.priority.get_or_insert_with(|| "p3".into());
        self.narrate.phases.get_or_insert_with(|| "before".into());
        self.narrate.reasoning_summaries.get_or_insert(true);
        self
    }

    /// What is the session's own, in a few words: `Sonia · 1.2× · auto ·
    /// prefix · choices off · narrate both`. A session's saved settings
    /// carry its node's defaults with them; what equals `defaults` (the
    /// fleet's, as this machine's Pi settings state them) is not said.
    pub fn summary(&self, defaults: &Speech) -> Vec<String> {
        let defaults = defaults.clone().with_builtins();
        fn own<'a, T: PartialEq>(value: &'a Option<T>, default: &Option<T>) -> Option<&'a T> {
            value.as_ref().filter(|v| default.as_ref() != Some(*v))
        }
        let speed = |speed: &f64| format!("{speed}×");
        let affix = |prefix: bool, suffix: bool| {
            (prefix || suffix).then(|| if prefix { "prefix" } else { "suffix" }.to_owned())
        };
        let (tts, d) = (&self.tts, &defaults.tts);
        let mut out = vec![];
        out.extend(own(&tts.voice, &d.voice).map(|v| voice_label(v)));
        out.extend(own(&tts.speed, &d.speed).map(speed));
        out.extend(own(&tts.style, &d.style).cloned());
        out.extend(affix(
            own(&tts.prefix, &d.prefix).is_some(),
            own(&tts.suffix, &d.suffix).is_some(),
        ));
        out.extend(own(&tts.choices, &d.choices).map(|on| format!("choices {}", on_off(*on))));
        out.extend(own(&tts.rewrite, &d.rewrite).map(|name| format!("rewrite {name}")));
        out.extend(
            own(&tts.priority, &d.priority).map(|p| format!("priority {}", p.to_ascii_uppercase())),
        );
        let (narrate, d) = (&self.narrate, &defaults.narrate);
        let mut said: Vec<String> = vec![];
        said.extend(own(&narrate.phases, &d.phases).cloned());
        said.extend(own(&narrate.speed, &d.speed).map(speed));
        said.extend(own(&narrate.style, &d.style).cloned());
        said.extend(affix(
            own(&narrate.prefix, &d.prefix).is_some(),
            own(&narrate.suffix, &d.suffix).is_some(),
        ));
        said.extend(
            own(&narrate.reasoning_summaries, &d.reasoning_summaries)
                .map(|on| if *on { "summaries" } else { "no summaries" }.to_owned()),
        );
        if !said.is_empty() {
            out.push(format!("narrate {}", said.join(" ")));
        }
        out
    }
}

/// A voice by its given name: `en-GB-SoniaNeural` and
/// `en-US-Ava:DragonHDLatestNeural` are `Sonia` and `Ava`.
pub fn voice_label(voice: &str) -> String {
    let name = voice.split(':').next().unwrap_or(voice);
    let mut parts = name.split('-');
    let locale = |part: Option<&str>, len: std::ops::RangeInclusive<usize>| {
        part.is_some_and(|p| len.contains(&p.len()) && p.chars().all(|c| c.is_ascii_alphabetic()))
    };
    let given = if locale(parts.next(), 2..=3) && locale(parts.next(), 2..=4) {
        parts.collect::<Vec<_>>().join("-")
    } else {
        name.to_owned()
    };
    let given = ["MultilingualNeural", "Neural", "Multilingual"]
        .iter()
        .find_map(|suffix| given.strip_suffix(suffix))
        .unwrap_or(&given);
    if given.is_empty() {
        voice.to_owned()
    } else {
        given.to_owned()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Agent {
    /// `HOST/SESSION`: what commands address.
    pub key: String,
    pub host: String,
    pub session_id: String,
    pub title: String,
    pub profile: String,
    pub cwd: String,
    pub working: bool,
    pub active_at_ms: u64,
    #[serde(default)]
    pub settings_pending: bool,
    /// Its place on the roster (1-based), stable until the roster is re-pinned.
    pub slot: usize,
    /// Joined since the roster was pinned.
    pub fresh: bool,
    /// On the roster, but its session is no longer listed by its node (ended,
    /// archived, or the node cannot be reached).
    pub gone: bool,
    pub tts: Channel,
    pub narrate: Channel,
    /// `/tts focus` and `/tts solo`.
    pub focus: bool,
    pub solo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call: Option<Call>,
    /// The voice it speaks in: its own, or the one of the pool its id gives it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<String>,
    /// Voice, style, prefix and the like, where the session saved its own.
    #[serde(default, skip_serializing_if = "Speech::is_empty")]
    pub speech: Speech,
    /// The sinks it saved as its own.
    #[serde(default, skip_serializing_if = "Sinks::is_empty")]
    pub own_sinks: Sinks,
}

/// A voice alias from Pi's settings (`agentUtils.voice.aliases`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Alias {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sink: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ServerStatus {
    pub server: String,
    /// `ok`, `unreachable`, or `unread` (no pactl here).
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct NodeStatus {
    pub host: String,
    /// `ok`, `offline` (quiet), `error`, or `none` (no pi-daemon configured).
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Live sessions listed.
    pub sessions: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Switchboard {
    pub observed_at: String,
    pub observed_ms: u64,
    pub window_minutes: u64,
    pub servers: Vec<ServerStatus>,
    pub sinks: Vec<Port>,
    pub sources: Vec<Port>,
    /// In roster order.
    pub agents: Vec<Agent>,
    pub aliases: Vec<Alias>,
    pub nodes: Vec<NodeStatus>,
    /// When the roster was last pinned.
    pub roster_pinned_ms: u64,
    /// Agents with a route on, and live calls.
    pub routed: usize,
    pub calls: usize,
    /// The voices sessions are given from (Pi's `agentUtils.tts.voices`, else
    /// agent-utils' own).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub voices: Vec<String>,
    /// The rewrite profiles a session may pick: agent-utils' own, then
    /// those Pi's settings here name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rewrite_profiles: Vec<RewriteProfile>,
    /// How a session that set nothing speaks, as far as this machine's Pi
    /// settings say (a session's own voice comes from `voices` when there
    /// are some). An agent's `speech` carries these with it once it saved.
    #[serde(default, skip_serializing_if = "Speech::is_empty")]
    pub speech_defaults: Speech,
    /// Each default, and how many agents follow it or keep their own.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub defaults: Vec<DefaultRow>,
    /// Whether sessions paint visual thoughts by default (Pi's
    /// `agentUtils.visualThoughts.enabled`), where the settings say so.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visual_thoughts: Option<bool>,
}

// ---------------------------------------------------------------------------
// Defaults: Pi's settings here, with `switchboard` over them.

/// The fleet's speech defaults, as this machine's Pi settings state them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Defaults {
    pub server: Option<String>,
    pub tts_sink: Option<String>,
    pub narrate_sink: Option<String>,
    pub choices_sink: Option<String>,
    pub focus_sink: String,
    /// Voice input's Pulse source and server (`agentUtils.stt`), when named.
    pub source: Option<String>,
    pub source_server: Option<String>,
    /// Alias → its `key=value` settings.
    pub aliases: BTreeMap<String, BTreeMap<String, String>>,
    /// Plain `enabled` values; none when unset or computed (`$boolCommand`).
    pub tts_on: Option<bool>,
    pub narrate_on: Option<bool>,
    /// The pool sessions' voices come from (`agentUtils.tts.voices`, else
    /// agent-utils' own). Empty: they all speak in `speech.tts.voice`.
    pub voices: Vec<String>,
    /// agent-utils' rewrite profiles and `agentUtils.tts.rewrite.profiles`.
    pub rewrite_profiles: Vec<RewriteProfile>,
    /// Voice, speed, style, prefix and the like, as the settings state them.
    pub speech: Speech,
    /// `agentUtils.visualThoughts.enabled`.
    pub visual_thoughts: Option<bool>,
}

fn text_at<'a>(value: &'a Value, path: &[&str]) -> Option<&'a str> {
    let mut at = value;
    for key in path {
        at = at.get(key)?;
    }
    at.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn priority_level(value: &str) -> Option<String> {
    let value = value.to_ascii_lowercase();
    matches!(value.as_str(), "p0" | "p1" | "p2" | "p3").then_some(value)
}

/// A rewrite profile's name, as agent-utils takes it.
fn rewrite_named(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= MAX_REWRITE
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        && !matches!(
            name.to_ascii_lowercase().as_str(),
            "default" | "settings" | "auto"
        )
}

/// agent-utils' rewrite profiles, then those `agentUtils.tts.rewrite`
/// names (a command, or `{command, description}`), each once.
fn rewrite_profiles(rewrite: Option<&Value>) -> Vec<RewriteProfile> {
    let mut out: Vec<RewriteProfile> = BUILTIN_REWRITES
        .iter()
        .map(|(name, description)| RewriteProfile {
            name: (*name).into(),
            description: (*description).into(),
        })
        .collect();
    let given = rewrite
        .and_then(|r| r.get("profiles"))
        .and_then(Value::as_object);
    for (name, spec) in given.into_iter().flatten().take(32) {
        if !rewrite_named(name)
            || !(spec.is_string()
                || spec.get("command").is_some_and(Value::is_string)
                || spec.get("model").is_some_and(Value::is_string)
                || spec.get("routes").is_some_and(Value::is_object))
        {
            continue;
        }
        let description = spec
            .get("description")
            .and_then(Value::as_str)
            .map(|d| {
                crate::terminal_text(d)
                    .chars()
                    .take(200)
                    .collect::<String>()
            })
            .unwrap_or_default();
        match out.iter_mut().find(|p| p.name == *name) {
            Some(known) if !description.is_empty() => known.description = description,
            Some(_) => {}
            None => out.push(RewriteProfile {
                name: name.clone(),
                description,
            }),
        }
    }
    out
}

/// A sink of narration's or choices' own: `tts` and `default` mean "as /tts".
fn own_sink(value: Option<&str>) -> Option<String> {
    value
        .filter(|s| !matches!(s.to_ascii_lowercase().as_str(), "tts" | "default"))
        .map(str::to_owned)
}

/// `key=value …` (values may be quoted), as agent-utils' aliases are written.
pub fn parse_values(text: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let mut token = String::new();
    let mut quote: Option<char> = None;
    let mut tokens = vec![];
    for c in text.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => token.push(c),
            None if c == '"' || c == '\'' => quote = Some(c),
            None if c.is_whitespace() => {
                if !token.is_empty() {
                    tokens.push(std::mem::take(&mut token));
                }
            }
            None => token.push(c),
        }
    }
    if !token.is_empty() {
        tokens.push(token);
    }
    for token in tokens {
        if let Some((key, value)) = token.split_once('=') {
            if !key.is_empty() {
                out.insert(key.to_ascii_lowercase(), value.to_owned());
            }
        }
    }
    out
}

impl Defaults {
    /// From a Pi settings document (`agentUtils.tts`, `.narrate`, `.choice`,
    /// `.stt`, `.voice.aliases` and the older `.call.aliases`).
    pub fn from_settings(settings: &Value) -> Self {
        let au = settings.get("agentUtils").unwrap_or(&Value::Null);
        let mut aliases = BTreeMap::new();
        for section in ["call", "voice"] {
            let Some(map) = au
                .get(section)
                .and_then(|s| s.get("aliases"))
                .and_then(Value::as_object)
            else {
                continue;
            };
            for (name, value) in map {
                let name = name.trim().to_ascii_lowercase();
                let values = match value {
                    Value::String(text) => parse_values(text),
                    Value::Object(map) => map
                        .iter()
                        .filter_map(|(k, v)| match v {
                            Value::String(s) => Some((k.to_ascii_lowercase(), s.clone())),
                            Value::Number(n) => Some((k.to_ascii_lowercase(), n.to_string())),
                            Value::Bool(b) => Some((k.to_ascii_lowercase(), b.to_string())),
                            _ => None,
                        })
                        .collect(),
                    _ => continue,
                };
                if !name.is_empty() && name.len() <= 32 {
                    aliases.insert(name, values);
                }
            }
        }
        // A plain value of the settings: a computed one (`{"$command": …}`) is not known here.
        let plain = |section: &str, key: &str| {
            text_at(au, &[section, key])
                .filter(|v| !v.chars().any(char::is_control) && v.len() <= 255)
                .map(str::to_owned)
        };
        let said = |section: &str, key: &str| {
            au.get(section)
                .and_then(|s| s.get(key))
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty() && !v.chars().any(char::is_control) && v.len() <= 1024)
                .map(str::to_owned)
        };
        let flag = |section: &str, key: &str| {
            au.get(section)
                .and_then(|s| s.get(key))
                .and_then(Value::as_bool)
        };
        let speed = |section: &str| speed_of(au.get(section).and_then(|s| s.get("speed")));
        let speech = Speech {
            tts: TtsSpeech {
                voice: plain("tts", "voice"),
                speed: speed("tts"),
                style: plain("tts", "style"),
                prefix: said("tts", "prefix"),
                suffix: said("tts", "suffix"),
                choices: flag("choice", "speechEnabled"),
                priority: text_at(au, &["tts", "priority", "threshold"]).and_then(priority_level),
                rewrite: text_at(au, &["tts", "rewrite", "profile"])
                    .filter(|name| rewrite_named(name))
                    .map(str::to_owned),
            },
            narrate: NarrateSpeech {
                phases: plain("narrate", "phases"),
                speed: speed("narrate"),
                style: plain("narrate", "style"),
                prefix: said("narrate", "prefix"),
                suffix: said("narrate", "suffix"),
                reasoning_summaries: flag("narrate", "reasoningSummaries"),
            },
        };
        Self {
            speech,
            visual_thoughts: flag("visualThoughts", "enabled"),
            server: text_at(au, &["tts", "server"]).map(str::to_owned),
            tts_sink: text_at(au, &["tts", "device"])
                .or_else(|| text_at(au, &["tts", "sink"]))
                .map(str::to_owned),
            narrate_sink: own_sink(text_at(au, &["narrate", "sink"])),
            choices_sink: own_sink(text_at(au, &["choice", "sink"])),
            focus_sink: text_at(au, &["tts", "focus", "device"])
                .or_else(|| text_at(au, &["tts", "focus", "sink"]))
                .unwrap_or("vsink_focus")
                .to_owned(),
            source: text_at(au, &["stt", "device"])
                .or_else(|| text_at(au, &["stt", "source"]))
                .map(str::to_owned),
            source_server: text_at(au, &["stt", "server"]).map(str::to_owned),
            aliases,
            tts_on: au
                .get("tts")
                .and_then(|t| t.get("enabled"))
                .and_then(Value::as_bool),
            narrate_on: au
                .get("narrate")
                .and_then(|t| t.get("enabled"))
                .and_then(Value::as_bool),
            voices: match au.get("tts").and_then(|t| t.get("voices")) {
                Some(Value::Array(voices)) => {
                    let mut pool: Vec<String> = vec![];
                    for voice in voices.iter().filter_map(Value::as_str).map(str::trim) {
                        if named(voice, MAX_VOICE)
                            && pool.len() < 64
                            && !pool.iter().any(|v| v == voice)
                        {
                            pool.push(voice.to_owned());
                        }
                    }
                    pool
                }
                _ => crate::voices::SESSION_VOICES.map(str::to_owned).into(),
            },
            rewrite_profiles: rewrite_profiles(au.get("tts").and_then(|t| t.get("rewrite"))),
        }
    }

    /// This machine's Pi settings (missing or unreadable: nothing), with the
    /// `switchboard` section where Pi's settings name nothing.
    pub fn load(config: &Config) -> Self {
        let settings = paratenic::pi_settings_path(config)
            .ok()
            .and_then(|path| {
                let meta = std::fs::metadata(&path).ok()?;
                (meta.len() <= 4 * 1024 * 1024).then_some(path)
            })
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .unwrap_or(Value::Null);
        let mut defaults = Self::from_settings(&settings);
        let sb = &config.switchboard;
        defaults.server = defaults.server.or_else(|| sb.server.clone()).or_else(|| {
            std::env::var("PULSE_SERVER")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });
        defaults.tts_sink = defaults.tts_sink.or_else(|| sb.tts_sink.clone());
        defaults.narrate_sink = defaults.narrate_sink.or_else(|| sb.narrate_sink.clone());
        defaults
    }

    /// What a session of `profile` that never set them is taken to do.
    fn assumed(&self, sb: &SwitchboardConfig, profile: &str) -> (bool, bool) {
        let own = sb.profiles.get(profile);
        let pick = |profile: Option<bool>, fleet: Option<bool>, settings: Option<bool>| {
            profile.or(fleet).or(settings).unwrap_or(true)
        };
        (
            pick(own.and_then(|p| p.tts), sb.assume.tts, self.tts_on),
            pick(
                own.and_then(|p| p.narrate),
                sb.assume.narrate,
                self.narrate_on,
            ),
        )
    }
}

// ---------------------------------------------------------------------------
// What a session's documents say.

/// A session's saved `/tts` and `/narrate` settings (the `tts` module's
/// `settings`): only what it set, or what was written with it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Saved {
    pub tts_on: Option<bool>,
    pub tts_sink: Option<String>,
    pub server: Option<String>,
    pub focus: bool,
    pub solo: bool,
    pub narrate_on: Option<bool>,
    /// `Some(None)`: "as /tts" (`sink=tts`).
    pub narrate_sink: Option<Option<String>>,
    pub speech: Speech,
}

/// A speed as the commands save it: a number, or its text.
fn speed_of(value: Option<&Value>) -> Option<f64> {
    let speed = match value? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }?;
    (speed.is_finite() && speed > 0.0).then_some(speed)
}

/// `values.settings` of the `tts` module state; none when the session saved nothing.
pub fn saved_speech(module_state: &Value) -> Option<Saved> {
    let settings = module_state.get("values")?.get("settings")?;
    if !settings.is_object() {
        return None;
    }
    let tts = settings.get("tts").unwrap_or(&Value::Null);
    let narrate = settings.get("narrate").unwrap_or(&Value::Null);
    let speech = tts.get("speech").unwrap_or(&Value::Null);
    let name = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 255 && !s.chars().any(char::is_control))
            .map(str::to_owned)
    };
    let flag = |v: &Value, key: &str| v.get(key).and_then(Value::as_bool);
    // `voice=none` is saved as written: the provider's own, none of the session's.
    let own = |value: Option<String>| {
        value.filter(|v| !matches!(v.to_ascii_lowercase().as_str(), "none" | "null" | "unset"))
    };
    // What is said around a message, as it is: its spaces are part of it.
    let affix = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 1024 && !s.chars().any(char::is_control))
            .map(str::to_owned)
    };
    Some(Saved {
        tts_on: flag(tts, "enabled"),
        tts_sink: name(speech.get("sink")).or_else(|| name(speech.get("device"))),
        server: name(speech.get("server")),
        focus: tts
            .get("routing")
            .and_then(|r| flag(r, "focus"))
            .unwrap_or(false),
        solo: tts
            .get("routing")
            .and_then(|r| flag(r, "solo"))
            .unwrap_or(false),
        narrate_on: flag(narrate, "enabled"),
        narrate_sink: name(narrate.get("sink")).map(|s| own_sink(Some(&s))),
        speech: Speech {
            tts: TtsSpeech {
                voice: own(name(speech.get("voice"))),
                speed: speed_of(speech.get("speed")),
                style: own(name(speech.get("style"))),
                prefix: affix(tts.get("prefix")),
                suffix: affix(tts.get("suffix")),
                choices: flag(tts, "choices"),
                priority: name(tts.get("priority"))
                    .as_deref()
                    .and_then(priority_level),
                rewrite: name(tts.get("rewrite")).filter(|n| rewrite_named(n)),
            },
            narrate: NarrateSpeech {
                phases: name(narrate.get("phases")),
                speed: speed_of(narrate.get("speed")),
                style: own(name(narrate.get("style"))),
                prefix: affix(narrate.get("prefix")),
                suffix: affix(narrate.get("suffix")),
                reasoning_summaries: flag(narrate, "reasoningSummaries"),
            },
        },
    })
}

/// A session's live call, from its voice document.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct VoiceCall {
    pub kind: String,
    pub mode: String,
    pub phase: String,
    pub muted: bool,
    pub talking: bool,
    pub started_at_ms: u64,
    pub sent: u64,
    pub alias: Option<String>,
    pub label: Option<String>,
    /// The microphone: its Pulse source (none: the server's default) and server.
    pub source: Option<String>,
    pub server: Option<String>,
    /// The call's own speech output.
    pub sink: Option<String>,
    /// `tts=` of the call: speak while it lasts, even with /tts off.
    pub speaks: Option<bool>,
    pub error: Option<String>,
}

fn number(value: Option<&Value>) -> u64 {
    match value {
        Some(Value::Number(n)) => n
            .as_u64()
            .or_else(|| n.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64))
            .unwrap_or(0),
        _ => 0,
    }
}

/// The live call of an `agent-utils.voice` document; none when nothing is live.
pub fn voice_call(doc: &Value) -> Option<VoiceCall> {
    let call = doc.get("call").filter(|c| c.is_object())?;
    let settings = doc.get("settings").unwrap_or(&Value::Null);
    let overlay = call.get("overlay").unwrap_or(&Value::Null);
    let own = overlay.get("voice").unwrap_or(&Value::Null);
    let output = overlay.get("output").unwrap_or(&Value::Null);
    let text = |v: &Value, key: &str| {
        v.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 255)
            .map(crate::terminal_text)
    };
    // The daemon writes where it records from (`input`); before it has, the
    // call's own settings over the session's say.
    let input = call.get("input").filter(|i| i.is_object());
    let named = |key: &str| text(own, key).or_else(|| text(settings, key));
    let (source, server) = match input {
        Some(input) => (text(input, "device"), text(input, "server")),
        None => (named("source").or_else(|| named("device")), named("server")),
    };
    let ending = call.get("end").is_some_and(|e| !e.is_null());
    let kind = text(call, "kind").unwrap_or_else(|| "call".into());
    let mode = text(call, "mode").unwrap_or_else(|| "vad".into());
    Some(VoiceCall {
        phase: if ending {
            "ending".into()
        } else {
            text(call, "phase").unwrap_or_else(|| "listening".into())
        },
        muted: call.get("muted").and_then(Value::as_bool) == Some(true),
        talking: call.get("talking").and_then(Value::as_bool) == Some(true),
        started_at_ms: number(call.get("startedAt")),
        sent: number(call.get("sent")),
        alias: text(overlay, "alias"),
        label: text(call, "label"),
        source,
        server,
        sink: text(output, "sink"),
        speaks: output.get("tts").and_then(Value::as_bool),
        error: text(call, "error"),
        kind,
        mode,
    })
}

/// What a session's own `/tts status` and `/narrate status` said.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reported {
    pub tts: Option<(bool, Option<String>)>,
    pub narrate: Option<(bool, Option<Option<String>>)>,
    /// The saved settings' fingerprint this report stands with: adopted at
    /// the first read after it, and the report is dropped when they change.
    fingerprint: Option<String>,
}

fn fields(notice: &str) -> impl Iterator<Item = (&str, &str)> {
    notice
        .split(" · ")
        .filter_map(|field| field.split_once(':'))
        .map(|(k, v)| (k.trim(), v.trim()))
}

/// `tts:on · … · output:pulse/vsink_agent_tts · …` (agent-utils' /tts status,
/// also the reply to a /tts change): on or off, and the sink when it names one.
pub fn tts_status(notice: &str) -> Option<(bool, Option<String>)> {
    let mut on = None;
    let mut sink = None;
    for (key, value) in fields(notice) {
        match key {
            "tts" if on.is_none() => on = Some(value == "on"),
            "output" if sink.is_none() => {
                sink = value
                    .split_once('/')
                    .map(|(_, device)| device.trim())
                    .filter(|d| !d.is_empty() && !matches!(*d, "none" | "server-default"))
                    .map(str::to_owned);
            }
            _ => {}
        }
    }
    // An error (`/tts: …`) has no `tts:` field first.
    notice.starts_with("tts:").then_some((on?, sink))
}

/// `narrate:on · … · sink:vsink_agent_narrate (settings) · …`: on or off, and
/// its sink (`Some(None)`: as /tts).
pub fn narrate_status(notice: &str) -> Option<(bool, Option<Option<String>>)> {
    let mut on = None;
    let mut sink = None;
    for (key, value) in fields(notice) {
        match key {
            "narrate" if on.is_none() => on = Some(value == "on"),
            "sink" if sink.is_none() => {
                let name = value.strip_suffix(" (settings)").unwrap_or(value).trim();
                sink = Some(if name == "as /tts" || name.is_empty() {
                    None
                } else {
                    Some(name.to_owned())
                });
            }
            _ => {}
        }
    }
    notice.starts_with("narrate:").then_some((on?, sink))
}

// ---------------------------------------------------------------------------
// Pulse.

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PulsePort {
    pub index: u64,
    pub name: String,
    pub description: Option<String>,
    pub state: String,
}

/// A client's stream on a sink (playing) or a source (recording).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PulseStream {
    /// Its sink's or source's index.
    pub port: u64,
    /// `application.name`: `/tts:NAME` for agents' speech.
    pub name: String,
    pub host: Option<String>,
    pub muted: bool,
    pub corked: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PulseView {
    pub sinks: Vec<PulsePort>,
    pub sources: Vec<PulsePort>,
    pub playing: Vec<PulseStream>,
    pub recording: Vec<PulseStream>,
    pub default_sink: Option<String>,
    pub default_source: Option<String>,
}

fn pulse_ports(list: Option<&Value>) -> Vec<PulsePort> {
    list.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|port| {
            let name = port.get("name")?.as_str()?;
            (!name.is_empty() && name.len() <= 255 && !name.chars().any(char::is_control)).then(
                || PulsePort {
                    index: number(port.get("index")),
                    name: name.to_owned(),
                    description: port
                        .get("description")
                        .and_then(Value::as_str)
                        .filter(|d| !d.is_empty() && *d != name)
                        .map(|d| crate::terminal_text(d).chars().take(120).collect()),
                    state: port
                        .get("state")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_ascii_lowercase(),
                },
            )
        })
        .collect()
}

fn pulse_streams(list: Option<&Value>, port_key: &str) -> Vec<PulseStream> {
    list.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|stream| {
            // Only clients' streams: loopbacks and remaps are the server's own wiring.
            if stream.get("driver").and_then(Value::as_str) != Some("protocol-native.c") {
                return None;
            }
            let props = stream.get("properties")?;
            let name = props
                .get("application.name")
                .or_else(|| props.get("media.name"))
                .and_then(Value::as_str)?;
            Some(PulseStream {
                port: number(stream.get(port_key)),
                name: crate::terminal_text(name).chars().take(120).collect(),
                host: props
                    .get("application.process.host")
                    .and_then(Value::as_str)
                    .map(|h| crate::terminal_text(h).chars().take(120).collect()),
                muted: stream.get("mute").and_then(Value::as_bool) == Some(true),
                corked: stream.get("corked").and_then(Value::as_bool) == Some(true),
            })
        })
        .collect()
}

/// `pactl -f json list` and `pactl -f json info` of one server.
pub fn pulse_view(list: &Value, info: &Value) -> PulseView {
    let name = |key: &str| {
        info.get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    PulseView {
        sinks: pulse_ports(list.get("sinks")),
        sources: pulse_ports(list.get("sources")),
        playing: pulse_streams(list.get("sink_inputs"), "sink"),
        recording: pulse_streams(list.get("source_outputs"), "source"),
        default_sink: name("default_sink_name"),
        default_source: name("default_source_name"),
    }
}

pub(crate) async fn pactl(program: &str, server: &str, what: &[&str]) -> Result<Value> {
    let mut command = tokio::process::Command::new(program);
    command
        .args(["-s", server, "-f", "json"])
        .args(what)
        .env("LC_ALL", "C.UTF-8")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = command
        .spawn()
        .map_err(|e| Error::Transport(format!("{program}: {e}")))?;
    let output = tokio::time::timeout(PACTL_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| Error::Transport("pactl timed out".into()))?
        .map_err(|e| Error::Transport(format!("{program}: {e}")))?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr);
        return Err(Error::Transport(
            crate::terminal_text(message.trim())
                .chars()
                .take(200)
                .collect(),
        ));
    }
    if output.stdout.len() > MAX_PACTL_BYTES {
        return Err(Error::Limit("pactl output exceeds 8 MiB".into()));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|e| Error::Transport(format!("pactl output is not JSON: {e}")))
}

/// One Pulse server's sinks, sources and client streams.
pub async fn read_pulse(program: &str, server: &str) -> Result<PulseView> {
    let (list, info) = tokio::join!(
        pactl(program, server, &["list"]),
        pactl(program, server, &["info"])
    );
    Ok(pulse_view(&list?, &info.unwrap_or(Value::Null)))
}

/// A Pulse server's identity: `host:port` with the default port, so that
/// `sgu24:4713` and `sgu24` are one; resolved names map onto it in the board.
fn server_form(server: &str) -> String {
    let server = server.trim().trim_start_matches("tcp:");
    if server.is_empty() || server.starts_with('/') || server.starts_with("unix:") {
        return server.to_owned();
    }
    match server.rsplit_once(':') {
        Some((host, port)) if port.parse::<u16>().is_ok() && !host.is_empty() => {
            format!("{host}:{port}")
        }
        _ => format!("{server}:{PULSE_PORT}"),
    }
}

// ---------------------------------------------------------------------------
// Assembly: pure, from what was read.

/// A catalogue row with the session's documents.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SessionRead {
    pub id: String,
    pub title: String,
    pub name: Option<String>,
    pub profile: String,
    pub cwd: String,
    pub working: bool,
    pub active_at_ms: u64,
    pub settings_pending: bool,
    pub saved: Option<Saved>,
    pub call: Option<VoiceCall>,
    /// The saved settings as read, to tell when they change.
    pub fingerprint: String,
}

#[derive(Clone, Debug, Default)]
pub struct NodeRead {
    pub host: String,
    pub state: String,
    pub error: Option<String>,
    pub sessions: Vec<SessionRead>,
}

/// The agents' stable order: the live set when it was pinned, then everyone
/// who joined since. Nobody leaves it, and a session on it stays listed
/// however long it idles, until it is pinned again.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Roster {
    pub pinned_ms: u64,
    /// How many of `keys` were there when it was pinned.
    pub pinned: usize,
    pub keys: Vec<String>,
    /// Titles as last seen, for the ones that are gone.
    pub titles: BTreeMap<String, String>,
}

/// The label agent-utils names a session's Pulse streams with: its name, with
/// whitespace as `-`, at most 48 characters; else the first 8 of its id.
fn stream_label(name: &str) -> String {
    name.chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .take(48)
        .collect()
}
fn id_label(session_id: &str) -> String {
    session_id
        .strip_prefix("chord-")
        .unwrap_or(session_id)
        .chars()
        .take(8)
        .collect()
}

/// `/KIND:LABEL` → `(KIND, LABEL)` for the kinds agents' streams have.
pub(crate) fn stream_kind(name: &str) -> Option<(&str, &str)> {
    let (kind, label) = name.strip_prefix('/')?.split_once(':')?;
    matches!(kind, "tts" | "narrate" | "choices" | "call" | "stt" | "ptt").then_some((kind, label))
}

/// The same in ASCII, as agents that run in a plain locale must write it:
/// Pulse shows any other name of theirs as `(null)`.
fn ascii_label(name: &str) -> String {
    let plain = |c: char| if c.is_ascii() { c } else { ' ' };
    stream_label(&name.chars().map(plain).collect::<String>())
}

/// The labels a session's Pulse streams may carry.
pub(crate) fn session_labels(id: &str, names: &[Option<&str>]) -> Vec<String> {
    let mut out = vec![id_label(id)];
    for name in names.iter().flatten() {
        for label in [stream_label(name), ascii_label(name)] {
            if !label.is_empty() && !out.contains(&label) {
                out.push(label);
            }
        }
    }
    out
}

/// A stream's client host is this node (`node`, or `node.domain`).
pub(crate) fn on_node(stream_host: &str, node: &str) -> bool {
    let (host, node) = (stream_host.to_ascii_lowercase(), node.to_ascii_lowercase());
    host == node || host.starts_with(&format!("{node}."))
}

struct Ports {
    /// (server form, name) → port.
    map: BTreeMap<(String, String), Port>,
    /// Server form → its canonical form (resolved addresses).
    canon: HashMap<String, String>,
    /// Canonical form → the spelling shown.
    shown: HashMap<String, String>,
}
impl Ports {
    fn server(&self, server: &str) -> String {
        let form = server_form(server);
        self.canon.get(&form).cloned().unwrap_or(form)
    }
    fn touch(&mut self, server: &str, name: &str) -> &mut Port {
        let server = self.server(server);
        let shown = self.shown.get(&server).cloned().unwrap_or(server.clone());
        self.map
            .entry((server, name.to_owned()))
            .or_insert_with(|| Port {
                id: format!("{shown}/{name}"),
                name: name.to_owned(),
                server: shown,
                state: "unknown".into(),
                ..Port::default()
            })
    }
    /// Name a port for a role or a route: it is shown first.
    fn pin(&mut self, server: &str, name: &str, role: Option<&str>) -> String {
        let port = self.touch(server, name);
        port.pinned = true;
        if let Some(role) = role {
            if !port.roles.iter().any(|r| r == role) {
                port.roles.push(role.to_owned());
            }
        }
        port.id.clone()
    }
    fn finish(self) -> Vec<Port> {
        let mut ports: Vec<Port> = self.map.into_values().collect();
        ports.sort_by(|a, b| {
            (!a.pinned, &a.server, !a.roles.is_empty(), &a.name).cmp(&(
                !b.pinned,
                &b.server,
                !b.roles.is_empty(),
                &b.name,
            ))
        });
        // Pinned: configured roles first, in the order they are spoken through.
        let rank = |p: &Port| {
            ["tts", "narrate", "choices", "focus"]
                .iter()
                .position(|r| p.roles.iter().any(|x| x == r))
                .unwrap_or(9)
        };
        ports.sort_by_key(|p| (!p.pinned, rank(p)));
        ports
    }
}

pub struct Inputs<'a> {
    pub config: &'a SwitchboardConfig,
    pub defaults: &'a Defaults,
    pub nodes: &'a [NodeRead],
    /// Server (any spelling read) → its view, or why it could not be read.
    pub pulse: &'a [(String, std::result::Result<PulseView, String>)],
    /// Server forms that are one server (resolved addresses).
    pub canon: &'a HashMap<String, String>,
    pub reports: &'a HashMap<String, Reported>,
    pub now_ms: u64,
}

/// The board from what was read, and the roster brought up to date: live
/// agents not on it are appended (most recently active first), nothing leaves.
pub fn assemble(inputs: &Inputs, roster: &mut Roster) -> Switchboard {
    let Inputs {
        config,
        defaults,
        nodes,
        pulse,
        canon,
        reports,
        now_ms,
    } = *inputs;
    let default_server = defaults.server.clone().unwrap_or_default();
    let mut shown = HashMap::new();
    for server in std::iter::once(default_server.as_str())
        .chain(pulse.iter().map(|(server, _)| server.as_str()))
        .filter(|s| !s.is_empty())
    {
        let form = server_form(server);
        let key = canon.get(&form).cloned().unwrap_or(form.clone());
        shown.entry(key).or_insert(form);
    }
    let new_ports = || Ports {
        map: BTreeMap::new(),
        canon: canon.clone(),
        shown: shown.clone(),
    };
    let (mut sinks, mut sources) = (new_ports(), new_ports());

    // The servers' own ports, and their client streams by port name.
    let mut servers = vec![];
    let mut playing: Vec<(String, String, &PulseStream)> = vec![];
    let mut recording: Vec<(String, String, &PulseStream)> = vec![];
    let mut default_source: HashMap<String, String> = HashMap::new();
    for (server, view) in pulse {
        let key = sinks.server(server);
        let label = shown.get(&key).cloned().unwrap_or(key.clone());
        match view {
            Ok(view) => {
                servers.push(ServerStatus {
                    server: label,
                    state: "ok".into(),
                    error: None,
                });
                for (ports, list, default) in [
                    (&mut sinks, &view.sinks, &view.default_sink),
                    (&mut sources, &view.sources, &view.default_source),
                ] {
                    for found in list {
                        let port = ports.touch(server, &found.name);
                        port.state = found.state.clone();
                        port.description = found.description.clone();
                        if default.as_deref() == Some(&found.name) {
                            port.roles.push("default".into());
                        }
                    }
                }
                if let Some(name) = &view.default_source {
                    default_source.insert(key.clone(), name.clone());
                }
                let named = |list: &[PulsePort], index: u64| {
                    list.iter()
                        .find(|p| p.index == index)
                        .map(|p| p.name.clone())
                };
                for stream in &view.playing {
                    if let Some(name) = named(&view.sinks, stream.port) {
                        playing.push((key.clone(), name, stream));
                    }
                }
                for stream in &view.recording {
                    if let Some(name) = named(&view.sources, stream.port) {
                        recording.push((key.clone(), name, stream));
                    }
                }
            }
            Err(error) => servers.push(ServerStatus {
                server: label,
                state: if error.is_empty() {
                    "unread"
                } else {
                    "unreachable"
                }
                .into(),
                error: (!error.is_empty()).then(|| error.clone()),
            }),
        }
    }
    let read_ok: HashSet<String> = pulse
        .iter()
        .filter(|(_, view)| view.is_ok())
        .map(|(server, _)| sinks.server(server))
        .collect();

    // Configured roles.
    if !default_server.is_empty() {
        for (name, role) in [
            (defaults.tts_sink.as_deref(), "tts"),
            (defaults.narrate_sink.as_deref(), "narrate"),
            (defaults.choices_sink.as_deref(), "choices"),
            (Some(defaults.focus_sink.as_str()), "focus"),
        ] {
            if let Some(name) = name {
                let id = sinks.pin(&default_server, name, Some(role));
                // The focus sink exists only while a session uses it: listed, not pinned, until then.
                if role == "focus" {
                    if let Some(port) = sinks.map.values_mut().find(|p| p.id == id) {
                        port.pinned = port.roles.len() > 1;
                    }
                }
            }
        }
    }
    let voice_server = defaults
        .source_server
        .clone()
        .unwrap_or_else(|| default_server.clone());
    let mut aliases = vec![];
    for (name, values) in &defaults.aliases {
        let server = values
            .get("server")
            .cloned()
            .unwrap_or(voice_server.clone());
        let role = format!("call:{name}");
        let source = values
            .get("source")
            .or_else(|| values.get("device"))
            .filter(|_| !server.is_empty())
            .map(|source| sources.pin(&server, source, Some(&role)));
        let sink = values
            .get("sink")
            .filter(|_| !default_server.is_empty())
            .map(|sink| sinks.pin(&default_server, sink, Some(&role)));
        aliases.push(Alias {
            name: name.clone(),
            source,
            sink,
        });
    }
    if let Some(source) = &defaults.source {
        if !voice_server.is_empty() {
            sources.pin(&voice_server, source, Some("stt"));
        }
    }
    // The microphone a call without a source of its own records from.
    for (server, name) in &default_source {
        if let Some(port) = sources.map.get_mut(&(server.clone(), name.clone())) {
            port.pinned = true;
        }
    }

    // All unarchived agents, including those with no recent activity.
    let mut agents: Vec<Agent> = vec![];
    let mut labels: Vec<(usize, Vec<String>)> = vec![];
    for node in nodes {
        for session in &node.sessions {
            let names = session_labels(
                &session.id,
                &[
                    session.call.as_ref().and_then(|c| c.label.as_deref()),
                    session.name.as_deref(),
                    Some(session.title.as_str()),
                ],
            );
            let key = format!("{}/{}", node.host, session.id);
            let saved = session.saved.clone().unwrap_or_default();
            let report = reports.get(&key).filter(|r| {
                r.fingerprint
                    .as_deref()
                    .is_none_or(|f| f == session.fingerprint)
            });
            let (assume_tts, assume_narrate) = defaults.assumed(config, &session.profile);
            let server = saved.server.clone().unwrap_or(default_server.clone());
            let call = session.call.as_ref();
            // A live call's own output carries all the session's speech, and
            // `tts=on` (the default with a sink) speaks even with /tts off.
            let call_sink = call
                .and_then(|c| c.sink.as_deref())
                .filter(|_| !server.is_empty())
                .map(|sink| sinks.pin(&server, sink, None));
            let call_speaks = call.is_some_and(|c| c.speaks.unwrap_or(c.sink.is_some()));
            let mut channel = |on: Option<bool>,
                               sink: Option<String>,
                               reported: Option<(bool, Option<String>)>,
                               assumed: bool,
                               fallback: Option<&String>,
                               forced: bool| {
                let (on, sink, basis) = match reported {
                    Some((on, reported_sink)) => (on, reported_sink.or(sink), "reported"),
                    None => match on {
                        Some(on) => (on, sink, "set"),
                        None => (assumed, sink, "assumed"),
                    },
                };
                let sink = if saved.focus && basis != "reported" {
                    Some(defaults.focus_sink.clone())
                } else {
                    sink.or_else(|| fallback.cloned())
                };
                let port = match &call_sink {
                    Some(port) => Some(port.clone()),
                    None => sink
                        .filter(|_| !server.is_empty())
                        .map(|sink| sinks.pin(&server, &sink, None)),
                };
                Channel {
                    on: on || forced,
                    port,
                    basis: if call_sink.is_some() || (forced && !on) {
                        "call"
                    } else {
                        basis
                    }
                    .into(),
                    live: false,
                    muted: false,
                }
            };
            let tts = channel(
                saved.tts_on,
                saved.tts_sink.clone(),
                report.and_then(|r| r.tts.clone()),
                assume_tts,
                defaults.tts_sink.as_ref(),
                call_speaks,
            );
            // Narration's own sink, else where /tts plays.
            let tts_sink = saved.tts_sink.clone().or(defaults.tts_sink.clone());
            let narrate_fallback = defaults.narrate_sink.clone().or(tts_sink.clone());
            let narrate = channel(
                saved.narrate_on,
                match &saved.narrate_sink {
                    Some(Some(sink)) => Some(sink.clone()),
                    Some(None) => tts_sink.clone(),
                    None => None,
                },
                report.and_then(|r| r.narrate.clone()).map(|(on, sink)| {
                    (
                        on,
                        match sink {
                            Some(Some(sink)) => Some(sink),
                            Some(None) => tts_sink.clone(),
                            None => None,
                        },
                    )
                }),
                assume_narrate,
                narrate_fallback.as_ref(),
                false,
            );
            let call = call.map(|c| {
                let server = c.server.clone().unwrap_or(voice_server.clone());
                let source = c
                    .source
                    .clone()
                    .or_else(|| default_source.get(&sources.server(&server)).cloned())
                    .filter(|_| !server.is_empty())
                    .map(|source| sources.pin(&server, &source, None));
                Call {
                    kind: c.kind.clone(),
                    mode: c.mode.clone(),
                    phase: c.phase.clone(),
                    muted: c.muted,
                    talking: c.talking,
                    started_at_ms: c.started_at_ms,
                    sent: c.sent,
                    alias: c.alias.clone(),
                    source,
                    sink: call_sink.clone(),
                    error: c.error.clone(),
                    live: false,
                }
            });
            labels.push((agents.len(), names));
            agents.push(Agent {
                key,
                host: node.host.clone(),
                session_id: session.id.clone(),
                title: if session.title.is_empty() {
                    id_label(&session.id)
                } else {
                    session.title.clone()
                },
                profile: session.profile.clone(),
                cwd: session.cwd.clone(),
                working: session.working,
                settings_pending: session.settings_pending,
                active_at_ms: session.active_at_ms,
                tts,
                narrate,
                focus: saved.focus,
                solo: saved.solo,
                call,
                voice: saved
                    .speech
                    .tts
                    .voice
                    .clone()
                    .or_else(|| crate::voices::of_session(&session.id, &defaults.voices))
                    .or_else(|| defaults.speech.tts.voice.clone()),
                speech: saved.speech.clone(),
                own_sinks: Sinks {
                    tts: saved.tts_sink.clone(),
                    narrate: saved
                        .narrate_sink
                        .clone()
                        .map(|sink| sink.unwrap_or("tts".into())),
                },
                ..Agent::default()
            });
        }
    }

    // Live streams: whose they are, by label. When several sessions share one
    // (a title, or the short id of a node's managed agents): the stream's own
    // node, then the one that has this kind on.
    let owner = |agents: &[Agent], kind: &str, label: &str, host: Option<&str>| -> Option<usize> {
        let mut found: Vec<usize> = labels
            .iter()
            .filter(|(_, names)| names.iter().any(|n| n == label))
            .map(|(index, _)| *index)
            .collect();
        if let Some(host) = host {
            let here = |index: &usize| on_node(host, &agents[*index].host);
            if found.iter().any(here) {
                found.retain(here);
            }
        }
        let on = |index: &&usize| match kind {
            "tts" | "choices" => agents[**index].tts.on,
            "narrate" => agents[**index].narrate.on,
            _ => agents[**index].call.is_some(),
        };
        found.iter().find(on).or(found.first()).copied()
    };
    for (server, port_name, stream) in &playing {
        let agent = stream_kind(&stream.name).and_then(|(kind, label)| {
            Some((kind, owner(&agents, kind, label, stream.host.as_deref())?))
        });
        let port = sinks.touch(server, port_name);
        match agent {
            Some((kind, index)) => {
                port.live += 1;
                port.pinned = true;
                let id = port.id.clone();
                let agent = &mut agents[index];
                let channel = match kind {
                    "tts" => Some(&mut agent.tts),
                    "narrate" => Some(&mut agent.narrate),
                    _ => None,
                };
                if let Some(channel) = channel {
                    channel.live = true;
                    channel.muted = stream.muted;
                    // Nothing says where it is set to play: where it plays now does.
                    if channel.basis == "assumed" {
                        channel.port = Some(id);
                    }
                }
            }
            None => {
                if port.others.len() < 12 && !port.others.contains(&stream.name) {
                    port.others.push(stream.name.clone());
                }
            }
        }
    }
    for (server, port_name, stream) in &recording {
        let agent = stream_kind(&stream.name)
            .filter(|(kind, _)| matches!(*kind, "call" | "stt" | "ptt"))
            .and_then(|(kind, label)| owner(&agents, kind, label, stream.host.as_deref()));
        let port = sources.touch(server, port_name);
        match agent {
            Some(index) => {
                port.live += 1;
                port.pinned = true;
                let id = port.id.clone();
                if let Some(call) = &mut agents[index].call {
                    call.live = true;
                    call.source = Some(id);
                }
            }
            None => {
                if port.others.len() < 12 && !port.others.contains(&stream.name) {
                    port.others.push(stream.name.clone());
                }
            }
        }
    }

    // Routes per port; ports of servers that were read and lack them are missing.
    let count = |ports: &mut Ports, id: &Option<String>| {
        if let Some(port) = id
            .as_ref()
            .and_then(|id| ports.map.values_mut().find(|p| &p.id == id))
        {
            port.routes += 1;
        }
    };
    for agent in &agents {
        if agent.tts.on {
            count(&mut sinks, &agent.tts.port);
        }
        if agent.narrate.on {
            count(&mut sinks, &agent.narrate.port);
        }
        if let Some(call) = &agent.call {
            count(&mut sources, &call.source);
        }
    }
    for ports in [&mut sinks, &mut sources] {
        for ((server, _), port) in ports.map.iter_mut() {
            if port.state == "unknown" && read_ok.contains(server) {
                port.state = "missing".into();
            }
        }
    }
    // Monitors are every sink's tap, not microphones: listed only when used.
    sources
        .map
        .retain(|(_, name), port| port.pinned || !name.ends_with(".monitor"));

    // The roster: its order, then the newcomers.
    let pinned_now = roster.keys.is_empty();
    let on_roster: HashSet<&String> = roster.keys.iter().collect();
    let mut newcomers: Vec<&Agent> = agents
        .iter()
        .filter(|a| !on_roster.contains(&a.key))
        .collect();
    newcomers.sort_by(|a, b| {
        (b.call.is_some(), b.working, b.active_at_ms, &a.key).cmp(&(
            a.call.is_some(),
            a.working,
            a.active_at_ms,
            &b.key,
        ))
    });
    roster.keys.extend(newcomers.iter().map(|a| a.key.clone()));
    if pinned_now {
        roster.pinned_ms = now_ms;
        roster.pinned = roster.keys.len();
    }
    if roster.keys.len() > agents.len() + MAX_GONE {
        // Full: the gone make room first, from the front. One whose node did
        // not answer is not known to be gone, and keeps its place.
        let live: HashSet<&String> = agents.iter().map(|a| &a.key).collect();
        let silent: HashSet<&str> = nodes
            .iter()
            .filter(|n| n.state != "ok")
            .map(|n| n.host.as_str())
            .collect();
        let ended = |key: &String| {
            let host = key.split_once('/').map_or(key.as_str(), |(host, _)| host);
            !live.contains(key) && !silent.contains(host)
        };
        let mut excess = roster.keys.len() - agents.len() - MAX_GONE;
        let mut dropped_pinned = 0;
        let pinned = roster.pinned;
        let mut index = 0;
        roster.keys.retain(|key| {
            let drop = excess > 0 && ended(key);
            if drop {
                excess -= 1;
                if index < pinned {
                    dropped_pinned += 1;
                }
            }
            index += 1;
            !drop
        });
        roster.pinned -= dropped_pinned;
    }
    for agent in &agents {
        if roster.titles.get(&agent.key) != Some(&agent.title) {
            roster.titles.insert(agent.key.clone(), agent.title.clone());
        }
    }
    let kept: HashSet<&String> = roster.keys.iter().collect();
    roster.titles.retain(|key, _| kept.contains(key));
    let mut by_key: HashMap<String, Agent> =
        agents.into_iter().map(|a| (a.key.clone(), a)).collect();
    let mut ordered = vec![];
    for (index, key) in roster.keys.iter().enumerate() {
        let mut agent = by_key.remove(key).unwrap_or_else(|| {
            let (host, session_id) = key.split_once('/').unwrap_or((key, ""));
            Agent {
                key: key.clone(),
                host: host.to_owned(),
                session_id: session_id.to_owned(),
                title: roster
                    .titles
                    .get(key)
                    .cloned()
                    .unwrap_or_else(|| id_label(session_id)),
                gone: true,
                ..Agent::default()
            }
        });
        agent.slot = index + 1;
        agent.fresh = index >= roster.pinned;
        ordered.push(agent);
    }

    let routed = ordered
        .iter()
        .filter(|a| !a.gone && (a.tts.on || a.narrate.on || a.call.is_some()))
        .count();
    let calls = ordered.iter().filter(|a| a.call.is_some()).count();
    let rows = crate::defaults::rows(&ordered, defaults);
    Switchboard {
        observed_at: paratenic::now_rfc3339(),
        observed_ms: now_ms,
        window_minutes: config.window_minutes,
        servers,
        sinks: sinks.finish(),
        sources: sources.finish(),
        agents: ordered,
        aliases,
        nodes: nodes
            .iter()
            .map(|n| NodeStatus {
                host: n.host.clone(),
                state: n.state.clone(),
                error: n.error.clone(),
                sessions: n.sessions.len(),
            })
            .collect(),
        roster_pinned_ms: roster.pinned_ms,
        routed,
        calls,
        voices: defaults.voices.clone(),
        rewrite_profiles: defaults.rewrite_profiles.clone(),
        speech_defaults: defaults.speech.clone(),
        defaults: rows,
        visual_thoughts: defaults.visual_thoughts,
    }
}

// ---------------------------------------------------------------------------
// Commands.

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SendInput {
    /// Agents to address: `HOST/SESSION` keys (as the board lists them).
    pub agents: Vec<String>,
    /// `tts`, `narrate`, `call`, `stt` or `ptt`.
    pub command: String,
    /// The command's arguments as typed after it: `off`, `sink=vsink_focus`,
    /// `bt`, `hangup`, `mute`.
    pub args: String,
    /// Starting voice input: first end every other listed agent's voice input
    /// on `source` (any microphone when unset), so one agent listens at a time.
    pub exclusive: bool,
    /// The microphone ([`Port::id`]) `exclusive` clears.
    pub source: Option<String>,
    /// Required: this changes what agents on other machines say and hear.
    pub confirmed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Receipt {
    pub agent: String,
    /// The command as sent: `/tts off`.
    pub text: String,
    pub ok: bool,
    /// What the session answered.
    pub notices: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct SendReceipt {
    pub receipts: Vec<Receipt>,
    pub sent: usize,
    pub failed: usize,
    /// What puts it back: `ag sessions undo ID` (Sessions only: a model or
    /// thinking level, a name, an archived session).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo: Option<String>,
}

/// How agents speak: `/tts` and `/narrate` settings for each named agent.
/// Whether each speaks at all stays as it was.
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SetInput {
    /// Agents to address: `HOST/SESSION` keys (as the board lists them).
    pub agents: Vec<String>,
    pub tts: TtsSpeech,
    pub narrate: NarrateSpeech,
    /// Required: this changes how agents on other machines sound.
    pub confirmed: bool,
}

/// A voice's or a style's name: letters, digits and `-_.:()`. Nothing the
/// session could take for a variable (`$NAME`) or another setting.
fn named(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.chars().count() <= max
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.:()".contains(c))
}

/// One argument's value as the commands read it: quoted, with `\\` and `'` escaped.
fn quoted(value: &str) -> String {
    let mut out = String::from("'");
    for c in value.chars() {
        if c == '\\' || c == '\'' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('\'');
    out
}

fn speed_arg(what: &str, speed: f64) -> Result<String> {
    if !speed.is_finite() || !(0.25..=4.0).contains(&speed) {
        return Err(Error::Invalid(format!("{what} speed must be 0.25 to 4")));
    }
    Ok(format!("speed={speed}"))
}

fn name_arg(what: &str, key: &str, value: &str, max: usize) -> Result<String> {
    let value = value.trim();
    if !named(value, max) {
        return Err(Error::Invalid(format!(
            "{what} {key} must be a name of at most {max} letters, digits and -_.:()"
        )));
    }
    Ok(format!("{key}={value}"))
}

/// A prefix or suffix: one printable line. A `$` is refused: the session
/// would read `$NAME` from its own environment and say it aloud.
fn affix_arg(what: &str, key: &str, value: &str) -> Result<String> {
    if value.chars().count() > MAX_AFFIX || value.chars().any(char::is_control) {
        return Err(Error::Invalid(format!(
            "{what} {key} must be one line of at most {MAX_AFFIX} characters"
        )));
    }
    if value.contains('$') {
        return Err(Error::Invalid(format!("{what} {key} cannot contain $")));
    }
    Ok(format!("{key}={}", quoted(value)))
}

pub(crate) const fn on_off(on: bool) -> &'static str {
    if on { "on" } else { "off" }
}

/// `/tts`'s arguments for a change; none when it changes nothing of `/tts`.
pub fn tts_args(set: &TtsSpeech) -> Result<Option<String>> {
    let mut args = vec![];
    if let Some(voice) = &set.voice {
        args.push(name_arg("/tts", "voice", voice, MAX_VOICE)?);
    }
    if let Some(speed) = set.speed {
        args.push(speed_arg("/tts", speed)?);
    }
    if let Some(style) = &set.style {
        args.push(name_arg("/tts", "style", style, MAX_VOICE)?);
    }
    if let Some(prefix) = &set.prefix {
        args.push(affix_arg("/tts", "prefix", prefix)?);
    }
    if let Some(suffix) = &set.suffix {
        args.push(affix_arg("/tts", "suffix", suffix)?);
    }
    if let Some(choices) = set.choices {
        args.push(format!("choices={}", on_off(choices)));
    }
    if let Some(value) = &set.priority {
        let priority = if value.eq_ignore_ascii_case("default") {
            "default".to_owned()
        } else {
            priority_level(value).ok_or_else(|| {
                Error::Invalid("/tts priority must be p0, p1, p2, p3 or default".into())
            })?
        };
        args.push(format!("priority={priority}"));
    }
    if let Some(rewrite) = &set.rewrite {
        let rewrite = rewrite.trim();
        if !rewrite.eq_ignore_ascii_case("default") && !rewrite_named(rewrite) {
            return Err(Error::Invalid(format!(
                "/tts rewrite must be a profile's name of at most {MAX_REWRITE} letters, digits and ._- (or default)"
            )));
        }
        args.push(format!("rewrite={rewrite}"));
    }
    Ok((!args.is_empty()).then(|| args.join(" ")))
}

/// `/narrate`'s arguments for a change, without `enabled=` (each session
/// keeps its own); none when it changes nothing of `/narrate`.
pub fn narrate_args(set: &NarrateSpeech) -> Result<Option<String>> {
    let mut args = vec![];
    if let Some(phases) = &set.phases {
        if !matches!(phases.as_str(), "before" | "after" | "both") {
            return Err(Error::Invalid(
                "/narrate phases must be before, after or both".into(),
            ));
        }
        args.push(format!("phases={phases}"));
    }
    if let Some(speed) = set.speed {
        args.push(speed_arg("/narrate", speed)?);
    }
    if let Some(style) = &set.style {
        args.push(name_arg("/narrate", "style", style, MAX_VOICE)?);
    }
    if let Some(prefix) = &set.prefix {
        args.push(affix_arg("/narrate", "prefix", prefix)?);
    }
    if let Some(suffix) = &set.suffix {
        args.push(affix_arg("/narrate", "suffix", suffix)?);
    }
    if let Some(prefer) = set.reasoning_summaries {
        args.push(format!("reasoning_summaries={}", on_off(prefer)));
    }
    Ok((!args.is_empty()).then(|| args.join(" ")))
}

/// What a change does for one agent: its commands' arguments, and whether
/// each channel is on as far as the board knows (none: the session is asked).
#[derive(Clone, Debug, PartialEq)]
pub struct SetOrder {
    pub agent: String,
    pub session: String,
    pub tts: Option<(String, Option<bool>)>,
    pub narrate: Option<(String, Option<bool>)>,
}

/// Whether a channel is on, when the session itself said so (its status or
/// its saved settings): an assumed route, or a call's, is not its setting.
fn known(channel: &Channel) -> Option<bool> {
    matches!(channel.basis.as_str(), "reported" | "set").then_some(channel.on)
}

/// A change's orders, one per agent, validated before anything is sent.
pub fn plan_set(input: &SetInput, board: Option<&Switchboard>) -> Result<Vec<SetOrder>> {
    if input.agents.is_empty() || input.agents.len() > MAX_TARGETS {
        return Err(Error::Invalid(format!("address 1–{MAX_TARGETS} agents")));
    }
    let tts = tts_args(&input.tts)?;
    let narrate = narrate_args(&input.narrate)?;
    if tts.is_none() && narrate.is_none() {
        return Err(Error::Invalid(
            "name a setting: voice, speed, style, prefix, suffix, choices, priority, rewrite, phases or reasoning summaries".into(),
        ));
    }
    for args in [&tts, &narrate].into_iter().flatten() {
        // `enabled=off` is still to be added to /narrate's.
        if args.chars().count() + 12 > MAX_ARGS {
            return Err(Error::Invalid(format!(
                "the settings come to more than {MAX_ARGS} characters"
            )));
        }
    }
    let mut seen = HashSet::new();
    let mut out = vec![];
    for key in &input.agents {
        let (_, session) = agent_key(key)?;
        if !seen.insert(key) {
            continue;
        }
        let agent = board.and_then(|b| b.agents.iter().find(|a| &a.key == key));
        out.push(SetOrder {
            agent: key.clone(),
            session: session.to_owned(),
            tts: tts
                .clone()
                .map(|args| (args, agent.and_then(|a| known(&a.tts)))),
            narrate: narrate
                .clone()
                .map(|args| (args, agent.and_then(|a| known(&a.narrate)))),
        });
    }
    Ok(out)
}

/// `/COMMAND ARGS`, when the command is one the switchboard sends and its
/// arguments are one printable line.
pub fn command_text(command: &str, args: &str) -> Result<String> {
    if !COMMANDS.contains(&command) {
        return Err(Error::Invalid(format!(
            "command must be one of {}",
            COMMANDS.join(", ")
        )));
    }
    let args = args.trim();
    if args.chars().count() > MAX_ARGS || args.chars().any(char::is_control) {
        return Err(Error::Invalid(format!(
            "arguments must be one line of at most {MAX_ARGS} characters"
        )));
    }
    Ok(if args.is_empty() {
        format!("/{command}")
    } else {
        format!("/{command} {args}")
    })
}

/// `HOST/SESSION` → its parts.
pub fn agent_key(key: &str) -> Result<(&str, &str)> {
    key.split_once('/')
        .filter(|(host, session)| {
            !host.is_empty()
                && !session.is_empty()
                && key.len() <= 512
                && !key.chars().any(char::is_control)
        })
        .ok_or_else(|| Error::Invalid(format!("agent must be HOST/SESSION: {key:?}")))
}

/// What ends a call's kind of voice input.
fn hangup(kind: &str) -> &'static str {
    match kind {
        "stt" => "/stt off",
        "ptt" => "/ptt off",
        _ => "/call hangup",
    }
}

/// The commands a send comes to, in order: for an exclusive start, the other
/// agents' voice input on that microphone ends first.
pub fn plan(input: &SendInput, board: Option<&Switchboard>) -> Result<Vec<(String, String)>> {
    if input.agents.is_empty() || input.agents.len() > MAX_TARGETS {
        return Err(Error::Invalid(format!("address 1–{MAX_TARGETS} agents")));
    }
    let text = command_text(&input.command, &input.args)?;
    for key in &input.agents {
        agent_key(key)?;
    }
    let mut out = vec![];
    if input.exclusive && matches!(input.command.as_str(), "call" | "stt" | "ptt") {
        // An unmatched recording on this source may belong to a voice
        // still being checked. A quiet unchecked row alone blocks nothing.
        if board.is_some_and(|b| {
            b.agents.iter().any(|a| !a.gone && a.settings_pending)
                && b.sources.iter().any(|p| {
                    input.source.as_ref().is_none_or(|s| s == &p.id)
                        && (p.live
                            > b.agents
                                .iter()
                                .filter_map(|a| a.call.as_ref())
                                .filter(|c| c.live && c.source.as_ref() == Some(&p.id))
                                .count()
                            || p.others.iter().any(|s| stream_kind(s).is_some()))
                })
        }) {
            return Err(Error::Invalid(
                "voice checks pending; cannot confirm exclusive microphone use yet".into(),
            ));
        }
        let targets: HashSet<&String> = input.agents.iter().collect();
        for agent in board.into_iter().flat_map(|b| &b.agents) {
            let Some(call) = &agent.call else { continue };
            if targets.contains(&agent.key)
                || input
                    .source
                    .as_ref()
                    .is_some_and(|source| call.source.as_ref() != Some(source))
            {
                continue;
            }
            out.push((agent.key.clone(), hangup(&call.kind).to_owned()));
        }
    }
    out.extend(input.agents.iter().map(|key| (key.clone(), text.clone())));
    Ok(out)
}

fn failed(command: &str, notices: &[String]) -> bool {
    notices.iter().any(|notice| {
        COMMANDS
            .iter()
            .any(|name| notice.starts_with(&format!("/{name}:")))
            || notice.starts_with(&format!("/{command} failed"))
    })
}

fn request_id() -> String {
    format!("ag-switchboard-{}", uuid::Uuid::new_v4().simple())
}

/// One command for one session: the agent's key, its session id, the text.
struct Order {
    agent: String,
    session: String,
    text: String,
}
impl Order {
    fn failed(&self, error: String) -> Receipt {
        Receipt {
            agent: self.agent.clone(),
            text: self.text.clone(),
            ok: false,
            notices: vec![],
            error: Some(error),
        }
    }
}

/// Submit one command to its session and say what came of it.
async fn submit(chord: &mut Chord, order: &Order) -> Receipt {
    let Order {
        agent,
        session,
        text,
    } = order;
    let params = json!({ "sessionId": session, "requestId": request_id(), "content": text });
    match chord.call("conversation.submit", params).await {
        Ok(result) => {
            let notices: Vec<String> = result
                .get("notices")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|n| crate::terminal_text(n).chars().take(2000).collect())
                .collect();
            // A module command answers `{command, status, notices}`; anything
            // else was taken as a prompt: the node's agent-utils lacks it.
            let ran = result.get("command").and_then(Value::as_str).is_some();
            let command = text.trim_start_matches('/').split(' ').next().unwrap_or("");
            Receipt {
                agent: agent.clone(),
                text: text.clone(),
                ok: ran && !failed(command, &notices),
                error: (!ran)
                    .then(|| format!("{} is not a command there: it was sent as a message", text)),
                notices,
            }
        }
        Err(error) => order.failed(error.to_string()),
    }
}

/// Submit commands to one node's sessions, in order, on one connection.
async fn send_node(endpoint: &Endpoint, commands: &[Order]) -> Vec<Receipt> {
    let mut receipts = vec![];
    let mut chord = match Chord::connect(endpoint).await {
        Ok(chord) => chord,
        Err(error) => {
            return commands
                .iter()
                .map(|order| order.failed(error.to_string()))
                .collect();
        }
    };
    for order in commands {
        receipts.push(submit(&mut chord, order).await);
    }
    chord.close().await;
    receipts
}

/// Change how one node's sessions speak, on one connection. Each session
/// keeps whether it speaks: `/tts KEY=VALUE` switches `/tts` on, so a silent
/// session gets `/tts off` after it; `/narrate` is told `enabled=` as it was.
/// Where the board only assumes a session's state, the session is asked first
/// (`/tts status`), and left alone when it does not say.
async fn set_node(endpoint: &Endpoint, orders: &[SetOrder]) -> Vec<Receipt> {
    let refuse = |order: &SetOrder, error: &str| {
        let mut out = vec![];
        for (command, part) in [("tts", &order.tts), ("narrate", &order.narrate)] {
            if let Some((args, _)) = part {
                out.push(Receipt {
                    agent: order.agent.clone(),
                    text: format!("/{command} {args}"),
                    ok: false,
                    notices: vec![],
                    error: Some(error.to_owned()),
                });
            }
        }
        out
    };
    let mut chord = match Chord::connect(endpoint).await {
        Ok(chord) => chord,
        Err(error) => {
            return orders
                .iter()
                .flat_map(|order| refuse(order, &error.to_string()))
                .collect();
        }
    };
    let mut receipts = vec![];
    for order in orders {
        // Only a command the session lists is submitted: pi-daemon takes
        // anything else as a prompt for the agent.
        let kinds = match chord.command_kinds(&order.session).await {
            Ok(kinds) => kinds,
            Err(error) => {
                receipts.extend(refuse(order, &error.to_string()));
                continue;
            }
        };
        for (command, part) in [("tts", &order.tts), ("narrate", &order.narrate)] {
            let Some((args, on)) = part else { continue };
            let line = |text: String| Order {
                agent: order.agent.clone(),
                session: order.session.clone(),
                text,
            };
            let change = line(format!("/{command} {args}"));
            if kinds.get(command).is_none_or(|kind| kind == "builtin") {
                receipts
                    .push(change.failed(format!("/{command} is not a command in that session")));
                continue;
            }
            let on = match on {
                Some(on) => *on,
                None => {
                    let asked = submit(&mut chord, &line(format!("/{command} status"))).await;
                    let said = asked.notices.iter().find_map(|notice| match command {
                        "tts" => tts_status(notice).map(|(on, _)| on),
                        _ => narrate_status(notice).map(|(on, _)| on),
                    });
                    let ok = asked.ok;
                    receipts.push(asked);
                    match said {
                        Some(on) if ok => on,
                        _ => {
                            receipts.push(change.failed(format!(
                                "the session did not say whether /{command} is on: nothing was changed"
                            )));
                            continue;
                        }
                    }
                }
            };
            if command == "narrate" {
                let change = line(format!("/narrate {args} enabled={}", on_off(on)));
                receipts.push(submit(&mut chord, &change).await);
                continue;
            }
            let changed = submit(&mut chord, &change).await;
            // Whatever came of it, a session that was silent is silent again.
            receipts.push(changed);
            if !on {
                receipts.push(submit(&mut chord, &line("/tts off".into())).await);
            }
        }
    }
    chord.close().await;
    receipts
}

// ---------------------------------------------------------------------------
// The board: connections, what was last read, reports and the roster.

struct NodeLink {
    chord: Option<Chord>,
    /// Not tried again before this (after a failure).
    retry_ms: u64,
    reads: u64,
    dirty: HashSet<String>,
    voices: Details<Option<VoiceCall>>,
    /// Session id → its saved settings and their fingerprint, as last read.
    speech: HashMap<String, (Option<Saved>, String)>,
    last: NodeRead,
}

/// When a file was written, and how long it is.
type FileState = (std::time::SystemTime, u64);

pub struct Board {
    config: Config,
    targets: Vec<(Host, Option<Endpoint>)>,
    /// Pi's settings as last read, and the file as it was then.
    defaults: Mutex<(Option<FileState>, Arc<Defaults>)>,
    links: tokio::sync::Mutex<HashMap<String, NodeLink>>,
    canon: tokio::sync::Mutex<HashMap<String, String>>,
    reports: Mutex<HashMap<String, Reported>>,
    /// Counts the commands' answers taken in (under `reports`): a read that
    /// one arrived during may hold settings from before it.
    answers: std::sync::atomic::AtomicU64,
    roster: Mutex<Roster>,
    latest: Mutex<Option<Arc<Switchboard>>>,
    roster_path: Option<PathBuf>,
}

fn guard<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Where the roster is kept between runs, shared by the CLI and the dash:
/// ag's state (`$AG_STATE_DIR`, else `~/.local/state/ag`).
pub fn roster_path() -> PathBuf {
    paratenic::state_root().join("switchboard-roster.json")
}

fn load_roster(path: &std::path::Path) -> Roster {
    std::fs::metadata(path)
        .ok()
        .filter(|meta| meta.len() <= 1024 * 1024)
        .and_then(|_| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<Roster>(&bytes).ok())
        .map(|mut roster| {
            roster.keys.retain(|key| agent_key(key).is_ok());
            roster.pinned = roster.pinned.min(roster.keys.len());
            let kept: HashSet<&String> = roster.keys.iter().collect();
            roster
                .titles
                .retain(|key, title| kept.contains(key) && title.len() <= 512);
            roster
        })
        .unwrap_or_default()
}

fn save_roster(path: &std::path::Path, roster: &Roster) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    if let Some(dir) = path.parent() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    let temp = path.with_extension(format!("tmp-{}", std::process::id()));
    {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temp)?;
        file.write_all(&serde_json::to_vec(roster).map_err(|e| Error::Invalid(e.to_string()))?)?;
    }
    std::fs::rename(&temp, path)?;
    Ok(())
}

fn row_text(row: &Value, key: &str) -> String {
    row.get(key)
        .and_then(Value::as_str)
        .map(|s| crate::terminal_text(s).chars().take(240).collect())
        .unwrap_or_default()
}

fn document_params(session: &str, kind: &str, key: Option<&str>) -> Value {
    let mut params =
        json!({ "sessionId": session, "kind": kind, "version": 1, "scope": "session" });
    if let Some(key) = key {
        params["key"] = json!(key);
    }
    params
}

/// One node's live sessions with their speech settings and voice documents.
async fn read_link(
    link: &mut NodeLink,
    endpoint: &Endpoint,
    watched: bool,
    live_labels: &HashSet<&str>,
) -> Result<Vec<SessionRead>> {
    if link.chord.is_none() {
        link.chord = Some(if link.retry_ms > 0 {
            Chord::reconnect(endpoint).await?
        } else {
            Chord::connect(endpoint).await?
        });
    }
    let chord = link.chord.as_mut().expect("connected");
    let mut rows = chord.sessions(false).await?;
    rows.retain(|row| row["isArchived"] != true);
    link.reads += 1;
    let all_speech = link.reads % SPEECH_EVERY == 1 || rows.len() > 16;
    let selected = link.voices.plan(
        &rows,
        if watched { 16 } else { usize::MAX },
        Pace::SHOWN,
        |row, old| {
            let id = row["id"].as_str().unwrap();
            link.dirty.contains(id)
                || old.is_some_and(Option::is_some)
                || (!live_labels.is_empty()
                    && session_labels(id, &[row["title"].as_str(), row["name"].as_str()])
                        .iter()
                        .any(|name| live_labels.contains(name.as_str())))
        },
    );
    let voices = chord
        .batch(
            selected
                .iter()
                .map(|row| {
                    (
                        "session.document",
                        document_params(row["id"].as_str().unwrap_or_default(), VOICE_KIND, None),
                    )
                })
                .collect(),
        )
        .await?;
    let mut wanted = vec![];
    for (row, voice) in selected.into_iter().zip(voices) {
        let id = row["id"].as_str().unwrap();
        link.voices
            .record(row, voice.ok().map(|doc| voice_call(&doc["value"])));
        if link.dirty.remove(id) || all_speech || !link.speech.contains_key(id) {
            wanted.push(id.to_owned());
        }
    }
    let mut sessions = vec![];
    for row in &rows {
        let id = row["id"].as_str().unwrap().to_owned();
        let call = link.voices.get(&id).cloned().flatten();
        let name = row
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| !n.is_empty())
            .map(str::to_owned);
        let title = row_text(row, "title");
        sessions.push(SessionRead {
            title,
            name,
            profile: row_text(row, "profile"),
            cwd: row_text(row, "cwd"),
            working: row["liveWork"] == true,
            active_at_ms: number(row.get("activeAt")),
            settings_pending: link.voices.get(&id).is_none(),
            saved: None,
            call,
            fingerprint: String::new(),
            id,
        });
    }
    // Saved speech settings of the live ones: when due, and for newcomers.
    if !wanted.is_empty() {
        let states = chord
            .batch(
                wanted
                    .iter()
                    .map(|id| {
                        (
                            "session.document",
                            document_params(id, STATE_KIND, Some("tts")),
                        )
                    })
                    .collect(),
            )
            .await?;
        for (id, state) in wanted.into_iter().zip(states) {
            let Ok(state) = state else {
                link.speech.remove(&id);
                link.voices.invalidate(&id);
                continue;
            };
            let value = state.get("value").cloned().unwrap_or_default();
            let settings = value
                .get("values")
                .and_then(|v| v.get("settings"))
                .map(Value::to_string)
                .unwrap_or_default();
            link.speech.insert(id, (saved_speech(&value), settings));
        }
    }
    for session in &mut sessions {
        if let Some((saved, fingerprint)) = link.speech.get(&session.id) {
            session.saved = saved.clone();
            session.fingerprint = fingerprint.clone();
        } else {
            session.settings_pending = true;
        }
    }
    let live: HashSet<&String> = sessions.iter().map(|s| &s.id).collect();
    link.speech.retain(|id, _| live.contains(id));
    link.dirty.retain(|id| live.contains(id));
    Ok(sessions)
}

impl Board {
    /// A board over these nodes' pi-daemons, with the roster kept at `roster_path`.
    pub fn new(
        config: Config,
        targets: Vec<(Host, Option<Endpoint>)>,
        roster_path: Option<PathBuf>,
    ) -> Self {
        let roster = roster_path.as_deref().map(load_roster).unwrap_or_default();
        Self {
            config,
            targets,
            defaults: Mutex::default(),
            links: tokio::sync::Mutex::new(HashMap::new()),
            canon: tokio::sync::Mutex::new(HashMap::new()),
            reports: Mutex::new(HashMap::new()),
            answers: std::sync::atomic::AtomicU64::new(0),
            roster: Mutex::new(roster),
            latest: Mutex::new(None),
            roster_path,
        }
    }

    /// Pi's settings, read again whenever the file was written: a default
    /// changed here or by a pull is the board's at its next read.
    fn defaults(&self) -> Arc<Defaults> {
        let state = paratenic::pi_settings_path(&self.config)
            .and_then(|path| Ok(std::fs::metadata(path)?))
            .and_then(|meta| Ok((meta.modified()?, meta.len())))
            .ok();
        let mut kept = guard(&self.defaults);
        if state.is_none() || kept.0 != state {
            *kept = (state, Arc::new(Defaults::load(&self.config)));
        }
        kept.1.clone()
    }

    /// Change what agents that keep nothing of their own do (see [`defaults::change`]).
    pub async fn change_default(&self, input: &DefaultInput) -> Result<DefaultReceipt> {
        let file = paratenic::pi_settings_path(&self.config)?;
        let share = self.config.switchboard.share_defaults;
        defaults::change(&file, share, input, &self.defaults()).await
    }

    /// Bring the agents that keep their own value back to a default. Which
    /// they are is read first, and `expect` has to be how many.
    pub async fn follow(&self, input: &FollowInput) -> Result<SendReceipt> {
        let board = self.refresh().await;
        let picked = defaults::plan_follow(input, &board)?;
        if input.expect != Some(picked.len()) {
            let n = picked.len();
            let (agents, keep) = if n == 1 {
                ("agent", "keeps")
            } else {
                ("agents", "keep")
            };
            return Err(Error::Invalid(format!(
                "nothing was sent: {n} {agents} {keep} their own, and expect has to say so"
            )));
        }
        let commands = picked
            .into_iter()
            .flat_map(|(key, texts)| texts.into_iter().map(move |text| (key.clone(), text)))
            .collect();
        let receipts = self.run(commands).await;
        let failed = receipts.iter().filter(|r| !r.ok).count();
        Ok(SendReceipt {
            sent: receipts.len() - failed,
            failed,
            receipts,
            undo: None,
        })
    }

    /// The board as last read.
    pub fn latest(&self) -> Option<Arc<Switchboard>> {
        guard(&self.latest).clone()
    }

    fn endpoint(&self, host: &str) -> Option<&Endpoint> {
        self.targets
            .iter()
            .find(|(h, _)| h.name == host)
            .and_then(|(_, endpoint)| endpoint.as_ref())
    }

    /// A server spelling's resolved form: names of one address are one server.
    async fn canonical(&self, servers: &[String]) -> HashMap<String, String> {
        let mut canon = self.canon.lock().await;
        for server in servers {
            let form = server_form(server);
            if canon.contains_key(&form) || form.is_empty() || form.starts_with('/') {
                continue;
            }
            let resolved = tokio::time::timeout(
                Duration::from_secs(2),
                tokio::net::lookup_host(form.clone()),
            )
            .await
            .ok()
            .and_then(|found| found.ok())
            .and_then(|mut addrs| addrs.next())
            .map(|addr| addr.to_string())
            .unwrap_or_else(|| form.clone());
            canon.insert(form, resolved);
        }
        canon.clone()
    }

    async fn read_servers(
        &self,
        servers: &[String],
        seen: &mut HashSet<String>,
    ) -> (
        HashMap<String, String>,
        Vec<(String, std::result::Result<PulseView, String>)>,
    ) {
        let pactl = &self.config.switchboard.pactl;
        let canon = self.canonical(servers).await;
        let mut distinct = vec![];
        for server in servers {
            let form = server_form(server);
            if seen.len() < MAX_SERVERS
                && seen.insert(canon.get(&form).cloned().unwrap_or(form.clone()))
            {
                distinct.push(form);
            }
        }
        let views = futures_util::future::join_all(distinct.into_iter().map(|server| async move {
            let view = if pactl.is_empty() {
                Err(String::new())
            } else {
                read_pulse(pactl, &server).await.map_err(|e| e.to_string())
            };
            (server, view)
        }))
        .await;
        (canon, views)
    }

    /// Read every Pulse server and node, and assemble the board.
    pub async fn refresh(&self) -> Arc<Switchboard> {
        self.read(false, true).await
    }
    /// With `phones` false they are left alone, and shown as they were last read.
    pub(crate) async fn read(&self, watched: bool, phones: bool) -> Arc<Switchboard> {
        let now_ms = crate::doctor::now_ms();
        let answers = self.answers.load(std::sync::atomic::Ordering::SeqCst);
        let sb = &self.config.switchboard;
        // Start with the Pulse servers named by settings.
        let mut servers: Vec<String> = vec![];
        let add = |servers: &mut Vec<String>, server: Option<&String>| {
            if let Some(server) = server.filter(|s| !s.trim().is_empty()) {
                if !servers.contains(server) {
                    servers.push(server.clone());
                }
            }
        };
        let defaults = self.defaults();
        add(&mut servers, defaults.server.as_ref());
        add(&mut servers, defaults.source_server.as_ref());
        for values in defaults.aliases.values() {
            add(&mut servers, values.get("server"));
        }
        let mut seen = HashSet::new();
        let (_, mut pulse) = self.read_servers(&servers, &mut seen).await;
        // Audio can start without a catalogue activity change.
        let live_labels: HashSet<_> = pulse
            .iter()
            .filter_map(|(_, v)| v.as_ref().ok())
            .flat_map(|v| v.playing.iter().chain(&v.recording))
            .filter_map(|s| stream_kind(&s.name).map(|(_, label)| label))
            .collect();

        let mut links = self.links.lock().await;
        for (host, _) in &self.targets {
            links.entry(host.name.clone()).or_insert_with(|| NodeLink {
                chord: None,
                retry_ms: 0,
                reads: 0,
                dirty: HashSet::new(),
                voices: Details::default(),
                speech: HashMap::new(),
                last: NodeRead {
                    host: host.name.clone(),
                    state: "none".into(),
                    ..NodeRead::default()
                },
            });
        }
        let reads = links.iter_mut().map(|(name, link)| {
            let endpoint = self.endpoint(name).cloned();
            let live_labels = &live_labels;
            let rests = !phones && crate::config::mobile(&self.targets, name);
            async move {
                if rests {
                    return;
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
                    read_link(link, &endpoint, watched, live_labels),
                )
                .await;
                if kept && matches!(read, Ok(Err(_))) {
                    link.chord = None;
                    read = tokio::time::timeout(
                        NODE_TIMEOUT,
                        read_link(link, &endpoint, watched, live_labels),
                    )
                    .await;
                }
                let read = read.unwrap_or_else(|_| Err(Error::Transport("timed out".into())));
                match read {
                    Ok(sessions) => {
                        link.retry_ms = 0;
                        link.last.state = "ok".into();
                        link.last.error = None;
                        link.last.sessions = sessions;
                    }
                    Err(error) => {
                        // A broken connection is not reused; what was last read is not shown as live.
                        link.chord = None;
                        link.retry_ms = now_ms + RETRY_MS;
                        link.last.sessions.clear();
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
        let mut nodes: Vec<NodeRead> = links.values().map(|link| link.last.clone()).collect();
        drop(links);
        nodes.sort_by(|a, b| a.host.cmp(&b.host));

        // Servers only sessions name (their own server=, a call's).
        for session in nodes.iter().flat_map(|n| &n.sessions) {
            add(
                &mut servers,
                session.saved.as_ref().and_then(|s| s.server.as_ref()),
            );
            add(
                &mut servers,
                session.call.as_ref().and_then(|c| c.server.as_ref()),
            );
        }
        let (canon, more) = self.read_servers(&servers, &mut seen).await;
        pulse.extend(more);

        let board = {
            let mut reports = guard(&self.reports);
            // A report stands with the settings first read after it. A read
            // that a command's answer arrived during may have been made
            // before the command: its settings are not that report's, and
            // the next read's are.
            let after = self.answers.load(std::sync::atomic::Ordering::SeqCst) == answers;
            for node in &nodes {
                for session in &node.sessions {
                    let key = format!("{}/{}", node.host, session.id);
                    if let Some(report) = reports.get_mut(&key) {
                        match &report.fingerprint {
                            None if !after => {}
                            None => report.fingerprint = Some(session.fingerprint.clone()),
                            Some(f) if *f != session.fingerprint => {
                                reports.remove(&key);
                            }
                            Some(_) => {}
                        }
                    }
                }
            }
            let mut roster = guard(&self.roster);
            let before = roster.clone();
            let board = assemble(
                &Inputs {
                    config: sb,
                    defaults: &defaults,
                    nodes: &nodes,
                    pulse: &pulse,
                    canon: &canon,
                    reports: &reports,
                    now_ms,
                },
                &mut roster,
            );
            if *roster != before {
                if let Some(path) = &self.roster_path {
                    let _ = save_roster(path, &roster);
                }
            }
            Arc::new(board)
        };
        *guard(&self.latest) = Some(board.clone());
        board
    }

    /// Pin the roster to the agents live now: working and most recent first.
    pub fn repin(&self) {
        let mut roster = guard(&self.roster);
        *roster = Roster::default();
        if let Some(path) = &self.roster_path {
            let _ = save_roster(path, &roster);
        }
    }

    async fn run(&self, commands: Vec<(String, String)>) -> Vec<Receipt> {
        // Per node, in order; nodes at once.
        let mut by_node: Vec<(String, Vec<Order>)> = vec![];
        for (agent, text) in commands {
            let (host, session) = agent.split_once('/').unwrap_or((&agent, ""));
            let entry = match by_node.iter_mut().find(|(name, _)| name == host) {
                Some(entry) => entry,
                None => {
                    by_node.push((host.to_owned(), vec![]));
                    by_node.last_mut().expect("pushed")
                }
            };
            entry.1.push(Order {
                session: session.to_owned(),
                agent: agent.clone(),
                text,
            });
        }
        let sent = by_node.iter().map(|(host, commands)| async move {
            match self.endpoint(host) {
                Some(endpoint) => send_node(endpoint, commands).await,
                None => commands
                    .iter()
                    .map(|order| order.failed(format!("no pi-daemon is configured for {host}")))
                    .collect(),
            }
        });
        let receipts: Vec<Receipt> = futures_util::future::join_all(sent)
            .await
            .into_iter()
            .flatten()
            .collect();
        let hosts: Vec<&str> = by_node.iter().map(|(host, _)| host.as_str()).collect();
        self.absorb(&receipts, &hosts).await;
        receipts
    }

    /// What each session answered is its state now; its node's saved
    /// settings are read again at the next read.
    async fn absorb(&self, receipts: &[Receipt], hosts: &[&str]) {
        {
            let mut reports = guard(&self.reports);
            self.answers
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            for receipt in receipts.iter().filter(|r| r.error.is_none()) {
                let tts = receipt.notices.iter().find_map(|n| tts_status(n));
                let narrate = receipt.notices.iter().find_map(|n| narrate_status(n));
                if tts.is_none() && narrate.is_none() {
                    continue;
                }
                let report = reports.entry(receipt.agent.clone()).or_default();
                report.fingerprint = None;
                if tts.is_some() {
                    report.tts = tts;
                }
                if narrate.is_some() {
                    report.narrate = narrate;
                }
            }
        }
        let mut links = self.links.lock().await;
        for host in hosts {
            if let Some(link) = links.get_mut(*host) {
                for receipt in receipts {
                    if let Ok((node, id)) = agent_key(&receipt.agent) {
                        if node == *host {
                            link.dirty.insert(id.to_owned());
                        }
                    }
                }
            }
        }
    }

    /// Change how agents speak (see [`plan_set`] and [`SetInput`]): voice,
    /// speed, style, prefix, suffix, spoken choices, narration's phases.
    pub async fn set(&self, input: &SetInput) -> Result<SendReceipt> {
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: this changes how agents sound".into(),
            ));
        }
        let orders = plan_set(input, self.latest().as_deref())?;
        let mut by_node: Vec<(String, Vec<SetOrder>)> = vec![];
        for order in orders {
            let host = order.agent.split_once('/').map_or("", |(host, _)| host);
            match by_node.iter_mut().find(|(name, _)| name == host) {
                Some(entry) => entry.1.push(order),
                None => by_node.push((host.to_owned(), vec![order])),
            }
        }
        let sent = by_node.iter().map(|(host, orders)| async move {
            match self.endpoint(host) {
                Some(endpoint) => set_node(endpoint, orders).await,
                None => orders
                    .iter()
                    .flat_map(|order| {
                        [("tts", &order.tts), ("narrate", &order.narrate)]
                            .into_iter()
                            .filter_map(|(command, part)| {
                                part.as_ref().map(|(args, _)| Receipt {
                                    agent: order.agent.clone(),
                                    text: format!("/{command} {args}"),
                                    ok: false,
                                    notices: vec![],
                                    error: Some(format!("no pi-daemon is configured for {host}")),
                                })
                            })
                            .collect::<Vec<_>>()
                    })
                    .collect(),
            }
        });
        let receipts: Vec<Receipt> = futures_util::future::join_all(sent)
            .await
            .into_iter()
            .flatten()
            .collect();
        let hosts: Vec<&str> = by_node.iter().map(|(host, _)| host.as_str()).collect();
        self.absorb(&receipts, &hosts).await;
        let failed = receipts.iter().filter(|r| !r.ok).count();
        Ok(SendReceipt {
            sent: receipts.len() - failed,
            failed,
            receipts,
            undo: None,
        })
    }

    /// Send a command to agents (see [`plan`]).
    pub async fn send(&self, input: &SendInput) -> Result<SendReceipt> {
        if !input.confirmed {
            return Err(Error::Invalid(
                "confirmed=true is required: this changes what agents say and hear".into(),
            ));
        }
        let commands = plan(input, self.latest().as_deref())?;
        let receipts = self.run(commands).await;
        let failed = receipts.iter().filter(|r| !r.ok).count();
        Ok(SendReceipt {
            sent: receipts.len() - failed,
            failed,
            receipts,
            undo: None,
        })
    }

    /// Ask agents their own `/tts status` and `/narrate status`: their routes
    /// become `reported`. Each shows as a notice in that session's clients.
    pub async fn probe(&self, agents: &[String]) -> Result<SendReceipt> {
        if agents.is_empty() || agents.len() > MAX_TARGETS {
            return Err(Error::Invalid(format!("address 1–{MAX_TARGETS} agents")));
        }
        let mut commands = vec![];
        for key in agents {
            agent_key(key)?;
            commands.push((key.clone(), "/tts status".to_owned()));
            commands.push((key.clone(), "/narrate status".to_owned()));
        }
        let receipts = self.run(commands).await;
        let failed = receipts.iter().filter(|r| !r.ok).count();
        Ok(SendReceipt {
            sent: receipts.len() - failed,
            failed,
            receipts,
            undo: None,
        })
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SwitchboardInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
}

/// A command for agents named as the operator would: see [`resolve`].
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SwitchboardSendInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// Agents: `HOST/SESSION`, `HOST/TITLE`, a title that only one agent has,
    /// or a roster slot (`3` or `#3`).
    pub agents: Vec<String>,
    /// `tts`, `narrate`, `call`, `stt` or `ptt`.
    pub command: String,
    /// Its arguments: `off`, `sink=vsink_focus`, `bt`, `hangup`, `mute`.
    pub args: String,
    /// Starting voice input: first end the other agents' voice input on
    /// `source` (any microphone when unset).
    pub exclusive: bool,
    /// The microphone `exclusive` clears: a source's id or name.
    pub source: Option<String>,
    /// Required: this changes what agents on other machines say and hear.
    pub confirmed: bool,
}

/// Speech settings for agents named as the operator would: see [`resolve`].
#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SwitchboardSetInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// Agents, as for a send.
    pub agents: Vec<String>,
    /// Bring agents back to these defaults (`tts priority`, `narrate phases`)
    /// instead of setting anything: they let go of their own. No agents: all
    /// that keep their own, `expect` of them.
    pub follow: Vec<String>,
    /// With `follow`: how many agents keep their own. Another number, or
    /// none, and nothing is sent.
    pub expect: Option<usize>,
    /// `/tts`: voice, speed, style, prefix, suffix, choices. Only what is given changes.
    pub tts: TtsSpeech,
    /// `/narrate`: phases, speed, style, prefix, suffix, reasoning_summaries.
    pub narrate: NarrateSpeech,
    /// Required: this changes how agents on other machines sound.
    pub confirmed: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct SwitchboardProbeInput {
    #[serde(flatten)]
    pub selection: crate::model::Selection,
    /// Agents, as for a send. Empty: every agent whose routes are assumed.
    pub agents: Vec<String>,
    /// Required: each probe shows as a notice in that session's clients.
    pub confirmed: bool,
}

/// The agent a name means on this board: its key, a roster slot (`3`, `#3`),
/// `HOST/TITLE`, or a title only one live agent has.
pub fn resolve(board: &Switchboard, name: &str) -> Result<String> {
    let name = name.trim();
    if let Ok(slot) = name.trim_start_matches('#').parse::<usize>() {
        return board
            .agents
            .iter()
            .find(|a| a.slot == slot)
            .map(|a| a.key.clone())
            .ok_or_else(|| Error::Invalid(format!("no agent in slot {slot}")));
    }
    if board.agents.iter().any(|a| a.key == name) {
        return Ok(name.to_owned());
    }
    let live = || board.agents.iter().filter(|a| !a.gone);
    let found: Vec<&Agent> = match name.split_once('/') {
        Some((host, title)) => live()
            .filter(|a| a.host == host && (a.title == title || a.session_id.starts_with(title)))
            .collect(),
        None => live().filter(|a| a.title == name).collect(),
    };
    match found.as_slice() {
        [agent] => Ok(agent.key.clone()),
        [] => Err(Error::Invalid(format!("no live agent is named {name:?}"))),
        many => Err(Error::Invalid(format!(
            "{name:?} names {} agents: {}",
            many.len(),
            many.iter()
                .map(|a| a.key.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ))),
    }
}

/// A microphone's id on this board from its id or its name.
pub fn resolve_source(board: &Switchboard, name: &str) -> Result<String> {
    board
        .sources
        .iter()
        .find(|p| p.id == name)
        .or_else(|| board.sources.iter().find(|p| p.name == name))
        .map(|p| p.id.clone())
        .ok_or_else(|| Error::Invalid(format!("no microphone is named {name:?}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000_000;

    #[test]
    fn rewrite_profiles_come_from_settings_and_a_session_saves_its_own() {
        let defaults = Defaults::from_settings(&json!({"agentUtils": {"tts": {"rewrite": {
            "profile": "tts-friendly",
            "profiles": {
                "summary": {"command": "pi -p … | speech", "description": "a model's summary", "timeoutMs": 15000},
                "prefix": "{ printf '%s: ' \"$PI_TTS_SESSION_NAME\"; speech; }",
                "tts-friendly": {"command": "speech --skip numbers", "description": "speech, numbers kept"},
                "bad name": "x",
                "default": "x",
                "broken": {"timeoutMs": 3},
                "adaptive": {"routes": {"p0": "tts-friendly", "*": "tts-friendly-contextual"}},
                "tts-friendly-contextual": {"model": "gpt-6.1-terra"}
            }
        }}}}));
        let names: Vec<&str> = defaults
            .rewrite_profiles
            .iter()
            .map(|p| p.name.as_str())
            .collect();
        // agent-utils' own first, then settings' by name.
        assert_eq!(
            names,
            [
                "off",
                "tts-friendly",
                "adaptive",
                "prefix",
                "summary",
                "tts-friendly-contextual"
            ]
        );
        assert_eq!(
            defaults.rewrite_profiles[1].description,
            "speech, numbers kept"
        );
        assert_eq!(
            defaults.rewrite_profiles[4].description,
            "a model's summary"
        );
        assert_eq!(defaults.speech.tts.rewrite.as_deref(), Some("tts-friendly"));
        // Nothing in settings: agent-utils' own two, and off.
        let bare = Defaults::from_settings(&Value::Null);
        assert_eq!(bare.rewrite_profiles.len(), 2);
        assert_eq!(
            bare.speech.clone().with_builtins().tts.rewrite.as_deref(),
            Some("off")
        );

        // A session's own profile, as `/tts rewrite=NAME` saved it; the fleet's is not said.
        let saved = saved_speech(&json!({"values": {"settings": {"version": 1,
            "tts": {"enabled": true, "rewrite": "summary", "speech": {}}, "narrate": {}}}}))
        .unwrap();
        assert_eq!(saved.speech.tts.rewrite.as_deref(), Some("summary"));
        assert_eq!(saved.speech.summary(&defaults.speech), ["rewrite summary"]);
        let same =
            saved_speech(&json!({"values": {"settings": {"tts": {"rewrite": "tts-friendly"}}}}))
                .unwrap();
        assert!(same.speech.summary(&defaults.speech).is_empty());
        let odd = saved_speech(&json!({"values": {"settings": {"tts": {"rewrite": "$(rm -rf)"}}}}))
            .unwrap();
        assert_eq!(odd.speech.tts.rewrite, None);
    }

    #[test]
    fn speech_settings_become_one_line_of_arguments_that_names_no_variable() {
        let tts = TtsSpeech {
            voice: Some("en-US-Ava:DragonHDLatestNeural".into()),
            speed: Some(1.5),
            style: Some("auto".into()),
            prefix: Some("it's \\ here: ".into()),
            suffix: Some(String::new()),
            choices: Some(true),
            rewrite: Some("summary".into()),
            priority: None,
        };
        assert_eq!(
            tts_args(&tts).unwrap().unwrap(),
            "voice=en-US-Ava:DragonHDLatestNeural speed=1.5 style=auto prefix='it\\'s \\\\ here: ' suffix='' choices=on rewrite=summary"
        );
        for (name, ok) in [
            ("tts-friendly", true),
            ("default", true),
            ("v1.2_x", true),
            ("a b", false),
            ("$X", false),
            ("-x", false),
            ("settings", false),
            ("", false),
        ] {
            let set = TtsSpeech {
                rewrite: Some(name.into()),
                ..TtsSpeech::default()
            };
            assert_eq!(tts_args(&set).is_ok(), ok, "rewrite {name:?}");
        }
        assert_eq!(tts_args(&TtsSpeech::default()).unwrap(), None);
        for bad in ["p4", "p-1", "p1 voice=other", "1", ""] {
            assert!(
                tts_args(&TtsSpeech {
                    priority: Some(bad.into()),
                    ..Default::default()
                })
                .is_err()
            );
        }
        let narrate = NarrateSpeech {
            phases: Some("after".into()),
            reasoning_summaries: Some(false),
            ..NarrateSpeech::default()
        };
        assert_eq!(
            narrate_args(&narrate).unwrap().unwrap(),
            "phases=after reasoning_summaries=off"
        );
        // A session reads $NAME from its own environment: never from here.
        for bad in ["$HOME", "a b", "x=y", "a'b", "", "${X}", "ü"] {
            let set = TtsSpeech {
                voice: Some(bad.into()),
                ..TtsSpeech::default()
            };
            assert!(tts_args(&set).is_err(), "{bad:?}");
        }
        for bad in ["say $HOME", "two\nlines", &"x".repeat(MAX_AFFIX + 1)] {
            let set = NarrateSpeech {
                prefix: Some(bad.into()),
                ..NarrateSpeech::default()
            };
            assert!(narrate_args(&set).is_err(), "{bad:?}");
        }
        for bad in [0.0, 0.2, 4.5, f64::NAN, f64::INFINITY] {
            let set = TtsSpeech {
                speed: Some(bad),
                ..TtsSpeech::default()
            };
            assert!(tts_args(&set).is_err(), "{bad}");
        }

        // Whether a channel is on is the session's word, not an assumption.
        let channel = |on: bool, basis: &str| Channel {
            on,
            basis: basis.into(),
            ..Channel::default()
        };
        let board = Switchboard {
            agents: vec![
                Agent {
                    key: "vega/a".into(),
                    tts: channel(false, "set"),
                    narrate: channel(true, "assumed"),
                    ..Agent::default()
                },
                Agent {
                    key: "vega/b".into(),
                    tts: channel(true, "call"),
                    narrate: channel(false, "reported"),
                    ..Agent::default()
                },
            ],
            ..Switchboard::default()
        };
        let input = SetInput {
            agents: vec![
                "vega/a".into(),
                "vega/b".into(),
                "vega/a".into(),
                "lyra/new".into(),
            ],
            tts: TtsSpeech {
                voice: Some("alloy".into()),
                ..TtsSpeech::default()
            },
            narrate,
            confirmed: true,
        };
        let orders = plan_set(&input, Some(&board)).unwrap();
        let said: Vec<_> = orders
            .iter()
            .map(|o| {
                (
                    o.agent.as_str(),
                    o.tts.as_ref().unwrap().1,
                    o.narrate.as_ref().unwrap().1,
                )
            })
            .collect();
        assert_eq!(
            said,
            [
                ("vega/a", Some(false), None),
                ("vega/b", None, Some(false)),
                ("lyra/new", None, None)
            ],
            "once each; a call's output and an assumption are asked about"
        );
        assert_eq!(orders[0].tts.as_ref().unwrap().0, "voice=alloy");
        assert!(
            plan_set(
                &SetInput {
                    agents: vec!["vega/a".into()],
                    ..SetInput::default()
                },
                None
            )
            .is_err()
        );
        assert!(
            plan_set(
                &SetInput {
                    tts: input.tts.clone(),
                    ..SetInput::default()
                },
                None
            )
            .is_err()
        );
    }

    fn session(id: &str, title: &str, profile: &str) -> SessionRead {
        SessionRead {
            id: id.into(),
            title: title.into(),
            profile: profile.into(),
            active_at_ms: NOW,
            ..SessionRead::default()
        }
    }
    fn defaults() -> Defaults {
        Defaults::from_settings(&json!({"agentUtils": {
            "tts": {"enabled": {"$boolCommand": "true"}, "server": "10.0.0.9:4713", "device": "vsink_agent_tts"},
            "narrate": {"sink": "vsink_agent_narrate"},
            "choice": {"sink": "vsink_agent_tts"},
            "voice": {"aliases": {"bt": "source=source.bluetooth sink=vsink_agent_call pan=0"}},
        }}))
    }

    #[test]
    fn settings_statuses_and_documents_parse() {
        let d = defaults();
        assert_eq!(d.server.as_deref(), Some("10.0.0.9:4713"));
        assert_eq!(d.tts_sink.as_deref(), Some("vsink_agent_tts"));
        assert_eq!(d.narrate_sink.as_deref(), Some("vsink_agent_narrate"));
        assert_eq!(d.focus_sink, "vsink_focus");
        assert_eq!(d.tts_on, None, "a computed enabled is not read as a value");
        assert_eq!(d.aliases["bt"]["source"], "source.bluetooth");
        assert_eq!(d.aliases["bt"]["sink"], "vsink_agent_call");
        assert_eq!(
            parse_values("source='my mic' pan=0 loose"),
            [
                ("pan".to_owned(), "0".to_owned()),
                ("source".to_owned(), "my mic".to_owned())
            ]
            .into()
        );

        let saved = saved_speech(&json!({"values": {"spoken": ["a"], "settings": {"version": 1,
            "tts": {"enabled": false, "speech": {"sink": "vsink_focus", "server": "x:1"}, "routing": {"focus": true, "solo": false}},
            "narrate": {"enabled": true, "sink": "tts"}}}}))
        .unwrap();
        assert_eq!(saved.tts_on, Some(false));
        assert_eq!(saved.tts_sink.as_deref(), Some("vsink_focus"));
        assert_eq!(saved.server.as_deref(), Some("x:1"));
        assert!(saved.focus && !saved.solo);
        assert_eq!(saved.narrate_sink, Some(None), "sink=tts: as /tts");
        assert_eq!(saved_speech(&json!({"values": {"spoken": []}})), None);
        assert_eq!(saved_speech(&Value::Null), None);
        assert!(saved.speech.is_empty(), "nothing of its own: nothing said");

        // Voice, style and the like: what the session saved, as it saved it.
        let saved = saved_speech(&json!({"values": {"settings": {"version": 1,
            "tts": {"enabled": true, "prefix": "Build agent: ", "suffix": "", "choices": false,
                    "speech": {"voice": "en-GB-SoniaNeural", "speed": "1.25", "style": "none"}},
            "narrate": {"enabled": false, "phases": "both", "speed": 2, "style": "auto", "reasoningSummaries": false}}}}))
        .unwrap();
        assert_eq!(
            saved.speech.tts,
            TtsSpeech {
                voice: Some("en-GB-SoniaNeural".into()),
                speed: Some(1.25),
                style: None,
                prefix: Some("Build agent: ".into()),
                suffix: None,
                choices: Some(false),
                rewrite: None,
                priority: None,
            }
        );
        assert_eq!(
            saved.speech.narrate,
            NarrateSpeech {
                phases: Some("both".into()),
                speed: Some(2.0),
                style: Some("auto".into()),
                reasoning_summaries: Some(false),
                ..NarrateSpeech::default()
            }
        );
        assert_eq!(
            saved.speech.summary(&Speech::default()),
            [
                "Sonia",
                "1.25×",
                "prefix",
                "choices off",
                "narrate both 2× auto no summaries"
            ]
        );
        // A session's saved settings carry its node's defaults: what the
        // fleet's settings say anyway is not the session's own.
        let fleet = Defaults::from_settings(&json!({"agentUtils": {
            "tts": {"voice": "en-US-AvaNeural", "speed": 1.25, "style": {"$command": "echo auto"}, "prefix": "Build agent: ", "suffix": ""},
            "choice": {"speechEnabled": false},
            "narrate": {"speed": "2", "phases": "both", "reasoningSummaries": true}}}))
        .speech;
        assert_eq!(
            fleet.tts.prefix.as_deref(),
            Some("Build agent: "),
            "as written"
        );
        assert_eq!(
            (fleet.tts.speed, fleet.narrate.speed),
            (Some(1.25), Some(2.0))
        );
        assert_eq!(
            fleet.tts.style, None,
            "a computed setting is not known here"
        );
        assert_eq!(
            saved.speech.summary(&fleet),
            ["Sonia", "narrate auto no summaries"]
        );
        let spoken = Speech {
            tts: TtsSpeech {
                choices: Some(true),
                ..TtsSpeech::default()
            },
            narrate: NarrateSpeech {
                phases: Some("before".into()),
                reasoning_summaries: Some(true),
                ..NarrateSpeech::default()
            },
        };
        assert!(
            spoken.summary(&Speech::default()).is_empty(),
            "what every session does"
        );
        assert_eq!(spoken.summary(&fleet), ["choices on", "narrate before"]);
        for (voice, given) in [
            ("en-GB-SoniaNeural", "Sonia"),
            ("en-US-Ava:DragonHDLatestNeural", "Ava"),
            ("en-US-AndrewMultilingualNeural", "Andrew"),
            ("alloy", "alloy"),
            ("en-GB-Neural", "en-GB-Neural"),
        ] {
            assert_eq!(voice_label(voice), given);
        }

        assert_eq!(
            tts_status(
                "tts:on · provider:azure · pan:-0.45 · output:pulse/vsink_agent_tts · choices:on · scope:session"
            ),
            Some((true, Some("vsink_agent_tts".into())))
        );
        assert_eq!(tts_status("tts:off · scope:session"), Some((false, None)));
        assert_eq!(tts_status("/tts: unexpected argument 'x'"), None);
        assert_eq!(
            narrate_status(
                "narrate:on · phases:before · sink:vsink_agent_narrate (settings) · scope:session"
            ),
            Some((true, Some(Some("vsink_agent_narrate".into()))))
        );
        assert_eq!(
            narrate_status("narrate:off · sink:as /tts · scope:session"),
            Some((false, Some(None)))
        );

        let call = voice_call(&json!({"settings": {"source": "source.phone"}, "call": {
            "kind": "call", "mode": "vad", "phase": "on-air", "muted": false, "startedAt": 5, "sent": 3, "end": null,
            "input": {"device": "source.bluetooth", "server": "sgu24:4713"},
            "overlay": {"alias": "bt", "voice": {"source": "source.bluetooth"}, "output": {"sink": "vsink_agent_call", "pan": 0, "tts": true}}}}))
        .unwrap();
        assert_eq!(
            (call.kind.as_str(), call.phase.as_str()),
            ("call", "on-air")
        );
        assert_eq!(call.source.as_deref(), Some("source.bluetooth"));
        assert_eq!(call.server.as_deref(), Some("sgu24:4713"));
        assert_eq!(call.sink.as_deref(), Some("vsink_agent_call"));
        assert_eq!(call.alias.as_deref(), Some("bt"));
        let ending = voice_call(&json!({"settings": {"device": "mic"}, "call": {"kind": "stt", "mode": "ptt", "end": {"reason": "stopped"}}})).unwrap();
        assert_eq!(
            (ending.phase.as_str(), ending.source.as_deref()),
            ("ending", Some("mic"))
        );
        assert_eq!(voice_call(&json!({"settings": {}, "call": null})), None);

        assert_eq!(server_form("sgu24"), "sgu24:4713");
        assert_eq!(server_form("tcp:10.0.0.9:4713"), "10.0.0.9:4713");
    }

    fn pulse() -> PulseView {
        pulse_view(
            &json!({
                "sinks": [
                    {"index": 18, "name": "vsink_agent_tts", "description": "Agent TTS", "state": "RUNNING"},
                    {"index": 21, "name": "vsink_agent_narrate", "state": "IDLE"},
                    {"index": 11, "name": "vsink_agent_call", "state": "SUSPENDED"},
                    {"index": 5, "name": "vsink_music", "state": "RUNNING"},
                ],
                "sources": [
                    {"index": 1, "name": "source.phone", "state": "RUNNING"},
                    {"index": 33, "name": "source.bluetooth", "state": "SUSPENDED"},
                    {"index": 8, "name": "vsink_music.monitor", "state": "IDLE"},
                ],
                "sink_inputs": [
                    {"driver": "protocol-native.c", "sink": 18, "mute": true, "corked": false, "properties": {"application.name": "/tts:harbour", "application.process.host": "beta"}},
                    {"driver": "protocol-native.c", "sink": 5, "properties": {"application.name": "/narrate:aaaa1111"}},
                    {"driver": "protocol-native.c", "sink": 5, "properties": {"application.name": "spotify"}},
                    {"driver": "module-loopback.c", "sink": 5, "properties": {"media.name": "loopback"}},
                ],
                "source_outputs": [
                    {"driver": "protocol-native.c", "source": 33, "properties": {"application.name": "/call:harbour", "application.process.host": "beta.example"}},
                    {"driver": "protocol-native.c", "source": 1, "properties": {"application.name": "recorder"}},
                ],
            }),
            &json!({"default_sink_name": "vsink_music", "default_source_name": "source.phone"}),
        )
    }

    fn board(
        nodes: &[NodeRead],
        reports: &HashMap<String, Reported>,
        roster: &mut Roster,
    ) -> Switchboard {
        let config = SwitchboardConfig::default();
        let d = defaults();
        assemble(
            &Inputs {
                config: &config,
                defaults: &d,
                nodes,
                pulse: &[("10.0.0.9:4713".into(), Ok(pulse()))],
                canon: &HashMap::new(),
                reports,
                now_ms: NOW,
            },
            roster,
        )
    }

    fn nodes() -> Vec<NodeRead> {
        let mut harbour_a = session("chord-aaaa1111ffff", "harbour", "personal");
        harbour_a.working = true;
        let mut harbour_b = session("chord-bbbb2222", "harbour", "personal");
        harbour_b.saved = Some(Saved {
            tts_on: Some(true),
            narrate_on: Some(false),
            ..Saved::default()
        });
        harbour_b.call = Some(VoiceCall {
            kind: "call".into(),
            mode: "vad".into(),
            phase: "listening".into(),
            alias: Some("bt".into()),
            source: Some("source.bluetooth".into()),
            sink: Some("vsink_agent_call".into()),
            ..VoiceCall::default()
        });
        let managed = session("alpha-caco-dev-0", "alpha-caco-dev-0", "cacophony");
        let mut idle = session("chord-idle", "long idle", "personal");
        idle.active_at_ms = 0;
        let mut quiet = session("chord-quiet", "quiet one", "personal");
        quiet.saved = Some(Saved {
            tts_on: Some(false),
            narrate_on: Some(true),
            narrate_sink: Some(None),
            tts_sink: Some("vsink_music".into()),
            ..Saved::default()
        });
        quiet.active_at_ms = NOW - 1000;
        vec![
            NodeRead {
                host: "alpha".into(),
                state: "ok".into(),
                error: None,
                sessions: vec![harbour_a, managed, idle, quiet],
            },
            NodeRead {
                host: "beta".into(),
                state: "ok".into(),
                error: None,
                sessions: vec![harbour_b],
            },
        ]
    }

    #[test]
    fn routes_follow_settings_defaults_calls_and_live_streams() {
        let mut roster = Roster::default();
        let b = board(&nodes(), &HashMap::new(), &mut roster);
        let agent = |key: &str| b.agents.iter().find(|a| a.key == key).unwrap().clone();
        let sink = |id: &str| b.sinks.iter().find(|p| p.id == id).unwrap().clone();
        assert_eq!(b.agents.len(), 5, "long idle sessions keep their routes");

        // Never set anything: the fleet's defaults, assumed.
        let a = agent("alpha/chord-aaaa1111ffff");
        assert_eq!(
            (a.tts.on, a.tts.basis.as_str(), a.tts.port.as_deref()),
            (true, "assumed", Some("10.0.0.9:4713/vsink_agent_tts"))
        );
        // Its narration stream is open on another sink: where it really plays.
        assert_eq!(
            (a.narrate.on, a.narrate.live, a.narrate.port.as_deref()),
            (true, true, Some("10.0.0.9:4713/vsink_music"))
        );
        // The cacophony profile is taken as silent.
        let managed = agent("alpha/alpha-caco-dev-0");
        assert!(!managed.tts.on && !managed.narrate.on);
        assert_eq!(managed.tts.basis, "assumed");

        // Saved settings; narration as /tts (its own sink= setting).
        let quiet = agent("alpha/chord-quiet");
        assert_eq!((quiet.tts.on, quiet.tts.basis.as_str()), (false, "set"));
        assert_eq!(
            (quiet.narrate.on, quiet.narrate.port.as_deref()),
            (true, Some("10.0.0.9:4713/vsink_music"))
        );

        // A live call with an output of its own carries the speech; its
        // streams are matched by label and node (two sessions named harbour).
        let on_call = agent("beta/chord-bbbb2222");
        let call = on_call.call.clone().unwrap();
        assert_eq!(
            call.source.as_deref(),
            Some("10.0.0.9:4713/source.bluetooth")
        );
        assert_eq!(call.sink.as_deref(), Some("10.0.0.9:4713/vsink_agent_call"));
        assert!(call.live, "its capture stream is open");
        assert_eq!(
            (on_call.tts.basis.as_str(), on_call.tts.port.as_deref()),
            ("call", Some("10.0.0.9:4713/vsink_agent_call"))
        );
        assert!(
            on_call.tts.live && on_call.tts.muted,
            "the stream on beta is beta's"
        );
        assert!(!a.tts.live, "not alpha's harbour");
        assert!(
            !on_call.narrate.on,
            "a call's output does not turn narration on"
        );

        // Ports: configured roles first, then in use, then the server's others.
        let names: Vec<&str> = b.sinks.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(&names[..2], ["vsink_agent_tts", "vsink_agent_narrate"]);
        let tts = sink("10.0.0.9:4713/vsink_agent_tts");
        assert_eq!(tts.roles, ["tts", "choices"]);
        assert_eq!(
            (tts.state.as_str(), tts.routes, tts.live),
            ("running", 2, 1)
        );
        assert_eq!(tts.description.as_deref(), Some("Agent TTS"));
        let music = sink("10.0.0.9:4713/vsink_music");
        assert!(music.pinned && music.roles == ["default"]);
        assert_eq!(music.others, ["spotify"], "other clients, not loopbacks");
        let call_sink = sink("10.0.0.9:4713/vsink_agent_call");
        assert_eq!(call_sink.roles, ["call:bt"]);
        let focus = sink("10.0.0.9:4713/vsink_focus");
        assert_eq!((focus.state.as_str(), focus.pinned), ("missing", false));
        let sources: Vec<(&str, bool, usize)> = b
            .sources
            .iter()
            .map(|p| (p.name.as_str(), p.pinned, p.routes))
            .collect();
        assert_eq!(
            sources,
            [("source.bluetooth", true, 1), ("source.phone", true, 0)],
            "monitors are left out; the default microphone is shown"
        );
        assert_eq!(b.sources[1].others, ["recorder"]);
        assert_eq!(
            b.aliases,
            [Alias {
                name: "bt".into(),
                source: Some("10.0.0.9:4713/source.bluetooth".into()),
                sink: Some("10.0.0.9:4713/vsink_agent_call".into())
            }]
        );
        assert_eq!((b.routed, b.calls), (4, 1));
    }

    #[test]
    fn a_node_that_does_not_answer_keeps_its_agents_places() {
        let mut fleet = nodes();
        let many = (0..700).map(|i| session(&format!("chord-{i:04}"), "one of many", "personal"));
        fleet[0].sessions = many.collect();
        let mut roster = Roster::default();
        board(&fleet, &HashMap::new(), &mut roster);
        let (order, pinned) = (roster.keys.clone(), roster.pinned);
        assert_eq!(order.len(), 701);
        // Nobody answers, then all do: every number is what it was.
        let mut silent = fleet.clone();
        for node in &mut silent {
            node.state = "error".into();
            node.sessions.clear();
        }
        board(&silent, &HashMap::new(), &mut roster);
        assert_eq!((&roster.keys, roster.pinned), (&order, pinned));
        board(&fleet, &HashMap::new(), &mut roster);
        assert_eq!((&roster.keys, roster.pinned), (&order, pinned));
        // Those that really ended make room, down to the last 512 of them.
        fleet[0].sessions.clear();
        board(&fleet, &HashMap::new(), &mut roster);
        assert_eq!(roster.keys.len(), 1 + MAX_GONE);
    }

    #[test]
    fn reports_stand_until_the_settings_change_and_the_roster_keeps_its_order() {
        let mut roster = Roster::default();
        let first = board(&nodes(), &HashMap::new(), &mut roster);
        // Pinned: on a call, then working, then most recently active.
        let order: Vec<&str> = first.agents.iter().map(|a| a.title.as_str()).collect();
        assert_eq!(
            order,
            [
                "harbour",
                "harbour",
                "alpha-caco-dev-0",
                "quiet one",
                "long idle"
            ]
        );
        assert_eq!(first.agents[0].host, "beta");
        assert!(first.agents.iter().all(|a| !a.fresh && !a.gone));
        assert_eq!((roster.pinned_ms, roster.pinned), (NOW, 5));

        // The managed agent reports itself speaking: reported over assumed.
        let mut reports = HashMap::new();
        reports.insert(
            "alpha/alpha-caco-dev-0".to_owned(),
            Reported {
                tts: Some((true, Some("vsink_music".into()))),
                narrate: Some((false, Some(None))),
                fingerprint: Some(String::new()),
            },
        );
        // One leaves, one joins: the order holds, the newcomer is appended.
        let mut changed = nodes();
        changed[0].sessions.retain(|s| s.id != "chord-quiet");
        let mut newcomer = session("chord-new", "newcomer", "personal");
        newcomer.working = true;
        changed[1].sessions.push(newcomer);
        // On the roster, a session stays listed however long it idles.
        changed[0].sessions[0].working = false;
        changed[0].sessions[0].active_at_ms = 0;
        let second = board(&changed, &reports, &mut roster);
        let rows: Vec<(usize, &str, bool, bool)> = second
            .agents
            .iter()
            .map(|a| (a.slot, a.title.as_str(), a.fresh, a.gone))
            .collect();
        assert_eq!(
            rows,
            [
                (1, "harbour", false, false),
                (2, "harbour", false, false),
                (3, "alpha-caco-dev-0", false, false),
                (4, "quiet one", false, true),
                (5, "long idle", false, false),
                (6, "newcomer", true, false),
            ]
        );
        let managed = &second.agents[2];
        assert_eq!(
            (
                managed.tts.on,
                managed.tts.basis.as_str(),
                managed.tts.port.as_deref()
            ),
            (true, "reported", Some("10.0.0.9:4713/vsink_music"))
        );

        // Its settings changed since: the report no longer stands.
        changed[0].sessions[1].fingerprint = "{\"tts\":{}}".into();
        let third = board(&changed, &reports, &mut roster);
        assert_eq!(third.agents[2].tts.basis, "assumed");
        assert!(
            third.agents[5].fresh,
            "new since the pin, until it is pinned again"
        );

        // Pinned again: the live set only, busiest first. Alpha's harbour has
        // idled out of the window, but its narration stream is open.
        let mut roster = Roster::default();
        let again = board(&changed, &reports, &mut roster);
        let order: Vec<(&str, &str)> = again
            .agents
            .iter()
            .map(|a| (a.host.as_str(), a.title.as_str()))
            .collect();
        assert_eq!(
            order,
            [
                ("beta", "harbour"),
                ("beta", "newcomer"),
                ("alpha", "alpha-caco-dev-0"),
                ("alpha", "harbour"),
                ("alpha", "long idle")
            ]
        );
        assert!(again.agents.iter().all(|a| !a.fresh && !a.gone));
    }

    #[test]
    fn commands_are_checked_and_an_exclusive_start_clears_the_microphone() {
        assert_eq!(command_text("tts", " off ").unwrap(), "/tts off");
        assert_eq!(command_text("call", "").unwrap(), "/call");
        assert!(command_text("model", "x").is_err(), "only speech commands");
        assert!(command_text("tts", "on\n/compact").is_err());
        assert!(command_text("tts", &"x".repeat(MAX_ARGS + 1)).is_err());
        assert!(agent_key("alpha/chord-1").is_ok());
        assert!(agent_key("alpha").is_err() && agent_key("/x").is_err());

        let mut roster = Roster::default();
        let b = board(&nodes(), &HashMap::new(), &mut roster);
        let mut input = SendInput {
            agents: vec!["alpha/chord-quiet".into()],
            command: "call".into(),
            args: "bt".into(),
            exclusive: true,
            source: Some("10.0.0.9:4713/source.bluetooth".into()),
            confirmed: true,
        };
        assert_eq!(
            plan(&input, Some(&b)).unwrap(),
            [
                ("beta/chord-bbbb2222".to_owned(), "/call hangup".to_owned()),
                ("alpha/chord-quiet".to_owned(), "/call bt".to_owned()),
            ]
        );
        // Another microphone: nobody else is on it.
        input.source = Some("10.0.0.9:4713/source.phone".into());
        assert_eq!(plan(&input, Some(&b)).unwrap().len(), 1);
        // Not a start of voice input: nothing is cleared.
        input.command = "tts".into();
        input.args = "off".into();
        input.source = None;
        assert_eq!(plan(&input, Some(&b)).unwrap().len(), 1);
        input.agents.clear();
        assert!(plan(&input, Some(&b)).is_err());

        assert!(failed("tts", &["/tts: unexpected argument 'x'".into()]));
        assert!(failed("call", &["/call failed: boom".into()]));
        assert!(!failed("tts", &["tts:off · scope:session".into()]));
    }
}
