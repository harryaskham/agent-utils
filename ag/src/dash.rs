//! `ag dash`: one live local web view of speech, choices, health, loops, images,
//! shared audio, the fleet's Cursive canvases, the speech switchboard and the
//! sessions' runtime settings.
//!
//! A real server, not a static generator: choices are re-read from Paratenic
//! while the page is open (stale-while-revalidate), doctor and the merged media
//! sync (images + audio, one cadence) run on intervals for the lifetime of the
//! command. Answers go through the same
//! `paratenic::answer` path as the TUI/CLI/MCP.
//!
//! Security: on a loopback or Tailscale address the network is the boundary and
//! no token is needed (`dash.access: auto`, the default). Elsewhere (wildcard
//! or LAN binds), or with `access: token`, every route requires a random token
//! (per-run, or from a private persistent file), exchanged once for an HttpOnly
//! SameSite=Strict cookie. Either way, mutations need a custom header (blocks
//! cross-site forms) and a same-origin Origin, and a bound address pins the
//! Host header (its address, this machine's names, the public origin) against
//! DNS rebinding.
use crate::{
    Error, Result,
    answers::{Answers, AnswersConfig},
    config::{Config, DashAccess, Host},
    dash_tts::{self, Delivery, Feed},
    doctor::{self, DoctorReport},
    gallery::{self, SyncInput, SyncReceipt},
    mail::{MailBoard, MailFleet},
    model::MediaKind,
    paratenic::{self, AnswerInput, AnswerReceipt, Endpoint, FleetChoices, NodeEndpoints},
    service::Service,
    sessions::{Fleet, Sessions},
    switchboard::{self, Board, Switchboard},
};
use axum::{
    Json, Router,
    extract::{Path as UrlPath, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{
        IntoResponse, Redirect, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{Read, Write},
    net::SocketAddr,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

/// The dash page with the shared stylesheet, script and type composed in.
static PAGE: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(|| crate::ui::compose(include_str!("../dash.html")));
/// Previews being made at once: each decodes a whole image.
const PREVIEW_WORKERS: usize = 3;
/// `/api/events` streams at once, and how often each looks for a change.
const MAX_EVENT_WATCHERS: usize = 32;
const EVENTS_EVERY: Duration = Duration::from_millis(1000);
const MAX_FILE: u64 = 64 * 1024 * 1024;
/// While someone is looking, choices older than this are refreshed in the background.
const CHOICES_STALE_MS: u64 = 20_000;
/// The switchboard is read this often while a browser watches it, and not otherwise.
const SWITCHBOARD_EVERY: Duration = Duration::from_secs(3);
/// How soon a view must be read for the phones to be asked, once somebody opened
/// it or their turn came ([`Live::ask_phones`]).
const PHONES_MS: u64 = 60_000;
const MAX_SWITCHBOARD_WATCHERS: usize = 16;
/// The sessions' settings are read this often while a browser watches them.
const SESSIONS_EVERY: Duration = Duration::from_secs(10);
/// The A2A mailboxes are read this often while a browser watches them.
const MAIL_EVERY: Duration = Duration::from_secs(10);
/// Loops are a rough overview: read at most this often unless asked.
const LOOPS_EVERY_MS: u64 = 120_000;

#[derive(Clone, Debug)]
pub struct DashOptions {
    pub selection: crate::model::Selection,
    pub bind: SocketAddr,
    pub public_origin: Option<String>,
    pub access: DashAccess,
    pub token_file: Option<PathBuf>,
    pub refresh: Duration,
    pub image_refresh: Duration,
    pub images: bool,
    pub audio: bool,
    pub tts: bool,
    pub tts_lines: usize,
    pub cache_dir: Option<String>,
    pub audio_cache_dir: Option<String>,
    /// Poll every node's Cursive canvases and export changed ones.
    pub canvases: bool,
    pub canvas_refresh: Duration,
    pub canvas_cache_dir: Option<String>,
    /// Serve the speech switchboard (read only while a browser watches it).
    pub switchboard: bool,
    /// Serve the sessions' runtime settings (read only while a browser watches them).
    pub sessions: bool,
    /// Serve the fleet's pi-daemon A2A mailboxes (the Mail tab).
    pub mail: bool,
    /// Offer the answers experiment (see [`crate::answers`]); off until switched on.
    pub answers: Option<AnswersConfig>,
}

/// The switchboard as last read, for the tab's count.
#[derive(Clone, Debug, Default, Serialize)]
pub struct SwitchboardStatus {
    pub enabled: bool,
    pub agents: usize,
    pub routed: usize,
    pub calls: usize,
    pub observed_ms: Option<u64>,
}

/// The sessions as last read, for the tab.
#[derive(Clone, Debug, Default, Serialize)]
pub struct SessionsStatus {
    pub enabled: bool,
    pub sessions: usize,
    pub working: usize,
    pub observed_ms: Option<u64>,
}

/// The fleet's A2A mailboxes as last read, for the tab's badge.
#[derive(Clone, Debug, Default, Serialize)]
pub struct MailStatus {
    pub enabled: bool,
    pub mailboxes: usize,
    pub pending: usize,
    pub idle_pending: usize,
    pub waiting_mailboxes: usize,
    pub idle_mailboxes: usize,
    pub observed_ms: Option<u64>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct CanvasStatus {
    pub enabled: bool,
    pub running: bool,
    pub available: bool,
    pub canvases: usize,
    /// Exported by the last pull (new or changed).
    pub rendered: usize,
    pub finished_ms: Option<u64>,
    pub error: Option<String>,
    pub hosts: Vec<crate::canvas::CanvasHost>,
    /// The Cursive gateway as the last pull found it.
    pub gateway: Option<crate::canvas::GatewayStatus>,
    /// Following the gateway's change stream.
    pub live: LiveStatus,
}
/// The dash's subscription to the gateway's `/v1/fleet/stream`.
#[derive(Clone, Debug, Default, Serialize)]
pub struct LiveStatus {
    /// off, connecting, following or reconnecting.
    pub state: String,
    pub url: Option<String>,
    pub changes: u64,
    pub last_change_ms: Option<u64>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ImageStatus {
    pub enabled: bool,
    pub running: bool,
    pub available: bool,
    pub images: usize,
    pub finished_ms: Option<u64>,
    pub error: Option<String>,
    pub hosts: Vec<gallery::GalleryHost>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct AudioStatus {
    pub enabled: bool,
    pub running: bool,
    pub available: bool,
    pub clips: usize,
    pub duration_ms: u64,
    pub finished_ms: Option<u64>,
    pub error: Option<String>,
    pub hosts: Vec<gallery::AudioHost>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Snapshot {
    /// The ag serving this dash: which routes and fields a client can expect.
    pub version: &'static str,
    /// The answers experiment is offered (it may still be off).
    pub answers: bool,
    pub choices: Option<FleetChoices>,
    pub choices_ms: Option<u64>,
    pub choices_refreshing: bool,
    pub doctor: Option<DoctorReport>,
    pub doctor_ms: Option<u64>,
    pub doctor_refreshing: bool,
    pub loops: Option<crate::loops::FleetLoops>,
    pub loops_ms: Option<u64>,
    pub loops_refreshing: bool,
    pub images: ImageStatus,
    pub audio: AudioStatus,
    pub canvases: CanvasStatus,
    pub receipts: VecDeque<AnswerReceipt>,
    pub refresh_seconds: u64,
    pub image_refresh_seconds: u64,
    pub canvas_refresh_seconds: u64,
    pub tts: Option<dash_tts::Summary>,
    pub switchboard: SwitchboardStatus,
    pub sessions: SessionsStatus,
    pub mail: MailStatus,
}

/// Whether somebody looks at the dash: an open page asks for its state every few
/// seconds. While nobody does, a round of the fleet that is due waits, so that a
/// phone is not woken for it (bd-e5e933).
struct Looked {
    ms: AtomicU64,
    again: tokio::sync::Notify,
}
/// A page not heard from for this long is closed (a hidden one asks once a minute).
const LOOKED_MS: u64 = 150_000;
impl Looked {
    /// Just started: the first rounds are read at once.
    fn new(now: u64) -> Self {
        Self {
            ms: AtomicU64::new(now),
            again: tokio::sync::Notify::new(),
        }
    }
    /// The state was asked for; the first time in a while, what is due is read now.
    fn look(&self, now: u64) {
        let before = self.ms.swap(now, Ordering::AcqRel);
        if now.saturating_sub(before) >= LOOKED_MS {
            self.again.notify_one();
        }
    }
    /// The page itself was asked for: somebody opened it, whoever else has one open.
    fn open(&self, now: u64) {
        self.ms.store(now, Ordering::Release);
        self.again.notify_one();
    }
    fn recently(&self, now: u64) -> bool {
        now.saturating_sub(self.ms.load(Ordering::Acquire)) < LOOKED_MS
    }
}

/// The rounds that are due: choices, health, loops and mail; media; canvases.
#[derive(Default)]
struct Due {
    status: bool,
    media: bool,
    canvases: bool,
}

/// Which reads are to ask the phones and tablets ([`Host::mobile`]) too, the next time they run.
/// The others keep what was last known of them: a page left open on a computer would otherwise
/// wake every phone each time it is refreshed (bd-100189). A flag set while its read runs has
/// that read run again.
struct Phones {
    choices: AtomicBool,
    doctor: AtomicBool,
    loops: AtomicBool,
    images: AtomicBool,
    audio: AtomicBool,
}
impl Phones {
    fn new() -> Self {
        let first = || AtomicBool::new(true);
        Self {
            choices: first(),
            doctor: first(),
            loops: first(),
            images: first(),
            audio: first(),
        }
    }
    fn ask(&self, due: &Due) {
        for flag in [&self.choices, &self.doctor, &self.loops] {
            flag.fetch_or(due.status, Ordering::AcqRel);
        }
        for flag in [&self.images, &self.audio] {
            flag.fetch_or(due.media, Ordering::AcqRel);
        }
    }
}
/// The nodes a read asks: all, or without the phones, with the names of those left alone.
fn asked<E: Clone>(targets: &[(Host, E)], phones: bool) -> (Vec<(Host, E)>, HashSet<String>) {
    let (rest, ask): (Vec<_>, Vec<_>) = targets
        .iter()
        .cloned()
        .partition(|(host, _)| !phones && host.mobile());
    (ask, rest.into_iter().map(|(host, _)| host.name).collect())
}

/// A view of the fleet that is read only while a browser watches it: what was
/// last published, and who watches.
struct Live {
    /// The view as last published: what it says (without its read time), and
    /// the whole of it as JSON.
    published: Mutex<(String, Option<Arc<str>>)>,
    rev: tokio::sync::watch::Sender<u64>,
    watchers: AtomicUsize,
    /// Somebody asked for the view without following it: one read is due.
    asked: AtomicBool,
    /// Until then the next read asks the phones too: always the first one.
    phones_ms: AtomicU64,
    wake: tokio::sync::Notify,
    /// One read at a time: a command's read waits for the one in flight.
    reading: tokio::sync::Mutex<()>,
}
impl Live {
    fn new() -> Self {
        Self {
            published: Mutex::new((String::new(), None)),
            rev: tokio::sync::watch::channel(0).0,
            watchers: AtomicUsize::new(0),
            asked: AtomicBool::new(false),
            phones_ms: AtomicU64::new(u64::MAX),
            wake: tokio::sync::Notify::new(),
            reading: tokio::sync::Mutex::new(()),
        }
    }
    /// Publish a read to watchers when what it says changed.
    fn publish(&self, read: &impl Serialize) {
        let mut value = serde_json::to_value(read).unwrap_or_default();
        let full: Arc<str> = value.to_string().into();
        if let Some(map) = value.as_object_mut() {
            map.remove("observed_at");
            map.remove("observed_ms");
        }
        let said = value.to_string();
        let mut published = self.published.lock().unwrap_or_else(|e| e.into_inner());
        let changed = published.0 != said;
        published.1 = Some(full);
        if changed {
            published.0 = said;
            drop(published);
            self.rev.send_modify(|rev| *rev += 1);
        }
    }
    fn latest(&self) -> Option<Arc<str>> {
        self.published
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .1
            .clone()
    }
    /// A read is due: a stream is open, or somebody asked since the last one.
    fn watched(&self) -> bool {
        self.asked.swap(false, Ordering::AcqRel) || self.watchers.load(Ordering::Acquire) > 0
    }
    /// One read, by the view's follower.
    fn ask(&self) {
        self.asked.store(true, Ordering::Release);
        self.wake.notify_one();
    }
    /// The next read asks the phones too, if it comes soon: a person opened the
    /// view or asked for it, or it is a quarter of the hour. A page that only
    /// asks again and again never does.
    fn ask_phones(&self) {
        self.phones_ms
            .store(now_ms() + PHONES_MS, Ordering::Release);
    }
    fn phones(&self) -> bool {
        self.phones_ms.swap(0, Ordering::AcqRel) > now_ms()
    }
    /// The view as last read, and a newer read for whoever asks next. Before
    /// the first there is only that one to wait for. It is the follower's, so
    /// it goes on when whoever asked gives up: a client that waits less long
    /// than the fleet takes would otherwise have every node asked again, each
    /// time it tries, and never an answer (bd-ed5f09).
    async fn last(&self) -> Option<Arc<str>> {
        let mut rev = self.rev.subscribe();
        self.ask();
        loop {
            if let Some(json) = self.latest() {
                return Some(json);
            }
            rev.changed().await.ok()?;
        }
    }
}

/// The process's one switchboard, shared by every browser.
struct BoardState {
    board: Board,
    live: Live,
}

/// The process's one view of the sessions' settings.
struct FleetState {
    fleet: Fleet,
    focus: Mutex<Option<String>>,
    live: Live,
}

/// The process's one view of the fleet's A2A mailboxes.
struct MailState {
    fleet: MailFleet,
    live: Live,
}

/// The process's one listener for spoken answers.
struct AnswersState {
    answers: Arc<Answers>,
    live: Live,
}

struct Dash {
    config: Config,
    looked: Looked,
    phones: Phones,
    /// One per node with its Paratenic, pi-daemon and bridge: doctor and speech.
    targets: Vec<(Host, NodeEndpoints)>,
    /// Nodes plus their pi-daemons: choices and answers.
    choice_targets: Vec<(Host, Option<Endpoint>)>,
    endpoints: HashMap<String, Endpoint>,
    options: DashOptions,
    /// None: open access (tailnet or loopback); no cookie is checked.
    token: Option<String>,
    cookie: String,
    secure_cookie: bool,
    hosts: Option<Vec<String>>,
    snapshot: Mutex<Snapshot>,
    choices_busy: AtomicBool,
    doctor_busy: AtomicBool,
    loops_busy: AtomicBool,
    loop_caches: tokio::sync::Mutex<crate::loops::Caches>,
    /// Agents (`HOST/SESSION`) told to stop or resume a loop: read again whatever their row says.
    loops_told: Mutex<HashSet<String>>,
    images_busy: Arc<AtomicBool>,
    audio_busy: Arc<AtomicBool>,
    canvases_busy: AtomicBool,
    /// A change arrived while a pull ran: pull again when it finishes.
    canvases_pending: AtomicBool,
    inflight: Mutex<HashSet<String>>,
    tts: Arc<Feed>,
    board: Option<BoardState>,
    fleet: Option<FleetState>,
    mail: Option<MailState>,
    answers: Option<AnswersState>,
    /// Limits how many image previews are being made at once.
    previews: tokio::sync::Semaphore,
    /// Limits `/api/events` streams.
    watchers: Arc<tokio::sync::Semaphore>,
    shutdown: tokio_util::sync::CancellationToken,
}
type Shared = Arc<Dash>;

fn lock(dash: &Dash) -> std::sync::MutexGuard<'_, Snapshot> {
    dash.snapshot.lock().unwrap_or_else(|e| e.into_inner())
}

fn eq(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// Only an origin: a path prefix, query, credentials or fragment would misroute
/// authentication/relative gallery URLs. Binding and public naming are separate.
pub fn validate_public_origin(value: &str) -> Result<url::Url> {
    let invalid = || {
        Error::Config("dash.public_origin must be an HTTP(S) origin without credentials, path, query or fragment".into())
    };
    if value.chars().any(char::is_control) || value.trim() != value {
        return Err(invalid());
    }
    let url = url::Url::parse(value).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(url)
}

/// Runtime secret, never a Nix-store value. Existing managed symlinks are read
/// normally; a dangling link is an error, not permission to replace it.
fn persistent_token(path: &Path) -> Result<String> {
    match std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => {
            let meta = file.metadata()?;
            if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 || meta.len() > 514 {
                return Err(Error::Config("dash token must be an owner-private regular file (managed symlinks are allowed)".into()));
            }
            let mut token = String::new();
            file.take(514).read_to_string(&mut token)?;
            let token = token.trim();
            if !(32..=512).contains(&token.len())
                || !token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.~+/=".contains(&b))
            {
                return Err(Error::Config(
                    "dash token must contain 32–512 cookie-safe ASCII characters on one line"
                        .into(),
                ));
            }
            Ok(token.to_owned())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            match std::fs::symlink_metadata(path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                _ => {
                    return Err(Error::Config(
                        "dash token target is unavailable; existing link left intact".into(),
                    ));
                }
            }
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(parent)?;
            let token = format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            let mut temp = tempfile::NamedTempFile::new_in(parent)?;
            writeln!(temp, "{token}")?;
            temp.as_file().sync_all()?;
            match temp.persist_noclobber(path) {
                Ok(_) => {
                    std::fs::File::open(parent)?.sync_all()?;
                    Ok(token)
                }
                Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    persistent_token(path)
                }
                Err(e) => Err(e.error.into()),
            }
        }
        Err(e) => Err(e.into()),
    }
}

fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_owned())
}

impl Dash {
    /// It is the phones' turn: the views read them too, if they are read now.
    fn ask_phones(&self, due: &Due) {
        let views = [board_live(self), fleet_live(self), mail_live(self)];
        for live in views.into_iter().flatten().filter(|_| due.status) {
            live.ask_phones();
        }
    }
    /// Somebody told an agent (`HOST/SESSION`) on a phone something: it is read again now.
    fn on_phone<'a>(&self, mut agents: impl Iterator<Item = &'a String>) -> bool {
        agents.any(|agent| {
            let host = agent
                .split_once('/')
                .map_or(agent.as_str(), |(host, _)| host);
            crate::config::mobile(&self.targets, host)
        })
    }
    fn host_ok(&self, headers: &HeaderMap) -> bool {
        let Some(allowed) = &self.hosts else {
            return true;
        };
        headers
            .get(header::HOST)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|h| allowed.iter().any(|a| a.eq_ignore_ascii_case(h)))
    }
    fn authorized(&self, headers: &HeaderMap) -> std::result::Result<(), Box<Response>> {
        if !self.host_ok(headers) {
            return Err(Box::new(
                (StatusCode::MISDIRECTED_REQUEST, "unexpected Host").into_response(),
            ));
        }
        let Some(token) = &self.token else {
            return Ok(());
        };
        match cookie(headers, &self.cookie) {
            Some(value) if eq(&value, token) => Ok(()),
            _ => Err(Box::new(
                (
                    StatusCode::UNAUTHORIZED,
                    "open the URL printed by `ag dash`",
                )
                    .into_response(),
            )),
        }
    }
    fn mutation(&self, headers: &HeaderMap) -> std::result::Result<(), Box<Response>> {
        self.authorized(headers)?;
        let header_ok = headers.get("x-ag-dash").is_some_and(|v| v == "1");
        let origin_ok = match (headers.get(header::ORIGIN), headers.get(header::HOST)) {
            (None, _) => true,
            (Some(origin), Some(host)) => origin
                .to_str()
                .ok()
                .and_then(|o| o.split_once("://").map(|(_, rest)| rest.to_owned()))
                .is_some_and(|o| host.to_str().is_ok_and(|h| o.eq_ignore_ascii_case(h))),
            _ => false,
        };
        if header_ok && origin_ok {
            Ok(())
        } else {
            Err(Box::new(
                (StatusCode::FORBIDDEN, "cross-origin request refused").into_response(),
            ))
        }
    }
}

fn now_ms() -> u64 {
    doctor::now_ms()
}

fn refresh_choices(dash: &Shared) {
    if dash.choices_busy.swap(true, Ordering::AcqRel) {
        return;
    }
    lock(dash).choices_refreshing = true;
    let dash = dash.clone();
    tokio::spawn(async move {
        let phones = dash.phones.choices.swap(false, Ordering::AcqRel);
        let (ask, rest) = asked(&dash.choice_targets, phones);
        let mut nodes = paratenic::fleet_choices(&dash.config, ask, false)
            .await
            .nodes;
        {
            let mut snapshot = lock(&dash);
            let before = snapshot.choices.take().into_iter().flat_map(|c| c.nodes);
            nodes.extend(before.filter(|n| rest.contains(&n.host)));
            snapshot.choices = Some(paratenic::FleetChoices::of(nodes));
            snapshot.choices_ms = Some(now_ms());
            snapshot.choices_refreshing = false;
        }
        dash.choices_busy.store(false, Ordering::Release);
        if dash.phones.choices.load(Ordering::Acquire) {
            refresh_choices(&dash);
        }
    });
}

async fn refresh_node(dash: &Shared, host: &str) {
    let Some((h, e)) = dash
        .choice_targets
        .iter()
        .find(|(h, _)| h.name == host)
        .cloned()
    else {
        return;
    };
    let node = paratenic::node_choices(&dash.config, h, e, false).await;
    let mut snapshot = lock(dash);
    if let Some(fleet) = snapshot.choices.as_mut() {
        if let Some(slot) = fleet.nodes.iter_mut().find(|n| n.host == node.host) {
            *slot = node;
        }
        *fleet = paratenic::FleetChoices::of(std::mem::take(&mut fleet.nodes));
    }
}

fn refresh_doctor(dash: &Shared) {
    if dash.doctor_busy.swap(true, Ordering::AcqRel) {
        return;
    }
    lock(dash).doctor_refreshing = true;
    let dash = dash.clone();
    tokio::spawn(async move {
        let phones = dash.phones.doctor.swap(false, Ordering::AcqRel);
        let (ask, rest) = asked(&dash.targets, phones);
        let mut nodes = doctor::report(&dash.config, ask).await.nodes;
        {
            let mut snapshot = lock(&dash);
            let before = snapshot.doctor.take().into_iter().flat_map(|d| d.nodes);
            nodes.extend(before.filter(|n| rest.contains(&n.host)));
            snapshot.doctor = Some(doctor::DoctorReport::of(nodes));
            snapshot.doctor_ms = Some(now_ms());
            snapshot.doctor_refreshing = false;
        }
        dash.doctor_busy.store(false, Ordering::Release);
        if dash.phones.doctor.load(Ordering::Acquire) {
            refresh_doctor(&dash);
        }
    });
}

fn told_loops(dash: &Dash) -> std::sync::MutexGuard<'_, HashSet<String>> {
    dash.loops_told.lock().unwrap_or_else(|e| e.into_inner())
}

