//! The fleet's agents on a keyboard with a light under every key (`ag keys`):
//! one key an agent, in the switchboard's slot order, coloured by what it is
//! doing. A press says its last words, a second press right after it tells the
//! agent to go on, and a key held talks to it.
//!
//! What it shows and sends goes through one `ag dash`, so the slots are the
//! ones Harry sees there and this machine reads no node itself. The board is
//! [`crate::board`]'s: one program has it at a time.
use crate::{
    Error, Result,
    board::{self, Board, KEYS, LEVEL, Rgb},
    http,
    stopped::Stopped,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};

/// The keys agents have: the board's upper six rows. The rest may type.
pub const SEATS: usize = 60;
/// A key down this long is held: it talks. Let go sooner, it was a press.
const HOLD: Duration = Duration::from_millis(350);
/// A second press this soon after the first tells the agent to go on.
const TWICE: Duration = Duration::from_millis(450);
/// Out of touch with the dash for this long: what it said last is not shown.
const STALE: Duration = Duration::from_secs(20);
/// The dash comments on a quiet stream well within this.
const QUIET: Duration = Duration::from_secs(60);
const RETRY: Duration = Duration::from_secs(3);
const ASK: Duration = Duration::from_secs(20);
const MAX_REPLY: usize = 32 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct KeysConfig {
    /// The dash whose switchboard numbers the keys: `http://host:7795`.
    pub dash: String,
    /// Opens the board: Keygrid's pipe, here or over SSH.
    pub board: Vec<String>,
    /// Says a text aloud; the text is its last argument, after `--voice`
    /// with the agent's own voice.
    pub speak: Vec<String>,
    /// The voice alias whose microphone a held key opens
    /// (`agentUtils.voice.aliases`). Empty: each session's own.
    pub mic: String,
}
impl Default for KeysConfig {
    fn default() -> Self {
        let words = |list: &[&str]| list.iter().map(|s| s.to_string()).collect();
        Self {
            dash: "http://127.0.0.1:7795".into(),
            board: words(&["keygrid", "--device", "c100", "io"]),
            speak: words(&["tts", "--name", "ag keys"]),
            mic: String::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// What the keys show.

/// What an agent's key says by its colour.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Look {
    /// Nothing to say: dark, where the board can be.
    #[default]
    Idle,
    Working,
    /// It asked something and waits.
    Waiting,
    /// Its run failed or was cut off.
    Stopped,
    /// It hears the microphone.
    Listening,
    /// Its last words are being said.
    Speaking,
}
impl Look {
    pub const LIT: [Look; 5] = [
        Look::Working,
        Look::Waiting,
        Look::Stopped,
        Look::Listening,
        Look::Speaking,
    ];
    pub fn rgb(self) -> Rgb {
        match self {
            Look::Idle => [0, 0, 0],
            Look::Working => [0, 40, LEVEL],
            Look::Waiting => [LEVEL, 54, 0],
            Look::Stopped => [LEVEL, 0, 0],
            Look::Listening => [LEVEL, 0, 80],
            Look::Speaking => [0, LEVEL, 30],
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Look::Idle => "idle",
            Look::Working => "working",
            Look::Waiting => "waiting for you",
            Look::Stopped => "stopped",
            Look::Listening => "listening",
            Look::Speaking => "speaking",
        }
    }
}

/// An agent on its key.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Seat {
    pub key: String,
    pub title: String,
    pub look: Look,
    /// The voice it speaks in, as the dash has it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice: Option<String>,
    /// On a hands-free call: it hears you without its key.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub call: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<Stopped>,
    /// The question it waits on, as a person would say it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
}

/// The dash's switchboard, sessions and open questions, as far as a key needs
/// them. Every field has a default: the dash may be older or newer than this.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
struct BoardView {
    agents: Vec<AgentView>,
    aliases: Vec<AliasView>,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
struct AgentView {
    key: String,
    title: String,
    slot: usize,
    gone: bool,
    working: bool,
    call: Option<CallView>,
    voice: Option<String>,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
struct CallView {
    mode: String,
    talking: bool,
    live: bool,
    muted: bool,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
struct AliasView {
    name: String,
    source: Option<String>,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
struct SessionsView {
    sessions: Vec<SessionView>,
    /// Those that neither work nor stopped short are left out.
    brief: bool,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
struct SessionView {
    key: String,
    working: bool,
    stopped: Option<Stopped>,
}
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct ChoicesView {
    choices: Vec<Value>,
}

/// The dash's `board` or `sessions` event with only what a key needs, for
/// `?for=keys`: the whole of either is a megabyte every few seconds.
pub fn brief(event: &str, json: &str) -> Option<String> {
    match event {
        "board" => {
            let mut board: BoardView = serde_json::from_str(json).ok()?;
            board.agents.retain(|a| (1..=SEATS).contains(&a.slot));
            serde_json::to_string(&board).ok()
        }
        "sessions" => {
            let mut read: SessionsView = serde_json::from_str(json).ok()?;
            read.sessions.retain(|s| s.working || s.stopped.is_some());
            read.brief = true;
            serde_json::to_string(&read).ok()
        }
        _ => None,
    }
}

/// A question and its answers in a breath: `Which name? Short, or Long.`
fn asked(choice: &Value) -> Option<String> {
    let text = |v: &Value| v.as_str().map(str::trim).unwrap_or_default().to_owned();
    let title = text(&choice["title"]);
    let mut said = if title.is_empty() {
        text(&choice["message"])
    } else {
        title
    };
    let questions = choice["questions"].as_array();
    if let Some([one]) = questions.map(Vec::as_slice) {
        let labels: Vec<String> = one["options"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|o| text(&o["label"]))
            .filter(|l| !l.is_empty())
            .collect();
        if let Some((last, rest)) = labels.split_last() {
            let rest = rest.join(", ");
            said = format!(
                "{} {}{last}.",
                ended(&said),
                if rest.is_empty() {
                    String::new()
                } else {
                    format!("{rest}, or ")
                }
            );
        }
    }
    (!said.is_empty()).then_some(said)
}
/// With a full stop where it ends in none.
fn ended(text: &str) -> String {
    match text.trim_end() {
        "" => String::new(),
        t if t.ends_with(['.', '?', '!', ':', '…']) => t.to_owned(),
        t => format!("{t}."),
    }
}

/// What the dash last said.
#[derive(Default)]
struct Fleet {
    board: BoardView,
    sessions: HashMap<String, SessionView>,
    /// `sessions` leaves out those with nothing to show.
    brief: bool,
    questions: HashMap<String, String>,
    /// Its streams that are down, and since when.
    lost: HashMap<&'static str, Instant>,
}
impl Fleet {
    fn take(&mut self, news: News) {
        match news {
            News::Board(board) => self.board = board,
            News::Sessions(read) => {
                self.brief = read.brief;
                self.sessions = read
                    .sessions
                    .into_iter()
                    .map(|s| (s.key.clone(), s))
                    .collect()
            }
            News::Choices(read) => {
                self.questions = read
                    .choices
                    .iter()
                    .filter_map(|open| {
                        let key = format!(
                            "{}/{}",
                            open["node"].as_str()?,
                            open["agent"]["session"].as_str()?
                        );
                        Some((key, asked(&open["choice"])?))
                    })
                    .collect()
            }
            News::Other => {}
        }
    }
    /// When what is known is too old to show.
    fn stale(&self) -> Option<Instant> {
        self.lost.values().min().map(|at| *at + STALE)
    }

