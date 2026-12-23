//! The fleet's speech defaults: what Pi's settings say each of them is, which
//! agents follow it and which keep their own, changing one, and bringing
//! agents back to it (`/tts default …`, `/narrate default …`).
//!
//! A change edits one value of Pi's settings file and leaves the rest of it
//! as it is written. Where that file is in a git checkout with an upstream,
//! as the fleet's is, the change is committed and pushed too, since every
//! other node reads its own checkout.
use crate::{
    Error, Result,
    switchboard::{self, Agent, Defaults, NarrateSpeech, Speech, Switchboard, TtsSpeech, on_off},
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    time::Duration,
};

/// The voice default where agents take theirs from a pool: each its own.
pub const OWN_VOICE: &str = "own";
const GIT_TIMEOUT: Duration = Duration::from_secs(60);

/// One default: the command it belongs to and the name that command's
/// `default` takes, how a person says it, and where Pi's settings
/// (`agentUtils`) keep it.
pub struct Setting {
    pub name: &'static str,
    pub label: &'static str,
    path: [&'static str; 2],
    /// Below `path`, for one kept a level deeper.
    leaf: Option<&'static str>,
}
const fn at(
    name: &'static str,
    label: &'static str,
    path: [&'static str; 2],
    leaf: Option<&'static str>,
) -> Setting {
    Setting {
        name,
        label,
        path,
        leaf,
    }
}
pub const SETTINGS: [Setting; 16] = [
    at(
        "tts priority",
        "Speak from priority",
        ["tts", "priority"],
        Some("threshold"),
    ),
    at(
        "tts rewrite",
        "Rewrite before speaking",
        ["tts", "rewrite"],
        Some("profile"),
    ),
    at("tts voice", "Voice", ["tts", "voice"], None),
    at("tts speed", "Speed", ["tts", "speed"], None),
    at("tts style", "Style", ["tts", "style"], None),
    at("tts prefix", "Said before", ["tts", "prefix"], None),
    at("tts suffix", "Said after", ["tts", "suffix"], None),
    at(
        "tts choices",
        "Speak questions",
        ["choice", "speechEnabled"],
        None,
    ),
    at("tts sink", "Plays on", ["tts", "device"], None),
    at(
        "narrate phases",
        "Narrate tool use",
        ["narrate", "phases"],
        None,
    ),
    at(
        "narrate reasoning",
        "Narrate reasoning",
        ["narrate", "reasoningSummaries"],
        None,
    ),
    at(
        "narrate speed",
        "Narration speed",
        ["narrate", "speed"],
        None,
    ),
    at(
        "narrate style",
        "Narration style",
        ["narrate", "style"],
        None,
    ),
    at(
        "narrate prefix",
        "Said before narration",
        ["narrate", "prefix"],
        None,
    ),
    at(
        "narrate suffix",
        "Said after narration",
        ["narrate", "suffix"],
        None,
    ),
    at(
        "narrate sink",
        "Narration plays on",
        ["narrate", "sink"],
        None,
    ),
];

/// A setting by its name, as `tts priority`, `/tts priority` or `tts_priority`.
pub fn setting(name: &str) -> Result<&'static Setting> {
    let said = name
        .trim()
        .trim_start_matches('/')
        .replace(['_', '.', ' '], " ")
        .to_ascii_lowercase();
    SETTINGS.iter().find(|s| s.name == said).ok_or_else(|| {
        Error::Invalid(format!(
            "no default is named {name:?}: {}",
            SETTINGS.map(|s| s.name).join(", ")
        ))
    })
}

impl Setting {
    /// `tts` or `narrate`, and the name its `default` takes.
    fn command(&self) -> (&'static str, &'static str) {
        self.name.split_once(' ').expect("two words")
    }