/// The fleet's pi-daemon loops (the same read as `ag loops`), at most every
/// [`LOOPS_EVERY_MS`] unless `force`d.
fn refresh_loops(dash: &Shared, force: bool) {
    let fresh = lock(dash)
        .loops_ms
        .is_some_and(|ms| now_ms().saturating_sub(ms) < LOOPS_EVERY_MS);
    let phones = dash.phones.loops.load(Ordering::Acquire);
    if (fresh && !force && !phones) || dash.loops_busy.swap(true, Ordering::AcqRel) {
        return;
    }
    lock(dash).loops_refreshing = true;
    let dash = dash.clone();
    tokio::spawn(async move {
        let phones = dash.phones.loops.swap(false, Ordering::AcqRel);
        let (ask, rest) = asked(&dash.targets, phones);
        let mut caches = dash.loop_caches.lock().await;
        let told = std::mem::take(&mut *told_loops(&dash));
        crate::loops::forget(&mut caches, &told);
        let mut fleet = crate::loops::watched(&ask, &mut caches, force).await;
        drop(caches);
        // The catalogues just listed say what each session is called now:
        // speech is shown under that name, not the one it was recorded with.
        for node in &mut fleet.nodes {
            let titles = std::mem::take(&mut node.titles);
            if node.state == "ok" {
                dash.tts.rename(&node.host, &titles);
            }
        }
        {
            let mut snapshot = lock(&dash);
            let mut nodes = fleet.nodes;
            let before = snapshot.loops.take().into_iter().flat_map(|l| l.nodes);
            nodes.extend(before.filter(|n| rest.contains(&n.host)));
            nodes.sort_by(|a, b| a.host.cmp(&b.host));
            snapshot.loops = Some(crate::loops::assemble(nodes));
            snapshot.loops_ms = Some(now_ms());
            snapshot.loops_refreshing = false;
        }
        dash.loops_busy.store(false, Ordering::Release);
        let told = !told_loops(&dash).is_empty();
        if told || dash.phones.loops.load(Ordering::Acquire) {
            refresh_loops(&dash, true);
        }
    });
}