    /// Who sits on each key, by the switchboard's slots.
    fn seats(&self) -> Vec<Option<Seat>> {
        let mut out = vec![None; SEATS];
        for agent in &self.board.agents {
            let Some(seat) = agent.slot.checked_sub(1).and_then(|i| out.get_mut(i)) else {
                continue;
            };
            if agent.gone {
                continue;
            }
            let session = self.sessions.get(&agent.key);
            let stopped = session.and_then(|s| s.stopped.clone()).filter(|s| !s.seen);
            let question = self.questions.get(&agent.key).cloned();
            let hears = agent
                .call
                .as_ref()
                .is_some_and(|c| c.live && !c.muted && (c.mode != "ptt" || c.talking));
            let look = if hears {
                Look::Listening
            } else if question.is_some() {
                Look::Waiting
            } else if let Some(stop) = &stopped {
                match stop.kind.as_str() {
                    "asked" => Look::Waiting,
                    _ => Look::Stopped,
                }
            } else if session.map_or(agent.working && !self.brief, |s| s.working) {
                Look::Working
            } else {
                Look::Idle
            };
            *seat = Some(Seat {
                key: agent.key.clone(),
                title: agent.title.clone(),
                look,
                voice: agent.voice.clone(),
                call: agent
                    .call
                    .as_ref()
                    .is_some_and(|c| c.live && c.mode != "ptt"),
                stopped,
                question,
            });
        }
        out
    }

