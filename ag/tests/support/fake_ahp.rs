//! Minimal fake Paratenic AHP host for real-boundary tests and visual QA.
//! Speaks JSON-RPC over WebSocket with bearer auth; echoes dispatches with the
//! caller's origin like Paratenic does. Not a protocol implementation.
#![allow(dead_code)]
use serde_json::{Value, json};
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{
    Message,
    handshake::server::{ErrorResponse, Request, Response},
};

pub const TOKEN: &str = "fixture-bearer-token";

#[derive(Default)]
pub struct Fake {
    /// Richer multi-agent data for visual QA (`examples/fake_paratenic.rs`).
    pub demo: bool,
    pub clients: Vec<String>,
    pub auth: Vec<Option<String>>,
    pub dispatches: Vec<Value>,
    pub reject: Option<String>,
    /// Pending requests removed once accepted.
    pub answered: Vec<String>,
    /// Serve pi-daemon's sessions instead: a Durable session asking with
    /// `ask_user`, and a TUI Pi (`tui-…`) whose question Paratenic also lists.
    pub pi_daemon: bool,
    /// With `pi_daemon`: serve only the Durable session (`Some(false)`, the
    /// daemon's :7463) or only the TUI Pi (`Some(true)`, the bridge's :7464).
    pub bridge: Option<bool>,
    /// pi-daemon's `pi-daemon/cards` for the Durable session's question: what
    /// is shown with it and the files its answer may have.
    pub cards: Option<Value>,
    /// Refuse the WebSocket upgrade with this HTTP status (a bridge before
    /// pi-daemon 1.11 answers 404 on /ahp).
    pub refuse: Option<u16>,
    /// The protocol versions each client offered at `initialize`.
    pub offered: Vec<Vec<String>>,
    /// Speak AHP 1.0 (a pi-daemon after bd-0e06d8) instead of 0.8.0 (Paratenic).
    pub current: bool,
    /// pi-daemon's `/chord` catalogue rows (`sessions.list`) and each session's
    /// `agent-utils.loops` document (`session.document`), by session id.
    pub chord_sessions: Vec<Value>,
    pub loops_docs: Vec<(String, Value)>,
    /// Each session's `pi-daemon.a2a` document (`session.document`), by session id.
    pub mail_docs: Vec<(String, Value)>,
    /// Each time this grows, every connection open by then is dropped at its
    /// next message, as pi-daemon drops one that answers no ping.
    pub hung_up: usize,
    /// The `/chord` subprotocol each connection asked for.
    pub protocols: Vec<Option<String>>,
    /// Each session's saved `/tts` and `/narrate` settings (the `settings` of
    /// agent-utils' `tts` module state) and its `agent-utils.voice` document;
    /// `conversation.submit` of a speech command changes them as agent-utils does.
    pub speech: Vec<(String, Value)>,
    pub voice: Vec<(String, Value)>,
    /// Every `conversation.submit`: `(session id, content)`.
    pub submits: Vec<(String, String)>,
    /// What a session without saved settings does and where (the node's own settings).
    pub speech_defaults: Option<Value>,
    /// `session.models`: what every session here can run.
    pub models: Vec<Value>,
    /// `session.usage` by session id.
    pub usage: Vec<(String, Value)>,
    pub usage_reads: usize,
    /// How often the plain `sessions.list` was asked, and how long its answer takes.
    pub lists: usize,
    pub slow_list: std::time::Duration,
    pub model_reads: usize,
    pub documents: std::collections::HashMap<String, usize>,
    /// agent-utils' module state by `SESSION KEY` (`visual-thoughts`,
    /// `context-limit`): `/thoughts` and `/context` change it as the modules do.
    pub states: Vec<(String, Value)>,
    /// The module commands sessions list (`session.commands`); none: all of them.
    pub commands: Option<Vec<String>>,
    /// Every call that changes a session other than a submission
    /// (`conversation.configure`, `compact`, `abort` and `command`,
    /// `session.mark` and `rename`): the method and its params, without the
    /// request id.
    pub calls: Vec<(String, Value)>,
    /// `conversation.history` by session id: its last turn, after which it was
    /// given as many slash commands as the turn's `commands` says.
    pub history: Vec<(String, Value)>,
    pub history_reads: Vec<String>,
    /// How each submission that said so is admitted while its session is
    /// busy: `(session, whenBusy)`.
    pub busy: Vec<(String, String)>,
}

/// The module commands a session of agent-utils lists.
pub const MODULE_COMMANDS: [&str; 13] = [
    "tts",
    "narrate",
    "call",
    "stt",
    "ptt",
    "loop",
    "after",
    "cron",
    "goal",
    "context",
    "thoughts",
    "caco-agent-register",
    "caco-agent-deregister",
];