/// One merged media sync (the same code path as `ag sync`) for the requested,
/// enabled and idle pathways. Each pathway keeps its own status and busy flag.
fn refresh_media(dash: &Shared, images: bool, audio: bool) {
    let images = images && dash.options.images && !dash.images_busy.swap(true, Ordering::AcqRel);
    let audio = audio && dash.options.audio && !dash.audio_busy.swap(true, Ordering::AcqRel);
    if !images && !audio {
        return;
    }
    {
        let mut snapshot = lock(dash);
        snapshot.images.running |= images;
        snapshot.audio.running |= audio;
    }
    let dash = dash.clone();
    // Both flags are taken: `|`, not `||`.
    let phones = (images && dash.phones.images.swap(false, Ordering::AcqRel))
        | (audio && dash.phones.audio.swap(false, Ordering::AcqRel));
    let runtime = tokio::runtime::Handle::current();
    // Pulls own their own runtime (rsync children, Ctrl-C handling); a
    // dedicated thread keeps them off the server's runtime.
    std::thread::spawn(move || {
        let kinds = [(images, MediaKind::Image), (audio, MediaKind::Audio)]
            .into_iter()
            .filter_map(|(on, kind)| on.then_some(kind))
            .collect();
        let result: Result<SyncReceipt> =
            Service::new(dash.config.clone(), None).and_then(|service| {
                service.sync(SyncInput {
                    selection: dash.options.selection.clone(),
                    kinds,
                    image_cache_dir: dash.options.cache_dir.clone(),
                    audio_cache_dir: dash.options.audio_cache_dir.clone(),
                    offline: false,
                    checksum: false,
                    confirmed: true,
                    phones_cached: !phones,
                })
            });
        {
            let mut snapshot = lock(&dash);
            let finished = Some(now_ms());
            let failure = result.as_ref().err().map(|e| e.to_string());
            let receipt = result.ok().unwrap_or_default();
            if images {
                let status = &mut snapshot.images;
                status.running = false;
                status.finished_ms = finished;
                match &receipt.images {
                    Some(r) => {
                        status.available = true;
                        status.images = r.images;
                        status.hosts = r.hosts.clone();
                        status.error = None;
                    }
                    None => {
                        status.error = failure
                            .clone()
                            .or_else(|| receipt.errors.get("image").cloned())
                    }
                }
            }
            if audio {
                let status = &mut snapshot.audio;
                status.running = false;
                status.finished_ms = finished;
                match &receipt.audio {
                    Some(r) => {
                        status.available = true;
                        status.clips = r.clips;
                        status.duration_ms = r.duration_ms;
                        status.hosts = r.hosts.clone();
                        status.error = None;
                    }
                    None => status.error = failure.or_else(|| receipt.errors.get("audio").cloned()),
                }
            }
        }
        if images {
            dash.images_busy.store(false, Ordering::Release);
        }
        if audio {
            dash.audio_busy.store(false, Ordering::Release);
        }
        // Media freshness is part of node health.
        runtime.spawn(async move {
            refresh_doctor(&dash);
            let phones = &dash.phones;
            let images = images && phones.images.load(Ordering::Acquire);
            let audio = audio && phones.audio.load(Ordering::Acquire);
            refresh_media(&dash, images, audio);
        });
    });
}

/// List every node's canvases and export only changed ones (the same path as
/// `ag canvas pull`), on its own cadence and busy flag.
fn refresh_canvases(dash: &Shared) {
    if !dash.options.canvases {
        return;
    }
    if dash.canvases_busy.swap(true, Ordering::AcqRel) {
        dash.canvases_pending.store(true, Ordering::Release);
        return;
    }
    lock(dash).canvases.running = true;
    let dash = dash.clone();
    // The pull owns its runtime and cursive children: keep it off the server's.
    std::thread::spawn(move || {
        let result = Service::new(dash.config.clone(), None).and_then(|service| {
            service.canvas_pull(crate::canvas::CanvasInput {
                selection: dash.options.selection.clone(),
                cache_dir: dash.options.canvas_cache_dir.clone(),
                offline: false,
                force: false,
                confirmed: true,
            })
        });
        {
            let mut snapshot = lock(&dash);
            let status = &mut snapshot.canvases;
            status.running = false;
            status.finished_ms = Some(now_ms());
            match result {
                Ok(receipt) => {
                    status.available = true;
                    status.canvases = receipt.canvases;
                    status.rendered = receipt.rendered;
                    status.hosts = receipt.hosts;
                    status.gateway = Some(receipt.gateway);
                    status.error = None;
                }
                Err(error) => status.error = Some(error.to_string()),
            }
        }
        dash.canvases_busy.store(false, Ordering::Release);
        if dash.canvases_pending.swap(false, Ordering::AcqRel) {
            refresh_canvases(&dash);
        }
    });
}

fn set_live(dash: &Shared, state: &str, error: Option<String>) {
    let mut snapshot = lock(dash);
    snapshot.canvases.live.state = state.into();
    if error.is_some() || state == "following" {
        snapshot.canvases.live.error = error;
    }
}

/// Follow the gateway's change stream for as long as the dash runs. Each burst
/// of changes (until 3 s pass quietly, at most 15 s) becomes one pull, which
/// re-exports only what changed; the interval pull stays as a backstop.
async fn follow_canvases(dash: Shared) {
    let gateway = dash
        .config
        .canvases
        .gateway
        .trim_end_matches('/')
        .to_owned();
    let url = format!("{gateway}/v1/fleet/stream");
    lock(&dash).canvases.live.url = Some(url.clone());
    let wake = Arc::new(tokio::sync::Notify::new());
    let coalesce = {
        let (dash, wake) = (dash.clone(), wake.clone());
        tokio::spawn(async move {
            loop {
                wake.notified().await;
                let start = tokio::time::Instant::now();
                while start.elapsed() < Duration::from_secs(15) {
                    if tokio::time::timeout(Duration::from_secs(3), wake.notified())
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                refresh_canvases(&dash);
            }
        })
    };
    let mut backoff = Duration::from_secs(2);
    loop {
        set_live(&dash, "connecting", None);
        match crate::http::Events::connect(&url, Duration::from_secs(10)).await {
            Ok(mut events) => {
                set_live(&dash, "following", None);
                backoff = Duration::from_secs(2);
                // The gateway sends a comment every 15 s.
                let ended = loop {
                    match events.next(Duration::from_secs(45)).await {
                        Ok(Some((kind, _))) if kind == "change" => {
                            {
                                let mut snapshot = lock(&dash);
                                snapshot.canvases.live.changes += 1;
                                snapshot.canvases.live.last_change_ms = Some(now_ms());
                            }
                            wake.notify_one();
                        }
                        Ok(Some(_)) => {}
                        Ok(None) => break "the gateway closed the stream".to_owned(),
                        Err(error) => break error.to_string(),
                    }
                };
                set_live(&dash, "reconnecting", Some(ended));
            }
            Err(error) => set_live(&dash, "reconnecting", Some(error.to_string())),
        }
        tokio::select! {
            _ = tokio::time::sleep(backoff) => {}
            _ = dash.shutdown.cancelled() => break,
        }
        backoff = (backoff * 2).min(Duration::from_secs(30));
    }
    coalesce.abort();
}

/// `work` to its end, also when whoever waits for it gives up.
async fn whole<T: Send + 'static>(work: impl Future<Output = T> + Send + 'static) -> T {
    match tokio::spawn(work).await {
        Ok(done) => done,
        Err(error) => std::panic::resume_unwind(error.into_panic()),
    }
}

/// Read the switchboard now; publish it to watchers when what it says changed.
/// `phones`: a person asked, so they are read too.
async fn read_switchboard(dash: &Shared, phones: bool) -> Arc<Switchboard> {
    let dash = dash.clone();
    whole(async move { switchboard_now(&dash, phones).await }).await
}
async fn switchboard_now(dash: &Dash, phones: bool) -> Arc<Switchboard> {
    let state = dash.board.as_ref().expect("the switchboard is on");
    let _reading = state.live.reading.lock().await;
    let phones = state.live.phones() || phones;
    let board = state.board.read(true, phones).await;
    lock(dash).switchboard = SwitchboardStatus {
        enabled: true,
        agents: board.agents.iter().filter(|a| !a.gone).count(),
        routed: board.routed,
        calls: board.calls,
        observed_ms: Some(board.observed_ms),
    };
    state.live.publish(&*board);
    board
}

/// Keep the switchboard current while a browser watches it; idle otherwise.
async fn follow_switchboard(dash: Shared) {
    let Some(state) = &dash.board else { return };
    loop {
        let watched = state.live.watched();
        if watched {
            read_switchboard(&dash, false).await;
        }
        tokio::select! {
            _ = dash.shutdown.cancelled() => return,
            _ = state.live.wake.notified() => {}
            _ = tokio::time::sleep(SWITCHBOARD_EVERY), if watched => {}
        }
    }
}

/// Read the sessions' settings now; publish them when what they say changed.
async fn read_sessions(dash: &Shared, phones: bool) -> Arc<Sessions> {
    let dash = dash.clone();
    whole(async move { sessions_now(&dash, phones).await }).await
}
async fn sessions_now(dash: &Dash, phones: bool) -> Arc<Sessions> {
    let state = dash.fleet.as_ref().expect("the sessions view is on");
    let _reading = state.live.reading.lock().await;
    let phones = state.live.phones() || phones;
    let focus = state.focus.lock().unwrap_or_else(|e| e.into_inner()).take();
    let read = state.fleet.watched_focus(focus.as_deref(), phones).await;
    lock(dash).sessions = SessionsStatus {
        enabled: true,
        sessions: read.sessions.len(),
        working: read.working,
        observed_ms: Some(read.observed_ms),
    };
    state.live.publish(&*read);
    read
}

/// Keep the sessions' settings current while a browser watches them.
async fn follow_sessions(dash: Shared) {
    let Some(state) = &dash.fleet else { return };
    loop {
        let watched = state.live.watched();
        if watched {
            read_sessions(&dash, false).await;
        }
        tokio::select! {
            _ = dash.shutdown.cancelled() => return,
            _ = state.live.wake.notified() => {}
            _ = tokio::time::sleep(SESSIONS_EVERY), if watched => {}
        }
    }
}

/// Read the fleet's A2A mailboxes now; publish them when what they say changed.
/// With `asked`, a person did: what no session's row says is looked for too.
async fn read_mail(dash: &Shared, phones: bool, asked: bool) -> Arc<MailBoard> {
    let dash = dash.clone();
    whole(async move { mail_now(&dash, phones, asked).await }).await
}
async fn mail_now(dash: &Dash, phones: bool, asked: bool) -> Arc<MailBoard> {
    let state = dash.mail.as_ref().expect("the mail view is on");
    let _reading = state.live.reading.lock().await;
    let phones = state.live.phones() || phones;
    let pace = crate::chord::Pace::standing(asked);
    let read = state.fleet.read(Some(pace), phones).await;
    lock(dash).mail = MailStatus {
        enabled: true,
        mailboxes: read.mailboxes.len(),
        pending: read.pending,
        idle_pending: read.idle_pending,
        waiting_mailboxes: read.waiting_mailboxes,
        idle_mailboxes: read.idle_mailboxes,
        observed_ms: Some(read.observed_ms),
    };
    state.live.publish(&*read);
    read
}

/// Refresh mailboxes in the background (used on startup and the slow sweep so
/// the Mail tab badge stays current without polling while nobody watches).
fn refresh_mail(dash: &Shared, asked: bool) {
    if dash.mail.is_none() {
        return;
    }
    let dash = dash.clone();
    tokio::spawn(async move {
        read_mail(&dash, false, asked).await;
    });
}

/// Keep the fleet's mailboxes current while a browser watches the Mail tab.
async fn follow_mail(dash: Shared) {
    let Some(state) = &dash.mail else { return };
    loop {
        let watched = state.live.watched();
        if watched {
            read_mail(&dash, false, false).await;
        }
        tokio::select! {
            _ = dash.shutdown.cancelled() => return,
            _ = state.live.wake.notified() => {}
            _ = tokio::time::sleep(MAIL_EVERY), if watched => {}
        }
    }
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn board_json(json: Arc<str>) -> Response {
    no_store(
        (
            [(header::CONTENT_TYPE, "application/json")],
            json.to_string(),
        )
            .into_response(),
    )
}

fn no_switchboard() -> Response {
    (StatusCode::NOT_FOUND, "the switchboard is off").into_response()
}

async fn switchboard_script(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        include_str!("../dash-switchboard.js"),
    )
        .into_response()
}