    /// What speech settings say of it, as text.
    fn of(&self, speech: &Speech, sinks: &Sinks) -> Option<String> {
        let (tts, narrate) = (&speech.tts, &speech.narrate);
        let flag = |v: Option<bool>| v.map(|v| on_off(v).to_owned());
        let number = |v: Option<f64>| v.map(|v| v.to_string());
        match self.name {
            "tts priority" => tts.priority.clone(),
            "tts rewrite" => tts.rewrite.clone(),
            "tts voice" => tts.voice.clone(),
            "tts speed" => number(tts.speed),
            "tts style" => tts.style.clone(),
            "tts prefix" => tts.prefix.clone(),
            "tts suffix" => tts.suffix.clone(),
            "tts choices" => flag(tts.choices),
            "tts sink" => sinks.tts.clone(),
            "narrate phases" => narrate.phases.clone(),
            "narrate reasoning" => flag(narrate.reasoning_summaries),
            "narrate speed" => number(narrate.speed),
            "narrate style" => narrate.style.clone(),
            "narrate prefix" => narrate.prefix.clone(),
            "narrate suffix" => narrate.suffix.clone(),
            "narrate sink" => sinks.narrate.clone(),
            _ => None,
        }
    }

    /// An agent's own, if it keeps one.
    pub fn own(&self, agent: &Agent) -> Option<String> {
        self.of(&agent.speech, &agent.own_sinks)
    }
}

/// Where speech and narration play, where that is said (`tts` for a narration
/// that plays where speech does).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Sinks {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tts: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub narrate: Option<String>,
}
impl Sinks {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// A default and who follows it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct DefaultRow {
    /// `tts priority`.
    pub setting: String,
    /// `Speak from priority`.
    pub label: String,
    /// What it is now; none where nothing says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Agents that keep no value of their own: a changed default reaches them.
    pub follow: usize,
    /// Agents that keep today's default as their own: a changed one passes them by.
    pub copies: usize,
    /// Agents that keep another value.
    pub differ: usize,
}

/// The default voice: what every agent that follows speaks in, or `own`
/// where each is given one of the pool's.
fn voice(defaults: &Defaults) -> Option<String> {
    match defaults.voices.as_slice() {
        [] => defaults.speech.tts.voice.clone(),
        [one] => Some(one.clone()),
        _ => Some(OWN_VOICE.into()),
    }
}