/// agent-utils' `/context`, `/thoughts`, `/caco-agent-register`,
/// `/caco-agent-deregister`, `/loop`, `/after`, `/cron` and `/goal` in a
/// pi-daemon session, as far as `ag sessions` and `ag loops` use them: the
/// module state and the loops document change, and the reply is the notice.
fn module_command(fake: &mut Fake, session: &str, content: &str) -> Option<Value> {
    let (name, args) = content
        .strip_prefix('/')?
        .split_once(' ')
        .unwrap_or((&content[1..], ""));
    let args = args.trim();
    let done =
        |notice: String| Some(json!({"command": name, "status": "done", "notices": [notice]}));
    match name {
        "context" => {
            // Where the session compacts follows its limit, as pi-daemon's usage does.
            let compacts = |fake: &mut Fake, limit: Option<u64>| {
                let usage = entry(&mut fake.usage, session);
                if !usage["compaction"].is_object() {
                    return;
                }
                if usage["compaction"]["native"].is_null() {
                    usage["compaction"]["native"] = usage["compaction"]["compactAt"].clone();
                }
                usage["compaction"]["compactAt"] = match limit {
                    Some(limit) => json!(limit),
                    None => usage["compaction"]["native"].clone(),
                };
            };
            if args == "off" {
                compacts(fake, None);
                *entry(&mut fake.states, &format!("{session} context-limit")) =
                    json!({"values": {}});
                return done("No context limit for this session: it compacts at the model's own threshold. Set one with /context 500k.".into());
            }
            let Ok(limit) = args.parse::<u64>() else {
                return done(format!(
                    "Not a limit: {args}. Use /context 500k, /context 1.2m, or /context off."
                ));
            };
            // Under the window of the model the session runs on.
            let model = fake
                .chord_sessions
                .iter()
                .find(|row| row["id"] == session)
                .and_then(|row| row["model"].as_str())
                .unwrap_or_default()
                .to_owned();
            let window = fake
                .models
                .iter()
                .find(|m| {
                    format!(
                        "{}/{}",
                        m["provider"].as_str().unwrap_or(""),
                        m["modelId"].as_str().unwrap_or("")
                    ) == model
                })
                .and_then(|m| m["contextWindow"].as_u64())
                .unwrap_or(1_000_000);
            if limit >= window {
                return done(format!(
                    "A context limit for {model} must be under its window of {window} tokens."
                ));
            }
            compacts(fake, Some(limit));
            let state = entry(&mut fake.states, &format!("{session} context-limit"));
            *state = json!({"values": {"limit": limit}});
            done(format!(
                "This session compacts when its context passes {limit} tokens. /context off removes the limit."
            ))
        }
        "thoughts" => {
            let state = entry(&mut fake.states, &format!("{session} visual-thoughts"));
            if state.is_null() {
                *state = json!({"values": {"settings": {"choice": "auto", "overrides": {}, "epoch": 1}}});
            }
            let saved = &mut state["values"]["settings"];
            match args.split_once(' ') {
                None if matches!(args, "on" | "off" | "auto") => {
                    saved["choice"] = json!(args);
                    done(format!("visual thoughts here, painted once for every client: {args}"))
                }
                Some(("style", style)) => {
                    let style = if style == "none" { "" } else { style };
                    saved["overrides"]["style"] = json!(style);
                    done(format!("visual thoughts: style = {style} (this session)"))
                }
                Some((setting, _)) => done(format!("/thoughts: unknown setting '{setting}'")),
                None => done("Usage: /thoughts [on|off|auto|toggle|status|now|next|clear|reset|<setting> <value>]".into()),
            }
        }
        // A visitor of the project `demo`, named after the session.
        "caco-agent-register" => {
            let state = entry(&mut fake.states, &format!("{session} cacophony"));
            if let Some(agent) = state["values"]["identity"]["agentId"].as_str() {
                return done(format!(
                    "Already the visiting agent {agent} in demo: messages arrive in this session (pi-daemon host)."
                ));
            }
            if !state["values"]["agent"].is_null() {
                return done(
                    "This session already has a Cacophony identity; use /caco-runtime.".into(),
                );
            }
            let agent = format!("visiting-{}", session.trim_start_matches("chord-"));
            *state = json!({"values": {"identity": {"agentId": agent, "project": "demo", "sessionId": session, "ahpHost": "pi-daemon", "registeredAt": 1}}});
            done(format!(
                "Registered as Cacophony visiting agent {agent} in project demo."
            ))
        }
        "caco-agent-deregister" => {
            let state = entry(&mut fake.states, &format!("{session} cacophony"));
            if !state["values"]["agent"].is_null() {
                return done(
                    "This session is a managed Cacophony agent: it is not deregistered here."
                        .into(),
                );
            }
            let Some(agent) = state["values"]["identity"]["agentId"]
                .as_str()
                .map(str::to_owned)
            else {
                *state = json!({"values": {"deregistered": {"at": 1}}});
                return done("Not registered; it now stays so (no automatic registration) until /caco-agent-register.".into());
            };
            *state =
                json!({"values": {"deregistered": {"agentId": agent, "project": "demo", "at": 1}}});
            done(format!(
                "Deregistered {agent} from demo; this session stays unregistered until /caco-agent-register."
            ))
        }
        "loop" | "after" | "cron" | "goal" => {
            let (verb, number) = args.split_once(' ')?;
            let doc = entry(&mut fake.loops_docs, session);
            let item = &mut doc["loops"][number];
            let kind = item["kind"].as_str().unwrap_or("loop").to_owned();
            let live = item.is_object() && item["stopped"] != true;
            let noun = match name {
                "loop" => "Loop",
                "after" => "/after",
                other => other,
            };
            match (name, verb) {
                ("goal", "resume") if live && kind == "goal" && !item["paused"].is_null() => {
                    item.as_object_mut().unwrap().remove("paused");
                    done(format!(
                        "Goal #{number} resumed: \"{}\".",
                        item["prompt"].as_str().unwrap_or("")
                    ))
                }
                ("goal", "resume") => done(format!("No paused goal #{number}.")),
                ("goal", "stop") if live && kind == "goal" => {
                    item["stopped"] = json!(true);
                    done(format!(
                        "Goal #{number} stopped: \"{}\".",
                        item["prompt"].as_str().unwrap_or("")
                    ))
                }
                ("goal", "stop") => done(format!("No open goal #{number}.")),
                ("loop", "stop") | ("cron", "stop") | ("after", "cancel")
                    if live && (name == "loop" || kind == name) =>
                {
                    item["stopped"] = json!(true);
                    done(format!("{noun} #{number} stopped."))
                }
                _ => done(format!(
                    "No {} #{number} found.",
                    name.trim_start_matches('/')
                )),
            }
        }
        _ => None,
    }
}

fn entry<'a>(list: &'a mut Vec<(String, Value)>, session: &str) -> &'a mut Value {
    if !list.iter().any(|(id, _)| id == session) {
        list.push((session.to_owned(), Value::Null));
    }
    &mut list.iter_mut().find(|(id, _)| id == session).unwrap().1
}

/// Positionals, then `key=value` pairs in the order given.
type EnvArgs = (Vec<String>, Vec<(String, String)>);