/// The board as last read; read now when there is none (or `?fresh=1`).
async fn switchboard_get(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    let Some(state) = &dash.board else {
        return no_switchboard();
    };
    if query.contains_key("fresh") {
        return no_store(Json(&*read_switchboard(&dash, true).await).into_response());
    }
    last_read(&dash, &state.live).await
}

/// A view as last read, or as it is first read ([`Live::last`]).
async fn last_read(dash: &Dash, live: &Live) -> Response {
    let json = tokio::select! {
        json = live.last() => json,
        _ = dash.shutdown.cancelled() => None,
    };
    match json {
        Some(json) => board_json(json),
        None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

/// Which watched view of the dash a stream follows.
type Pick = fn(&Dash) -> Option<&Live>;
fn board_live(dash: &Dash) -> Option<&Live> {
    dash.board.as_ref().map(|state| &state.live)
}
fn fleet_live(dash: &Dash) -> Option<&Live> {
    dash.fleet.as_ref().map(|state| &state.live)
}

fn mail_live(dash: &Dash) -> Option<&Live> {
    dash.mail.as_ref().map(|state| &state.live)
}

fn answers_live(dash: &Dash) -> Option<&Live> {
    dash.answers.as_ref().map(|state| &state.live)
}

struct Watching(Shared, Pick);
impl Drop for Watching {
    fn drop(&mut self) {
        if let Some(live) = (self.1)(&self.0) {
            live.watchers.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

/// A watched view as `event` frames, again whenever what it says changes.
/// While the stream is open the view is read every few seconds.
/// With `brief`, only what the keyboard's keys need, and only when that changes.
fn live_events(
    dash: Shared,
    headers: &HeaderMap,
    pick: Pick,
    event: &'static str,
    brief: bool,
) -> Response {
    if let Err(response) = dash.authorized(headers) {
        return *response;
    }
    if headers.get(header::ORIGIN).is_some_and(|origin| {
        origin
            .to_str()
            .ok()
            .and_then(|o| o.split_once("://").map(|(_, h)| h))
            .zip(headers.get(header::HOST).and_then(|h| h.to_str().ok()))
            .is_none_or(|(o, h)| !o.eq_ignore_ascii_case(h))
    }) {
        return (StatusCode::FORBIDDEN, "cross-origin request refused").into_response();
    }
    let Some(live) = pick(&dash) else {
        return (StatusCode::NOT_FOUND, "this view is off").into_response();
    };
    if live.watchers.fetch_add(1, Ordering::AcqRel) >= MAX_SWITCHBOARD_WATCHERS {
        live.watchers.fetch_sub(1, Ordering::AcqRel);
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "5")],
            "too many viewers",
        )
            .into_response();
    }
    let watching = Watching(dash.clone(), pick);
    // A person opened it; a keyboard follows it all day.
    if !brief {
        live.ask_phones();
    }
    live.wake.notify_one();
    let rev = live.rev.subscribe();
    let stream = futures_util::stream::unfold(
        (dash.clone(), rev, watching, None::<u64>, String::new()),
        move |(dash, mut rev, watching, mut sent, mut said)| async move {
            loop {
                if dash.shutdown.is_cancelled() {
                    return None;
                }
                let live = pick(&dash)?;
                let now = *rev.borrow_and_update();
                if let Some(mut json) = live.latest().filter(|_| sent != Some(now)) {
                    let short = brief.then(|| crate::keys::brief(event, &json)).flatten();
                    if let Some(short) = short {
                        if short == said {
                            sent = Some(now);
                            continue;
                        }
                        json = short.as_str().into();
                        said = short;
                    }
                    let frame = Event::default()
                        .event(event)
                        .id(now.to_string())
                        .retry(Duration::from_secs(2))
                        .data(json.as_ref());
                    return Some((
                        Ok::<_, std::convert::Infallible>(frame),
                        (dash.clone(), rev, watching, Some(now), said),
                    ));
                }
                tokio::select! {
                    _ = dash.shutdown.cancelled() => return None,
                    result = rev.changed() => if result.is_err() { return None; },
                }
            }
        },
    );
    let mut response = no_store(
        Sse::new(stream)
            .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
            .into_response(),
    );
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

/// `?for=keys`: the short form that `ag keys` follows.
fn for_keys(query: &HashMap<String, String>) -> bool {
    query.get("for").is_some_and(|who| who == "keys")
}

/// The board, again whenever what it says changes.
async fn switchboard_events(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    live_events(dash, &headers, board_live, "board", for_keys(&query))
}

/// What a switchboard action did, with the board read after it.
fn switchboard_done(receipt: Option<&switchboard::SendReceipt>, board: &Switchboard) -> Response {
    no_store(
        Json(serde_json::json!({
            "receipts": receipt.map(|r| &r.receipts),
            "sent": receipt.map(|r| r.sent),
            "failed": receipt.map(|r| r.failed),
            "board": board,
        }))
        .into_response(),
    )
}

fn switchboard_refused(error: &Error) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({"error": error.to_string()})),
    )
        .into_response()
}

async fn switchboard_send(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    Json(mut input): Json<switchboard::SendInput>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.board else {
        return no_switchboard();
    };
    // The gesture is the operator's explicit confirmation.
    input.confirmed = true;
    let receipt = match state.board.send(&input).await {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    // Commands are logged for the service journal: who was told what.
    for r in &receipt.receipts {
        eprintln!(
            "ag dash: switchboard {} {}: {}",
            r.agent,
            r.text,
            if r.ok {
                "ok"
            } else {
                r.error.as_deref().unwrap_or("refused")
            }
        );
    }
    if query.get("read").is_some_and(|read| read == "0") {
        // Answered as soon as it is done: whoever watches the board sees it.
        state.live.wake.notify_one();
        return no_store(Json(&receipt).into_response());
    }
    let phones = dash.on_phone(receipt.receipts.iter().map(|r| &r.agent));
    let board = read_switchboard(&dash, phones).await;
    switchboard_done(Some(&receipt), &board)
}

/// Bring the agents that keep their own back to a default.
async fn switchboard_follow(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<crate::defaults::FollowInput>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.board else {
        return no_switchboard();
    };
    let receipt = match state.board.follow(&input).await {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    eprintln!(
        "ag dash: switchboard follow {}: {} sent, {} refused",
        input.settings.join(", "),
        receipt.sent,
        receipt.failed
    );
    let phones = dash.on_phone(receipt.receipts.iter().map(|r| &r.agent));
    let board = read_switchboard(&dash, phones).await;
    switchboard_done(Some(&receipt), &board)
}

/// Change a default in Pi's settings, for every agent that keeps none of its own.
async fn switchboard_default(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(input): Json<crate::defaults::DefaultInput>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.board else {
        return no_switchboard();
    };
    let receipt = match state.board.change_default(&input).await {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    for c in &receipt.changed {
        eprintln!(
            "ag dash: switchboard default {}: {}",
            c.setting,
            match (&receipt.shared, &receipt.error) {
                (Some(to), _) => format!("pushed to {to}"),
                (None, Some(error)) => format!("not pushed: {error}"),
                (None, None) => "on this machine".into(),
            }
        );
    }
    let board = read_switchboard(&dash, false).await;
    no_store(Json(serde_json::json!({"default": receipt, "board": board})).into_response())
}

/// How the selected agents speak: voice, style, prefix and the like.
async fn switchboard_set(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(mut input): Json<switchboard::SetInput>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.board else {
        return no_switchboard();
    };
    // The gesture is the operator's explicit confirmation.
    input.confirmed = true;
    let receipt = match state.board.set(&input).await {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    // Logged by command, without what a prefix or suffix says.
    for r in &receipt.receipts {
        eprintln!(
            "ag dash: switchboard {} {} (settings): {}",
            r.agent,
            r.text.split(' ').next().unwrap_or_default(),
            if r.ok {
                "ok"
            } else {
                r.error.as_deref().unwrap_or("refused")
            }
        );
    }
    let phones = dash.on_phone(receipt.receipts.iter().map(|r| &r.agent));
    let board = read_switchboard(&dash, phones).await;
    switchboard_done(Some(&receipt), &board)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProbeRequest {
    #[serde(default)]
    agents: Vec<String>,
}

async fn switchboard_probe(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(request): Json<ProbeRequest>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.board else {
        return no_switchboard();
    };
    let receipt = match state.board.probe(&request.agents).await {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    eprintln!(
        "ag dash: switchboard probe: {} asked, {} failed",
        receipt.sent + receipt.failed,
        receipt.failed
    );
    let phones = dash.on_phone(receipt.receipts.iter().map(|r| &r.agent));
    let board = read_switchboard(&dash, phones).await;
    switchboard_done(Some(&receipt), &board)
}

/// Pin the roster to the agents live now.
async fn switchboard_repin(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.board else {
        return no_switchboard();
    };
    state.board.repin();
    let board = read_switchboard(&dash, false).await;
    switchboard_done(None, &board)
}

fn no_sessions() -> Response {
    (StatusCode::NOT_FOUND, "the sessions view is off").into_response()
}

async fn sessions_script(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        include_str!("../dash-sessions.js"),
    )
        .into_response()
}

/// The sessions' settings as last read; read now when there are none (or `?fresh=1`).
async fn sessions_get(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    let Some(state) = &dash.fleet else {
        return no_sessions();
    };
    // A single pending row can take priority on the next normal read.
    // No extra fleet scan per tap, no queue of stale selections.
    if let Some(key) = query.get("focus") {
        if let Err(response) = dash.mutation(&headers) {
            return *response;
        }
        if state.fleet.latest().is_some_and(|s| {
            s.sessions
                .iter()
                .any(|r| &r.key == key && (r.settings_pending || r.context_pending))
        }) {
            *state.focus.lock().unwrap_or_else(|e| e.into_inner()) = Some(key.clone());
        }
        return StatusCode::NO_CONTENT.into_response();
    }
    if query.contains_key("fresh") {
        return no_store(Json(&*read_sessions(&dash, true).await).into_response());
    }
    last_read(&dash, &state.live).await
}

/// The sessions' settings, again whenever what they say changes.
async fn sessions_events(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    live_events(dash, &headers, fleet_live, "sessions", for_keys(&query))
}

/// The sessions `?rule=` picks of those on show, and how many it can't tell
/// (`untold`: their model, or what they hold, is not read). `&read=1` asks
/// those first, some of each node at a time.
async fn sessions_match(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    let Some(state) = &dash.fleet else {
        return no_sessions();
    };
    let rule = match crate::rule::Rule::parse(query.get("rule").map_or("", String::as_str)) {
        Ok(rule) => rule,
        Err(error) => return switchboard_refused(&error),
    };
    if query.contains_key("read") {
        // It starts workers: only for the dash's own page.
        if let Err(response) = dash.mutation(&headers) {
            return *response;
        }
        state
            .fleet
            .matching(&rule, crate::sessions::RULE_READS)
            .await;
        read_sessions(&dash, true).await;
    }
    let (keys, untold) = state.fleet.picked(&rule);
    no_store(Json(serde_json::json!({ "keys": keys, "untold": untold })).into_response())
}

/// `GET /api/sessions/said?session=HOST/ID`: an agent's last words.
async fn sessions_said(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    // It reads the agent's own node: only for a client that says it is one.
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.fleet else {
        return no_sessions();
    };
    match state
        .fleet
        .said(query.get("session").map_or("", |s| s.trim()))
        .await
    {
        Ok(said) => no_store(Json(serde_json::json!({ "said": said })).into_response()),
        Err(error) => switchboard_refused(&error),
    }
}

/// Change sessions' settings, and answer with the sessions read after it.
async fn sessions_set(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(mut input): Json<crate::sessions::SetInput>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.fleet else {
        return no_sessions();
    };
    // The gesture is the operator's explicit confirmation.
    input.confirmed = true;
    let receipt = match state.fleet.set(&input).await {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    // Changes are logged for the service journal: which session was told what.
    for r in &receipt.receipts {
        eprintln!(
            "ag dash: sessions {} {}: {}",
            r.agent,
            r.text,
            if r.ok {
                "ok"
            } else {
                r.error.as_deref().unwrap_or("refused")
            }
        );
    }
    let phones = dash.on_phone(receipt.receipts.iter().map(|r| &r.agent));
    let read = read_sessions(&dash, phones).await;
    no_store(
        Json(serde_json::json!({
            "receipts": receipt.receipts,
            "sent": receipt.sent,
            "failed": receipt.failed,
            "undo": receipt.undo,
            "sessions": &*read,
        }))
        .into_response(),
    )
}

/// Message, stop, archive or rename sessions, or stop their jobs; answers
/// with the sessions read after it.
async fn sessions_act(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(mut input): Json<crate::sessions::ActInput>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.fleet else {
        return no_sessions();
    };
    // The gesture is the operator's explicit confirmation.
    input.confirmed = true;
    let receipt = match state.fleet.act(&input).await {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    // Logged for the service journal: which session, what was done; never
    // what a message said.
    for r in &receipt.receipts {
        eprintln!(
            "ag dash: sessions {} {}: {}",
            r.agent,
            r.text,
            if r.ok {
                "ok"
            } else {
                r.error.as_deref().unwrap_or("refused")
            }
        );
    }
    let phones = dash.on_phone(receipt.receipts.iter().map(|r| &r.agent));
    let read = read_sessions(&dash, phones).await;
    no_store(
        Json(serde_json::json!({
            "receipts": receipt.receipts,
            "sent": receipt.sent,
            "failed": receipt.failed,
            "undo": receipt.undo,
            "sessions": &*read,
        }))
        .into_response(),
    )
}

fn no_mail() -> Response {
    (StatusCode::NOT_FOUND, "the mail view is off").into_response()
}

async fn mail_script(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        include_str!("../dash-mail.js"),
    )
        .into_response()
}

/// The fleet's A2A mailboxes as last read; read now when there are none (or `?fresh=1`).
async fn mail_get(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    let Some(state) = &dash.mail else {
        return no_mail();
    };
    if query.contains_key("fresh") {
        return no_store(Json(&*read_mail(&dash, true, true).await).into_response());
    }
    last_read(&dash, &state.live).await
}

/// The fleet's A2A mailboxes, again whenever what they say changes.
async fn mail_events(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    live_events(dash, &headers, mail_live, "mail", false)
}

/// One full untruncated mail message (`?session=HOST/SESSION&id=TASK_ID`).
async fn mail_message_get(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    let Some(state) = &dash.mail else {
        return no_mail();
    };
    let Some(session) = query
        .get("session")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "session query parameter is required"})),
        )
            .into_response();
    };
    let Some(id) = query.get("id").map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "id query parameter is required"})),
        )
            .into_response();
    };
    match state.fleet.show(session, id).await {
        Ok(detail) => no_store(Json(detail).into_response()),
        Err(error) => switchboard_refused(&error),
    }
}