/// Every default, with who follows it, over the agents whose settings were read.
pub fn rows(agents: &[Agent], defaults: &Defaults) -> Vec<DefaultRow> {
    let mut speech = defaults.speech.clone().with_builtins();
    speech.tts.voice = voice(defaults);
    let sinks = Sinks {
        tts: defaults.tts_sink.clone(),
        narrate: Some(defaults.narrate_sink.clone().unwrap_or("tts".into())),
    };
    SETTINGS
        .iter()
        .map(|setting| {
            let value = setting.of(&speech, &sinks);
            let mut row = DefaultRow {
                setting: setting.name.into(),
                label: setting.label.into(),
                ..DefaultRow::default()
            };
            for agent in agents.iter().filter(|a| !a.gone && !a.settings_pending) {
                match setting.own(agent) {
                    None => row.follow += 1,
                    own if own == value => row.copies += 1,
                    Some(_) => row.differ += 1,
                }
            }
            row.value = value;
            row
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Bringing agents back.

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct FollowInput {
    /// The defaults to follow again: `tts priority`, `narrate phases`.
    pub settings: Vec<String>,
    /// Only these agents (`HOST/SESSION`); empty: all that keep their own.
    pub agents: Vec<String>,
    /// How many agents that is, as the list said. Without it, or with another
    /// number, nothing is sent.
    pub expect: Option<usize>,
}

/// The agents that keep a value of their own for any of the settings, each
/// with the commands that let go of it.
pub fn plan_follow(input: &FollowInput, board: &Switchboard) -> Result<Vec<(String, Vec<String>)>> {
    if input.settings.is_empty() {
        return Err(Error::Invalid(
            "name a default to follow, such as tts priority".into(),
        ));
    }
    let settings = input
        .settings
        .iter()
        .map(|name| setting(name))
        .collect::<Result<Vec<_>>>()?;
    let mut out = vec![];
    for agent in &board.agents {
        if agent.gone || (!input.agents.is_empty() && !input.agents.contains(&agent.key)) {
            continue;
        }
        let mut commands: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for setting in &settings {
            let (command, name) = setting.command();
            let names = commands.entry(command).or_default();
            if setting.own(agent).is_some() && !names.contains(&name) {
                names.push(name);
            }
        }
        let texts: Vec<String> = commands
            .iter()
            .filter(|(_, names)| !names.is_empty())
            .rev()
            .map(|(command, names)| format!("/{command} default {}", names.join(" ")))
            .collect();
        if !texts.is_empty() {
            out.push((agent.key.clone(), texts));
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Changing one.

#[derive(Clone, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct DefaultInput {
    pub tts: TtsSpeech,
    pub narrate: NarrateSpeech,
    /// Where speech plays, and where narration does (`tts`: where speech does).
    pub sinks: Sinks,
}

/// One value that changed.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Changed {
    pub setting: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub to: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct DefaultReceipt {
    pub changed: Vec<Changed>,
    /// The settings file, on this machine.
    pub file: String,
    /// The checkout it was pushed from and to: `collective main`. None: the
    /// change holds on this machine only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared: Option<String>,
    /// Changed here, but not pushed: why.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The values a change asks for, each checked as its command would.
fn edits(input: &DefaultInput, defaults: &Defaults) -> Result<Vec<(&'static Setting, Value)>> {
    switchboard::tts_args(&input.tts)?;
    switchboard::narrate_args(&input.narrate)?;
    for (command, value) in [
        ("tts priority", &input.tts.priority),
        ("tts rewrite", &input.tts.rewrite),
    ] {
        if value
            .as_deref()
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("default"))
        {
            return Err(Error::Invalid(format!(
                "{command}: say what the default is to be"
            )));
        }
    }
    let named = input.tts.rewrite.as_deref().map(str::trim);
    if let Some(name) = named.filter(|n| !defaults.rewrite_profiles.iter().any(|p| p.name == **n)) {
        return Err(Error::Invalid(format!(
            "no rewrite profile is named {name:?}: {}",
            defaults
                .rewrite_profiles
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )));
    }
    for sink in [&input.sinks.tts, &input.sinks.narrate]
        .into_iter()
        .flatten()
    {
        if sink.is_empty()
            || sink.len() > 255
            || !sink
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_.:@+-".contains(c))
        {
            return Err(Error::Invalid(format!("{sink:?} is not a sink's name")));
        }
    }
    let speech = Speech {
        tts: input.tts.clone(),
        narrate: input.narrate.clone(),
    };
    let out: Vec<_> = SETTINGS
        .iter()
        .filter_map(|setting| {
            let text = setting.of(&speech, &input.sinks)?;
            let value = match setting.name {
                "tts choices" | "narrate reasoning" => json!(text == "on"),
                "tts speed" => json!(input.tts.speed),
                "narrate speed" => json!(input.narrate.speed),
                "tts prefix" | "tts suffix" | "narrate prefix" | "narrate suffix" => json!(text),
                "tts priority" => json!(text.trim().to_ascii_lowercase()),
                _ => json!(text.trim()),
            };
            Some((setting, value))
        })
        .collect();
    if out.is_empty() {
        return Err(Error::Invalid(
            "name a default to change, such as priority".into(),
        ));
    }
    Ok(out)
}

/// Where the default voice is written, and as what. The pool comes before
/// `tts.voice`, so one voice for everyone is a pool of that one, and `own` is
/// agent-utils' pool again. A pool someone wrote out is theirs to change.
/// None: that is how it is already.
fn voice_edit(settings: &Value, value: &Value) -> Result<Option<(&'static str, Value)>> {
    let pool = settings.pointer("/agentUtils/tts/voices");
    let own = value == OWN_VOICE;
    Ok(match pool.and_then(Value::as_array).map(Vec::len) {
        Some(n) if n > 1 && !own => {
            return Err(Error::Invalid(format!(
                "Pi's settings list {n} voices for agents to take theirs from: change agentUtils.tts.voices there"
            )));
        }
        Some(n) if n > 1 => None,
        Some(0) if !own => Some(("voice", value.clone())),
        _ if own => Some(("voices", Value::Null)),
        _ => Some(("voices", json!([value]))),
    })
}

/// `text` with the value at `path` replaced, or added where there was none.
/// Everything else stays as it was written.
fn set_in(text: &str, path: &[&str], value: &Value) -> Result<String> {
    let bad = |e: serde_json::Error| Error::Invalid(format!("Pi's settings are not JSON: {e}"));
    let map: HashMap<String, &RawValue> = serde_json::from_str(text).map_err(bad)?;
    let Some((key, rest)) = path.split_first() else {
        return Ok(value.to_string());
    };
    if let Some(raw) = map.get(*key) {
        // A borrowed value is a slice of the text it came from.
        let start = raw.get().as_ptr() as usize - text.as_ptr() as usize;
        let end = start + raw.get().len();
        let old = raw.get();
        let new = if rest.is_empty() {
            if old.starts_with('{') {
                return Err(Error::Invalid(format!(
                    "{key} is worked out by a command in Pi's settings: change it there"
                )));
            }
            value.to_string()
        } else if old.starts_with('{') {
            set_in(old, rest, value)?
        } else {
            nest(rest, value).to_string()
        };
        return Ok(format!("{}{new}{}", &text[..start], &text[end..]));
    }
    let open = text.find('{').expect("an object") + 1;
    let body = &text[open..];
    let space = &body[..body.len() - body.trim_start().len()];
    let entry = format!("{}: {}", json!(key), nest(rest, value));
    Ok(if map.is_empty() {
        format!("{}{entry}{}", &text[..open], body.trim_start())
    } else {
        format!("{}{space}{entry},{body}", &text[..open])
    })
}
fn nest(path: &[&str], value: &Value) -> Value {
    path.iter()
        .rev()
        .fold(value.clone(), |inner, key| json!({ *key: inner }))
}

/// The settings file's git checkout, where a push from it would go.
struct Checkout {
    root: PathBuf,
    name: String,
    branch: String,
}

async fn git(dir: &Path, args: &[&str]) -> Result<String> {
    let mut command = tokio::process::Command::new("git");
    command
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("LC_ALL", "C.UTF-8")
        // Nobody is there to type a password.
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = command
        .spawn()
        .map_err(|e| Error::Transport(format!("git: {e}")))?;
    let output = tokio::time::timeout(GIT_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| Error::Transport(format!("git {} timed out", args[0])))?
        .map_err(|e| Error::Transport(format!("git: {e}")))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned());
    }
    let said = String::from_utf8_lossy(&output.stderr);
    let line = said
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty() && !l.starts_with("hint:"))
        .unwrap_or("failed");
    Err(Error::Transport(format!(
        "git {}: {}",
        args[0],
        crate::terminal_text(line)
            .chars()
            .take(200)
            .collect::<String>()
    )))
}

/// None where the file is in no checkout, or in one that is pushed nowhere.
async fn checkout(file: &Path) -> Option<Checkout> {
    let dir = file.parent()?;
    let root = PathBuf::from(git(dir, &["rev-parse", "--show-toplevel"]).await.ok()?);
    git(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"])
        .await
        .ok()?;
    let branch = git(&root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .await
        .ok()?;
    let name = root.file_name()?.to_string_lossy().into_owned();
    Some(Checkout { root, name, branch })
}

impl Checkout {
    /// Only this change is to be committed and pushed: refuse where others wait.
    async fn clear(&self, file: &str) -> Result<()> {
        if !git(&self.root, &["status", "--porcelain", "--", file])
            .await?
            .is_empty()
        {
            return Err(Error::Invalid(format!(
                "Pi's settings have a change in {} that is not committed: commit it first",
                self.name
            )));
        }
        let ahead = git(&self.root, &["rev-list", "--count", "@{upstream}..HEAD"]).await?;
        if ahead != "0" {
            return Err(Error::Invalid(format!(
                "{} has {ahead} commits that are not pushed: push them first",
                self.name
            )));
        }
        Ok(())
    }

    async fn share(&self, file: &str, message: &str) -> Result<()> {
        git(
            &self.root,
            &["commit", "--quiet", "--only", "-m", message, "--", file],
        )
        .await?;
        let push = || async {
            git(&self.root, &["pull", "--quiet", "--rebase", "--autostash"]).await?;
            git(&self.root, &["push", "--quiet"]).await
        };
        // Another push, or the node's own pull, can come between the two.
        if push().await.is_err() {
            tokio::time::sleep(Duration::from_secs(2)).await;
            push().await?;
        }
        Ok(())
    }
}

/// Change defaults in Pi's settings `file`, and push them where `share` and
/// the file's checkout allow.
pub async fn change(
    file: &Path,
    share: bool,
    input: &DefaultInput,
    defaults: &Defaults,
) -> Result<DefaultReceipt> {
    let edits = edits(input, defaults)?;
    let file = std::fs::canonicalize(file)
        .map_err(|e| Error::Invalid(format!("Pi's settings {}: {e}", file.display())))?;
    let name = file.to_string_lossy().into_owned();
    let before = std::fs::read_to_string(&file)?;
    let mut speech = defaults.speech.clone().with_builtins();
    speech.tts.voice = voice(defaults);
    let sinks = Sinks {
        tts: defaults.tts_sink.clone(),
        narrate: defaults.narrate_sink.clone(),
    };
    let mut after = before.clone();
    let mut changed = vec![];
    for (setting, value) in &edits {
        let mut path = vec!["agentUtils", setting.path[0], setting.path[1]];
        path.extend(setting.leaf);
        if setting.name == "tts voice" {
            let settings = serde_json::from_str(&after)
                .map_err(|e| Error::Invalid(format!("Pi's settings are not JSON: {e}")))?;
            if let Some((key, value)) = voice_edit(&settings, value)? {
                path[2] = key;
                after = set_in(&after, &path, &value)?;
            }
        } else {
            after = set_in(&after, &path, value)?;
        }
        let to = match value {
            Value::Bool(on) => on_off(*on).to_owned(),
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        let from = setting.of(&speech, &sinks);
        if from.as_ref() != Some(&to) {
            changed.push(Changed {
                setting: setting.name.into(),
                from,
                to,
            });
        }
    }
    let mut receipt = DefaultReceipt {
        changed,
        file: name.clone(),
        ..DefaultReceipt::default()
    };
    if after == before {
        return Ok(receipt);
    }
    serde_json::from_str::<Value>(&after)
        .map_err(|e| Error::Invalid(format!("the change would break Pi's settings: {e}")))?;
    let checkout = if share { checkout(&file).await } else { None };
    if let Some(checkout) = &checkout {
        checkout.clear(&name).await?;
    }
    // Pi reads it at any moment: it is replaced whole.
    let temp = file.with_extension(format!("ag-{}", std::process::id()));
    std::fs::write(&temp, &after)?;
    std::fs::set_permissions(&temp, std::fs::metadata(&file)?.permissions())?;
    std::fs::rename(&temp, &file)?;
    if let Some(checkout) = checkout {
        let said = receipt
            .changed
            .iter()
            .map(|c| format!("{} {}", c.setting, c.to))
            .collect::<Vec<_>>()
            .join(", ");
        match checkout
            .share(&name, &format!("pi: {said} by default (ag)"))
            .await
        {
            Ok(()) => receipt.shared = Some(format!("{} {}", checkout.name, checkout.branch)),
            Err(error) => receipt.error = Some(error.to_string()),
        }
    }
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SETTINGS_JSON: &str = r#"{
  "theme": "dark",
  "agentUtils": {
    "tts": {
      "enabled": { "$boolCommand": "true" },
      "speed": 1.4,
      "priority": {
        "threshold": "p3",  
        "model": "m"
      },
      "list": [1, 2,3]
    },
    "choice": {}
  }
}
"#;

    fn agent(id: &str, speech: Speech) -> Agent {
        Agent {
            key: format!("n/{id}"),
            speech,
            ..Agent::default()
        }
    }

    #[test]
    fn a_change_leaves_the_rest_of_the_settings_as_written() {
        let set = |path: &[&str], value: Value| set_in(SETTINGS_JSON, path, &value).unwrap();
        assert_eq!(
            set(&["agentUtils", "tts", "priority", "threshold"], json!("p1")),
            SETTINGS_JSON.replace("\"p3\"", "\"p1\"")
        );
        let added = set(&["agentUtils", "tts", "prefix"], json!("\"{\": "));
        assert_eq!(
            added,
            SETTINGS_JSON.replace(
                "\"tts\": {\n",
                "\"tts\": {\n      \"prefix\": \"\\\"{\\\": \",\n"
            )
        );
        for (path, value) in [
            (vec!["agentUtils", "choice", "speechEnabled"], json!(false)),
            (vec!["agentUtils", "narrate", "speed"], json!(2.5)),
            (vec!["agentUtils", "tts", "rewrite", "profile"], json!("x")),
        ] {
            let text = set_in(SETTINGS_JSON, &path, &value).unwrap();
            let read: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(
                read[path[0]].pointer(&format!("/{}", path[1..].join("/"))),
                Some(&value)
            );
            assert_eq!(read["agentUtils"]["tts"]["list"], json!([1, 2, 3]));
        }
        let computed = set_in(
            SETTINGS_JSON,
            &["agentUtils", "tts", "enabled"],
            &json!(true),
        );
        assert!(computed.unwrap_err().to_string().contains("by a command"));
    }

    #[tokio::test]
    async fn one_voice_for_everyone_takes_the_place_of_the_pool() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("settings.json");
        let write = |tts: Value| {
            std::fs::write(&file, json!({"agentUtils": {"tts": tts}}).to_string()).unwrap()
        };
        let read = || serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap();
        let now = || Defaults::from_settings(&read());
        let said = || {
            let rows = rows(&[], &now());
            rows.iter()
                .find(|r| r.setting == "tts voice")
                .unwrap()
                .value
                .clone()
        };
        let set = async |voice: &str| {
            let input = DefaultInput {
                tts: TtsSpeech {
                    voice: Some(voice.into()),
                    ..TtsSpeech::default()
                },
                ..DefaultInput::default()
            };
            change(&file, false, &input, &now()).await
        };
        // A voice in the settings is not what agents speak in while a pool is
        // there, and one is where the settings name none.
        write(json!({"voice": "en-US-Harper"}));
        assert_eq!(said().as_deref(), Some(OWN_VOICE));
        assert_eq!(now().voices.len(), crate::voices::SESSION_VOICES.len());
        let done = set("en-GB-SoniaNeural").await.unwrap();
        assert_eq!(done.changed[0].from.as_deref(), Some(OWN_VOICE));
        assert_eq!(said().as_deref(), Some("en-GB-SoniaNeural"));
        assert_eq!(
            read()["agentUtils"]["tts"],
            json!({"voice": "en-US-Harper", "voices": ["en-GB-SoniaNeural"]})
        );
        set(OWN_VOICE).await.unwrap();
        assert_eq!(said().as_deref(), Some(OWN_VOICE));
        // No pool at all: the voice itself.
        write(json!({"voice": "a", "voices": []}));
        assert_eq!(said().as_deref(), Some("a"));
        set("b").await.unwrap();
        assert_eq!(
            read()["agentUtils"]["tts"],
            json!({"voice": "b", "voices": []})
        );
        // A list someone wrote stays as it is.
        write(json!({"voices": ["a", "b"]}));
        assert!(set("c").await.is_err());
        set(OWN_VOICE).await.unwrap();
        assert_eq!(read()["agentUtils"]["tts"], json!({"voices": ["a", "b"]}));
    }

    #[test]
    fn a_copy_of_todays_default_does_not_follow_it() {
        let own = |priority: &str| {
            let mut speech = Speech::default();
            speech.tts.priority = Some(priority.into());
            speech
        };
        let mut agents = vec![
            agent("a", Speech::default()),
            agent("b", own("p3")),
            agent("c", own("p1")),
            agent("d", own("p1")),
        ];
        agents[3].gone = true;
        agents.push(Agent {
            settings_pending: true,
            ..agent("e", Speech::default())
        });
        agents[2].own_sinks.tts = Some("vsink_b".into());
        let defaults = Defaults {
            tts_sink: Some("vsink_a".into()),
            ..Defaults::default()
        };
        let rows = rows(&agents, &defaults);
        let row = |name: &str| {
            let r = rows.iter().find(|r| r.setting == name).unwrap();
            (r.value.as_deref(), r.follow, r.copies, r.differ)
        };
        assert_eq!(row("tts priority"), (Some("p3"), 1, 1, 1));
        assert_eq!(row("tts voice"), (None, 3, 0, 0));
        assert_eq!(row("tts sink"), (Some("vsink_a"), 2, 0, 1));
        assert_eq!(row("narrate sink"), (Some("tts"), 3, 0, 0));

        let board = Switchboard {
            agents,
            ..Switchboard::default()
        };
        let plan = |settings: &[&str], agents: &[&str]| {
            plan_follow(
                &FollowInput {
                    settings: settings.iter().map(|s| (*s).to_owned()).collect(),
                    agents: agents.iter().map(|s| (*s).to_owned()).collect(),
                    expect: None,
                },
                &board,
            )
        };
        assert_eq!(
            plan(&["tts priority", "/tts sink", "narrate phases"], &[]).unwrap(),
            [
                ("n/b".to_owned(), vec!["/tts default priority".to_owned()]),
                (
                    "n/c".to_owned(),
                    vec!["/tts default priority sink".to_owned()]
                ),
            ]
        );
        assert_eq!(plan(&["tts priority"], &["n/c"]).unwrap().len(), 1);
        assert!(plan(&["tts volume"], &[]).is_err());
    }

    #[test]
    fn a_default_is_checked_as_its_command_would() {
        let defaults = Defaults::from_settings(&serde_json::from_str(SETTINGS_JSON).unwrap());
        let ask = |tts: Value| {
            edits(
                &DefaultInput {
                    tts: serde_json::from_value(tts).unwrap(),
                    ..DefaultInput::default()
                },
                &defaults,
            )
            .map(|e| {
                e.iter()
                    .map(|(s, v)| (s.name, v.clone()))
                    .collect::<Vec<_>>()
            })
        };
        assert_eq!(
            ask(json!({"priority": "P1", "choices": false, "prefix": ": "})).unwrap(),
            [
                ("tts priority", json!("p1")),
                ("tts prefix", json!(": ")),
                ("tts choices", json!(false))
            ]
        );
        for bad in [
            json!({"priority": "p9"}),
            json!({"priority": "default"}),
            json!({"rewrite": "nobody"}),
            json!({"speed": 90}),
            json!({}),
        ] {
            assert!(ask(bad.clone()).is_err(), "{bad}");
        }
    }
}