    /// The microphone an alias opens, by the board's id.
    fn source(&self, alias: &str) -> Option<String> {
        self.board
            .aliases
            .iter()
            .find(|a| a.name == alias)
            .and_then(|a| a.source.clone())
    }
}

/// The board's colours. An unlit key is black: dark where the board can be
/// dark, white where every key is lit.
fn colours(seats: &[Option<Seat>], over: &HashMap<usize, Look>, dark: bool) -> [Rgb; KEYS] {
    let unlit = if dark { [0, 0, 0] } else { [LEVEL; 3] };
    let mut out = [unlit; KEYS];
    for (i, seat) in seats.iter().enumerate().take(KEYS) {
        let Some(seat) = seat else { continue };
        let look = over.get(&i).copied().unwrap_or(seat.look);
        if look != Look::Idle {
            out[i] = look.rgb();
        }
    }
    out
}

// ---------------------------------------------------------------------------
// What a key means.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Act {
    /// Say its last words, or stop saying them.
    Hear(usize),
    /// Tell it to go on.
    Continue(usize),
    /// Open the microphone to it, and close it again.
    Talk(usize),
    Send(usize),
}

/// Presses, second presses and holds, from a key's downs and ups.
#[derive(Default)]
struct Presses {
    down: Option<(usize, Instant)>,
    pressed: Option<(usize, Instant)>,
    talking: Option<usize>,
}
impl Presses {
    fn edge(&mut self, key: usize, down: bool, now: Instant) -> Option<Act> {
        if down {
            // One conversation at a time: other keys wait for the held one.
            if self.talking.is_some() {
                return None;
            }
            if let Some((last, at)) = self.pressed.take() {
                if last == key && now.duration_since(at) <= TWICE {
                    self.down = None;
                    return Some(Act::Continue(key));
                }
            }
            self.down = Some((key, now));
            return None;
        }
        if self.talking == Some(key) {
            self.talking = None;
            return Some(Act::Send(key));
        }
        if self.down.is_some_and(|(held, _)| held == key) {
            self.down = None;
            self.pressed = Some((key, now));
            return Some(Act::Hear(key));
        }
        None
    }
    /// When the key that is down becomes a held one.
    fn due(&self) -> Option<Instant> {
        self.down.map(|(_, at)| at + HOLD)
    }
    fn tick(&mut self, now: Instant) -> Option<Act> {
        let (key, _) = self.down.filter(|(_, at)| now >= *at + HOLD)?;
        self.down = None;
        self.talking = Some(key);
        Some(Act::Talk(key))
    }
}

/// The board's clock as this machine's: an edge heard late, after a repaint,
/// still counts from when the key moved.
#[derive(Default)]
struct Clock(Option<(Instant, u64)>);
impl Clock {
    fn at(&mut self, ms: u64, now: Instant) -> Instant {
        let (start, zero) = *self.0.get_or_insert((now, ms));
        let at = start + Duration::from_millis(ms.saturating_sub(zero));
        if ms >= zero && at <= now {
            return at;
        }
        // The first one heard was late itself, or the clock began again.
        self.0 = Some((now, ms));
        now
    }
}

// ---------------------------------------------------------------------------
// The dash.

enum News {
    Board(BoardView),
    Sessions(SessionsView),
    Choices(ChoicesView),
    Other,
}
/// What one of the dash's streams said, or why it is down.
type Heard = (&'static str, Result<News>);

#[derive(Clone)]
struct Dash {
    base: String,
}
impl Dash {
    /// Follow one of its streams for good, connecting again when it drops.
    async fn follow(self, path: &'static str, to: mpsc::Sender<Heard>) {
        loop {
            let failed = async {
                let url = format!("{}{path}", self.base);
                let mut events = http::Events::connect(&url, ASK).await?;
                while let Some((kind, data)) = events.next(QUIET).await? {
                    let news = match kind.as_str() {
                        "board" => News::Board(serde_json::from_str(&data)?),
                        "sessions" => News::Sessions(serde_json::from_str(&data)?),
                        "choices" => News::Choices(serde_json::from_str(&data)?),
                        _ => News::Other,
                    };
                    if to.send((path, Ok(news))).await.is_err() {
                        return Ok(());
                    }
                }
                Err(Error::Transport(format!("{url}: the stream ended")))
            }
            .await;
            match failed {
                Ok(()) => return,
                Err(error) => {
                    if to.send((path, Err(error))).await.is_err() {
                        return;
                    }
                }
            }
            tokio::time::sleep(RETRY).await;
        }
    }

    async fn ask<T: DeserializeOwned>(&self, path: &str, body: Option<Value>) -> Result<T> {
        let url = format!("{}{path}", self.base);
        let sent = body.map(|b| b.to_string());
        let headers = [("x-ag-dash", "1"), ("Content-Type", "application/json")];
        let reply = http::request(
            if sent.is_some() { "POST" } else { "GET" },
            &url,
            sent.as_deref().map(str::as_bytes),
            &headers,
            MAX_REPLY,
            ASK,
        )
        .await?;
        if reply.status != 200 {
            let said: Value = serde_json::from_slice(&reply.body).unwrap_or_default();
            return Err(Error::Transport(match said["error"].as_str() {
                Some(why) => why.to_owned(),
                None if reply.status == 401 => "that dash asks for a token".into(),
                None => format!("the dash answered {}", reply.status),
            }));
        }
        Ok(serde_json::from_slice(&reply.body)?)
    }

    /// A change, and why the agent refused it if it did.
    async fn tell(&self, path: &str, body: Value) -> Result<()> {
        let receipt: Value = self.ask(path, Some(body)).await?;
        match receipt["receipts"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|r| r["ok"] == false)
        {
            None => Ok(()),
            Some(r) => Err(Error::Transport(
                r["error"]
                    .as_str()
                    .or_else(|| r["notices"][0].as_str())
                    .unwrap_or("it refused")
                    .to_owned(),
            )),
        }
    }

    async fn go_on(&self, agent: &str) -> Result<()> {
        self.tell(
            "/api/sessions/act",
            json!({"sessions": [agent], "action": "continue"}),
        )
        .await
    }

    /// A `/ptt` for an agent. Starting one ends the others' voice input on
    /// that microphone, so only one agent hears.
    async fn voice(&self, agent: &str, args: &str, only: Option<Option<String>>) -> Result<()> {
        let mut body = json!({"agents": [agent], "command": "ptt", "args": args});
        if let Some(source) = only {
            body["exclusive"] = json!(true);
            if let Some(source) = source {
                body["source"] = json!(source);
            }
        }
        // What the board shows after it is not waited for: a key let go must
        // close the microphone at once.
        self.tell("/api/switchboard/send?read=0", body).await
    }

    async fn said(&self, agent: &str) -> Result<String> {
        let agent: String = url::form_urlencoded::byte_serialize(agent.as_bytes()).collect();
        let said: Value = self
            .ask(&format!("/api/sessions/said?session={agent}"), None)
            .await?;
        Ok(said["said"].as_str().unwrap_or_default().to_owned())
    }
}

/// What a press says of an agent, before its last words are fetched; None:
/// they have to be.
fn words(seat: &Seat) -> Option<String> {
    let title = ended(&seat.title);
    if let Some(question) = &seat.question {
        return Some(format!("{title} {question}"));
    }
    let stop = seat.stopped.as_ref()?;
    Some(match stop.kind.as_str() {
        "asked" => format!("{title} {}", stop.said),
        _ => format!("{title} {} {}", ended(&stop.why), stop.said)
            .trim_end()
            .to_owned(),
    })
}

/// Why a second press does not send "continue"; None: it does.
fn kept_back(seat: &Seat) -> Option<&'static str> {
    if seat.question.is_some() {
        return Some("It is waiting for your answer.");
    }
    match seat.stopped.as_ref().map(|s| s.next.as_str()) {
        Some("model") => Some("Its model isn't available. Choose another in the dash."),
        Some("reply") => Some("It asked you something. Hold its key to answer."),
        _ if seat.look == Look::Working => Some("It is already working."),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Running it.

/// What a press set going, as it goes on.
enum Done {
    /// Said to the end, or stopped: by its number.
    Spoken(u64),
    /// The microphone is open to it.
    Open(usize),
    /// It is closed again.
    Closed(usize),
    /// Something to say of it instead: a refusal.
    Say(usize, String),
}

struct Speech {
    number: u64,
    key: usize,
    stop: oneshot::Sender<()>,
}

struct Keys {
    config: KeysConfig,
    dash: Dash,
    fleet: Fleet,
    seats: Vec<Option<Seat>>,
    speech: Option<Speech>,
    spoken: u64,
    /// The key whose microphone is open, and the agent whose `/ptt` this
    /// program started last: ended when another is talked to, and at the end.
    open: Option<usize>,
    on: Option<String>,
    release: Option<oneshot::Sender<()>>,
    done: mpsc::Sender<Done>,
}

impl Keys {
    /// Say `text` in the agent's voice, or its last words where there is none.
    fn say(&mut self, key: usize, text: Option<String>) {
        self.hush();
        let Some(Some(seat)) = self.seats.get(key).cloned() else {
            return;
        };
        self.spoken += 1;
        let number = self.spoken;
        let (stop, mut stopped) = oneshot::channel();
        self.speech = Some(Speech { number, key, stop });
        let (dash, speak, done) = (
            self.dash.clone(),
            self.config.speak.clone(),
            self.done.clone(),
        );
        tokio::spawn(async move {
            let work = async {
                let text = match text {
                    Some(text) => text,
                    None => {
                        let said = dash.said(&seat.key).await?;
                        let title = ended(&seat.title);
                        if said.is_empty() {
                            format!("{title} It has said nothing yet.")
                        } else {
                            format!("{title} {said}")
                        }
                    }
                };
                eprintln!("ag keys: {text}");
                let [program, args @ ..] = speak.as_slice() else {
                    return Ok(());
                };
                let mut child = tokio::process::Command::new(program);
                child.args(args);
                if let Some(voice) = seat.voice.as_deref().filter(|v| *v != "none") {
                    child.args(["--voice", voice]);
                }
                let status = child
                    .args(["--", &text])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .kill_on_drop(true)
                    .status()
                    .await
                    .map_err(|e| Error::Transport(format!("{program}: {e}")))?;
                if !status.success() {
                    return Err(Error::Transport(format!("{program}: {status}")));
                }
                Ok(())
            };
            tokio::select! {
                result = work => if let Err(error) = result { eprintln!("ag keys: {}: {error}", seat.title) },
                _ = &mut stopped => {}
            }
            let _ = done.send(Done::Spoken(number)).await;
        });
    }
    fn hush(&mut self) -> Option<usize> {
        self.speech.take().map(|s| {
            let _ = s.stop.send(());
            s.key
        })
    }

    fn act(&mut self, act: Act) {
        let (Act::Hear(key) | Act::Continue(key) | Act::Talk(key) | Act::Send(key)) = act;
        let Some(Some(seat)) = self.seats.get(key).cloned() else {
            return;
        };
        match act {
            Act::Hear(_) => {
                if self.hush() != Some(key) {
                    self.say(key, words(&seat));
                }
            }
            Act::Continue(_) => {
                self.hush();
                if let Some(why) = kept_back(&seat) {
                    self.say(key, Some(why.into()));
                    return;
                }
                eprintln!("ag keys: {} continue", seat.title);
                let (dash, done) = (self.dash.clone(), self.done.clone());
                tokio::spawn(async move {
                    if let Err(error) = dash.go_on(&seat.key).await {
                        let _ = done.send(Done::Say(key, error.to_string())).await;
                    }
                });
            }
            // A call hears you already, and push-to-talk would end that.
            Act::Talk(_) if seat.call => {}
            Act::Talk(_) => {
                self.hush();
                eprintln!("ag keys: {} listens", seat.title);
                let (release, released) = oneshot::channel();
                self.release = Some(release);
                let mic = self.config.mic.clone();
                let args = match mic.as_str() {
                    "" => "talk".to_owned(),
                    alias => format!("{alias} talk"),
                };
                let source = self.fleet.source(&mic);
                self.on = Some(seat.key.clone());
                let (dash, done) = (self.dash.clone(), self.done.clone());
                tokio::spawn(async move {
                    if let Err(error) = dash.voice(&seat.key, &args, Some(source)).await {
                        let _ = done.send(Done::Say(key, error.to_string())).await;
                        return;
                    }
                    let _ = done.send(Done::Open(key)).await;
                    // Let go, or this program ends: what was said is sent.
                    let _ = released.await;
                    let sent = dash.voice(&seat.key, "send", None).await;
                    let _ = done.send(Done::Closed(key)).await;
                    if let Err(error) = sent {
                        let _ = done.send(Done::Say(key, error.to_string())).await;
                    }
                });
            }
            Act::Send(_) => {
                if let Some(release) = self.release.take() {
                    let _ = release.send(());
                }
            }
        }
    }

    fn done(&mut self, done: Done) {
        match done {
            Done::Spoken(number) => {
                if self.speech.as_ref().is_some_and(|s| s.number == number) {
                    self.speech = None;
                }
            }
            Done::Open(key) => self.open = Some(key),
            Done::Closed(key) => {
                if self.open == Some(key) {
                    self.open = None;
                }
            }
            Done::Say(key, why) => self.say(key, Some(why)),
        }
    }

    fn colours(&self, dark: bool, now: Instant) -> [Rgb; KEYS] {
        let mut over = HashMap::new();
        if let Some(speech) = &self.speech {
            over.insert(speech.key, Look::Speaking);
        }
        if let Some(key) = self.open {
            over.insert(key, Look::Listening);
        }
        let known = self.fleet.stale().is_none_or(|at| now < at);
        colours(if known { &self.seats } else { &[] }, &over, dark)
    }
}

/// Who sits where now, read once: what `ag keys --list` prints.
pub async fn list(config: &KeysConfig) -> Result<Vec<Option<Seat>>> {
    let dash = Dash {
        base: http::base(&config.dash)?,
    };
    let mut fleet = Fleet::default();
    fleet.take(News::Board(dash.ask("/api/switchboard", None).await?));
    fleet.take(News::Sessions(dash.ask("/api/sessions", None).await?));
    let mut events = http::Events::connect(&format!("{}/api/events", dash.base), ASK).await?;
    while let Some((kind, data)) = events.next(ASK).await? {
        if kind == "choices" {
            fleet.take(News::Choices(serde_json::from_str(&data)?));
            break;
        }
    }
    Ok(fleet.seats())
}

/// Hold the board until told to stop. Without the board (another program has
/// it, or it is unplugged) it is asked for again.
pub async fn run(config: KeysConfig) -> Result<()> {
    let dash = Dash {
        base: http::base(&config.dash)?,
    };
    let (news_to, mut news) = mpsc::channel(16);
    for path in [
        "/api/switchboard/events?for=keys",
        "/api/sessions/events?for=keys",
        "/api/events",
    ] {
        tokio::spawn(dash.clone().follow(path, news_to.clone()));
    }
    drop(news_to);
    let (done_to, mut done) = mpsc::channel(16);
    let mut keys = Keys {
        config,
        dash,
        fleet: Fleet::default(),
        seats: vec![],
        speech: None,
        spoken: 0,
        open: None,
        on: None,
        release: None,
        done: done_to,
    };
    let mut presses = Presses::default();
    let mut clock = Clock::default();
    let mut board: Option<Board> = None;
    let mut painted: Option<[Rgb; KEYS]> = None;
    let mut retry = Instant::now();
    let mut said = String::new();
    // What is wrong is said once, not at each try.
    let mut say_once = |text: String| {
        if text != said {
            if !text.is_empty() {
                eprintln!("ag keys: {text}");
            }
            said = text;
        }
    };
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let interrupt = tokio::signal::ctrl_c();
    tokio::pin!(interrupt);
    loop {
        let now = Instant::now();
        if board.is_none() && now >= retry {
            match Board::take(&keys.config.board).await {
                Ok(Some(taken)) => {
                    say_once(String::new());
                    eprintln!("ag keys: the board is yours");
                    board = Some(taken);
                    clock = Clock::default();
                    painted = None;
                }
                Ok(None) => say_once("another program has the board: waiting for it".into()),
                Err(error) => say_once(error.to_string()),
            }
            retry = Instant::now() + RETRY;
        }
        if let Some(b) = &mut board {
            let want = keys.colours(b.dark_keys, now);
            if painted != Some(want) {
                match b.paint(&want).await {
                    Ok(()) => painted = Some(want),
                    Err(error) => {
                        say_once(error.to_string());
                        board = None;
                        presses = Presses::default();
                        keys.act_release();
                        continue;
                    }
                }
            }
        }
        let wake = [
            presses.due(),
            board.is_none().then_some(retry),
            keys.fleet.stale(),
        ]
        .into_iter()
        .flatten()
        .filter(|at| *at > now)
        .min()
        .unwrap_or(now + QUIET);
        let act = tokio::select! {
            edge = edge_of(&mut board) => match edge {
                Ok(edge) => presses.edge(edge.key, edge.down, clock.at(edge.at_ms, Instant::now())),
                Err(error) => {
                    say_once(error.to_string());
                    board = None;
                    retry = Instant::now() + RETRY;
                    presses = Presses::default();
                    keys.act_release();
                    None
                }
            },
            Some((stream, read)) = news.recv() => {
                match read {
                    Ok(read) => {
                        keys.fleet.lost.remove(stream);
                        keys.fleet.take(read);
                        keys.seats = keys.fleet.seats();
                    }
                    Err(error) => {
                        keys.fleet.lost.entry(stream).or_insert_with(Instant::now);
                        say_once(error.to_string());
                    }
                }
                None
            }
            Some(what) = done.recv() => { keys.done(what); None }
            _ = tokio::time::sleep_until(wake.into()) => presses.tick(Instant::now()),
            _ = terminate.recv() => break,
            _ = &mut interrupt => break,
        };
        // A key that became a held one while something else was heard.
        for act in act.into_iter().chain(presses.tick(Instant::now())) {
            keys.act(act);
        }
    }
    keys.hush();
    keys.act_release();
    if let Some(agent) = keys.on.take() {
        // What was said is sent before its microphone closes for good.
        let _ = keys.dash.voice(&agent, "send", None).await;
        let _ = keys.dash.voice(&agent, "off", None).await;
    }
    match board {
        Some(board) => board.give_back().await,
        None => Ok(()),
    }
}
impl Keys {
    fn act_release(&mut self) {
        if let Some(release) = self.release.take() {
            let _ = release.send(());
        }
    }
}

async fn edge_of(board: &mut Option<Board>) -> Result<board::Edge> {
    match board {
        Some(board) => board.edge().await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(start: Instant, ms: u64) -> Instant {
        start + Duration::from_millis(ms)
    }

    #[test]
    fn a_press_hears_a_second_goes_on_and_a_held_key_talks() {
        let t = Instant::now();
        let mut p = Presses::default();
        assert_eq!(p.edge(4, true, t), None);
        assert_eq!(p.tick(at(t, 100)), None);
        assert_eq!(p.edge(4, false, at(t, 120)), Some(Act::Hear(4)));
        // Again at once: go on, and letting go of it means nothing more.
        assert_eq!(p.edge(4, true, at(t, 300)), Some(Act::Continue(4)));
        assert_eq!(p.edge(4, false, at(t, 380)), None);
        assert_eq!(p.due(), None);
        // A third is a press of its own, and so is one that comes later.
        assert_eq!(p.edge(4, true, at(t, 500)), None);
        assert_eq!(p.edge(4, false, at(t, 560)), Some(Act::Hear(4)));
        assert_eq!(p.edge(4, true, at(t, 1500)), None);
        assert_eq!(p.edge(4, false, at(t, 1560)), Some(Act::Hear(4)));
        // Another key right after is no second press.
        assert_eq!(p.edge(5, true, at(t, 1700)), None);
        assert_eq!(p.edge(5, false, at(t, 1760)), Some(Act::Hear(5)));
        // Held: it talks until it is let go, and other keys wait.
        assert_eq!(p.edge(6, true, at(t, 3000)), None);
        assert_eq!(p.due(), Some(at(t, 3000) + HOLD));
        assert_eq!(p.tick(at(t, 3349)), None);
        assert_eq!(p.tick(at(t, 3350)), Some(Act::Talk(6)));
        assert_eq!(p.tick(at(t, 3400)), None);
        assert_eq!(p.edge(7, true, at(t, 3500)), None);
        assert_eq!(p.edge(7, false, at(t, 3600)), None);
        assert_eq!(p.edge(6, false, at(t, 9000)), Some(Act::Send(6)));
        assert_eq!(p.edge(6, false, at(t, 9100)), None);
    }

    #[test]
    fn an_edge_heard_late_counts_from_when_the_key_moved() {
        let t = Instant::now();
        let mut clock = Clock::default();
        assert_eq!(clock.at(5000, t), t);
        assert_eq!(clock.at(5100, at(t, 400)), at(t, 100));
        // The first was heard late: the clock is set again.
        assert_eq!(clock.at(5300, at(t, 250)), at(t, 250));
        assert_eq!(clock.at(5400, at(t, 380)), at(t, 350));
        // The board's clock began again.
        assert_eq!(clock.at(10, at(t, 900)), at(t, 900));
    }

    fn fleet() -> Fleet {
        let mut fleet = Fleet::default();
        fleet.take(News::Board(
            serde_json::from_value(json!({
                "aliases": [{"name": "bt", "source": "h/source.bluetooth"}, {"name": "desk"}],
                "agents": [
                    {"key": "a/1", "title": "planner", "slot": 1, "working": true},
                    {"key": "a/2", "title": "notes", "slot": 2, "voice": "en-US-AvaNeural"},
                    {"key": "a/3", "title": "gone", "slot": 3, "gone": true},
                    {"key": "b/4", "title": "tester", "slot": 4},
                    {"key": "b/5", "title": "asker", "slot": 5, "working": true},
                    {"key": "b/6", "title": "caller", "slot": 6, "call": {"mode": "vad", "live": true}},
                    {"key": "b/7", "title": "between", "slot": 7, "call": {"mode": "ptt", "live": true, "talking": false}},
                    {"key": "b/8", "title": "words", "slot": 8},
                    {"key": "b/9", "title": "left", "slot": 60},
                    {"key": "b/10", "title": "beyond", "slot": 61}
                ]
            }))
            .unwrap(),
        ));
        let stop = |kind: &str, next: &str, seen: bool| json!({"kind": kind, "why": "It couldn't renew its sign-in", "said": "Next is the export.", "since_ms": 1, "next": next, "seen": seen});
        fleet.take(News::Sessions(
            serde_json::from_value(json!({"sessions": [
                {"key": "a/1", "working": true}, {"key": "a/2", "working": false},
                {"key": "b/4", "stopped": stop("failed", "continue", false)},
                {"key": "b/5", "working": true},
                {"key": "b/8", "stopped": {"kind": "asked", "why": "It asked you, but only in words", "said": "Shall I go on?", "since_ms": 1, "next": "reply", "seen": false}},
                {"key": "b/9", "stopped": stop("failed", "continue", true)}
            ]}))
            .unwrap(),
        ));
        fleet.take(News::Choices(
            serde_json::from_value(json!({"choices": [{"node": "b", "agent": {"session": "5"}, "choice": {
                "title": "Which name reads better", "questions": [{"options": [{"label": "Short"}, {"label": "Long"}, {"label": "Neither"}]}]}}]}))
            .unwrap(),
        ));
        fleet
    }

    #[test]
    fn a_key_shows_what_its_agent_is_doing() {
        let seats = fleet().seats();
        let looks: Vec<Option<Look>> = seats.iter().map(|s| s.as_ref().map(|s| s.look)).collect();
        assert_eq!(
            looks[..8],
            [
                Some(Look::Working),
                Some(Look::Idle),
                None,
                Some(Look::Stopped),
                Some(Look::Waiting),
                Some(Look::Listening),
                Some(Look::Idle),
                Some(Look::Waiting)
            ]
        );
        // Left as it stopped, it says nothing; the 61st agent has no key.
        assert_eq!(looks[59], Some(Look::Idle));
        assert_eq!(seats.len(), SEATS);
        assert_eq!(
            seats[1].as_ref().unwrap().voice.as_deref(),
            Some("en-US-AvaNeural")
        );

        // Unlit is dark where the board can be, else white; what is said over
        // a key wins.
        let over = HashMap::from([(0, Look::Speaking)]);
        let dark = colours(&seats, &over, true);
        assert_eq!(dark[0], Look::Speaking.rgb());
        assert_eq!((dark[1], dark[2], dark[99]), ([0; 3], [0; 3], [0; 3]));
        assert_eq!(dark[3], Look::Stopped.rgb());
        assert_eq!(colours(&seats, &over, false)[1], [LEVEL; 3]);
        for look in Look::LIT {
            assert_eq!(look.rgb().into_iter().max(), Some(LEVEL), "{look:?}");
        }
    }

    #[test]
    fn a_press_says_why_it_waits_and_a_second_is_held_back_where_it_cannot_help() {
        let fleet = fleet();
        let seats = fleet.seats();
        let seat = |i: usize| seats[i].clone().unwrap();
        assert_eq!(
            words(&seat(4)).as_deref(),
            Some("asker. Which name reads better. Short, Long, or Neither.")
        );
        assert_eq!(
            words(&seat(3)).as_deref(),
            Some("tester. It couldn't renew its sign-in. Next is the export.")
        );
        assert_eq!(words(&seat(7)).as_deref(), Some("words. Shall I go on?"));
        // An agent that finished says its last words: they are fetched.
        assert_eq!(words(&seat(1)), None);
        assert_eq!(kept_back(&seat(3)), None);
        assert_eq!(kept_back(&seat(1)), None);
        for waits in [0, 4, 7] {
            assert!(kept_back(&seat(waits)).is_some(), "{waits}");
        }
        assert_eq!(fleet.source("bt").as_deref(), Some("h/source.bluetooth"));
        assert_eq!(fleet.source("desk"), None);
        assert_eq!(fleet.source(""), None);
    }

    #[test]
    fn a_key_follows_a_short_form_of_the_dash() {
        let agent = |slot: usize, working: bool| json!({"key": format!("a/{slot}"), "title": "t", "slot": slot, "working": working, "cwd": "/long/path"});
        let board = json!({"agents": (1..=80).map(|n| agent(n, n < 3)).collect::<Vec<_>>(), "observed_ms": 5});
        let short = brief("board", &board.to_string()).unwrap();
        assert!(!short.contains("cwd") && !short.contains("observed_ms"));
        let sessions = json!({"models": ["m"], "sessions": [{"key": "a/1", "working": true, "context": 7},
            {"key": "a/2"}, {"key": "a/3", "stopped": {"kind": "cut", "why": "Stopped part-way", "said": "", "since_ms": 1, "next": "continue", "seen": false}}]});
        let read = brief("sessions", &sessions.to_string()).unwrap();
        assert!(!read.contains("context") && !read.contains("a/2"));
        assert_eq!(brief("mail", "{}"), None);
        let mut fleet = Fleet::default();
        fleet.take(News::Board(serde_json::from_str(&short).unwrap()));
        assert_eq!(fleet.board.agents.len(), SEATS);
        fleet.take(News::Sessions(serde_json::from_str(&read).unwrap()));
        let seats = fleet.seats();
        let look = |i: usize| seats[i].as_ref().unwrap().look;
        // Left out of the short form, it does not work, whatever the board last said.
        assert_eq!(
            [look(0), look(1), look(2)],
            [Look::Working, Look::Idle, Look::Stopped]
        );
    }
}