/// Wake mailboxes (deliver held mail now) or cancel held mail; answers with
/// the mailboxes read after it.
async fn mail_act(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(mut input): Json<crate::mail::ActInput>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let Some(state) = &dash.mail else {
        return no_mail();
    };
    // The gesture is the operator's explicit confirmation.
    input.confirmed = true;
    let receipt = match state.fleet.act(&input).await {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    // Logged for the service journal: which mailbox, what was done; never
    // message or note text.
    for r in &receipt.receipts {
        eprintln!(
            "ag dash: mail {} {}: {}",
            r.agent,
            r.text,
            if r.ok {
                "ok"
            } else {
                r.error.as_deref().unwrap_or("refused")
            }
        );
    }
    let read = read_mail(&dash, true, false).await;
    no_store(
        Json(serde_json::json!({
            "receipts": receipt.receipts,
            "sent": receipt.sent,
            "failed": receipt.failed,
            "mail": &*read,
        }))
        .into_response(),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoopRequest {
    /// `HOST/SESSION`.
    agent: String,
    number: u64,
    /// `stop` or `resume`.
    action: String,
}

/// Stop a loop, schedule or goal, or resume a paused goal; the loops are read again.
async fn loops_send(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(request): Json<LoopRequest>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let input = crate::loops::LoopsSendInput {
        selection: crate::model::Selection::default(),
        agent: request.agent,
        number: request.number,
        action: request.action,
        // The gesture is the operator's explicit confirmation.
        confirmed: true,
    };
    let endpoint = crate::switchboard::agent_key(&input.agent).and_then(|(host, _)| {
        dash.targets
            .iter()
            .find(|(h, _)| h.name == host)
            .and_then(|(_, endpoints)| endpoints.daemon.clone())
            .ok_or_else(|| Error::Config(format!("no pi-daemon is configured for {host}")))
    });
    let receipt = match endpoint {
        Ok(endpoint) => crate::loops::send(&endpoint, &input).await,
        Err(error) => Err(error),
    };
    let receipt = match receipt {
        Ok(receipt) => receipt,
        Err(error) => return switchboard_refused(&error),
    };
    eprintln!(
        "ag dash: loops {} {}: {}",
        receipt.agent,
        receipt.text,
        if receipt.ok {
            "ok"
        } else {
            receipt.error.as_deref().unwrap_or("refused")
        }
    );
    if dash.on_phone(std::iter::once(&receipt.agent)) {
        dash.phones.loops.store(true, Ordering::Release);
    }
    told_loops(&dash).insert(receipt.agent.clone());
    refresh_loops(&dash, true);
    let failed = usize::from(!receipt.ok);
    no_store(
        Json(serde_json::json!({
            "receipts": [receipt],
            "sent": 1 - failed,
            "failed": failed,
        }))
        .into_response(),
    )
}

async fn index(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Some(token) = query.get("token") {
        if !dash.host_ok(&headers) {
            return (StatusCode::MISDIRECTED_REQUEST, "unexpected Host").into_response();
        }
        let mut response = Redirect::to("/").into_response();
        // Open access ignores old bookmarked ?token= links: just drop it.
        if let Some(expected) = &dash.token {
            if !eq(token, expected) {
                return (StatusCode::UNAUTHORIZED, "invalid token").into_response();
            }
            if let Ok(value) = HeaderValue::from_str(&format!(
                "{}={}; Path=/; HttpOnly; SameSite=Strict{}",
                dash.cookie,
                expected,
                if dash.secure_cookie { "; Secure" } else { "" }
            )) {
                response.headers_mut().insert(header::SET_COOKIE, value);
            }
        }
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response.headers_mut().insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        );
        return response;
    }
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    dash.looked.open(now_ms());
    let mut response = (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        PAGE.as_str(),
    )
        .into_response();
    let csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; connect-src 'self'; frame-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(csp),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// The state as a client sees it: a watched dash keeps its questions fresh.
fn current(dash: &Shared) -> Snapshot {
    dash.looked.look(now_ms());
    let stale = lock(dash)
        .choices_ms
        .is_none_or(|ms| now_ms().saturating_sub(ms) > CHOICES_STALE_MS);
    if stale {
        refresh_choices(dash);
    }
    let mut snapshot = lock(dash).clone();
    snapshot.tts = Some(dash.tts.summary());
    snapshot.images.available = snapshot.images.available
        || dash
            .media_root(MediaKind::Image)
            .is_some_and(|r| r.join("index.html").is_file());
    snapshot.audio.available = snapshot.audio.available
        || dash
            .media_root(MediaKind::Audio)
            .is_some_and(|r| r.join("index.html").is_file());
    snapshot.canvases.available = snapshot.canvases.available
        || dash
            .canvas_root()
            .is_some_and(|r| r.join("index.html").is_file());
    snapshot
}

/// A request from another site's page (an `Origin` that is not this dash).
/// A client that sends no `Origin` (a native app, curl) is not one.
fn cross_origin(headers: &HeaderMap) -> bool {
    headers.get(header::ORIGIN).is_some_and(|origin| {
        origin
            .to_str()
            .ok()
            .and_then(|o| o.split_once("://").map(|(_, h)| h))
            .zip(headers.get(header::HOST).and_then(|h| h.to_str().ok()))
            .is_none_or(|(o, h)| !o.eq_ignore_ascii_case(h))
    })
}

/// `GET /api/state`: everything the dash shows. `?part=a,b` keeps only those
/// top-level fields (and `version`). The answer carries an `ETag`; a request
/// with a matching `If-None-Match` is answered 304 with no body, so a poll
/// that finds nothing new costs a few bytes.
async fn state(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    let mut value = serde_json::to_value(current(&dash)).expect("state serializes");
    if let (Some(parts), Some(object)) = (query.get("part"), value.as_object_mut()) {
        let keep: HashSet<&str> = parts.split(',').map(str::trim).collect();
        object.retain(|key, _| key == "version" || keep.contains(key.as_str()));
    }
    let body = serde_json::to_vec(&value).expect("state serializes");
    let tag = {
        use sha2::{Digest, Sha256};
        let digest = format!("{:x}", Sha256::digest(&body));
        format!("\"{}\"", &digest[..16])
    };
    let unchanged = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|h| h.split(',').any(|t| t.trim() == tag || t.trim() == "*"));
    let mut response = if unchanged {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        ([(header::CONTENT_TYPE, "application/json")], body).into_response()
    };
    let h = response.headers_mut();
    if let Ok(tag) = HeaderValue::from_str(&tag) {
        h.insert(header::ETAG, tag);
    }
    // Stored nowhere, and checked with the dash every time.
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    response
}

/// What `/api/events` says about the state: enough to show counts and to know
/// when to fetch a part of `/api/state`.
fn summary_of(snapshot: &Snapshot) -> serde_json::Value {
    serde_json::json!({
        "version": snapshot.version,
        "actionable": snapshot.choices.as_ref().map_or(0, |c| c.actionable),
        "choices_ms": snapshot.choices_ms,
        "doctor": snapshot.doctor.as_ref().map(|d| serde_json::json!({"status": d.status, "counts": d.counts})),
        "loops": snapshot.loops.as_ref().map(|l| serde_json::json!({"loops": l.loops, "goals": l.goals})),
        "images": {"finished_ms": snapshot.images.finished_ms, "images": snapshot.images.images},
        "audio": {"finished_ms": snapshot.audio.finished_ms, "clips": snapshot.audio.clips},
        "canvases": {"finished_ms": snapshot.canvases.finished_ms, "canvases": snapshot.canvases.canvases},
        "switchboard": {"agents": snapshot.switchboard.agents, "routed": snapshot.switchboard.routed, "calls": snapshot.switchboard.calls},
        "sessions": {"sessions": snapshot.sessions.sessions, "working": snapshot.sessions.working},
        "mail": {"mailboxes": snapshot.mail.mailboxes, "pending": snapshot.mail.pending, "idle_pending": snapshot.mail.idle_pending, "waiting_mailboxes": snapshot.mail.waiting_mailboxes, "idle_mailboxes": snapshot.mail.idle_mailboxes},
    })
}

/// The open questions, flat: each with its node and the agent asking.
fn open_choices(snapshot: &Snapshot) -> serde_json::Value {
    let open: Vec<serde_json::Value> = snapshot
        .choices
        .iter()
        .flat_map(|fleet| &fleet.nodes)
        .flat_map(|node| node.agents.iter().map(move |agent| (node, agent)))
        .flat_map(|(node, agent)| {
            agent.choices.iter().filter(|c| c.actionable).map(move |choice| {
                serde_json::json!({
                    "node": node.node, "host": node.host, "source": node.source,
                    "agent": {"session": agent.session, "title": agent.title, "provider": agent.provider,
                        "kind": agent.kind, "project": agent.project, "cwd": agent.cwd},
                    "choice": choice,
                })
            })
        })
        .collect();
    serde_json::json!({ "choices": open })
}

/// `GET /api/events` (server-sent events): `summary` at connect and whenever
/// it changes, and `choices` (the open questions) at connect and whenever
/// they change. A connected client keeps the questions as fresh as an open
/// dash page does, and need not poll.
async fn events(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    if cross_origin(&headers) {
        return (StatusCode::FORBIDDEN, "cross-origin request refused").into_response();
    }
    let Ok(permit) = dash.watchers.clone().try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "5")],
            "too many event streams",
        )
            .into_response();
    };
    let stream = futures_util::stream::unfold(
        (
            dash,
            [String::new(), String::new()],
            VecDeque::new(),
            permit,
        ),
        |(dash, mut sent, mut queue, permit)| async move {
            loop {
                if let Some(event) = queue.pop_front() {
                    return Some((
                        Ok::<_, std::convert::Infallible>(event),
                        (dash, sent, queue, permit),
                    ));
                }
                if dash.shutdown.is_cancelled() {
                    return None;
                }
                let snapshot = current(&dash);
                let now = [
                    ("summary", summary_of(&snapshot).to_string()),
                    ("choices", open_choices(&snapshot).to_string()),
                ];
                for (slot, (name, json)) in sent.iter_mut().zip(now) {
                    if *slot != json {
                        queue.push_back(
                            Event::default()
                                .event(name)
                                .retry(Duration::from_secs(2))
                                .data(&json),
                        );
                        *slot = json;
                    }
                }
                if queue.is_empty() {
                    tokio::select! {
                        _ = dash.shutdown.cancelled() => return None,
                        _ = tokio::time::sleep(EVENTS_EVERY) => {}
                    }
                }
            }
        },
    );
    let mut response = Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response();
    let h = response.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