/// `key=value …` as agent-utils' commands read it (`env-args.js`): a
/// backslash takes the next character as it is, quotes group, and a token
/// without `=` is a positional.
fn env_args(text: &str) -> Result<EnvArgs, String> {
    let (mut tokens, mut current, mut quote, mut escaped) = (vec![], String::new(), None, false);
    for c in text.chars() {
        if escaped {
            current.push(c);
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if let Some(q) = quote {
            if c == q {
                quote = None;
            } else {
                current.push(c);
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
        } else if c.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
        } else {
            current.push(c);
        }
    }
    if quote.is_some() {
        return Err("Unclosed quote in arguments".into());
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    let (mut positionals, mut values) = (vec![], vec![]);
    for token in tokens {
        match token.split_once('=') {
            Some((key, value)) if !key.is_empty() => {
                values.push((key.to_ascii_lowercase(), value.to_owned()))
            }
            _ => positionals.push(token),
        }
    }
    Ok((positionals, values))
}

/// agent-utils' `/tts`, `/narrate`, `/call`, `/stt` and `/ptt` in a pi-daemon
/// session, as far as the switchboard uses them: the saved settings and the
/// voice document change, and the reply is the command's notice.
fn speech_command(fake: &mut Fake, session: &str, content: &str) -> Option<Value> {
    let (name, args) = content
        .strip_prefix('/')?
        .split_once(' ')
        .unwrap_or((&content[1..], ""));
    let args = args.trim();
    let defaults = fake.speech_defaults.clone().unwrap_or_else(
        || json!({"tts": true, "narrate": true, "sink": "vsink_tts", "narrate_sink": "vsink_narrate"}),
    );
    let notice = match name {
        "tts" | "narrate" => {
            let own = if name == "tts" { "tts" } else { "narrate" };
            let saved = entry(&mut fake.speech, session);
            let default_on = defaults[own].as_bool().unwrap_or(true);
            let default_sink = defaults[if name == "tts" {
                "sink"
            } else {
                "narrate_sink"
            }]
            .as_str()
            .unwrap_or("")
            .to_owned();
            let mut on = saved[own]["enabled"].as_bool().unwrap_or(default_on);
            let mut sink = if name == "tts" {
                saved["tts"]["speech"]["sink"].as_str().map(str::to_owned)
            } else {
                saved["narrate"]["sink"].as_str().map(str::to_owned)
            };
            let mut changed = true;
            // What `key=value` settings change, as agent-utils saves them.
            let mut settings: Vec<(String, String)> = vec![];
            let refuse = |text: String| {
                Some(
                    json!({"command": name, "status": "done", "notices": [format!("/{name}: {text}")]}),
                )
            };
            match args {
                "status" => changed = false,
                // The session lets go of its own and follows the settings again.
                other if other.starts_with("default ") => {
                    changed = false;
                    for key in other.split(' ').skip(1) {
                        let place = match (name, key) {
                            ("tts", "voice" | "speed" | "style" | "sink") => {
                                &mut saved["tts"]["speech"]
                            }
                            _ => &mut saved[own],
                        };
                        if let Some(map) = place.as_object_mut() {
                            map.remove(if key == "reasoning" {
                                "reasoningSummaries"
                            } else {
                                key
                            });
                        }
                        if key == "sink" {
                            sink = None;
                        }
                    }
                }
                "off" => on = false,
                "" | "on" => on = true,
                other => {
                    let (positionals, values) = match env_args(other) {
                        Ok(parsed) => parsed,
                        Err(error) => return refuse(error),
                    };
                    if !positionals.is_empty() {
                        return refuse(format!("unexpected argument '{other}'"));
                    }
                    // Any setting switches /tts on; /narrate too, unless told `enabled=`.
                    on = true;
                    for (key, value) in values {
                        let known: &[&str] = if name == "tts" {
                            &[
                                "sink", "voice", "speed", "style", "prefix", "suffix", "choices",
                                "rewrite", "priority",
                            ]
                        } else {
                            &[
                                "sink",
                                "phases",
                                "speed",
                                "style",
                                "prefix",
                                "suffix",
                                "reasoning_summaries",
                                "enabled",
                            ]
                        };
                        if !known.contains(&key.as_str()) {
                            return refuse(format!("unknown setting '{key}'"));
                        }
                        let flag =
                            matches!(key.as_str(), "choices" | "reasoning_summaries" | "enabled");
                        if flag && !matches!(value.as_str(), "on" | "off") {
                            return refuse(format!("{key} must be on or off"));
                        }
                        if key == "speed" && value.parse::<f64>().is_ok_and(|v| v <= 0.0) {
                            return refuse("speed must be greater than zero".into());
                        }
                        if key == "phases" && !matches!(value.as_str(), "before" | "after" | "both")
                        {
                            return refuse("phases must be before, after or both".into());
                        }
                        // The profiles the fixture's settings name, as agent-utils checks them.
                        if key == "rewrite"
                            && !matches!(
                                value.as_str(),
                                "off"
                                    | "tts-friendly"
                                    | "summary"
                                    | "poetry"
                                    | "prefix"
                                    | "default"
                            )
                        {
                            return refuse(format!(
                                "unknown rewrite profile '{value}' (one of off, tts-friendly, summary, poetry, prefix, or default)"
                            ));
                        }
                        match key.as_str() {
                            "sink" => sink = (!value.is_empty()).then_some(value),
                            "enabled" => on = value == "on",
                            _ => settings.push((key, value)),
                        }
                    }
                }
            }
            if changed {
                if saved.is_null() {
                    *saved = json!({"version": 1, "tts": {"speech": {}}, "narrate": {}});
                }
                saved[own]["enabled"] = json!(on);
                if name == "tts" {
                    if !saved["tts"]["speech"].is_object() {
                        saved["tts"]["speech"] = json!({});
                    }
                    let speech = saved["tts"]["speech"].as_object_mut().unwrap();
                    match &sink {
                        Some(sink) => speech.insert("sink".into(), json!(sink)),
                        None => speech.remove("sink"),
                    };
                    for (key, value) in &settings {
                        match key.as_str() {
                            // A style or voice of `none` is none.
                            "voice" | "speed" | "style" => {
                                let speech = saved["tts"]["speech"].as_object_mut().unwrap();
                                if value == "none" {
                                    speech.remove(key);
                                } else {
                                    speech.insert(key.clone(), json!(value));
                                }
                            }
                            "choices" => saved["tts"]["choices"] = json!(value == "on"),
                            // `default`: the session follows settings' profile again.
                            "rewrite" | "priority" if value == "default" => {
                                if let Some(tts) = saved["tts"].as_object_mut() {
                                    tts.remove(key);
                                }
                            }
                            _ => saved["tts"][key.as_str()] = json!(value),
                        }
                    }
                } else if let Some(map) = saved["narrate"].as_object_mut() {
                    match &sink {
                        Some(sink) => map.insert("sink".into(), json!(sink)),
                        None => map.remove("sink"),
                    };
                    for (key, value) in &settings {
                        match key.as_str() {
                            "speed" => map
                                .insert("speed".into(), json!(value.parse::<f64>().unwrap_or(1.0))),
                            "reasoning_summaries" => {
                                map.insert("reasoningSummaries".into(), json!(value == "on"))
                            }
                            "style" if value == "none" => map.remove("style"),
                            _ => map.insert(key.clone(), json!(value)),
                        };
                    }
                }
            }
            let text =
                |value: &Value, fallback: &str| value.as_str().unwrap_or(fallback).to_owned();
            if name == "tts" {
                if on {
                    format!(
                        "tts:on · provider:azure · voice:{} · output:pulse/{} · choices:{} · prefix:{} · scope:session",
                        text(&saved["tts"]["speech"]["voice"], "test"),
                        sink.unwrap_or(default_sink),
                        if saved["tts"]["choices"] == false {
                            "off"
                        } else {
                            "on"
                        },
                        if saved["tts"]["prefix"]
                            .as_str()
                            .is_some_and(|p| !p.is_empty())
                        {
                            "set"
                        } else {
                            "none"
                        },
                    )
                } else {
                    "tts:off · scope:session".to_owned()
                }
            } else {
                format!(
                    "narrate:{} · phases:{} · sink:{} · scope:session",
                    if on { "on" } else { "off" },
                    text(&saved["narrate"]["phases"], "before"),
                    match sink.as_deref() {
                        Some("tts") => "as /tts".to_owned(),
                        Some(sink) => sink.to_owned(),
                        None => format!("{default_sink} (settings)"),
                    }
                )
            }
        }
        "call" | "stt" | "ptt" => {
            let doc = entry(&mut fake.voice, session);
            if doc.is_null() {
                *doc = json!({"settings": {}, "call": null, "seq": 0});
            }
            let live = doc["call"].is_object();
            match args {
                "hangup" | "off" => {
                    doc["call"] = Value::Null;
                    if live {
                        format!("{} ended", if name == "call" { "call" } else { name })
                    } else {
                        format!("/{name}: nothing live")
                    }
                }
                "mute" | "unmute" if live => {
                    doc["call"]["muted"] = json!(args == "mute");
                    doc["call"]["phase"] =
                        json!(if args == "mute" { "muted" } else { "listening" });
                    format!("{args}d")
                }
                "mute" | "unmute" | "talk" | "send" => format!("/{name}: nothing live"),
                start => {
                    // An alias, or source=NAME.
                    let (alias, source) = match start.strip_prefix("source=") {
                        Some(source) => (None, source.to_owned()),
                        None if start.is_empty() => (None, "default.mic".to_owned()),
                        None if start.contains(['=', ' ']) => {
                            return Some(
                                json!({"command": name, "status": "done", "notices": [format!("/{name}: unknown '{start}'")]}),
                            );
                        }
                        None => (Some(start.to_owned()), format!("source.{start}")),
                    };
                    doc["call"] = json!({
                        "number": 1, "kind": name, "mode": if name == "ptt" { "ptt" } else { "vad" },
                        "startedAt": 1_700_000_000_000u64, "phase": "listening", "talking": false, "muted": false,
                        "sent": 0, "end": null, "label": session,
                        "input": {"device": source},
                        "overlay": alias.as_ref().map(|alias| json!({"alias": alias, "voice": {}, "output": {"sink": "vsink_call", "tts": true}})),
                    });
                    format!("started · {name} listening")
                }
            }
        }
        _ => return None,
    };
    Some(json!({"command": name, "status": "done", "notices": [notice]}))
}

pub fn select_request(id: &str, message: &str, freeform: bool) -> Value {
    json!({
        "id": id,
        "message": message,
        "questions": [{
            "kind": "single-select", "id": "choice", "message": message, "required": true,
            "allowFreeformInput": freeform,
            "options": [
                {"id": "opt-a", "label": "Ship it", "description": "Merge and deploy", "recommended": true},
                {"id": "opt-b", "label": "Hold", "description": "Wait for review"}
            ]
        }]
    })
}

pub fn session(uri: &str, title: &str, status: u32, chat_mode: &str, inputs: Vec<Value>) -> Value {
    json!({
        "provider": "pi", "title": title, "status": status, "lifecycle": "ready",
        "activeClients": [],
        "chats": [{"resource": format!("{uri}/chat"), "title": title, "status": status, "modifiedAt": "2026-10-11T10:00:00Z", "interactivity": chat_mode}],
        "defaultChat": format!("{uri}/chat"),
        "inputNeeded": inputs,
    })
}

/// pi-daemon `/ahp`: an `ask_user` question (single select over its choices,
/// question id `answer`), and a TUI Pi it serves with Paratenic's `choice-1`.
pub fn pi_daemon_sessions(answered: &[String], bridge: Option<bool>) -> Vec<(Value, Value)> {
    let waiting = 24 | 1;
    let mut rows = vec![];
    let chat_input = |chat: &str, request: Value| json!({"kind": "chatInput", "id": request["id"].as_str().unwrap(), "chat": chat, "request": request});
    let d = "ahp-session:/durable-1";
    if bridge != Some(true) && !answered.iter().any(|r| r == "12") {
        let ask = json!({"id": "12", "message": "Keep the chart?", "questions": [{"kind": "single-select", "id": "answer", "message": "Keep the chart?", "required": true, "allowFreeformInput": false, "options": [{"id": "Keep", "label": "Keep"}, {"id": "Discard", "label": "Discard"}]}]});
        let chat = "ahp-chat:/durable-1/1";
        let mut state = session(
            d,
            "chart review",
            waiting,
            "full",
            vec![chat_input(chat, ask)],
        );
        state["chats"][0]["resource"] = chat.into();
        rows.push((
            json!({"resource": d, "provider": "personal", "title": "chart review", "status": waiting, "createdAt": "2026-10-11T09:00:00Z", "modifiedAt": "2026-10-11T10:07:00Z", "workingDirectories": ["file:///work/charts"]}),
            state,
        ));
    }
    let t = "ahp-session:/tui-0190-pi-session";
    if bridge != Some(false) && !answered.iter().any(|r| r == "choice-1") {
        rows.push((
            json!({"resource": t, "provider": "tui", "title": "agent-utils", "status": waiting, "createdAt": "2026-10-11T09:00:00Z", "modifiedAt": "2026-10-11T10:05:00Z", "workingDirectories": ["file:///work/agent-utils"]}),
            session(t, "agent-utils", waiting, "full", vec![json!({"kind": "chatInput", "id": "choice-1", "chat": format!("{t}/chat"), "request": select_request("choice-1", "Deploy the release?", true)})]),
        ));
    }
    rows
}

pub fn fixture_sessions(demo: bool, answered: &[String]) -> Vec<(Value, Value)> {
    let waiting = 24 | 1;
    let mut rows = vec![];
    let chat_input = |uri: &str, request: Value| json!({"kind": "chatInput", "id": format!("{uri}#{}", request["id"].as_str().unwrap()), "chat": format!("{uri}/chat"), "request": request});
    if demo {
        let open = |id: &str| !answered.iter().any(|r| r == id);
        let mut add = |uri: &str,
                       title: &str,
                       cwd: &str,
                       minutes: u32,
                       mode: &str,
                       inputs: Vec<Value>| {
            if inputs.is_empty() {
                return;
            }
            rows.push((
                json!({"resource": uri, "provider": "pi", "title": title, "status": waiting, "createdAt": "2026-10-11T09:00:00Z", "modifiedAt": format!("2026-10-11T10:{minutes:02}:00Z"), "workingDirectories": [format!("file://{cwd}")]}),
                session(uri, title, waiting, mode, inputs),
            ));
        };
        let release = "ahp-session:/demo-release";
        let mut inputs = vec![];
        if open("choice-7") {
            inputs.push(chat_input(release, json!({"id": "choice-7", "message": "Release 0.4.0 is green on CI and the Android canary. Ship it to the Play internal track now?", "questions": [{"kind": "single-select", "id": "choice", "message": "Release 0.4.0 is green on CI and the Android canary. Ship it to the Play internal track now?", "required": true, "allowFreeformInput": true, "options": [
                {"id": "ship", "label": "Ship to internal track", "description": "Promote the signed AAB and post release notes", "recommended": true},
                {"id": "hold", "label": "Hold until tomorrow", "description": "Keep the build staged; re-check crash rate in the morning"},
                {"id": "abort", "label": "Abandon this build", "description": "Delete the staged artifact and reopen the release bead"}]}]})));
        }
        if open("ac-mk2-01") {
            inputs.push(chat_input(release, json!({"id": "ac-mk2-01", "message": "Which changelog voice should the release notes use?", "questions": [{"kind": "single-select", "id": "choice", "message": "Which changelog voice should the release notes use?", "required": true, "allowFreeformInput": true, "options": [{"id": "terse", "label": "Terse bullet list"}, {"id": "narrative", "label": "Short narrative paragraph"}]}]})));
        }
        add(
            release,
            "release",
            "/srv/work/mobile-app",
            42,
            "full",
            inputs,
        );
        let form = "ahp-session:/demo-form";
        if open("form-3") {
            add(
                form,
                "web-client",
                "/srv/work/web-client",
                37,
                "full",
                vec![chat_input(
                    form,
                    json!({"id": "form-3", "message": "Configure the canary rollout", "questions": [
                {"kind": "multi-select", "id": "nodes", "title": "Canary nodes", "message": "Which nodes should take the canary first?", "required": true, "options": [{"id": "alpha", "label": "alpha"}, {"id": "beta", "label": "beta"}, {"id": "gamma", "label": "gamma"}]},
                {"kind": "boolean", "id": "notify", "title": "Notify", "message": "Post a note to the channel when the canary starts?", "required": true},
                {"kind": "text", "id": "note", "title": "Operator note", "message": "Anything the agent should know?", "required": false}]}),
                )],
            );
        }
        let ro = "ahp-session:/demo-readonly";
        add(
            ro,
            "billing-sync",
            "/srv/billing",
            12,
            "read-only",
            vec![chat_input(
                ro,
                select_request("ac-ro-9", "Retry the failed export batch?", false),
            )],
        );
        return rows;
    }
    let a = "ahp-session:/agent-a";
    if !answered.iter().any(|r| r == "choice-1") {
        rows.push((
            json!({"resource": a, "provider": "pi", "title": "agent-utils", "status": waiting, "createdAt": "2026-10-11T09:00:00Z", "modifiedAt": "2026-10-11T10:05:00Z", "workingDirectories": ["file:///work/agent-utils"]}),
            session(a, "agent-utils", waiting, "full", vec![chat_input(a, select_request("choice-1", "Deploy the release?", true))]),
        ));
    }
    let b = "ahp-session:/agent-b";
    rows.push((
        json!({"resource": b, "provider": "pi", "title": "read-only agent", "status": waiting, "createdAt": "2026-10-11T09:00:00Z", "modifiedAt": "2026-10-11T10:00:00Z"}),
        session(b, "read-only agent", waiting, "read-only", vec![
            chat_input(b, select_request("ac-async-1", "Pick a palette", false)),
            json!({"kind": "toolFutureKind", "id": "future-1", "chat": format!("{b}/chat")}),
        ]),
    ));
    let c = "ahp-session:/agent-c";
    rows.push((
        json!({"resource": c, "provider": "pi", "title": "idle agent", "status": 1, "createdAt": "2026-10-11T09:00:00Z", "modifiedAt": "2026-10-11T09:00:00Z"}),
        session(c, "idle agent", 1, "full", vec![]),
    ));
    rows
}

// tungstenite fixes the callback signature.
#[allow(clippy::result_large_err)]
pub async fn serve_connection(stream: tokio::net::TcpStream, state: Arc<Mutex<Fake>>) {
    stream.set_nodelay(true).unwrap();
    use futures_util::{SinkExt, StreamExt};
    let auth_state = state.clone();
    let callback = move |request: &Request,
                         mut response: Response|
          -> Result<Response, ErrorResponse> {
        // /chord's subprotocol, echoed as pi-daemon does.
        if let Some(protocol) = request.headers().get("sec-websocket-protocol") {
            response
                .headers_mut()
                .insert("sec-websocket-protocol", protocol.clone());
        }
        let header = request
            .headers()
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let refuse = {
            let mut s = auth_state.lock().unwrap();
            s.auth.push(header.clone());
            s.protocols.push(
                request
                    .headers()
                    .get("sec-websocket-protocol")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned),
            );
            s.refuse
        };
        if let Some(status) = refuse {
            let mut refused = ErrorResponse::new(None);
            *refused.status_mut() =
                tokio_tungstenite::tungstenite::http::StatusCode::from_u16(status).unwrap();
            return Err(refused);
        }
        if header.as_deref() != Some(&format!("Bearer {TOKEN}")) {
            let mut denied = ErrorResponse::new(Some("unauthorized".into()));
            *denied.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::UNAUTHORIZED;
            return Err(denied);
        }
        Ok(response)
    };
    let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(stream, callback).await else {
        return;
    };
    let mut seq = 100;
    // Whose connection this is: others read the host at the same time.
    let mut client = String::new();
    let hung_up = state.lock().unwrap().hung_up;
    while let Some(Ok(message)) = ws.next().await {
        if state.lock().unwrap().hung_up != hung_up {
            return;
        }
        let Message::Text(text) = message else {
            continue;
        };
        let frame: Value = serde_json::from_str(&text).unwrap();
        let method = frame["method"].as_str().unwrap_or_default().to_owned();
        let params = frame["params"].clone();
        let id = frame.get("id").cloned();
        let (answered, demo, pi_daemon, bridge) = {
            let s = state.lock().unwrap();
            (s.answered.clone(), s.demo, s.pi_daemon, s.bridge)
        };
        let cards = state.lock().unwrap().cards.clone();
        let sessions = |answered: &[String]| {
            if pi_daemon {
                let mut rows = pi_daemon_sessions(answered, bridge);
                if let (Some(cards), Some((_, first))) = (&cards, rows.first_mut()) {
                    first["_meta"] =
                        json!({"pi-daemon/cards": {"version": 1, "cards": {"12": cards}}});
                }
                rows
            } else {
                fixture_sessions(demo, answered)
            }
        };
        let result = match method.as_str() {
            "initialize" => {
                let mut fake = state.lock().unwrap();
                client = params["clientId"].as_str().unwrap_or_default().to_owned();
                fake.clients.push(client.clone());
                let offered: Vec<String> = params["protocolVersions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect();
                fake.offered.push(offered);
                let version = if fake.current { "1.0.0" } else { "0.8.0" };
                Some(json!({"protocolVersion": version, "serverSeq": seq, "snapshots": []}))
            }
            "listSessions" => Some(
                json!({"items": sessions(&answered).into_iter().map(|(s, _)| s).collect::<Vec<_>>()}),
            ),
            // Paratenic rejects a non-positive snapshot view (server.rs subscribe).
            "subscribe" if params["view"]["turns"].as_i64().is_some_and(|t| t <= 0) => {
                let reply = json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32602, "message": "subscribe view.turns must be positive"}});
                let _ = ws.send(Message::Text(reply.to_string().into())).await;
                continue;
            }
            "subscribe" => {
                let channel = params["channel"].as_str().unwrap_or_default();
                let state = sessions(&answered)
                    .into_iter()
                    .find(|(s, _)| s["resource"] == channel)
                    .map(|(_, st)| st);
                Some(match state {
                    Some(st) => {
                        json!({"snapshot": {"resource": channel, "state": st, "fromSeq": seq}})
                    }
                    None if channel.ends_with("/chat") => json!({}),
                    None => {
                        json!({"snapshot": {"resource": channel, "state": session(channel, "gone", 1, "full", vec![]), "fromSeq": seq}})
                    }
                })
            }
            "unsubscribe" => None,
            // pi-daemon's /chord (`ag loops`, `ag mail`): the catalogue with
            // dynamic `mailPending` counted from `mail_docs`.
            "sessions.list" => {
                let slow = {
                    let mut s = state.lock().unwrap();
                    let plain = params["withModel"] != true;
                    s.lists += usize::from(plain);
                    s.slow_list * u32::from(plain)
                };
                std::thread::sleep(slow);
                let mut s = state.lock().unwrap();
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_millis() as u64;
                let offset = params["after"]
                    .as_str()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(0);
                let limit = params["limit"].as_u64().unwrap_or(100) as usize;
                let items: Vec<Value> = s
                    .chord_sessions
                    .iter()
                    .skip(offset)
                    .take(limit)
                    .map(|row| {
                        let mut row = row.clone();
                        if let Some(sid) = row["id"].as_str() {
                            if let Some((_, doc)) = s.mail_docs.iter().find(|(id, _)| id == sid) {
                                let held = doc["tasks"]
                                    .as_object()
                                    .map(|m| {
                                        m.values()
                                            .filter(|t| {
                                                t["submission"].is_null()
                                                    && t["ended"].is_null()
                                                    && t["expiresAt"]
                                                        .as_u64()
                                                        .is_none_or(|exp| exp > now)
                                            })
                                            .count()
                                    })
                                    .unwrap_or(0);
                                if held > 0 {
                                    row["mailPending"] = json!(held);
                                } else if let Some(obj) = row.as_object_mut() {
                                    obj.remove("mailPending");
                                }
                            }
                        }
                        row
                    })
                    .collect();
                if params["withModel"] == true {
                    s.model_reads += items.len();
                }
                let end = offset + items.len();
                let mut page = json!({"items": items});
                if end < s.chord_sessions.len() {
                    page["next"] = json!(end.to_string());
                }
                Some(page)
            }
            "session.models" => Some(json!({"items": state.lock().unwrap().models.clone()})),
            "session.usage" => {
                let mut s = state.lock().unwrap();
                s.usage_reads += 1;
                Some(
                    s.usage
                        .iter()
                        .find(|(id, _)| params["sessionId"] == id.as_str())
                        .map(|(_, usage)| usage.clone())
                        .unwrap_or_else(|| json!({})),
                )
            }
            // Built-ins everywhere; a module's commands where the node has the module.
            "session.commands" => {
                let s = state.lock().unwrap();
                let modules = s
                    .speech_defaults
                    .as_ref()
                    .is_none_or(|d| d["commands"] != false);
                let listed: Vec<String> = match (&s.commands, modules) {
                    (_, false) => vec![],
                    (Some(listed), _) => listed.clone(),
                    (None, _) => MODULE_COMMANDS.iter().map(|c| (*c).to_owned()).collect(),
                };
                let mut items = vec![
                    json!({"name": "compact", "kind": "builtin"}),
                    json!({"name": "model", "kind": "builtin"}),
                    json!({"name": "jobs", "kind": "builtin"}),
                    json!({"name": "mail", "kind": "builtin"}),
                    json!({"name": "skill:notes", "kind": "skill"}),
                ];
                items.extend(
                    listed
                        .iter()
                        .map(|name| json!({"name": name, "kind": "extension"})),
                );
                Some(json!({"items": items}))
            }
            // The model and thinking level change in the catalogue, as pi-daemon's do.
            "conversation.configure" => {
                let mut s = state.lock().unwrap();
                s.calls.push((method.clone(), params.clone()));
                if let Some(row) = s
                    .chord_sessions
                    .iter_mut()
                    .find(|row| row["id"] == params["sessionId"])
                {
                    if let (Some(provider), Some(model)) = (
                        params["model"]["provider"].as_str(),
                        params["model"]["modelId"].as_str(),
                    ) {
                        row["model"] = json!(format!("{provider}/{model}"));
                    }
                    if let Some(level) = params["thinkingLevel"].as_str() {
                        row["thinkingLevel"] = json!(level);
                    }
                }
                Some(Value::Null)
            }
            "conversation.history" => {
                let mut s = state.lock().unwrap();
                let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
                s.history_reads.push(session.clone());
                let turn = s
                    .history
                    .iter()
                    .find(|(id, _)| *id == session)
                    .map(|(_, turn)| turn.clone())
                    .unwrap_or_else(|| json!({"entries": [], "running": false}));
                // The newest first: each command is a turn, and so a page.
                let back = 1000 - params["before"].as_u64().unwrap_or(1000);
                Some(if back < turn["commands"].as_u64().unwrap_or(0) {
                    let id = 999 - back;
                    let entry = json!({"id": id, "kind": "pi.user",
                        "data": {"piDaemonCommand": {"text": "/tts status", "output": "tts:on"}}});
                    json!({"entries": [entry], "before": id, "running": false})
                } else {
                    turn
                })
            }
            // The turn ends; an idle session answers the same.
            "conversation.abort" => {
                let mut s = state.lock().unwrap();
                s.calls.push((method.clone(), params.clone()));
                if let Some(row) = s
                    .chord_sessions
                    .iter_mut()
                    .find(|row| row["id"] == params["sessionId"])
                {
                    row["liveWork"] = json!(false);
                }
                Some(Value::Null)
            }
            // pi-daemon's own commands: `/mail cancel ID` cancels a held A2A
            // task without waking an idle session; other commands act as `/jobs`.
            "conversation.command" => {
                let mut s = state.lock().unwrap();
                let mut kept = params.clone();
                kept.as_object_mut().unwrap().remove("requestId");
                s.calls.push((method.clone(), kept));
                let sid = params["sessionId"].as_str().unwrap_or_default().to_owned();
                let text = params["text"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
                if let Some(arg) = text.strip_prefix("/mail cancel ") {
                    let wanted = arg.trim();
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_millis() as u64;
                    let output =
                        if let Some((_, doc)) = s.mail_docs.iter_mut().find(|(id, _)| id == &sid) {
                            if let Some(tasks) = doc["tasks"].as_object_mut() {
                                let matched_key = if tasks.contains_key(wanted) {
                                    Some(wanted.to_owned())
                                } else {
                                    let hits: Vec<String> = tasks
                                        .keys()
                                        .filter(|k| k.starts_with(wanted))
                                        .cloned()
                                        .collect();
                                    if hits.len() == 1 {
                                        Some(hits[0].clone())
                                    } else {
                                        None
                                    }
                                };
                                match matched_key {
                                    None => format!("No mail {wanted} (/mail lists it)"),
                                    Some(k) => {
                                        let task = &mut tasks[&k];
                                        if !task["ended"].is_null() {
                                            format!(
                                                "Not canceled: task {k} is {}",
                                                task["ended"].as_str().unwrap_or("ended")
                                            )
                                        } else if !task["submission"].is_null() {
                                            format!("Not canceled: task {k} is already read")
                                        } else {
                                            task["ended"] = json!("canceled");
                                            task["updatedAt"] = json!(now);
                                            let short: String = k.chars().take(8).collect();
                                            format!("Canceled {short}: the agent will not read it.")
                                        }
                                    }
                                }
                            } else {
                                format!("No mail {wanted} (/mail lists it)")
                            }
                        } else {
                            format!("No mail {wanted} (/mail lists it)")
                        };
                    Some(
                        json!({"command": "mail", "status": "done", "output": output, "effect": {}}),
                    )
                } else {
                    let working = s
                        .chord_sessions
                        .iter()
                        .any(|row| row["id"] == params["sessionId"] && row["liveWork"] == true);
                    Some(if working {
                        json!({"command": "jobs", "status": "done", "notices": ["Stopped 2 background jobs."]})
                    } else {
                        json!({"submissionId": "s1", "status": "settled", "effect": {}})
                    })
                }
            }
            "session.mark" | "session.rename" => {
                let mut s = state.lock().unwrap();
                s.calls.push((method.clone(), params.clone()));
                let row = s
                    .chord_sessions
                    .iter_mut()
                    .find(|row| row["id"] == params["sessionId"]);
                match row {
                    None => None,
                    Some(row) => {
                        if let Some(read) = params["isRead"].as_bool() {
                            row["isRead"] = json!(read);
                        }
                        if let Some(archived) = params["isArchived"].as_bool() {
                            row["isArchived"] = json!(archived);
                        }
                        if let Some(title) = params["title"].as_str() {
                            row["title"] = json!(title);
                        }
                        Some(row.clone())
                    }
                }
            }
            "conversation.compact" => {
                let mut s = state.lock().unwrap();
                s.calls.push((method.clone(), params.clone()));
                let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
                let usage = entry(&mut s.usage, &session);
                if usage.is_object() {
                    usage["context"] = json!({"state": "compacted"});
                }
                Some(json!({"taskId": 7}))
            }
            "session.media" => Some(json!({"data": "UE5H", "mimeType": "image/png", "size": 3})),
            "session.putMedia" => {
                let mut s = state.lock().unwrap();
                s.calls.push((method.to_owned(), params.clone()));
                let n = s.calls.len();
                Some(json!({"id": n, "uri": format!("media:/durable-1/{n}")}))
            }
            "session.answerQuestion" => {
                let mut s = state.lock().unwrap();
                s.calls.push((method.to_owned(), params.clone()));
                Some(json!({"answered": true}))
            }
            "session.document" => {
                let mut s = state.lock().unwrap();
                *s.documents
                    .entry(params["kind"].as_str().unwrap().to_owned())
                    .or_default() += 1;
                let of = |list: &[(String, Value)]| {
                    list.iter()
                        .find(|(id, _)| params["sessionId"] == id.as_str())
                        .map(|(_, doc)| doc.clone())
                        .unwrap_or(Value::Null)
                };
                let value = match params["kind"].as_str().unwrap_or_default() {
                    "agent-utils.loops" => of(&s.loops_docs),
                    "agent-utils.voice" => of(&s.voice),
                    "pi-daemon.a2a" => of(&s.mail_docs),
                    // The module state: the saved settings beside the spoken ledger.
                    "pi-daemon.module-state" if params["key"] == "tts" => {
                        let settings = of(&s.speech);
                        if settings.is_null() {
                            json!({"values": {"spoken": ["a"]}})
                        } else {
                            json!({"values": {"spoken": ["a"], "settings": settings}})
                        }
                    }
                    "pi-daemon.module-state" => {
                        let key = format!(
                            "{} {}",
                            params["sessionId"].as_str().unwrap_or_default(),
                            params["key"].as_str().unwrap_or_default()
                        );
                        s.states
                            .iter()
                            .find(|(id, _)| *id == key)
                            .map(|(_, state)| state.clone())
                            .unwrap_or(Value::Null)
                    }
                    _ => Value::Null,
                };
                Some(json!({"value": value}))
            }
            // A slash command of a module runs without a model turn; anything
            // else is taken as a prompt.
            "conversation.submit" => {
                let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
                let content = params["content"].as_str().unwrap_or_default().to_owned();
                let works = |row: &Value| row["id"] == session.as_str() && row["liveWork"] == true;
                if params["whenBusy"] == "reject"
                    && state.lock().unwrap().chord_sessions.iter().any(works)
                {
                    let refused = json!({"id": id, "error": {"code": "busy", "message": "the conversation is busy"}});
                    let _ = ws.send(Message::Text(refused.to_string().into())).await;
                    continue;
                }
                let mut fake = state.lock().unwrap();
                fake.submits.push((session.clone(), content.clone()));
                if let Some(mode) = params["whenBusy"].as_str() {
                    fake.busy.push((session.clone(), mode.to_owned()));
                }
                // A node whose agent-utils lacks the commands takes them as prompts.
                let commands = fake
                    .speech_defaults
                    .as_ref()
                    .is_none_or(|d| d["commands"] != false);
                let reply = commands
                    .then(|| {
                        speech_command(&mut fake, &session, &content)
                            .or_else(|| module_command(&mut fake, &session, &content))
                    })
                    .flatten();
                if reply.is_none() {
                    // A prompt starts a run: simulate pi-daemon's watchMail
                    // delivering every non-expired held A2A message into it.
                    let now = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_millis() as u64;
                    if let Some((_, doc)) = fake.mail_docs.iter_mut().find(|(id, _)| id == &session)
                    {
                        if let Some(tasks) = doc["tasks"].as_object_mut() {
                            for task in tasks.values_mut() {
                                if task["submission"].is_null() && task["ended"].is_null() {
                                    if task["expiresAt"].as_u64().is_some_and(|exp| exp <= now) {
                                        task["ended"] = json!("expired");
                                    } else {
                                        task["submission"] = json!(99);
                                    }
                                    task["updatedAt"] = json!(now);
                                }
                            }
                        }
                    }
                    if let Some(row) = fake.chord_sessions.iter_mut().find(|r| r["id"] == session) {
                        row["liveWork"] = json!(true);
                    }
                }
                Some(reply.unwrap_or_else(|| json!({"status": "queued", "turnId": "t1"})))
            }
            "dispatchAction" => {
                seq += 1;
                let reject = {
                    let mut s = state.lock().unwrap();
                    s.dispatches.push(params.clone());
                    let reject = s.reject.clone();
                    if reject.is_none() {
                        if let Some(request) = params["action"]["requestId"].as_str() {
                            s.answered.push(request.to_owned());
                        }
                    }
                    reject
                };
                let mut envelope = json!({"channel": params["channel"], "action": params["action"], "serverSeq": seq, "origin": {"clientId": client, "clientSeq": params["clientSeq"]}});
                if let Some(reason) = reject {
                    envelope["rejectionReason"] = reason.into();
                }
                let note = json!({"jsonrpc": "2.0", "method": "action", "params": envelope});
                let _ = ws.send(Message::Text(note.to_string().into())).await;
                None
            }
            _ => Some(json!({})),
        };
        if let (Some(id), Some(result)) = (id, result) {
            let _ = ws
                .send(Message::Text(
                    json!({"jsonrpc": "2.0", "id": id, "result": result})
                        .to_string()
                        .into(),
                ))
                .await;
        }
    }
}

pub fn fake_host() -> (SocketAddr, Arc<Mutex<Fake>>) {
    fake_host_with(Fake::default())
}
pub fn fake_host_with(fake: Fake) -> (SocketAddr, Arc<Mutex<Fake>>) {
    let state = Arc::new(Mutex::new(fake));
    let (tx, rx) = std::sync::mpsc::channel();
    let shared = state.clone();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            tx.send(listener.local_addr().unwrap()).unwrap();
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                tokio::spawn(serve_connection(stream, shared.clone()));
            }
        });
    });
    (rx.recv().unwrap(), state)
}