async fn tts_script(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        include_str!("../dash-tts.js"),
    )
        .into_response()
}

async fn answers_script(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        include_str!("../dash-answers.js"),
    )
        .into_response()
}

/// The dash's answers, or why the request is refused. `act`: it changes
/// something, or reads what was said, so only the dash's own page may.
fn answers_of<'a>(
    dash: &'a Dash,
    headers: &HeaderMap,
    act: bool,
) -> std::result::Result<&'a Answers, Box<Response>> {
    match act {
        true => dash.mutation(headers)?,
        false => dash.authorized(headers)?,
    }
    match &dash.answers {
        Some(state) => Ok(&state.answers),
        None => Err(Box::new(
            (StatusCode::NOT_FOUND, "this view is off").into_response(),
        )),
    }
}
fn answers_done(done: Result<serde_json::Value>) -> Response {
    no_store(match done {
        Ok(value) => Json(value).into_response(),
        Err(error) => {
            let status = match error {
                Error::Invalid(_) => StatusCode::BAD_REQUEST,
                _ => StatusCode::BAD_GATEWAY,
            };
            let said = serde_json::json!({"error": error.to_string()});
            (status, Json(said)).into_response()
        }
    })
}
async fn answers_get(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    match answers_of(&dash, &headers, false) {
        Ok(answers) => no_store(Json(answers.view()).into_response()),
        Err(response) => *response,
    }
}
async fn answers_events(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    live_events(dash, &headers, answers_live, "answers", false)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AnswersSet {
    mode: Option<crate::answers::Mode>,
    /// A pick's id, with what Harry says of it.
    pick: Option<String>,
    verdict: Option<String>,
    /// Do not send the pick's message, which is still waiting.
    #[serde(default)]
    stop: bool,
    /// Switch answering by colour on or off.
    keys: Option<bool>,
}
async fn answers_set(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(set): Json<AnswersSet>,
) -> Response {
    let answers = match answers_of(&dash, &headers, true) {
        Ok(answers) => answers,
        Err(response) => return *response,
    };
    let done = match (set.mode, &set.pick) {
        (None, None) if set.keys.is_some() => answers.set_keys(set.keys == Some(true)),
        (Some(mode), None) => answers.set_mode(mode),
        (None, Some(id)) if set.stop => answers.stop_sending(id),
        (None, Some(id)) => answers.judge(id, set.verdict.as_deref()),
        _ => Err(Error::Invalid("set a mode or judge a pick".into())),
    };
    answers_done(done.map(|()| serde_json::json!({"ok": true})))
}
/// An agent's voice, about to read a question: which colours may it name?
async fn answers_ask(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(ask): Json<crate::answers::Ask>,
) -> Response {
    if let Err(response) = answers_of(&dash, &headers, true) {
        return *response;
    }
    let answers = dash.answers.as_ref().expect("checked").answers.clone();
    let asked = answers.ask_keys(ask).await;
    answers_done(asked.map(|given| match given {
        Some(given) => serde_json::json!(given),
        None => serde_json::json!({"colours": null}),
    }))
}
/// It begins to speak, or won't be heard.
async fn answers_telling(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(telling): Json<crate::answers::Telling>,
) -> Response {
    let answers = match answers_of(&dash, &headers, true) {
        Ok(answers) => answers,
        Err(response) => return *response,
    };
    let done = answers.tell_keys(telling);
    answers_done(done.map(|()| serde_json::json!({"ok": true})))
}
#[derive(Deserialize)]
struct AnswersWords {
    pick: String,
}
/// What was said, read from Lifetail now and kept nowhere.
async fn answers_words(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(asked): Json<AnswersWords>,
) -> Response {
    let answers = match answers_of(&dash, &headers, true) {
        Ok(answers) => answers,
        Err(response) => return *response,
    };
    let words = answers.words(&asked.pick).await;
    answers_done(words.map(|text| serde_json::json!({"text": text})))
}
/// Tell watching browsers when the answers' view changes.
async fn follow_answers(dash: Shared) {
    let Some(state) = &dash.answers else { return };
    let mut changed = state.answers.changed.subscribe();
    loop {
        changed.borrow_and_update();
        state.live.publish(&state.answers.view());
        if changed.changed().await.is_err() {
            return;
        }
    }
}

async fn tts_snapshot(State(dash): State<Shared>, headers: HeaderMap) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(dash.tts.snapshot()),
    )
        .into_response()
}

/// Cookie-authenticated EventSource. Only event cursors (never bearer tokens)
/// appear in reconnect URLs. Slow readers pull from the bounded shared journal.
async fn tts_events(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    if cross_origin(&headers) {
        return (StatusCode::FORBIDDEN, "cross-origin request refused").into_response();
    }
    let Ok(permit) = dash.tts.clients.clone().try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "5")],
            "too many speech viewers",
        )
            .into_response();
    };
    let after = headers
        .get("last-event-id")
        .and_then(|h| h.to_str().ok())
        .map(str::to_owned)
        .or_else(|| query.get("after").cloned())
        .filter(|id| id.len() <= 96);
    let changed = dash.tts.changed.subscribe();
    let stream = futures_util::stream::unfold(
        (dash, changed, after, permit),
        |(dash, mut changed, mut after, permit)| async move {
            loop {
                if dash.shutdown.is_cancelled() {
                    return None;
                }
                changed.borrow_and_update();
                let event = match dash.tts.next(after.as_deref()) {
                    Some(Delivery::Reset(snapshot)) => {
                        after = Some(snapshot.summary.event_id.clone());
                        Some(
                            Event::default()
                                .event("snapshot")
                                .id(&snapshot.summary.event_id)
                                .retry(Duration::from_secs(2))
                                .json_data(snapshot)
                                .expect("speech snapshot serializes"),
                        )
                    }
                    Some(Delivery::Event { id, json }) => {
                        after = Some(id.clone());
                        Some(Event::default().event("feed").id(id).data(json.as_ref()))
                    }
                    None => None,
                };
                if let Some(event) = event {
                    return Some((
                        Ok::<_, std::convert::Infallible>(event),
                        (dash, changed, after, permit),
                    ));
                }
                tokio::select! {
                    _ = dash.shutdown.cancelled() => return None,
                    result = changed.changed() => if result.is_err() { return None; },
                }
            }
        },
    );
    let mut response = Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

#[derive(Deserialize)]
struct RefreshRequest {
    #[serde(default)]
    what: Vec<String>,
}

async fn refresh(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(request): Json<RefreshRequest>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    let all = request.what.is_empty();
    // A person asked: what they asked for is read from the phones too.
    let phones = &dash.phones;
    if all || request.what.iter().any(|w| w == "choices") {
        phones.choices.store(true, Ordering::Release);
        refresh_choices(&dash);
    }
    if all || request.what.iter().any(|w| w == "doctor") {
        phones.doctor.store(true, Ordering::Release);
        refresh_doctor(&dash);
    }
    if all || request.what.iter().any(|w| w == "loops") {
        phones.loops.store(true, Ordering::Release);
        refresh_loops(&dash, true);
    }
    if all || request.what.iter().any(|w| w == "mail") {
        if let Some(state) = &dash.mail {
            state.live.ask_phones();
        }
        refresh_mail(&dash, true);
    }
    if request.what.iter().any(|w| w == "canvases") {
        refresh_canvases(&dash);
    }
    let media = request.what.iter().any(|w| w == "media" || w == "sync");
    let images = media || request.what.iter().any(|w| w == "images");
    let audio = media || request.what.iter().any(|w| w == "audio");
    phones.images.fetch_or(images, Ordering::AcqRel);
    phones.audio.fetch_or(audio, Ordering::AcqRel);
    refresh_media(&dash, images, audio);
    StatusCode::ACCEPTED.into_response()
}

async fn answer(
    State(dash): State<Shared>,
    headers: HeaderMap,
    Json(mut input): Json<AnswerInput>,
) -> Response {
    if let Err(response) = dash.mutation(&headers) {
        return *response;
    }
    // The click is the operator's explicit confirmation.
    input.confirmed = true;
    let key = format!(
        "{}\u{1f}{}\u{1f}{}",
        input.host, input.session, input.request_id
    );
    if !dash
        .inflight
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key.clone())
    {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"error": "an answer for this question is already in flight"})),
        )
            .into_response();
    }
    let host = input.host.clone();
    let (session, request_id) = (input.session.clone(), input.request_id.clone());
    let result = match dash.endpoints.get(&host) {
        Some(endpoint) => paratenic::answer(&dash.config, endpoint, input).await,
        None => Err(Error::Config(format!("no AHP endpoint for {host}"))),
    };
    dash.inflight
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key);
    // Every outcome is kept (recent receipts in /api/state) and logged for
    // the service journal; answers themselves are never logged.
    let (receipt, failed) = match result {
        Ok(receipt) => (receipt, false),
        Err(error) => (
            AnswerReceipt {
                host: host.clone(),
                session,
                request_id,
                state: paratenic::AnswerState::Failed,
                reason: Some(error.to_string()),
                client_id: None,
                client_seq: None,
            },
            true,
        ),
    };
    eprintln!(
        "ag dash: answer {} {} {}: {:?}{}",
        receipt.host,
        receipt.session,
        receipt.request_id,
        receipt.state,
        receipt
            .reason
            .as_deref()
            .map(|r| format!(" · {r}"))
            .unwrap_or_default()
    );
    {
        let mut snapshot = lock(&dash);
        snapshot.receipts.push_front(receipt.clone());
        snapshot.receipts.truncate(20);
    }
    if failed {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": receipt.reason, "receipt": receipt})),
        )
            .into_response();
    }
    refresh_node(&dash, &host).await;
    Json(receipt).into_response()
}

impl Dash {
    fn canvas_root(&self) -> Option<PathBuf> {
        crate::canvas::cache_path(&self.config, self.options.canvas_cache_dir.as_ref())
            .ok()?
            .canonicalize()
            .ok()
    }
    fn media_root(&self, kind: MediaKind) -> Option<PathBuf> {
        let cache_dir = match kind {
            MediaKind::Image => self.options.cache_dir.as_ref(),
            MediaKind::Audio => self.options.audio_cache_dir.as_ref(),
        };
        gallery::media_cache_path(&self.config, kind, cache_dir)
            .ok()?
            .canonicalize()
            .ok()
    }
}

fn mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("avif") => "image/avif",
        Some("bmp") => "image/bmp",
        Some("tif" | "tiff") => "image/tiff",
        Some("heic") => "image/heic",
        Some("wav") => "audio/wav",
        Some("mp3") => "audio/mpeg",
        Some("ogg" | "oga") => "audio/ogg",
        Some("opus") => "audio/ogg; codecs=opus",
        Some("flac") => "audio/flac",
        Some("m4a" | "mp4") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("webm") => "audio/webm",
        Some("mka") => "audio/x-matroska",
        Some("aif" | "aiff") => "audio/aiff",
        Some("mid" | "midi") => "audio/midi",
        _ => "application/octet-stream",
    }
}

/// Single `bytes=` range (players seek with these). None serves the whole
/// file; Some(Err) is unsatisfiable (416).
fn byte_range(headers: &HeaderMap, len: u64) -> Option<std::result::Result<(u64, u64), ()>> {
    let spec = headers
        .get(header::RANGE)?
        .to_str()
        .ok()?
        .trim()
        .strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let range = if first.is_empty() {
        let suffix: u64 = last.parse().ok()?;
        (suffix > 0 && len > 0).then(|| (len.saturating_sub(suffix), len - 1))
    } else {
        let start: u64 = first.parse().ok()?;
        let end = if last.is_empty() {
            len.checked_sub(1)
        } else {
            last.parse::<u64>()
                .ok()
                .map(|e| e.min(len.saturating_sub(1)))
        };
        end.filter(|end| len > 0 && start <= *end && start < len)
            .map(|end| (start, end))
    };
    Some(range.ok_or(()))
}

async fn gallery_file(
    State(dash): State<Shared>,
    headers: HeaderMap,
    UrlPath(path): UrlPath<String>,
) -> Response {
    match path.strip_prefix("thumb/") {
        Some(original) => preview_file(&dash, &headers, original).await,
        None => media_file(&dash, MediaKind::Image, &headers, &path).await,
    }
}

/// An archive file's place under a cache root: `hosts/<key>/archive/…`, no
/// traversal, never a sidecar.
fn archive_path(path: &str) -> Option<PathBuf> {
    let relative = PathBuf::from(path);
    (path.starts_with("hosts/")
        && relative
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
        && relative
            .components()
            .nth(2)
            .is_some_and(|c| c.as_os_str() == "archive")
        && !path.ends_with(".json"))
    .then_some(relative)
}

/// A small preview of an archived image for the wall (`/gallery/thumb/<src>`):
/// made on first request, kept in the cache's `thumbs/`, and good for as long
/// as the file is (archive names are content hashes). An image that already
/// fits a preview, or that ag cannot decode, redirects to the original.
async fn preview_file(dash: &Shared, headers: &HeaderMap, path: &str) -> Response {
    if let Err(response) = dash.authorized(headers) {
        return *response;
    }
    let missing = || (StatusCode::NOT_FOUND, "not found").into_response();
    let (Some(root), Some(relative)) = (dash.media_root(MediaKind::Image), archive_path(path))
    else {
        return missing();
    };
    let Ok(full) = root.join(&relative).canonicalize() else {
        return missing();
    };
    let Some(meta) = tokio::fs::metadata(&full)
        .await
        .ok()
        .filter(|m| m.is_file() && m.len() <= MAX_FILE.max(MediaKind::Image.max_bytes() as u64))
    else {
        return missing();
    };
    if !full.starts_with(&root) {
        return missing();
    }
    let original = || {
        let mut response = StatusCode::TEMPORARY_REDIRECT.into_response();
        if let Ok(value) = HeaderValue::from_str(&format!("/gallery/{}", gallery::url_path(path))) {
            response.headers_mut().insert(header::LOCATION, value);
        }
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=3600"),
        );
        response
    };
    let serve = |bytes: Vec<u8>| {
        let mime = crate::thumbs::mime(&bytes);
        let mut response = bytes.into_response();
        let h = response.headers_mut();
        h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
        h.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; sandbox"),
        );
        h.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        h.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=604800, immutable"),
        );
        response
    };
    let place = crate::thumbs::cached(&root, path, &meta);
    let kept = |bytes: Vec<u8>| {
        if bytes.is_empty() {
            original()
        } else {
            serve(bytes)
        }
    };
    if let Ok(bytes) = tokio::fs::read(&place).await {
        return kept(bytes);
    }
    let Ok(_worker) = dash.previews.acquire().await else {
        return original();
    };
    // Another request may have made it while this one waited its turn.
    if let Ok(bytes) = tokio::fs::read(&place).await {
        return kept(bytes);
    }
    let made = tokio::task::spawn_blocking(move || {
        // An image that needs no preview, or cannot have one, is remembered
        // as an empty file: it is not decoded again.
        let bytes = match crate::thumbs::make(&full) {
            Ok(Some(preview)) => preview.bytes,
            Ok(None) | Err(_) => vec![],
        };
        if let Some(parent) = place.parent() {
            if gallery::private_dir(parent).is_ok() {
                let _ = gallery::atomic(&place, &bytes);
            }
        }
        bytes
    })
    .await;
    match made {
        Ok(bytes) => kept(bytes),
        Err(_) => original(),
    }
}

async fn audio_file(
    State(dash): State<Shared>,
    headers: HeaderMap,
    UrlPath(path): UrlPath<String>,
) -> Response {
    media_file(&dash, MediaKind::Audio, &headers, &path).await
}

/// Serve only a cache's generated index and archive files inside it (no
/// traversal, sidecars or symlink escape). Media bytes stream with Range.
async fn media_file(dash: &Shared, kind: MediaKind, headers: &HeaderMap, path: &str) -> Response {
    if let Err(response) = dash.authorized(headers) {
        return *response;
    }
    let Some(root) = dash.media_root(kind) else {
        return (StatusCode::NOT_FOUND, "no cache yet").into_response();
    };
    let index = path == "index.html";
    let manifest = path == "index.json";
    let relative = if index || manifest {
        PathBuf::from(path)
    } else if let Some(relative) = archive_path(path) {
        relative
    } else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let Ok(full) = root.join(&relative).canonicalize() else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let Some(len) = tokio::fs::metadata(&full)
        .await
        .ok()
        .filter(|m| m.is_file() && m.len() <= MAX_FILE.max(kind.max_bytes() as u64))
        .map(|m| m.len())
    else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    if !full.starts_with(&root) {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    if manifest {
        // The manifest alone, for an open viewer's in-place update and for
        // clients that are not this page.
        let Ok(bytes) = tokio::fs::read(&full).await else {
            return (StatusCode::NOT_FOUND, "not found").into_response();
        };
        let mut response = ([(header::CONTENT_TYPE, "application/json")], bytes).into_response();
        let h = response.headers_mut();
        h.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; sandbox"),
        );
        h.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    }
    if index {
        let Ok(bytes) = tokio::fs::read(&full).await else {
            return (StatusCode::NOT_FOUND, "not found").into_response();
        };
        let csp = match kind {
            MediaKind::Image => {
                "default-src 'none'; img-src 'self' data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'self'"
            }
            MediaKind::Audio => {
                "default-src 'none'; media-src 'self'; img-src 'self' data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'self'"
            }
        };
        let mut response =
            ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], bytes).into_response();
        let h = response.headers_mut();
        h.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(csp),
        );
        h.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    }
    let (status, start, end) = match byte_range(headers, len) {
        Some(Ok((start, end))) => (StatusCode::PARTIAL_CONTENT, start, end),
        Some(Err(())) => {
            let mut response = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            if let Ok(value) = HeaderValue::from_str(&format!("bytes */{len}")) {
                response.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            return response;
        }
        None => (StatusCode::OK, 0, len.saturating_sub(1)),
    };
    let Ok(mut file) = tokio::fs::File::open(&full).await else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let length = if len == 0 { 0 } else { end - start + 1 };
    let stream = futures_util::stream::unfold(Some(file.take(length)), |reader| async move {
        let mut reader = reader?;
        let mut buffer = vec![0u8; 64 * 1024];
        match reader.read(&mut buffer).await {
            Ok(0) => None,
            Ok(n) => {
                buffer.truncate(n);
                Some((Ok(axum::body::Bytes::from(buffer)), Some(reader)))
            }
            Err(error) => Some((Err::<axum::body::Bytes, _>(error), None)),
        }
    });
    // Fused: a wrapping layer may poll once more after the end.
    let stream = futures_util::StreamExt::fuse(stream);
    let mut response = axum::body::Body::from_stream(stream).into_response();
    *response.status_mut() = status;
    let h = response.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime(&full)));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if status == StatusCode::PARTIAL_CONTENT {
        if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")) {
            h.insert(header::CONTENT_RANGE, value);
        }
    }
    // Navigated-to media (including SVG) render sandboxed and inert.
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
        ),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    response
}

/// Serve the generated canvas viewer and the renders it references: only
/// `index.html` and `hosts/<key>/<id>.svg|png` inside the cache (no
/// manifests, traversal or symlink escape). Renders are inert: SVG is served
/// sandboxed, without script, and the viewer shows it through `<img>`.
async fn canvas_file(
    State(dash): State<Shared>,
    headers: HeaderMap,
    UrlPath(path): UrlPath<String>,
) -> Response {
    if let Err(response) = dash.authorized(&headers) {
        return *response;
    }
    let Some(root) = dash.canvas_root() else {
        return (StatusCode::NOT_FOUND, "no canvases yet").into_response();
    };
    let relative = PathBuf::from(&path);
    let parts: Vec<_> = relative.components().collect();
    let index = path == "index.html";
    let manifest = path == "index.json";
    let render = parts.len() == 3
        && parts.iter().all(|c| matches!(c, Component::Normal(_)))
        && parts[0].as_os_str() == "hosts"
        && parts[2]
            .as_os_str()
            .to_str()
            .and_then(|name| name.rsplit_once('.'))
            .is_some_and(|(id, ext)| crate::canvas::valid_id(id) && matches!(ext, "svg" | "png"));
    if !index && !manifest && !render {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let Ok(full) = root.join(&relative).canonicalize() else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    if !full.starts_with(&root) {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let Some(len) = tokio::fs::metadata(&full)
        .await
        .ok()
        .filter(|m| m.is_file() && m.len() <= crate::canvas::MAX_RENDER_BYTES as u64)
        .map(|m| m.len())
    else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let Ok(bytes) = tokio::fs::read(&full).await else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let (kind, csp, cache) = if manifest {
        (
            "application/json",
            "default-src 'none'; sandbox",
            "no-store",
        )
    } else if index {
        (
            "text/html; charset=utf-8",
            "default-src 'none'; img-src 'self' data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'self'",
            "no-store",
        )
    } else {
        (
            mime(&full),
            "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
            // Render URLs carry ?v=<revision>: a new revision is a new URL.
            "private, max-age=3600",
        )
    };
    let mut response = ([(header::CONTENT_TYPE, kind)], bytes).into_response();
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(csp),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
    response
}

pub struct Started {
    /// With a persistent token or open access this is the bare public URL:
    /// never log the secret.
    pub url: String,
    pub address: SocketAddr,
    /// `open` (no token) or `token`.
    pub access: &'static str,
    pub token_file: Option<PathBuf>,
}

/// Loopback and Tailscale addresses (100.64.0.0/10, fd7a:115c:a1e0::/48):
/// reachable only from this machine or the tailnet.
pub fn private_reach(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            v4.is_loopback() || (v4.octets()[0] == 100 && v4.octets()[1] & 0xc0 == 64)
        }
        std::net::IpAddr::V6(v6) => {
            v6.is_loopback() || v6.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0]
        }
    }
}

/// Resolved access for a bind: true when no token is required.
pub fn open_access(access: DashAccess, bind: SocketAddr) -> bool {
    match access {
        DashAccess::Open => true,
        DashAccess::Token => false,
        DashAccess::Auto => private_reach(bind.ip()),
    }
}

/// Bind, start background refreshers, then serve until Ctrl-C or service SIGTERM.
pub async fn run(
    mut config: Config,
    targets: Vec<(Host, NodeEndpoints)>,
    options: DashOptions,
    ready: impl FnOnce(&Started),
) -> Result<()> {
    // Health reads the caches this dashboard syncs.
    if let Some(dir) = &options.cache_dir {
        config.gallery.cache_dir = Some(dir.clone());
    }
    if let Some(dir) = &options.audio_cache_dir {
        config.gallery.audio_cache_dir = Some(dir.clone());
    }
    let public_origin = options
        .public_origin
        .as_deref()
        .map(validate_public_origin)
        .transpose()?;
    let open = open_access(options.access, options.bind);
    let token = if open {
        None
    } else {
        Some(match &options.token_file {
            Some(path) => persistent_token(path)?,
            None => uuid::Uuid::new_v4().simple().to_string(),
        })
    };
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let listener = tokio::net::TcpListener::bind(options.bind)
        .await
        .map_err(|e| {
            Error::Transport(format!(
                "dash cannot listen on {}: {e} (use --bind)",
                options.bind
            ))
        })?;
    let address = listener.local_addr()?;
    let display_host = if address.ip().is_unspecified() {
        "localhost".to_owned()
    } else if address.is_ipv6() {
        format!("[{}]", address.ip())
    } else {
        address.ip().to_string()
    };
    let hosts = (!address.ip().is_unspecified() || public_origin.is_some()).then(|| {
        let port = address.port();
        let mut names = vec![
            format!("{display_host}:{port}"),
            format!("localhost:{port}"),
        ];
        if address.ip().is_loopback() {
            names.extend([format!("127.0.0.1:{port}"), format!("[::1]:{port}")]);
        } else {
            // This machine's names (`helsinki`, `helsinki.<tailnet>.ts.net`), as
            // MagicDNS serves them; a rebinding attacker's domain is never one.
            if let Ok(name) = nix::unistd::gethostname() {
                let name = name.to_string_lossy().to_lowercase();
                if let Some(short) = name.split('.').next().filter(|s| !s.is_empty()) {
                    names.push(format!("{short}:{port}"));
                }
                names.push(format!("{name}:{port}"));
            }
        }
        if let Some(origin) = &public_origin {
            names.push(origin[url::Position::BeforeHost..url::Position::AfterPort].to_owned());
            if let Some(short) = origin
                .host_str()
                .and_then(|h| h.split('.').next())
                .filter(|s| !s.is_empty() && s.parse::<std::net::Ipv4Addr>().is_err())
            {
                let port = origin.port_or_known_default().unwrap_or(port);
                names.push(format!("{short}:{port}"));
            }
        }
        names
    });
    if open && hosts.is_none() {
        eprintln!(
            "ag dash: open access on a wildcard bind ({}): anyone who can reach this port can read and answer agents",
            options.bind
        );
    }
    let secure_cookie = public_origin
        .as_ref()
        .is_some_and(|u| u.scheme() == "https");
    let public_url = public_origin
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_else(|| format!("http://{display_host}:{}", address.port()));
    let nodes: Vec<Host> = targets.iter().map(|(h, _)| h.clone()).collect();
    let choice_targets = paratenic::choice_endpoints(&config, &nodes)?;
    let endpoints = choice_targets
        .iter()
        .filter_map(|(h, e)| Some((h.name.clone(), e.clone()?)))
        .collect();
    let snapshot = Snapshot {
        version: env!("CARGO_PKG_VERSION"),
        answers: options.answers.is_some(),
        refresh_seconds: options.refresh.as_secs(),
        image_refresh_seconds: options.image_refresh.as_secs(),
        images: ImageStatus {
            enabled: options.images,
            ..ImageStatus::default()
        },
        audio: AudioStatus {
            enabled: options.audio,
            ..AudioStatus::default()
        },
        canvases: CanvasStatus {
            enabled: options.canvases,
            live: LiveStatus {
                state: "off".into(),
                ..LiveStatus::default()
            },
            ..CanvasStatus::default()
        },
        canvas_refresh_seconds: options.canvas_refresh.as_secs(),
        switchboard: SwitchboardStatus {
            enabled: options.switchboard,
            ..SwitchboardStatus::default()
        },
        sessions: SessionsStatus {
            enabled: options.sessions,
            ..SessionsStatus::default()
        },
        mail: MailStatus {
            enabled: options.mail,
            ..MailStatus::default()
        },
        ..Snapshot::default()
    };
    let board = options.switchboard.then(|| BoardState {
        board: Board::new(
            config.clone(),
            targets
                .iter()
                .map(|(host, endpoints)| (host.clone(), endpoints.daemon.clone()))
                .collect(),
            Some(switchboard::roster_path()),
        ),
        live: Live::new(),
    });
    let fleet = options.sessions.then(|| FleetState {
        focus: Mutex::default(),
        fleet: Fleet::new(
            targets
                .iter()
                .map(|(host, endpoints)| (host.clone(), endpoints.daemon.clone()))
                .collect(),
            config.sessions.window_minutes,
        ),
        live: Live::new(),
    });
    let mail = options.mail.then(|| MailState {
        fleet: MailFleet::new(
            targets
                .iter()
                .map(|(host, endpoints)| (host.clone(), endpoints.daemon.clone()))
                .collect(),
        ),
        live: Live::new(),
    });
    crate::store::check_limit(options.tts_lines)?;
    let speech_hosts: Vec<_> = targets.iter().map(|(h, _)| h.clone()).collect();
    let tts = Feed::new(options.tts, &speech_hosts);
    let answers = options.answers.clone().map(|heard| AnswersState {
        answers: Answers::new(
            heard,
            config.clone(),
            tts.clone(),
            switchboard::Defaults::load(&config).server,
            targets
                .iter()
                .filter_map(|(host, on)| Some((host.name.clone(), on.daemon.clone()?)))
                .collect(),
        ),
        live: Live::new(),
    });
    let shutdown = tokio_util::sync::CancellationToken::new();
    let mut collector = tokio::spawn(tts.clone().run(
        config.clone(),
        speech_hosts,
        options.tts_lines,
        shutdown.child_token(),
    ));
    let dash: Shared = Arc::new(Dash {
        config,
        looked: Looked::new(now_ms()),
        phones: Phones::new(),
        targets,
        choice_targets,
        endpoints,
        cookie: format!("ag_dash_{}", address.port()),
        secure_cookie,
        token: token.clone(),
        hosts,
        options: options.clone(),
        snapshot: Mutex::new(snapshot),
        choices_busy: AtomicBool::new(false),
        doctor_busy: AtomicBool::new(false),
        loops_busy: AtomicBool::new(false),
        loop_caches: Default::default(),
        loops_told: Default::default(),
        images_busy: Arc::new(AtomicBool::new(false)),
        audio_busy: Arc::new(AtomicBool::new(false)),
        canvases_busy: AtomicBool::new(false),
        canvases_pending: AtomicBool::new(false),
        inflight: Mutex::new(HashSet::new()),
        tts,
        board,
        fleet,
        mail,
        answers,
        previews: tokio::sync::Semaphore::new(PREVIEW_WORKERS),
        watchers: Arc::new(tokio::sync::Semaphore::new(MAX_EVENT_WATCHERS)),
        shutdown: shutdown.clone(),
    });
    let router = Router::new()
        .route("/", get(index))
        .route("/api/state", get(state))
        .route("/api/events", get(events))
        .route("/tts.js", get(tts_script))
        .route("/answers.js", get(answers_script))
        .route("/api/answers", get(answers_get))
        .route("/api/answers/events", get(answers_events))
        .route("/api/answers/set", post(answers_set))
        .route("/api/answers/words", post(answers_words))
        .route("/api/answers/ask", post(answers_ask))
        .route("/api/answers/telling", post(answers_telling))
        .route("/api/tts", get(tts_snapshot))
        .route("/api/tts/events", get(tts_events))
        .route("/switchboard.js", get(switchboard_script))
        .route("/api/switchboard", get(switchboard_get))
        .route("/api/switchboard/events", get(switchboard_events))
        .route("/api/switchboard/send", post(switchboard_send))
        .route("/api/switchboard/set", post(switchboard_set))
        .route("/api/switchboard/follow", post(switchboard_follow))
        .route("/api/switchboard/default", post(switchboard_default))
        .route("/api/switchboard/probe", post(switchboard_probe))
        .route("/api/switchboard/repin", post(switchboard_repin))
        .route("/sessions.js", get(sessions_script))
        .route("/api/sessions", get(sessions_get))
        .route("/api/sessions/events", get(sessions_events))
        .route("/api/sessions/match", get(sessions_match))
        .route("/api/sessions/said", get(sessions_said))
        .route("/api/sessions/set", post(sessions_set))
        .route("/api/sessions/act", post(sessions_act))
        .route("/mail.js", get(mail_script))
        .route("/api/mail", get(mail_get))
        .route("/api/mail/events", get(mail_events))
        .route("/api/mail/message", get(mail_message_get))
        .route("/api/mail/act", post(mail_act))
        .route("/api/loops/send", post(loops_send))
        .route("/api/refresh", post(refresh))
        .route("/api/answer", post(answer))
        .route("/gallery/{*path}", get(gallery_file))
        .route("/audio/{*path}", get(audio_file))
        .route("/canvases/{*path}", get(canvas_file))
        // Pages, manifests and vector renders travel gzipped (the gallery's
        // manifest is megabytes of JSON); media and streams are left alone.
        .layer(
            tower_http::compression::CompressionLayer::new().compress_when(
                |_: StatusCode,
                 _: axum::http::Version,
                 headers: &HeaderMap,
                 _: &axum::http::Extensions| {
                    !headers.contains_key(header::CONTENT_RANGE)
                        && headers
                            .get(header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .is_some_and(|kind| {
                                [
                                    "text/html",
                                    "application/json",
                                    "text/javascript",
                                    "application/javascript",
                                    "image/svg+xml",
                                ]
                                .iter()
                                .any(|text| kind.starts_with(text))
                            })
                },
            ),
        )
        .with_state(dash.clone());
    ready(&Started {
        url: match &token {
            Some(token) if options.token_file.is_none() => format!("{public_url}/?token={token}"),
            _ => format!("{public_url}/"),
        },
        address,
        access: if open { "open" } else { "token" },
        token_file: if open {
            None
        } else {
            options.token_file.clone()
        },
    });
    let background = {
        let dash = dash.clone();
        tokio::spawn(async move {
            let mut status = tokio::time::interval(options.refresh);
            let mut images = tokio::time::interval(options.image_refresh);
            let mut canvases = tokio::time::interval(options.canvas_refresh);
            // What came due since it last ran, and since it last asked the phones.
            let (mut due, mut phones) = (Due::default(), Due::default());
            let next = || {
                let wait = crate::transport::until_mobile_turn(std::time::SystemTime::now());
                tokio::time::Instant::now() + wait
            };
            let mut turn = next();
            loop {
                let mut go = false;
                tokio::select! {
                    _ = status.tick() => (due.status, phones.status) = (true, true),
                    _ = images.tick() => (due.media, phones.media) = (true, true),
                    _ = canvases.tick() => (due.canvases, phones.canvases) = (true, true),
                    // Whoever opens the page sees the phones as they are now.
                    _ = dash.looked.again.notified() => (go, phones.status) = (true, true),
                    _ = tokio::time::sleep_until(turn) => (go, turn) = (true, next()),
                }
                if go {
                    due = std::mem::take(&mut phones);
                    dash.phones.ask(&due);
                    dash.ask_phones(&due);
                } else if !dash.looked.recently(now_ms()) {
                    continue;
                }
                let due = std::mem::take(&mut due);
                if due.status {
                    refresh_choices(&dash);
                    refresh_doctor(&dash);
                    refresh_loops(&dash, false);
                    refresh_mail(&dash, false);
                }
                if due.media {
                    refresh_media(&dash, true, true);
                }
                if due.canvases {
                    refresh_canvases(&dash);
                }
            }
        })
    };
    let follower = (dash.options.canvases && !dash.config.canvases.gateway.is_empty())
        .then(|| tokio::spawn(follow_canvases(dash.clone())));
    let operator = dash
        .board
        .is_some()
        .then(|| tokio::spawn(follow_switchboard(dash.clone())));
    let steward = dash
        .fleet
        .is_some()
        .then(|| tokio::spawn(follow_sessions(dash.clone())));
    let postmaster = dash
        .mail
        .is_some()
        .then(|| tokio::spawn(follow_mail(dash.clone())));
    let listeners = dash.answers.as_ref().map(|state| {
        [
            tokio::spawn(state.answers.clone().run(shutdown.child_token())),
            tokio::spawn(follow_answers(dash.clone())),
        ]
    });
    let stopping = shutdown.clone();
    let serving = axum::serve(listener, router).with_graceful_shutdown(async move {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => (),
            _ = terminate.recv() => (),
        }
        // Close streaming responses before waiting for graceful HTTP drain.
        stopping.cancel();
    });
    // A peer that stopped reading can have an already-buffered SSE frame in
    // the HTTP writer. Do not let it hold the foreground service open forever.
    // The process-owned runtime drops any remaining connections on return.
    let result = tokio::select! {
        result = serving => result.map_err(|e| Error::Transport(e.to_string())),
        _ = async { shutdown.cancelled().await; tokio::time::sleep(Duration::from_secs(4)).await; } => Ok(()),
    };
    background.abort();
    if let Some(follower) = follower {
        follower.abort();
    }
    if let Some(operator) = operator {
        operator.abort();
    }
    if let Some(steward) = steward {
        steward.abort();
    }
    if let Some(postmaster) = postmaster {
        postmaster.abort();
    }
    for listener in listeners.into_iter().flatten() {
        listener.abort();
    }
    shutdown.cancel();
    if tokio::time::timeout(Duration::from_secs(4), &mut collector)
        .await
        .is_err()
    {
        collector.abort();
        let _ = collector.await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    /// bd-e5e933: rounds wait while nobody looks, and run at once when somebody does again.
    #[tokio::test]
    async fn a_page_opened_after_a_pause_is_told_from_one_that_is_still_open() {
        let woken = |looked: &Looked| {
            futures_util::FutureExt::now_or_never(looked.again.notified()).is_some()
        };
        let looked = Looked::new(0);
        assert!(looked.recently(LOOKED_MS - 1), "just started");
        assert!(!looked.recently(LOOKED_MS));
        looked.look(LOOKED_MS);
        assert!(woken(&looked) && looked.recently(LOOKED_MS + 1));
        looked.look(LOOKED_MS + 4_000);
        assert!(
            !woken(&looked),
            "the page polls on: its rounds keep their own time"
        );
    }
}
