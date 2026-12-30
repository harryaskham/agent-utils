use ag::{
    Error, Result,
    config::{self, Paths},
    model::*,
    service::{self, Service},
    speech::{self, SpeechKind},
    store, terminal_text,
};
mod output;

use clap::{Args, ColorChoice, CommandFactory, Parser, Subcommand};
use configurable_cli::ConfigCommand;
use mcp_cli::{JsonEnvelope, JsonError};
use output::SpeechOutput;
use serde::Serialize;
use std::{
    fs::OpenOptions,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

#[derive(Parser)]
#[command(
    name = "ag",
    version,
    about = "Agent speech, images, audio, choices and health across your machines",
    arg_required_else_help = true
)]
struct Cli {
    /// YAML configuration ($AG_CONFIG or ~/.config/ag/config.yaml).
    #[arg(long, global = true)]
    config: Option<PathBuf>,
    /// JSON envelope; following emits one envelope per line.
    #[arg(long, global = true)]
    json: bool,
    /// Color human speech headers (auto honors NO_COLOR and TERM=dumb).
    #[arg(long, global = true, value_enum, default_value_t = ColorChoice::Auto)]
    color: ColorChoice,
    /// Select configured nodes (repeatable); default is all enabled nodes.
    #[arg(long = "host", global = true)]
    hosts: Vec<String>,
    /// Target this machine without SSH or fleet recursion.
    #[arg(long, global = true, conflicts_with = "hosts")]
    local: bool,
    /// Override the feed path on selected nodes (~/ expands on each node).
    #[arg(long, global = true)]
    tts_feed: Option<String>,
    /// Override the image archive on selected nodes.
    #[arg(long, global = true)]
    image_dir: Option<String>,
    /// Override the shared-audio archive on selected nodes.
    #[arg(long, global = true)]
    audio_dir: Option<String>,
    /// Override the runtime speech mute file on selected nodes.
    #[arg(long, global = true)]
    mute_state: Option<String>,
    #[command(subcommand)]
    command: Commands,
}
#[derive(Subcommand)]
enum Commands {
    /// List configured nodes and effective storage paths.
    Hosts,
    /// Read speech requests, independently of playback success.
    Tts {
        #[command(subcommand)]
        command: TtsCommand,
    },
    /// Open a fleet-wide image gallery (or list/pull/get registered images).
    Image {
        #[command(flatten)]
        options: GalleryArgs,
        #[command(subcommand)]
        command: Option<ImageCommand>,
    },
    /// Open a fleet-wide player for explicitly shared audio (or list/pull/get/play clips).
    Audio {
        #[command(flatten)]
        options: GalleryArgs,
        #[command(subcommand)]
        command: Option<AudioCommand>,
    },
    /// Open what every node's Cursive canvases show (or pull/list/get them).
    Canvas {
        #[command(flatten)]
        options: CanvasArgs,
        #[command(subcommand)]
        command: Option<CanvasCommand>,
    },
    /// Sync every media pathway (images and shared audio) and regenerate both viewers.
    Sync {
        /// Only images (combine with --audio; neither selects all pathways).
        #[arg(long)]
        images: bool,
        /// Only shared audio.
        #[arg(long)]
        audio: bool,
        /// Read caches only; no SSH or rsync.
        #[arg(long)]
        offline: bool,
        /// Ask rsync to checksum files too, repairing same-size/mtime cache corruption.
        #[arg(long)]
        checksum: bool,
        /// Image cache directory (default gallery.cache_dir or ~/.cache/ag/images).
        #[arg(long)]
        image_cache_dir: Option<String>,
        /// Audio cache directory (default gallery.audio_cache_dir or ~/.cache/ag/audio).
        #[arg(long)]
        audio_cache_dir: Option<String>,
    },
    /// Answer pending agent questions across the fleet (TUI; list/answer for scripts).
    Choices {
        /// Background refresh interval for the TUI, in seconds.
        #[arg(long, default_value_t = 60)]
        interval: u64,
        #[command(subcommand)]
        command: Option<ChoicesCommand>,
    },
    /// Check each node: SSH/ag, pi-daemon, its bridge, Paratenic, speech feed and media caches.
    Doctor,
    /// List the loops, schedules and goals (/loop, /after, /cron, /goal) live in pi-daemon sessions; stop or resume one.
    Loops {
        #[command(subcommand)]
        command: Option<LoopsCommand>,
    },
    /// Every pi-daemon session's model, thinking level, context and visual thoughts; set changes them.
    Sessions {
        /// Read every model, setting and token count (expensive on large nodes).
        #[arg(long)]
        full: bool,
        /// Only those a rule picks: 'model:neon idle:>14d name:*(imported) -node:ms-mac'.
        /// Terms: model, name, node, project, profile, thinking, state, idle, context, or a plain word;
        /// - before one excludes, a comma gives alternatives.
        #[arg(long, allow_hyphen_values = true)]
        rule: Option<String>,
        #[command(subcommand)]
        command: Option<SessionsCommand>,
    },
    /// Active pi-daemon A2A mailboxes across the fleet (held mail and scheduled wakes); show, wake and cancel act on them.
    Mail {
        /// Include mailboxes with only settled mail, even when idle.
        #[arg(long)]
        all: bool,
        #[command(subcommand)]
        command: Option<MailCommand>,
    },
    /// The speech switchboard: which agents speak through which sinks and
    /// listen on which microphones; send, probe and repin change it.
    Switchboard {
        #[command(subcommand)]
        command: Option<SwitchboardCommand>,
    },
    /// The agents on a lit keyboard (Keychron C100, through keygrid): a key each, in switchboard
    /// slot order, coloured working, waiting for you, stopped or listening. Press: its last words.
    /// Press twice: continue. Hold: talk to it. Holds the board until Ctrl-C.
    Keys {
        /// The dash whose slots the keys follow (default keys.dash, http://127.0.0.1:7795).
        #[arg(long)]
        dash: Option<String>,
        /// The voice alias whose microphone a held key opens (default keys.mic; none: each session's own).
        #[arg(long)]
        mic: Option<String>,
        /// The command that opens the board (default keys.board: keygrid --device c100 io).
        #[arg(long, num_args = 1.., allow_hyphen_values = true)]
        board: Option<Vec<String>>,
        /// Print who sits on each key and what it shows, without the board.
        #[arg(long)]
        list: bool,
    },
    /// Serve a live local web dashboard of choices, health, speech, images, audio and canvases.
    Dash {
        /// Listener (default dash.bind, 127.0.0.1:7795). Loopback and Tailscale
        /// addresses need no token; wildcard and LAN binds do (see --access).
        #[arg(long)]
        bind: Option<std::net::SocketAddr>,
        /// Token policy (default dash.access): auto = no token on loopback and
        /// Tailscale addresses, a token elsewhere; open; token.
        #[arg(long, value_enum)]
        access: Option<config::DashAccess>,
        /// Public HTTP(S) origin, e.g. http://helsinki.miku-owl.ts.net:7795.
        #[arg(long)]
        public_origin: Option<String>,
        /// Persistent access token for token access (created privately if missing; symlinks supported).
        #[arg(long)]
        token_file: Option<String>,
        /// Print the URL without opening a browser.
        #[arg(long)]
        no_open: bool,
        /// Skip periodic image pulls (serve the existing gallery cache only).
        #[arg(long)]
        no_images: bool,
        /// Skip periodic shared-audio pulls (serve the existing audio cache only).
        #[arg(long)]
        no_audio: bool,
        /// Disable the shared live speech collector.
        #[arg(long)]
        no_tts: bool,
        /// Recent speech lines per host when dash starts (0–1000).
        #[arg(long)]
        tts_lines: Option<usize>,
        /// Gallery cache directory (as for ag image).
        #[arg(long)]
        cache_dir: Option<String>,
        /// Audio cache directory (as for ag audio).
        #[arg(long)]
        audio_cache_dir: Option<String>,
        /// Choices/health refresh seconds (default dash.refresh_seconds).
        #[arg(long)]
        refresh: Option<u64>,
        /// Media (image + audio) sync seconds (default dash.image_refresh_seconds).
        #[arg(long)]
        image_refresh: Option<u64>,
        /// Skip polling Cursive canvases (serve the existing canvas cache only).
        #[arg(long)]
        no_canvases: bool,
        /// Do not serve the speech switchboard.
        #[arg(long)]
        no_switchboard: bool,
        /// Do not serve the sessions' settings (the Sessions tab).
        #[arg(long)]
        no_sessions: bool,
        /// Do not serve the fleet's A2A mailboxes (the Mail tab).
        #[arg(long)]
        no_mail: bool,
        /// Canvas poll seconds: list nodes, export changed canvases (default dash.canvas_refresh_seconds).
        #[arg(long)]
        canvas_refresh: Option<u64>,
        /// Canvas cache directory (as for ag canvas).
        #[arg(long)]
        canvas_cache_dir: Option<String>,
        /// Offer the answers experiment on the TTS tab, off until switched on
        /// there: where Lifetail and the classifier are (JSON or YAML).
        #[arg(long, value_name = "FILE")]
        answers: Option<String>,
    },
    /// Manage canonical YAML configuration (symlinks preserved).
    Config {
        #[command(subcommand)]
        command: Option<ConfigCommand>,
    },
    /// Serve finite read/config and confirmed speech-control tools over MCP stdio.
    Mcp {
        #[command(subcommand)]
        command: McpCommand,
    },
    /// List typed MCP contracts without network access.
    Tools,
    /// Invoke the same typed handler as MCP with JSON arguments.
    Call {
        tool: String,
        #[arg(default_value = "{}")]
        input: String,
    },
    /// Generate shell completions without loading configuration.
    Completions { shell: clap_complete::Shell },
    /// Private peer protocol. Does not load fleet configuration.
    #[command(hide = true)]
    Node {
        #[command(subcommand)]
        command: NodeCommand,
    },
}
#[derive(Subcommand)]
enum ChoicesCommand {
    /// Print pending questions grouped by node and agent.
    List {
        /// Include stale and non-chat entries with the reason they cannot be answered here.
        #[arg(long)]
        all: bool,
    },
    /// Answer one question through its AHP host (ids from `ag choices list --json`).
    Answer {
        #[arg(long = "node")]
        node: String,
        #[arg(long)]
        session: String,
        #[arg(long)]
        request: String,
        /// Option id, label or 1-based index (single question).
        #[arg(long)]
        option: Option<String>,
        /// Freeform/text reply (single question).
        #[arg(long)]
        text: Option<String>,
        /// Answers object keyed by question id, as JSON.
        #[arg(long)]
        answers: Option<String>,
        /// accept, decline or cancel.
        #[arg(long, default_value = "accept")]
        response: String,
        /// Refuse when the request changed since this revision was listed.
        #[arg(long)]
        revision: Option<String>,
        /// A picture or file to give with the answer. Repeatable; alone, it is the answer.
        #[arg(long = "file")]
        files: Vec<std::path::PathBuf>,
    },
    /// Save a picture an agent shows with its question (its `uri` in `ag choices list --json`).
    Media {
        #[arg(long = "node")]
        node: String,
        #[arg(long)]
        session: String,
        #[arg(long)]
        uri: String,
        /// Where to write it.
        #[arg(short, long)]
        out: std::path::PathBuf,
    },
}
#[derive(Subcommand)]
enum LoopsCommand {
    /// Stop a loop, schedule or goal: `ag loops stop vega/chord-1a2b 3`.
    Stop {
        /// The session: HOST/SESSION, as `ag loops --json` lists it.
        agent: String,
        /// The loop's number in that session.
        number: u64,
    },
    /// Resume a paused goal.
    Resume { agent: String, number: u64 },
}
#[derive(Subcommand)]
enum SessionsCommand {
    /// Change sessions' settings: `ag sessions set -a vega/planner --model github-copilot/claude-opus-5.5 --thinking high`.
    Set {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "session")]
        sessions: Vec<String>,
        /// Every listed session of the selected nodes (--host narrows).
        #[arg(long, conflicts_with = "sessions")]
        all: bool,
        /// Those a rule picks: 'model:neon idle:>14d name:*(imported)'. Lists them, and does it once --expect is given.
        #[arg(long, allow_hyphen_values = true, conflicts_with_all = ["sessions", "all"])]
        rule: Option<String>,
        /// With --rule: how many sessions it picks.
        #[arg(long, requires = "rule")]
        expect: Option<usize>,
        /// provider/model, one the node lists.
        #[arg(long)]
        model: Option<String>,
        /// off, minimal, low, medium, high, xhigh or max: a level the model has.
        #[arg(long)]
        thinking: Option<String>,
        /// The context limit: 500k, 1.2m; off removes it.
        #[arg(long)]
        context: Option<String>,
        /// Compact the conversation now.
        #[arg(long)]
        compact: bool,
        /// Visual thoughts: on, off or auto.
        #[arg(long)]
        thoughts: Option<String>,
        /// The session's visual-thoughts style; "" or none for none.
        #[arg(long)]
        thoughts_style: Option<String>,
        /// register (as a Cacophony visiting agent) or deregister.
        #[arg(long)]
        cacophony: Option<String>,
    },
    /// Send a message to sessions' agents: `ag sessions send -a vega/planner -a builder wrap up and commit`.
    Send {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "session")]
        sessions: Vec<String>,
        /// Every listed session of the selected nodes (--host narrows).
        #[arg(long, conflicts_with = "sessions")]
        all: bool,
        /// Those a rule picks: 'model:neon idle:>14d name:*(imported)'. Lists them, and does it once --expect is given.
        #[arg(long, allow_hyphen_values = true, conflicts_with_all = ["sessions", "all"])]
        rule: Option<String>,
        /// With --rule: how many sessions it picks.
        #[arg(long, requires = "rule")]
        expect: Option<usize>,
        /// A working agent reads it after its turn, not at its next step.
        #[arg(long)]
        queue: bool,
        /// The message; a session's own command (/loop 10m …) runs there.
        #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
        text: Vec<String>,
    },
    /// Which agents stopped short, why, and their last words.
    Stopped,
    /// Tell agents that stopped to go on: `ag sessions continue -a vega/planner`.
    Continue {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "session")]
        sessions: Vec<String>,
        /// Every one that stopped short and only needs a push (--host narrows).
        #[arg(long, conflicts_with = "sessions")]
        all: bool,
    },
    /// Leave agents as they stopped: not listed again until they next work.
    Leave {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "session")]
        sessions: Vec<String>,
        /// Every one that stopped short (--host narrows).
        #[arg(long, conflicts_with = "sessions")]
        all: bool,
    },
    /// End the turn in progress.
    Stop {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "session")]
        sessions: Vec<String>,
        /// Every listed session of the selected nodes (--host narrows).
        #[arg(long, conflicts_with = "sessions")]
        all: bool,
        /// Those a rule picks: 'model:neon idle:>14d name:*(imported)'. Lists them, and does it once --expect is given.
        #[arg(long, allow_hyphen_values = true, conflicts_with_all = ["sessions", "all"])]
        rule: Option<String>,
        /// With --rule: how many sessions it picks.
        #[arg(long, requires = "rule")]
        expect: Option<usize>,
    },
    /// Stop sessions' background jobs.
    KillJobs {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "session")]
        sessions: Vec<String>,
        /// Every listed session of the selected nodes (--host narrows).
        #[arg(long, conflicts_with = "sessions")]
        all: bool,
        /// Those a rule picks: 'model:neon idle:>14d name:*(imported)'. Lists them, and does it once --expect is given.
        #[arg(long, allow_hyphen_values = true, conflicts_with_all = ["sessions", "all"])]
        rule: Option<String>,
        /// With --rule: how many sessions it picks.
        #[arg(long, requires = "rule")]
        expect: Option<usize>,
    },
    /// Archive sessions.
    Archive {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "session", required_unless_present = "rule")]
        sessions: Vec<String>,
        /// Those a rule picks: 'model:neon idle:>14d name:*(imported)'. Lists them, and does it once --expect is given.
        #[arg(long, allow_hyphen_values = true, conflicts_with = "sessions")]
        rule: Option<String>,
        /// With --rule: how many sessions it picks.
        #[arg(long, requires = "rule")]
        expect: Option<usize>,
    },
    /// Give a session a title: `ag sessions rename vega/planner release planner`.
    Rename {
        /// HOST/SESSION, HOST/TITLE or a unique title.
        session: String,
        #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
        title: Vec<String>,
    },
    /// Put back the last change of a model, thinking level or name, or what was archived (ID: an earlier one, by its receipt).
    Undo { id: Option<String> },
}
#[derive(Subcommand)]
enum MailCommand {
    /// Print the full untruncated text of one A2A message: `ag mail show vega/planner af9d4b20`.
    Show {
        /// HOST/SESSION, HOST/TITLE or a unique title.
        session: String,
        /// Full task id or unique prefix.
        task_id: String,
    },
    /// Wake idle mailboxes so pi-daemon delivers every non-expired held message into a turn now.
    Wake {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "session")]
        sessions: Vec<String>,
        /// Wake every idle mailbox holding unread mail.
        #[arg(long, conflicts_with = "sessions")]
        all_idle: bool,
        /// Highlight one held task id when waking a single session.
        #[arg(long)]
        task: Option<String>,
        /// Optional note for the woken agent.
        #[arg(long)]
        note: Option<String>,
    },
    /// Cancel one held message (or every held message with --all-held) without waking an idle agent.
    Cancel {
        /// A session: HOST/SESSION, HOST/TITLE or a unique title. Repeatable with --all-held.
        #[arg(short = 'a', long = "session", required = true)]
        sessions: Vec<String>,
        /// Task id to cancel (single session).
        #[arg(long, conflicts_with = "all_held")]
        task: Option<String>,
        /// Cancel every held message in the named sessions.
        #[arg(long, conflicts_with = "task")]
        all_held: bool,
    },
}
#[derive(Subcommand)]
// Parsed once from the command line: boxing `Set`'s flags would buy nothing.
#[allow(clippy::large_enum_variant)]
enum SwitchboardCommand {
    /// Send a speech command to agents: `ag switchboard send -a 3 -a aurora/ag tts off`.
    Send {
        /// An agent: a roster slot (3), HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "agent", required = true)]
        agents: Vec<String>,
        /// Starting voice input: end the other agents' voice input first.
        #[arg(long)]
        exclusive: bool,
        /// The microphone --exclusive clears (default: any).
        #[arg(long)]
        source: Option<String>,
        /// tts, narrate, call, stt or ptt.
        command: String,
        /// What follows it: off, sink=NAME, bt, hangup, mute, …
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// The speech defaults: what each is, how many agents follow it, and how many keep their own.
    Defaults,
    /// Bring agents back to a default: `ag switchboard follow "tts priority" --expect 7`.
    Follow {
        /// Which defaults: `tts priority`, `narrate phases` (`ag switchboard defaults` lists them).
        #[arg(required = true)]
        settings: Vec<String>,
        /// Only this agent (as for send). Repeatable. Default: all that keep their own.
        #[arg(short = 'a', long = "agent")]
        agents: Vec<String>,
        /// How many agents keep their own; nothing is sent when it is another number.
        #[arg(long)]
        expect: Option<usize>,
    },
    /// Change how agents speak (not whether): `ag switchboard set -a 3 --voice en-GB-SoniaNeural --speed 1.2`.
    Set {
        /// An agent: a roster slot (3), HOST/SESSION, HOST/TITLE or a unique title. Repeatable.
        #[arg(short = 'a', long = "agent", required_unless_present = "default")]
        agents: Vec<String>,
        /// Change the default instead, for every agent that keeps none of its own: Pi's
        /// settings, committed and pushed where they are in a git checkout.
        #[arg(long, conflicts_with = "agents")]
        default: bool,
        /// With --default: the sink speech plays on.
        #[arg(long, requires = "default")]
        sink: Option<String>,
        /// With --default: the sink narration plays on (tts: where speech does).
        #[arg(long, requires = "default")]
        narrate_sink: Option<String>,
        /// /tts: the voice's name (none: the provider's own).
        #[arg(long)]
        voice: Option<String>,
        /// /tts: speed, 0.25 to 4.
        #[arg(long)]
        speed: Option<f64>,
        /// /tts: a speaking style, auto (a classifier picks each line's) or none.
        #[arg(long)]
        style: Option<String>,
        /// /tts: said before each message ("" for none).
        #[arg(long)]
        prefix: Option<String>,
        /// /tts: said after each message ("" for none).
        #[arg(long)]
        suffix: Option<String>,
        /// Whether the agent's questions are spoken.
        #[arg(long, value_parser = ["on", "off"])]
        choices: Option<String>,
        /// /tts and /narrate: the rewrite profile each line goes through before it is
        /// spoken (off, tts-friendly, or one Pi's settings name; default: settings').
        #[arg(long)]
        rewrite: Option<String>,
        /// Speak through this priority (p0 urgent, p1 outcomes, p2 intermediate results, p3 all). Not a sink.
        #[arg(long)]
        priority: Option<String>,
        /// /narrate: before each tool batch, after it, or both.
        #[arg(long, value_parser = ["before", "after", "both"])]
        narrate_phases: Option<String>,
        /// /narrate: speed, 0.25 to 4.
        #[arg(long)]
        narrate_speed: Option<f64>,
        /// /narrate: a speaking style, auto or none.
        #[arg(long)]
        narrate_style: Option<String>,
        /// /narrate: said before each line ("" for none).
        #[arg(long)]
        narrate_prefix: Option<String>,
        /// /narrate: said after each line ("" for none).
        #[arg(long)]
        narrate_suffix: Option<String>,
        /// /narrate: prefer the model's reasoning summaries as its lines.
        #[arg(long, value_parser = ["on", "off"])]
        reasoning_summaries: Option<String>,
    },
    /// Ask agents their own /tts and /narrate status (default: those whose routes are assumed).
    Probe {
        #[arg(short = 'a', long = "agent")]
        agents: Vec<String>,
    },
    /// Pin the roster (the agents' stable slots) to the agents live now.
    Repin,
}
#[derive(Subcommand)]
enum McpCommand {
    Stdio,
}
#[derive(Args)]
struct ListArgs {
    #[arg(short = 'n', long, default_value_t = 20)]
    limit: usize,
}
#[derive(Args, Default)]
struct SpeechTypes {
    /// Select editor read-aloud.
    #[arg(long)]
    read: bool,
    /// Select assistant TTS.
    #[arg(long)]
    tts: bool,
    /// Select tool-batch narration.
    #[arg(long)]
    narrate: bool,
    /// Select spoken choices (without closing prompts).
    #[arg(long)]
    choices: bool,
}
impl SpeechTypes {
    fn kinds(&self) -> Vec<SpeechKind> {
        [
            (self.read, SpeechKind::Read),
            (self.tts, SpeechKind::Tts),
            (self.narrate, SpeechKind::Narrate),
            (self.choices, SpeechKind::Choices),
        ]
        .into_iter()
        .filter_map(|(selected, kind)| selected.then_some(kind))
        .collect()
    }
}
#[derive(Subcommand)]
enum TtsCommand {
    /// Mute selected types (default all) on selected nodes (default all enabled).
    Mute(SpeechTypes),
    /// Unmute selected types (default all); muted backlog is not replayed.
    Unmute(SpeechTypes),
    /// Show node-wide runtime mute policy, independent of session on/off settings.
    Status,
    /// Follow all selected feeds until Ctrl-C; reconnect using byte cursors.
    Tail {
        #[arg(short = 'n', long, default_value_t = 20)]
        lines: usize,
        /// Print the latest lines and exit instead of following.
        #[arg(long)]
        no_follow: bool,
    },
    /// Print a finite snapshot of recent requests.
    List(ListArgs),
}
#[derive(Args, Default)]
struct GalleryArgs {
    /// Local gallery cache; defaults to ~/.cache/ag/images (XDG_CACHE_HOME honored).
    #[arg(long)]
    cache_dir: Option<String>,
    /// Read cached images only; no SSH or rsync.
    #[arg(long)]
    offline: bool,
    /// Generate the gallery without launching a browser (also implied by --json).
    #[arg(long)]
    no_open: bool,
    /// Ask rsync to checksum files too, repairing same-size/mtime cache corruption.
    #[arg(long)]
    checksum: bool,
}
#[derive(Args, Clone, Default)]
struct CanvasArgs {
    /// Local canvas cache; defaults to ~/.cache/ag/canvases (XDG_CACHE_HOME honored).
    #[arg(long)]
    cache_dir: Option<String>,
    /// Rebuild the viewer from cached renders only; no SSH or cursive.
    #[arg(long)]
    offline: bool,
    /// Generate the viewer without launching a browser (also implied by --json).
    #[arg(long)]
    no_open: bool,
    /// Re-export every canvas, changed or not.
    #[arg(long)]
    force: bool,
}
#[derive(Subcommand)]
enum CanvasCommand {
    /// Pull changed canvases and open the viewer; same as ag canvas.
    View(CanvasArgs),
    /// Pull new and changed canvases and write the viewer, without opening it.
    Pull(CanvasArgs),
    /// List cached canvases (no network), newest first.
    List {
        /// Match canvas ids and the text drawn on them.
        query: Option<String>,
        #[arg(short = 'n', long, default_value_t = 100)]
        limit: usize,
        #[arg(long)]
        cache_dir: Option<String>,
    },
    /// Copy one cached render (select one node). Never overwrites a file.
    Get {
        id: String,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long)]
        cache_dir: Option<String>,
    },
}
#[derive(Subcommand)]
enum ImageCommand {
    /// Open the fleet gallery; same as ag image without a subcommand.
    View(GalleryArgs),
    /// Incrementally cache all selected archives and write the gallery, without opening it.
    Pull(GalleryArgs),
    /// List newest image metadata across all selected nodes.
    List {
        #[arg(short = 'n', long, default_value_t = 100)]
        limit: usize,
        #[arg(long)]
        agent: Option<String>,
    },
    /// Show metadata for an id from image list (select one node).
    Info { id: String },
    /// Download and checksum-verify an image. Never overwrites an existing file.
    Get {
        id: String,
        #[arg(short, long)]
        output: PathBuf,
    },
}
#[derive(Subcommand)]
enum AudioCommand {
    /// Open the fleet audio player; same as ag audio without a subcommand.
    View(GalleryArgs),
    /// Incrementally cache all selected audio archives and write the player, without opening it.
    Pull(GalleryArgs),
    /// List newest shared-audio metadata across all selected nodes.
    List {
        #[arg(short = 'n', long, default_value_t = 100)]
        limit: usize,
        #[arg(long)]
        agent: Option<String>,
    },
    /// Show metadata for an id from audio list (select one node).
    Info { id: String },
    /// Download and checksum-verify a clip. Never overwrites an existing file.
    Get {
        id: String,
        #[arg(short, long)]
        output: PathBuf,
    },
    /// Play a clip locally (from the audio cache, or fetched from one --host).
    Play {
        id: String,
        /// auto (default), pulse, sox or ffplay (CoreAudio).
        #[arg(long)]
        backend: Option<String>,
        /// Pulse server (default PI_AUDIO_SERVER, then PULSE_SERVER).
        #[arg(long)]
        server: Option<String>,
        /// Pulse sink / sox device (default PI_AUDIO_SINK, then PULSE_SINK).
        #[arg(long, alias = "device")]
        sink: Option<String>,
        /// Volume percent, 0–150.
        #[arg(long, default_value_t = 100)]
        volume: u32,
        /// Start offset in seconds.
        #[arg(long, default_value_t = 0.0)]
        start: f64,
        /// Audio cache directory to search first.
        #[arg(long)]
        cache_dir: Option<String>,
    },
}
#[derive(Subcommand)]
enum NodeCommand {
    TtsMute {
        #[arg(long)]
        path: Option<String>,
        #[arg(long, value_enum)]
        kind: Vec<SpeechKind>,
    },
    TtsUnmute {
        #[arg(long)]
        path: Option<String>,
        #[arg(long, value_enum)]
        kind: Vec<SpeechKind>,
    },
    TtsStatus {
        #[arg(long)]
        path: Option<String>,
    },
    TtsList {
        #[arg(long)]
        path: Option<String>,
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
    Tts {
        #[arg(long)]
        path: Option<String>,
        #[arg(long, default_value_t = 20)]
        lines: usize,
        #[arg(long)]
        follow: bool,
        #[arg(long)]
        cursor: Option<String>,
        #[arg(long, default_value_t = 500)]
        poll_ms: u64,
        #[arg(long)]
        watch_stdin: bool,
        /// With --watch-stdin: end this long after the reader's last heartbeat, once it has sent one.
        #[arg(long, default_value_t = ag::transport::FOLLOW_SILENCE_MS, hide = true)]
        heartbeat_timeout_ms: u16,
    },
    ImageList {
        #[arg(long)]
        root: Option<String>,
        #[arg(long, default_value_t = 100)]
        limit: usize,
        #[arg(long)]
        agent: Option<String>,
    },
    ImageInfo {
        #[arg(long)]
        root: Option<String>,
        #[arg(long)]
        id: String,
    },
    ImageRead {
        #[arg(long)]
        root: Option<String>,
        #[arg(long)]
        id: String,
    },
    AudioList {
        #[arg(long)]
        root: Option<String>,
        #[arg(long, default_value_t = 100)]
        limit: usize,
        #[arg(long)]
        agent: Option<String>,
    },
    AudioInfo {
        #[arg(long)]
        root: Option<String>,
        #[arg(long)]
        id: String,
    },
    AudioRead {
        #[arg(long)]
        root: Option<String>,
        #[arg(long)]
        id: String,
    },
}
fn raw_json(value: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(&bytes)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}
fn json(value: impl Serialize) -> Result<()> {
    raw_json(&JsonEnvelope::success(value))
}
fn text(value: &str) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")?;
    out.flush()?;
    Ok(())
}
fn canvas_command(
    service: &Service,
    selection: Selection,
    options: CanvasArgs,
    command: Option<CanvasCommand>,
    json_output: bool,
) -> Result<u8> {
    match command {
        None | Some(CanvasCommand::View(_)) | Some(CanvasCommand::Pull(_)) => {
            let pull_only = matches!(command, Some(CanvasCommand::Pull(_)));
            let options = match command {
                Some(CanvasCommand::View(inner) | CanvasCommand::Pull(inner)) => CanvasArgs {
                    cache_dir: inner.cache_dir.or(options.cache_dir),
                    offline: inner.offline || options.offline,
                    no_open: inner.no_open || options.no_open,
                    force: inner.force || options.force,
                },
                _ => options,
            };
            let result = service.canvas_pull(ag::canvas::CanvasInput {
                selection,
                cache_dir: options.cache_dir,
                offline: options.offline,
                force: options.force,
                confirmed: true,
            })?;
            let partial = result
                .hosts
                .iter()
                .any(|h| h.state == "unavailable" || !h.warnings.is_empty());
            if json_output {
                json(&result)?;
            } else {
                let g = &result.gateway;
                let gateway = match g.state.as_str() {
                    "live" => format!(
                        "{} · {} {} · {}/{} nodes online",
                        g.url,
                        g.name.as_deref().unwrap_or("?"),
                        g.version.as_deref().unwrap_or("?"),
                        g.hosts_online,
                        g.hosts
                    ),
                    "unreachable" => format!(
                        "{} unreachable ({}); configured nodes over SSH",
                        g.url,
                        g.error.as_deref().unwrap_or("no reply")
                    ),
                    other => other.to_owned(),
                };
                eprintln!("{}", terminal_text(&format!("[gateway] {gateway}")));
                for host in &result.hosts {
                    eprintln!(
                        "{}",
                        terminal_text(&format!(
                            "[{}] {} via {} · {} canvases{}{}",
                            host.host,
                            host.state,
                            host.via,
                            host.canvases,
                            if host.rendered > 0 {
                                format!(" · {} rendered", host.rendered)
                            } else {
                                String::new()
                            },
                            if host.warnings.is_empty() {
                                String::new()
                            } else {
                                format!(" · {}", host.warnings.join("; "))
                            }
                        ))
                    );
                }
                text(&terminal_text(&format!(
                    "{} canvases · {} rendered · {}",
                    result.canvases,
                    result.rendered,
                    if options.offline {
                        "cached / offline"
                    } else {
                        "local fleet snapshot"
                    }
                )))?;
                text(&terminal_text(&result.index.display().to_string()))?;
                if !pull_only && !options.no_open {
                    ag::gallery::open_viewer(&result.index)?;
                }
            }
            Ok(if partial { 3 } else { 0 })
        }
        Some(CanvasCommand::List {
            query,
            limit,
            cache_dir,
        }) => {
            let result = service.canvas_list(ag::canvas::CanvasListInput {
                selection,
                cache_dir: cache_dir.or(options.cache_dir),
                query,
                limit: Some(limit),
            })?;
            if json_output {
                json(&result)?;
            } else {
                for c in &result.canvases {
                    let shown = match c.rendered_revision {
                        Some(r) if r < c.revision => format!(" (render r{r})"),
                        None => " (no render)".into(),
                        _ => String::new(),
                    };
                    text(&terminal_text(&format!(
                        "{} [{}] {}  r{}{}  {} objects",
                        clock_ms(c.updated_ms),
                        c.host,
                        c.id,
                        c.revision,
                        shown,
                        c.objects
                    )))?;
                }
            }
            Ok(0)
        }
        Some(CanvasCommand::Get {
            id,
            output,
            cache_dir,
        }) => {
            let path = service.canvas_render_path(
                &selection,
                &id,
                cache_dir.or(options.cache_dir).as_ref(),
            )?;
            let bytes = std::fs::read(&path)?;
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&output)?;
            if let Err(error) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
                drop(file);
                let _ = std::fs::remove_file(&output);
                return Err(error.into());
            }
            if json_output {
                json(serde_json::json!({"path":output,"bytes":bytes.len()}))?;
            } else {
                text(&terminal_text(&format!(
                    "{} ({} bytes)",
                    output.display(),
                    bytes.len()
                )))?;
            }
            Ok(0)
        }
    }
}
/// UTC wall-clock time for a Unix millisecond timestamp.
fn clock_ms(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60
    )
}
fn speech_entry(output: &SpeechOutput, host: &str, record: &SpeechRecord) -> Result<()> {
    let mut stdout = io::stdout().lock();
    stdout.write_all(output.entry(host, record).as_bytes())?;
    stdout.flush()?;
    Ok(())
}
fn finite_tts(
    service: &Service,
    selection: Selection,
    limit: usize,
    as_json: bool,
    output: &SpeechOutput,
) -> Result<u8> {
    let result = service.tts_list(ListInput {
        selection,
        limit,
        agent: None,
    })?;
    let partial = result.hosts.iter().any(|h| h.error.is_some());
    if as_json {
        json(&result)?;
    } else {
        let mut records = vec![];
        for host in &result.hosts {
            if let Some(error) = &host.error {
                eprintln!(
                    "[{}] {}",
                    terminal_text(&host.host),
                    terminal_text(&error.message)
                );
            }
            if let Some(data) = &host.data {
                for warning in &data.warnings {
                    eprintln!("[{}] {}", terminal_text(&host.host), terminal_text(warning));
                }
                records.extend(data.records.iter().map(|r| (&host.host, r)));
            }
        }
        records.sort_by(|a, b| a.1.timestamp.cmp(&b.1.timestamp).then(a.0.cmp(b.0)));
        for (host, record) in records {
            speech_entry(output, host, record)?;
        }
    }
    Ok(if partial { 3 } else { 0 })
}
fn show_speech_control(result: FleetSpeechControl, as_json: bool) -> Result<u8> {
    let failed = result.hosts.iter().any(|host| host.error.is_some());
    if as_json {
        json(&result)?;
    } else {
        for host in result.hosts {
            if let Some(error) = host.error {
                eprintln!(
                    "[{}] {}{}",
                    terminal_text(&host.host),
                    terminal_text(&error.message),
                    if matches!(host.disposition, SpeechDisposition::Unconfirmed) {
                        "; policy write unconfirmed — it may have applied; run tts status to reconcile"
                    } else {
                        ""
                    }
                );
            }
            if let Some(data) = host.data {
                let kinds = SpeechKind::ALL
                    .into_iter()
                    .map(|kind| {
                        format!(
                            "/{}={}",
                            kind.name(),
                            if data.state.muted[&kind] {
                                "muted"
                            } else {
                                "unmuted"
                            }
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                text(&format!("[{}] {kinds}", terminal_text(&host.host)))?;
            }
        }
    }
    Ok(if failed { 3 } else { 0 })
}

fn follow(
    service: &Service,
    selection: Selection,
    lines: usize,
    as_json: bool,
    output: &SpeechOutput,
) -> Result<u8> {
    service.hosts(&selection)?;
    store::check_limit(lines)?;
    service.runtime.block_on(async {
        let cancel = CancellationToken::new();
        let (tx, mut rx) = mpsc::channel(64);
        let work = service.follow(selection, lines, tx, cancel.clone());
        tokio::pin!(work);
        let signal = tokio::signal::ctrl_c(); tokio::pin!(signal);
        let mut completed = false;
        let outcome = loop {
            tokio::select! {
                result = &mut work => { completed = true; break result; },
                _ = &mut signal => break Ok(()),
                next = rx.recv() => {
                    if let Some(event) = next {
                        let result = match &event.event {
                            TailEvent::Checkpoint { .. } => Ok(()),
                            TailEvent::Speech { record, .. } if !as_json => speech_entry(output, &event.host, record),
                            TailEvent::Status { state, message } if !as_json => { eprintln!("[{}] {}: {}", terminal_text(&event.host), terminal_text(state), terminal_text(message)); Ok(()) },
                            _ => json(&event),
                        };
                        if let Err(error) = result { break Err(error); }
                    }
                }
            }
        };
        cancel.cancel();
        // Joining ensures SSH children are killed/reaped before exiting.
        if !completed { let _ = work.await; }
        outcome.map(|_| 0)
    })
}

fn node(command: NodeCommand) -> Result<u8> {
    match command {
        NodeCommand::TtsMute { path, kind } => json(speech::set_muted(
            &Paths {
                tts_mute: path,
                ..Paths::default()
            }
            .mute()?,
            &kind,
            true,
        )?)?,
        NodeCommand::TtsUnmute { path, kind } => json(speech::set_muted(
            &Paths {
                tts_mute: path,
                ..Paths::default()
            }
            .mute()?,
            &kind,
            false,
        )?)?,
        NodeCommand::TtsStatus { path } => json(speech::read_state(
            &Paths {
                tts_mute: path,
                ..Paths::default()
            }
            .mute()?,
        )?)?,
        NodeCommand::TtsList { path, limit } => json(store::speech_list(
            &Paths {
                tts_feed: path,
                ..Paths::default()
            }
            .tts()?,
            limit,
        )?)?,
        NodeCommand::ImageList { root, limit, agent } => json(store::image_list(
            &Paths {
                image_dir: root,
                ..Paths::default()
            }
            .images()?,
            limit,
            agent.as_deref(),
        )?)?,
        NodeCommand::ImageInfo { root, id } => json(store::image_info(
            &Paths {
                image_dir: root,
                ..Paths::default()
            }
            .images()?,
            &id,
        )?)?,
        NodeCommand::ImageRead { root, id } => {
            let bytes = store::image_bytes(
                &Paths {
                    image_dir: root,
                    ..Paths::default()
                }
                .images()?,
                &id,
            )?;
            io::stdout().lock().write_all(&bytes)?;
        }
        NodeCommand::AudioList { root, limit, agent } => json(store::audio_list(
            &Paths {
                audio_dir: root,
                ..Paths::default()
            }
            .audio()?,
            limit,
            agent.as_deref(),
        )?)?,
        NodeCommand::AudioInfo { root, id } => json(store::audio_info(
            &Paths {
                audio_dir: root,
                ..Paths::default()
            }
            .audio()?,
            &id,
        )?)?,
        NodeCommand::AudioRead { root, id } => {
            let bytes = store::audio_bytes(
                &Paths {
                    audio_dir: root,
                    ..Paths::default()
                }
                .audio()?,
                &id,
            )?;
            io::stdout().lock().write_all(&bytes)?;
        }
        NodeCommand::Tts {
            path,
            lines,
            follow,
            cursor,
            poll_ms,
            watch_stdin,
            heartbeat_timeout_ms,
        } => {
            if !(100..=60000).contains(&poll_ms) {
                return Err(Error::Invalid("poll-ms must be 100–60000".into()));
            }
            let path = Paths {
                tts_feed: path,
                ..Paths::default()
            }
            .tts()?;
            let mut cursor = cursor.map(|s| serde_json::from_str(&s)).transpose()?;
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?;
            if !follow {
                for event in store::TailReader::new(path, lines, cursor)?.poll()? {
                    raw_json(&event)?;
                }
            } else {
                runtime.block_on(async {
                    let cancel = CancellationToken::new();
                    let (tx, mut rx) = mpsc::channel(16);
                    let writer_cancel = cancel.clone();
                    let writer = tokio::spawn(async move {
                        while let Some(event) = rx.recv().await {
                            if let Err(error) = raw_json(&event) { writer_cancel.cancel(); return Err(error); }
                        }
                        Ok(())
                    });
                    // The reader's stdin (bd-ae7e2b): its end (EOF) ends the follow, and so does
                    // silence once it has sent heartbeats (`ag dash` writes a byte every
                    // FOLLOW_HEARTBEAT_SECONDS): a follower whose reader is gone without closing
                    // the pipe (tailscale ssh keeps it open) ends instead of running for days. A
                    // reader that never sends one keeps the follow until EOF, as before. The
                    // thread sleeps in poll() until input or the heartbeat window ends; it is a
                    // plain thread, so a follow ending another way never waits for it.
                    let stdin_cancel = cancel.clone();
                    if watch_stdin {
                        std::thread::spawn(move || {
                            use std::{io::Read, os::fd::AsFd};
                            let mut stdin = io::stdin();
                            let mut buffer = [0u8; 64];
                            let mut heartbeats = false;
                            while !stdin_cancel.is_cancelled() {
                                let mut fds = [nix::poll::PollFd::new(stdin.as_fd(), nix::poll::PollFlags::POLLIN)];
                                match nix::poll::poll(&mut fds, heartbeat_timeout_ms.max(100)) {
                                    Ok(0) => if heartbeats { stdin_cancel.cancel(); break; },
                                    Ok(_) => match stdin.read(&mut buffer) {
                                        Ok(0) | Err(_) => { stdin_cancel.cancel(); break; }
                                        // Anything else only checks the connection (a phone's).
                                        Ok(n) => heartbeats |= buffer[..n].contains(&b'\n'),
                                    },
                                    Err(nix::errno::Errno::EINTR) => (),
                                    Err(_) => { stdin_cancel.cancel(); break; }
                                }
                            }
                        });
                    }
                    let work = service::local_tail(path, lines, &mut cursor, poll_ms, &tx, &cancel);
                    let result = tokio::select! { value = work => value, _ = tokio::signal::ctrl_c() => Ok(()) };
                    cancel.cancel(); drop(tx);
                    let written = writer.await.map_err(|e| Error::Transport(e.to_string()))?;
                    result.and(written)
                })?;
            }
        }
    }
    Ok(0)
}

fn color_enabled(choice: ColorChoice) -> bool {
    use std::io::IsTerminal;
    match choice {
        ColorChoice::Always => true,
        ColorChoice::Never => false,
        ColorChoice::Auto => {
            io::stdout().is_terminal()
                && std::env::var_os("NO_COLOR").is_none_or(|v| v.is_empty())
                && std::env::var_os("TERM").is_none_or(|v| v != "dumb")
        }
    }
}
fn paint(color: bool, sgr: &str, text: &str) -> String {
    let text = terminal_text(text);
    if color {
        format!("\x1b[{sgr}m{text}\x1b[0m")
    } else {
        text
    }
}
fn print_choices(fleet: &ag::paratenic::FleetChoices, color: bool) -> Result<u8> {
    let mut out = String::new();
    let offline: Vec<_> = fleet
        .nodes
        .iter()
        .filter(|n| n.state == "offline")
        .map(|n| n.host.as_str())
        .collect();
    if !offline.is_empty() {
        eprintln!(
            "{}",
            paint(color, "2", &format!("offline: {}", offline.join(", ")))
        );
    }
    for node in &fleet.nodes {
        if node.state == "error" {
            if let Some(error) = &node.error {
                eprintln!("[{}] {}", terminal_text(&node.host), terminal_text(error));
            }
        }
        for agent in &node.agents {
            // `[ms-dev · pi-daemon] title  personal · daemon`
            let place = if node.source == "paratenic" || node.source.is_empty() {
                format!("[{}]", node.host)
            } else {
                format!("[{} · {}]", node.node, node.source)
            };
            let what = if agent.kind.is_empty() || agent.kind == agent.provider {
                agent.provider.clone()
            } else {
                format!("{} · {}", agent.provider, agent.kind)
            };
            out.push_str(&format!(
                "{} {} {}\n",
                paint(color, "36", &place),
                paint(color, "1", &agent.title),
                paint(color, "2", &what)
            ));
            for choice in &agent.choices {
                let mark = if choice.actionable {
                    paint(color, "33", "◆")
                } else {
                    paint(color, "2", "◇")
                };
                out.push_str(&format!(
                    "  {mark} {}\n",
                    terminal_text(
                        &choice
                            .title
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                    )
                ));
                out.push_str(&paint(
                    color,
                    "2",
                    &format!(
                        "    --node {} --session {} --request {} --revision {}",
                        choice.host, choice.session, choice.request_id, choice.revision
                    ),
                ));
                out.push('\n');
                let shown = |list: &[ag::paratenic::Attachment]| -> String {
                    list.iter()
                        .map(|a| {
                            let name = a.title.as_deref().unwrap_or_default();
                            let place = a.uri.as_deref().or(a.url.as_deref()).unwrap_or_default();
                            let line = format!("    {}: {name} {place}", a.kind);
                            format!("{}\n", paint(color, "2", line.trim_end()))
                        })
                        .collect()
                };
                out.push_str(&shown(&choice.attachments));
                if let Some(form) = &choice.form {
                    let line = format!("    form: {} {}", terminal_text(&form.name), form.url);
                    out.push_str(&format!("{}\n", paint(color, "2", &line)));
                }
                for question in &choice.questions {
                    if choice.questions.len() > 1 {
                        out.push_str(&format!(
                            "    {} ({})\n",
                            terminal_text(question.title.as_deref().unwrap_or(&question.message)),
                            question.id
                        ));
                    }
                    for (i, option) in question.options.iter().enumerate() {
                        out.push_str(&format!(
                            "    {} {}{}\n",
                            paint(color, "36", &(i + 1).to_string()),
                            terminal_text(&option.label),
                            if option.recommended {
                                paint(color, "32", " (recommended)")
                            } else {
                                String::new()
                            }
                        ));
                        out.push_str(&shown(&option.attachments));
                    }
                    if choice.questions.len() == 1
                        && (question.allow_freeform || question.kind == "text")
                    {
                        out.push_str(&paint(color, "2", "    --text \"…\" for a freeform reply"));
                        out.push('\n');
                    }
                }
                if choice.questions.len() > 1 {
                    let ids: Vec<_> = choice
                        .questions
                        .iter()
                        .map(|q| format!("\"{}\":…", q.id))
                        .collect();
                    out.push_str(&paint(
                        color,
                        "2",
                        &format!("    --answers '{{{}}}'", ids.join(",")),
                    ));
                    out.push('\n');
                }
                if let Some(reason) = &choice.stale_reason {
                    out.push_str(&format!("    {}\n", paint(color, "33", reason)));
                }
            }
        }
    }
    let reached = fleet.nodes.iter().filter(|n| n.state == "ok").count();
    let configured = fleet
        .nodes
        .iter()
        .filter(|n| matches!(n.state.as_str(), "ok" | "error" | "offline"))
        .count();
    let missing: Vec<_> = fleet
        .nodes
        .iter()
        .filter(|n| n.state == "unconfigured")
        .map(|n| n.host.as_str())
        .collect();
    out.push_str(&paint(
        color,
        "2",
        &format!(
            "{} waiting · {reached}/{configured} AHP hosts reached (pi-daemon, bridge, Paratenic){}",
            fleet.actionable,
            if missing.is_empty() {
                String::new()
            } else {
                format!(" · no endpoint: {}", missing.join(", "))
            }
        ),
    ));
    text(&out)?;
    Ok(if fleet.nodes.iter().any(|n| n.state == "error") {
        3
    } else {
        0
    })
}
fn print_doctor(report: &ag::doctor::DoctorReport, color: bool) -> Result<u8> {
    use ag::doctor::Status;
    let sgr = |s: Status| match s {
        Status::Ok => "32",
        Status::Warn => "33",
        Status::Error => "31",
        Status::Skip | Status::Offline => "2",
    };
    let mut out = String::new();
    for node in &report.nodes {
        if node.status == Status::Offline {
            let why = node
                .checks
                .first()
                .map(|c| c.summary.trim_start_matches("offline · "))
                .unwrap_or("offline");
            out.push_str(&paint(
                color,
                "2",
                &format!("{} {}  offline · {why}", node.status.symbol(), node.host),
            ));
            out.push('\n');
            continue;
        }
        out.push_str(&format!(
            "{} {}\n",
            paint(color, sgr(node.status), node.status.symbol()),
            paint(color, "1", &node.host)
        ));
        for check in &node.checks {
            out.push_str(&format!(
                "  {} {:<10} {}\n",
                paint(color, sgr(check.status), check.status.symbol()),
                check.name,
                terminal_text(&check.summary)
            ));
        }
    }
    let c = &report.counts;
    out.push_str(&paint(
        color,
        "2",
        &format!(
            "{} nodes · {} ok · {} warning · {} error · {} offline · {} sessions waiting",
            report.nodes.len(),
            c.ok,
            c.warn,
            c.error,
            c.offline,
            c.input_needed_sessions
        ),
    ));
    text(&out)?;
    Ok(match report.status {
        Status::Error => 3,
        _ => 0,
    })
}

/// `5m`, `2h30m`, `3d`: a short duration.
fn short_duration(ms: u64) -> String {
    let secs = ms / 1000;
    if secs < 60 {
        return format!("{secs}s");
    }
    let mins = (secs + 30) / 60;
    if mins < 60 {
        return format!("{mins}m");
    }
    let (h, m) = (mins / 60, mins % 60);
    if h < 24 {
        return if m == 0 {
            format!("{h}h")
        } else {
            format!("{h}h{m}m")
        };
    }
    let (d, h) = (h / 24, h % 24);
    if h == 0 {
        format!("{d}d")
    } else {
        format!("{d}d{h}h")
    }
}

/// How a loop reads: `every 5m · next 3m`, `cron 0 9 * * 1-5 (Europe/London) · next 14h`, `goal · 3/50 nudges`.
fn loop_schedule(item: &ag::loops::LoopItem, now: u64) -> String {
    let next = item
        .next_at_ms
        .map(|at| format!(" · next {}", short_duration(at.saturating_sub(now))))
        .unwrap_or_default();
    let steer = if item.steer { " (steer)" } else { "" };
    match item.kind.as_str() {
        "goal" => format!(
            "goal · {}/{} nudges{}",
            item.nudges.unwrap_or(0),
            item.max_nudges
                .map(|m| m.to_string())
                .unwrap_or_else(|| "?".into()),
            item.paused
                .as_deref()
                .map(|why| format!(" · paused ({why})"))
                .unwrap_or_default()
        ),
        "after" => format!("once{next}{steer}"),
        "cron" => format!(
            "cron {}{}{next}{steer}",
            item.cron.as_deref().unwrap_or("?"),
            item.time_zone
                .as_deref()
                .map(|z| format!(" ({z})"))
                .unwrap_or_default()
        ),
        _ => format!(
            "every {}{next}{steer}",
            item.interval_secs
                .map(|s| short_duration(s * 1000))
                .unwrap_or_else(|| "?".into())
        ),
    }
}

fn print_switchboard(board: &ag::switchboard::Switchboard, color: bool) -> Result<u8> {
    use ag::switchboard::{Channel, Port};
    let mut out = String::new();
    let short = |id: &Option<String>| -> String {
        id.as_deref()
            .and_then(|id| id.rsplit_once('/'))
            .map(|(_, name)| name.to_owned())
            .unwrap_or_else(|| "?".into())
    };
    let ports = |out: &mut String, title: &str, list: &[Port]| {
        let shown: Vec<&Port> = list.iter().filter(|p| p.pinned).collect();
        out.push_str(&format!(
            "{}  {}\n",
            paint(color, "1", title),
            paint(color, "2", &format!("{} of {}", shown.len(), list.len()))
        ));
        let width = shown.iter().map(|p| p.name.len()).max().unwrap_or(0);
        for port in shown {
            let state = match port.state.as_str() {
                "running" => paint(color, "32", "running"),
                "missing" => paint(color, "31", "missing"),
                other => paint(color, "2", other),
            };
            out.push_str(&format!(
                "  {:<width$}  {}  {}  {}\n",
                terminal_text(&port.name),
                state,
                paint(
                    color,
                    "2",
                    &format!("{} routed · {} live", port.routes, port.live)
                ),
                paint(color, "36", &port.roles.join(" ")),
            ));
        }
    };
    for server in &board.servers {
        if server.state != "ok" {
            out.push_str(&format!(
                "{} {}  {}\n",
                paint(color, "31", "✗"),
                paint(color, "1", &server.server),
                terminal_text(server.error.as_deref().unwrap_or(&server.state))
            ));
        }
    }
    ports(&mut out, "sinks", &board.sinks);
    ports(&mut out, "microphones", &board.sources);
    let channel = |name: &str, c: &Channel| -> String {
        let mark = match c.basis.as_str() {
            "assumed" => "?",
            _ => "",
        };
        if c.on {
            paint(
                color,
                if c.live { "32" } else { "0" },
                &format!("{name}→{}{mark}", short(&c.port)),
            )
        } else {
            paint(color, "2", &format!("{name} off{mark}"))
        }
    };
    out.push_str(&format!(
        "{}  {}\n",
        paint(color, "1", "agents"),
        paint(
            color,
            "2",
            &format!("{} routed · {} on a call", board.routed, board.calls)
        )
    ));
    let host_width = board.agents.iter().map(|a| a.host.len()).max().unwrap_or(0);
    let title_width = board
        .agents
        .iter()
        .map(|a| a.title.chars().count().min(28))
        .max()
        .unwrap_or(0);
    for agent in &board.agents {
        let title: String = agent.title.chars().take(28).collect();
        let lead = format!(
            "  {:>3} {} {:<host_width$}  {:<title_width$}",
            format!("#{}", agent.slot),
            if agent.working {
                paint(color, "33", "●")
            } else {
                " ".into()
            },
            terminal_text(&agent.host),
            terminal_text(&title),
        );
        if agent.gone {
            out.push_str(&paint(color, "2", &format!("{lead}  gone")));
            out.push('\n');
            continue;
        }
        let call = agent
            .call
            .as_ref()
            .map(|c| {
                paint(
                    color,
                    "35",
                    &format!("  {} {}←{}", c.kind, c.phase, short(&c.source)),
                )
            })
            .unwrap_or_default();
        let own = agent.speech.summary(&board.speech_defaults);
        out.push_str(&format!(
            "{lead}  {}  {}{}{}{}\n",
            channel("tts", &agent.tts),
            channel("narrate", &agent.narrate),
            call,
            if own.is_empty() {
                String::new()
            } else {
                paint(
                    color,
                    "2",
                    &format!("  {}", terminal_text(&own.join(" · "))),
                )
            },
            if agent.fresh {
                paint(color, "36", "  new")
            } else {
                String::new()
            }
        ));
    }
    for node in &board.nodes {
        if matches!(node.state.as_str(), "offline" | "error") {
            out.push_str(&paint(
                color,
                "2",
                &format!(
                    "○ {}  {} · {}\n",
                    node.host,
                    node.state,
                    node.error.as_deref().unwrap_or("")
                ),
            ));
        }
    }
    out.push_str(&paint(
        color,
        "2",
        "? assumed from the fleet's defaults: ag switchboard probe asks the sessions",
    ));
    text(&out)?;
    Ok(0)
}

/// The defaults, who follows them, and how to bring the others back.
fn print_defaults(board: &ag::switchboard::Switchboard, color: bool) -> Result<u8> {
    // Spaces that would not show are quoted.
    let shown = |row: &ag::defaults::DefaultRow| -> String {
        match row.value.as_deref() {
            Some(ag::defaults::OWN_VOICE) if row.setting == "tts voice" => {
                format!("one of {}", board.voices.len())
            }
            Some(v) if v.trim() != v => format!("“{v}”"),
            Some(v) => v.to_owned(),
            None => "–".into(),
        }
    };
    let wide = |len: &dyn Fn(&ag::defaults::DefaultRow) -> usize| {
        board.defaults.iter().map(len).max().unwrap_or(0).min(40)
    };
    let (name, value) = (
        wide(&|r| r.setting.len()),
        wide(&|r| shown(r).chars().count()),
    );
    let mut out = String::new();
    for row in &board.defaults {
        let said: String = terminal_text(&shown(row)).chars().take(40).collect();
        let mut own = vec![];
        if row.copies > 0 {
            own.push(format!("{} keep a copy", row.copies));
        }
        if row.differ > 0 {
            own.push(paint(color, "33", &format!("{} differ", row.differ)));
        }
        out.push_str(&format!(
            "{:<name$}  {said:<value$}  {:>4} follow  {}\n",
            row.setting,
            row.follow,
            own.join(" · "),
        ));
    }
    let unread = board.agents.iter().filter(|a| a.settings_pending).count();
    if unread > 0 {
        out.push_str(&paint(
            color,
            "2",
            &format!("{unread} agents not read yet\n"),
        ));
    }
    out.push_str(&paint(
        color,
        "2",
        "ag switchboard set --default --priority p1 changes one · ag switchboard follow \"tts priority\" --expect N brings agents back",
    ));
    text(&out)?;
    Ok(0)
}

fn print_default(receipt: &ag::defaults::DefaultReceipt, color: bool) -> Result<u8> {
    let mut out = String::new();
    for c in &receipt.changed {
        out.push_str(&format!(
            "{} {}  {} → {}\n",
            paint(color, "32", "✓"),
            c.setting,
            terminal_text(c.from.as_deref().unwrap_or("–")),
            terminal_text(&c.to),
        ));
    }
    if receipt.changed.is_empty() {
        out.push_str("already so\n");
    }
    out.push_str(&match (&receipt.shared, &receipt.error) {
        (Some(to), _) => format!("pushed to {to}: every node has it once it pulls"),
        (None, Some(error)) => paint(
            color,
            "31",
            &format!(
                "changed on this machine, but not pushed: {}",
                terminal_text(error)
            ),
        ),
        (None, None) => format!("on this machine only: {}", receipt.file),
    });
    text(&out)?;
    Ok(if receipt.error.is_some() { 3 } else { 0 })
}

/// What each agent was told and what it answered, then the totals.
fn print_receipts(receipt: &ag::switchboard::SendReceipt, color: bool) -> Result<()> {
    let mut out = String::new();
    for r in &receipt.receipts {
        out.push_str(&format!(
            "{} {}  {}  {}\n",
            if r.ok {
                paint(color, "32", "✓")
            } else {
                paint(color, "31", "✗")
            },
            paint(color, "1", &r.agent),
            terminal_text(&r.text),
            paint(
                color,
                "2",
                r.error
                    .as_deref()
                    .or(r.notices.first().map(String::as_str))
                    .unwrap_or("")
            )
        ));
    }
    out.push_str(&paint(
        color,
        "2",
        &format!(
            "{} sent · {} failed{}",
            receipt.sent,
            receipt.failed,
            match &receipt.undo {
                Some(id) => format!(" · undo: ag sessions undo {id}"),
                None => String::new(),
            }
        ),
    ));
    text(&out)
}

/// A session's context as `175k of 500k`: what it holds, and where it compacts.
fn context_text(context: &ag::sessions::Context) -> String {
    use ag::sessions::format_tokens;
    let held = context.tokens.map(format_tokens);
    let edge = context.compact_at.or(context.window).map(format_tokens);
    match (held, edge) {
        (Some(held), Some(edge)) => format!("{held} of {edge}"),
        (Some(held), None) => held,
        (None, Some(edge)) => format!("– of {edge}"),
        (None, None) => "–".into(),
    }
}

fn mail_delivery(mode: &str, state: &str, wake_at: Option<u64>, now: u64, color: bool) -> String {
    match wake_at {
        Some(at) => {
            let (style, label) = if at <= now {
                ("31", "overdue since")
            } else {
                ("32", "wake at")
            };
            paint(
                color,
                style,
                &format!("soon · {label} {}", ag::mail::rfc3339_ms(at)),
            )
        }
        None if mode == "soon" && state == "held" => {
            paint(color, "33", "soon · next turn (no timer)")
        }
        None => paint(color, if mode == "now" { "32" } else { "33" }, mode),
    }
}

fn print_mail(board: &ag::mail::MailBoard, all: bool, color: bool) -> Result<u8> {
    let now = ag::doctor::now_ms();
    let shown: Vec<&ag::mail::Mailbox> = board
        .mailboxes
        .iter()
        .filter(|m| all || m.pending > 0)
        .collect();
    let mut out = String::new();
    for node in &board.nodes {
        match node.state.as_str() {
            "error" => {
                out.push_str(&format!(
                    "{} {}  {}\n",
                    paint(color, "31", "✗"),
                    paint(color, "1", &node.host),
                    terminal_text(node.error.as_deref().unwrap_or("error"))
                ));
            }
            "offline" => {
                out.push_str(&paint(
                    color,
                    "2",
                    &format!(
                        "○ {}  offline · {}",
                        node.host,
                        node.error.as_deref().unwrap_or("")
                    ),
                ));
                out.push('\n');
            }
            _ if node.skipped > 0 => out.push_str(&format!(
                "{} · {} unreadable mailboxes\n",
                node.host, node.skipped
            )),
            _ => {}
        }
    }
    for mb in &shown {
        let dot = if mb.idle_pending {
            paint(color, "33", "●")
        } else if mb.working {
            paint(color, "32", "●")
        } else {
            paint(color, "2", "○")
        };
        let state = if mb.idle_pending {
            paint(color, "33", "idle")
        } else if mb.working {
            paint(color, "32", "working")
        } else {
            paint(color, "2", "idle")
        };
        let held_str = if mb.pending > 0 {
            let wait = mb
                .oldest_pending_at_ms
                .map(|t| format!(" · oldest {} ago", short_duration(now.saturating_sub(t))))
                .unwrap_or_default();
            paint(color, "33", &format!("{} held{wait}", mb.pending))
        } else {
            paint(color, "2", &format!("{} read", mb.read))
        };
        out.push_str(&format!(
            "{dot} {} {}  {}  {}\n",
            paint(color, "1", &mb.title),
            paint(color, "2", &mb.host),
            state,
            held_str,
        ));
        let preview_items: Vec<&ag::mail::MailItem> = if mb.pending > 0 {
            mb.items
                .iter()
                .filter(|i| i.state == "held")
                .take(3)
                .collect()
        } else {
            mb.items.iter().take(2).collect()
        };
        for item in preview_items {
            let delivery = mail_delivery(&item.deliver, &item.state, item.wake_at_ms, now, color);
            let id8: String = item.id.chars().take(8).collect();
            let who = item.from.as_deref().unwrap_or("unnamed");
            let first_line: String = item
                .text
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("")
                .trim()
                .chars()
                .take(96)
                .collect();
            let age = if item.at_ms > 0 {
                format!("{} ago", short_duration(now.saturating_sub(item.at_ms)))
            } else {
                String::new()
            };
            out.push_str(&format!(
                "    {} {} {}  {}  {}\n",
                paint(color, "2", &id8),
                delivery,
                paint(color, "2", &age),
                paint(color, "1", who),
                first_line,
            ));
        }
        if mb.pending > 3 {
            out.push_str(&paint(
                color,
                "2",
                &format!("    … {} more held", mb.pending - 3),
            ));
            out.push('\n');
        }
    }
    if shown.is_empty() {
        out.push_str(&paint(color, "2", "No unread held mail across the fleet."));
        out.push('\n');
    }
    out.push_str(&paint(
        color,
        "2",
        &format!(
            "{} idle with unread · {} held · {} active mailbox{}",
            board.idle_mailboxes,
            board.pending,
            board.mailboxes.len(),
            if board.mailboxes.len() == 1 { "" } else { "es" },
        ),
    ));
    text(&out)?;
    Ok(0)
}

fn print_mail_detail(msg: &ag::mail::MailMessageDetail, color: bool) -> Result<u8> {
    let delivery = mail_delivery(
        &msg.deliver,
        &msg.state,
        msg.wake_at_ms,
        ag::doctor::now_ms(),
        color,
    );
    let mut out = String::new();
    out.push_str(&format!(
        "{} {} ({})\n",
        paint(color, "1", &msg.session_title),
        paint(color, "2", &msg.session),
        if msg.working { "working" } else { "idle" }
    ));
    out.push_str(&format!("Task:     {}\n", msg.id));
    out.push_str(&format!(
        "From:     {}{}\n",
        msg.from.as_deref().unwrap_or("unnamed"),
        msg.from_url
            .as_deref()
            .map(|u| format!(" ({u})"))
            .unwrap_or_default()
    ));
    out.push_str(&format!("State:    {} · {delivery}\n", msg.state));
    out.push_str(&format!("Received: {}\n", ag::mail::rfc3339_ms(msg.at_ms)));
    if let Some(exp) = msg.expires_at_ms {
        out.push_str(&format!("Expires:  {}\n", ag::mail::rfc3339_ms(exp)));
    }
    out.push('\n');
    out.push_str(&msg.text);
    text(&out)?;
    Ok(0)
}

fn print_sessions(board: &ag::sessions::Sessions, color: bool) -> Result<u8> {
    let width = |text: &str| text.chars().count();
    let rows: Vec<[String; 6]> = board
        .sessions
        .iter()
        .map(|s| {
            if s.settings_pending {
                return [
                    s.title.clone(),
                    "…".into(),
                    "…".into(),
                    "…".into(),
                    "…".into(),
                    "…".into(),
                ];
            }
            let thoughts = match (
                &s.thoughts.style,
                s.commands.iter().any(|c| c == "thoughts"),
            ) {
                (_, false) => "–".to_owned(),
                (Some(style), _) if !style.is_empty() => {
                    format!("{} · {style}", s.thoughts.choice)
                }
                _ => s.thoughts.choice.clone(),
            };
            [
                s.title.clone(),
                s.model.clone().unwrap_or_else(|| "–".into()),
                s.thinking.clone().unwrap_or_else(|| "–".into()),
                if s.context_pending {
                    "…".into()
                } else {
                    context_text(&s.context)
                } + s.context.limit.map(|_| " · own limit").unwrap_or_default(),
                thoughts,
                // What it is to Cacophony: a visitor's project and id, a
                // managed agent's project.
                match &s.cacophony {
                    Some(c) if c.kind == "visiting" => format!("{} · {}", c.project, c.agent),
                    Some(c) if c.kind == "managed" => format!("{} · managed", c.project),
                    Some(c) => c.kind.clone(),
                    None => String::new(),
                },
            ]
        })
        .collect();
    let mut widths = [0usize; 5];
    for row in &rows {
        for (i, cell) in row.iter().take(5).enumerate() {
            widths[i] = widths[i].max(width(cell)).min(44);
        }
    }
    let pad = |text: &str, to: usize| {
        let cut: String = text.chars().take(to).collect();
        format!("{cut}{}", " ".repeat(to - width(&cut)))
    };
    let mut out = String::new();
    let mut at = 0;
    for node in &board.nodes {
        match node.state.as_str() {
            "none" => continue,
            "offline" => {
                out.push_str(&paint(
                    color,
                    "2",
                    &format!(
                        "○ {}  offline · {}",
                        node.host,
                        node.error.as_deref().unwrap_or("")
                    ),
                ));
                out.push('\n');
                continue;
            }
            "error" => {
                out.push_str(&format!(
                    "{} {}  {}\n",
                    paint(color, "31", "✗"),
                    paint(color, "1", &node.host),
                    terminal_text(node.error.as_deref().unwrap_or("error"))
                ));
                continue;
            }
            _ => {}
        }
        out.push_str(&format!(
            "{}  {}\n",
            paint(color, "1", &node.host),
            paint(color, "2", &format!("{} sessions", node.sessions))
        ));
        for (session, row) in board.sessions[at..at + node.sessions]
            .iter()
            .zip(&rows[at..at + node.sessions])
        {
            let line = format!(
                "  {} {}  {}  {}  {}  {}  {}",
                if session.working {
                    paint(color, "33", "●")
                } else {
                    " ".into()
                },
                paint(color, "1", &pad(&row[0], widths[0])),
                pad(&row[1], widths[1]),
                pad(&row[2], widths[2]),
                pad(&row[3], widths[3]),
                paint(color, "2", &pad(&row[4], widths[4])),
                paint(color, "2", &row[5]),
            );
            out.push_str(line.trim_end());
            out.push('\n');
        }
        at += node.sessions;
    }
    out.push_str(&paint(
        color,
        "2",
        &format!(
            "{} sessions · {} working",
            board.sessions.len(),
            board.working
        ),
    ));
    text(&out)?;
    Ok(0)
}

/// Who stopped short: failed runs, those stopped part-way, then those that
/// asked in words; the latest first in each.
fn print_stopped(board: &ag::sessions::Sessions, color: bool) -> Result<u8> {
    let now = ag::doctor::now_ms();
    let mut out = String::new();
    let mut rows: Vec<_> = board
        .sessions
        .iter()
        .filter_map(|s| s.stopped.as_ref().map(|stop| (s, stop)))
        .filter(|(_, stop)| !stop.seen)
        .collect();
    let order = |kind: &str| ["failed", "cut", "asked"].iter().position(|k| *k == kind);
    rows.sort_by_key(|(_, stop)| (order(&stop.kind), std::cmp::Reverse(stop.since_ms)));
    for (session, stop) in &rows {
        let minutes = now.saturating_sub(stop.since_ms) / 60_000;
        let since = match minutes {
            0..60 => format!("{minutes}m"),
            60..2880 => format!("{}h", minutes / 60),
            _ => format!("{}d", minutes / 1440),
        };
        out.push_str(&format!(
            "{} {}  {}  {}\n",
            match stop.kind.as_str() {
                "failed" => paint(color, "31", "✗"),
                "cut" => paint(color, "33", "■"),
                _ => paint(color, "36", "?"),
            },
            paint(color, "1", &format!("{}/{}", session.host, session.title)),
            terminal_text(&stop.why),
            paint(color, "2", &since),
        ));
        if !stop.said.is_empty() {
            out.push_str(&format!(
                "    {}\n",
                paint(color, "2", &format!("“{}”", stop.said))
            ));
        }
    }
    for node in board.nodes.iter().filter(|n| n.state == "error") {
        out.push_str(&format!(
            "{} {}  {}\n",
            paint(color, "31", "✗"),
            paint(color, "1", &node.host),
            terminal_text(node.error.as_deref().unwrap_or("error"))
        ));
    }
    let push = rows
        .iter()
        .filter(|(_, stop)| stop.next == "continue")
        .count();
    let seen = board.sessions.len() - rows.len();
    out.push_str(&paint(
        color,
        "2",
        &format!(
            "{} stopped short{}{}{}",
            rows.len(),
            match push {
                0 => String::new(),
                1 => " · 1 only needs a push".into(),
                n => format!(" · {n} only need a push"),
            },
            match seen {
                0 => String::new(),
                seen => format!(" · {seen} left as they are"),
            },
            match board.endings_pending {
                0 => String::new(),
                n => format!(" · {n} not read"),
            },
        ),
    ));
    text(&out)?;
    Ok(0)
}

fn print_loops(fleet: &ag::loops::FleetLoops, color: bool) -> Result<u8> {
    let now = ag::doctor::now_ms();
    let mut out = String::new();
    for node in &fleet.nodes {
        match node.state.as_str() {
            "none" => continue,
            "offline" => {
                out.push_str(&paint(
                    color,
                    "2",
                    &format!(
                        "○ {}  offline · {}",
                        node.host,
                        node.error.as_deref().unwrap_or("")
                    ),
                ));
                out.push('\n');
                continue;
            }
            "error" => {
                out.push_str(&format!(
                    "{} {}  {}\n",
                    paint(color, "31", "✗"),
                    paint(color, "1", &node.host),
                    terminal_text(node.error.as_deref().unwrap_or("error"))
                ));
                continue;
            }
            _ => {}
        }
        let count: usize = node.sessions.iter().map(|s| s.loops.len()).sum();
        out.push_str(&format!(
            "{} {}  {}\n",
            paint(color, if count > 0 { "36" } else { "2" }, "⟳"),
            paint(color, "1", &node.host),
            paint(
                color,
                "2",
                &format!(
                    "{count} live · {} sessions read{}",
                    node.read,
                    if node.unreadable > 0 {
                        format!(" · {} unreadable", node.unreadable)
                    } else {
                        String::new()
                    }
                )
            )
        ));
        for session in &node.sessions {
            let title = if session.title.is_empty() {
                &session.session_id
            } else {
                &session.title
            };
            out.push_str(&format!(
                "  {}{}  {}\n",
                paint(color, "1", title),
                if session.working {
                    paint(color, "33", " ●")
                } else {
                    String::new()
                },
                paint(color, "2", &session.cwd)
            ));
            for item in &session.loops {
                out.push_str(&format!(
                    "    #{:<3} {}  {}\n",
                    item.number,
                    paint(
                        color,
                        if item.kind == "goal" { "35" } else { "36" },
                        &loop_schedule(item, now)
                    ),
                    terminal_text(&item.prompt)
                ));
            }
        }
    }
    out.push_str(&paint(
        color,
        "2",
        &format!("{} loops · {} goals", fleet.loops, fleet.goals),
    ));
    text(&out)?;
    Ok(0)
}

fn clock(ms: u64) -> String {
    let total = ms / 1000;
    let (h, m, s) = (total / 3600, total % 3600 / 60, total % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}
fn host_line(kind: &str, host: &str, state: &str, count: usize, warnings: &[String]) -> String {
    format!(
        "[{kind}] [{host}] {state} · {count} {}{}",
        if kind == "audio" { "clips" } else { "images" },
        if warnings.is_empty() {
            String::new()
        } else {
            format!(" · {}", warnings.join("; "))
        }
    )
}
fn merge_gallery_args(outer: GalleryArgs, inner: Option<GalleryArgs>) -> GalleryArgs {
    match inner {
        Some(inner) => GalleryArgs {
            cache_dir: inner.cache_dir.or(outer.cache_dir),
            offline: inner.offline || outer.offline,
            no_open: inner.no_open || outer.no_open,
            checksum: inner.checksum || outer.checksum,
        },
        None => outer,
    }
}
fn write_new_file(output: &std::path::Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(output)?;
    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(output);
        return Err(error.into());
    }
    Ok(())
}
fn audio_command(
    service: &Service,
    selection: Selection,
    options: GalleryArgs,
    command: Option<AudioCommand>,
    as_json: bool,
) -> Result<u8> {
    match command {
        None | Some(AudioCommand::View(_)) | Some(AudioCommand::Pull(_)) => {
            let pull_only = matches!(command, Some(AudioCommand::Pull(_)));
            let options = merge_gallery_args(
                options,
                match command {
                    Some(AudioCommand::View(inner) | AudioCommand::Pull(inner)) => Some(inner),
                    _ => None,
                },
            );
            let result = service.audio_gallery(ag::gallery::GalleryInput {
                selection,
                cache_dir: options.cache_dir,
                offline: options.offline,
                checksum: options.checksum,
                confirmed: true,
            })?;
            let partial = result.hosts.iter().any(|host| {
                host.state == "unavailable" || host.invalid > 0 || !host.warnings.is_empty()
            });
            if as_json {
                json(&result)?;
            } else {
                for host in &result.hosts {
                    eprintln!(
                        "{}",
                        terminal_text(&host_line(
                            "audio",
                            &host.host,
                            &host.state,
                            host.clips,
                            &host.warnings
                        ))
                    );
                }
                text(&terminal_text(&format!(
                    "{} audio clips · {} · {}\n{}",
                    result.clips,
                    clock(result.duration_ms),
                    if options.offline {
                        "cached / offline"
                    } else {
                        "local fleet snapshot"
                    },
                    result.index.display()
                )))?;
                if !pull_only && !options.no_open {
                    ag::gallery::open_viewer(&result.index)?;
                }
            }
            Ok(if partial { 3 } else { 0 })
        }
        Some(AudioCommand::List { limit, agent }) => {
            let result = service.audio_list(ListInput {
                selection,
                limit,
                agent,
            })?;
            let partial = result.hosts.iter().any(|h| h.error.is_some());
            if as_json {
                json(&result)?;
            } else {
                let mut records = vec![];
                for host in &result.hosts {
                    if let Some(error) = &host.error {
                        eprintln!(
                            "[{}] {}",
                            terminal_text(&host.host),
                            terminal_text(&error.message)
                        );
                    }
                    if let Some(data) = &host.data {
                        for w in &data.warnings {
                            eprintln!("[{}] {}", terminal_text(&host.host), terminal_text(w));
                        }
                        records.extend(data.records.iter().map(|r| (&host.host, r)));
                    }
                }
                records.sort_by(|a, b| b.1.timestamp.cmp(&a.1.timestamp).then(a.0.cmp(b.0)));
                for (host, record) in records {
                    let name = record.text("title").unwrap_or(record.label());
                    text(&terminal_text(&format!(
                        "{} [{}] {} {}{} ({}{} bytes)",
                        record.timestamp,
                        host,
                        record.agent,
                        record.id,
                        if name.is_empty() {
                            String::new()
                        } else {
                            format!(" · {name}")
                        },
                        record
                            .number("durationMs")
                            .map(|ms| format!("{} · ", clock(ms)))
                            .unwrap_or_default(),
                        record.bytes
                    )))?;
                }
            }
            Ok(if partial { 3 } else { 0 })
        }
        Some(AudioCommand::Info { id }) => {
            json(service.audio_info(AudioInput { selection, id })?)?;
            Ok(0)
        }
        Some(AudioCommand::Get { id, output }) => {
            let bytes = service.audio_bytes(AudioInput { selection, id })?;
            write_new_file(&output, &bytes)?;
            if as_json {
                json(serde_json::json!({"path":output,"bytes":bytes.len()}))?;
            } else {
                text(&terminal_text(&format!(
                    "{} ({} bytes)",
                    output.display(),
                    bytes.len()
                )))?;
            }
            Ok(0)
        }
        Some(AudioCommand::Play {
            id,
            backend,
            server,
            sink,
            volume,
            start,
            cache_dir,
        }) => {
            let hosts = service.hosts(&selection)?;
            let root = ag::gallery::media_cache_path(
                &service.config,
                MediaKind::Audio,
                cache_dir.or(options.cache_dir).as_ref(),
            )?;
            // Prefer a verified synced copy; otherwise fetch from one node.
            let cached = hosts.iter().find_map(|host| {
                let archive = root
                    .join("hosts")
                    .join(ag::gallery::host_key(MediaKind::Audio, host))
                    .join("archive");
                store::verify_media(&archive, &id, MediaKind::Audio)
                    .ok()
                    .map(|(path, record)| (path, record, format!("cache:{}", host.name)))
            });
            let mut _temp = None;
            let (path, record, source) = match cached {
                Some(found) => found,
                None => {
                    if hosts.len() != 1 {
                        return Err(Error::Invalid(
                            "clip is not in the local audio cache; run ag audio pull or select one --host to fetch it".into(),
                        ));
                    }
                    let input = AudioInput {
                        selection: selection.clone(),
                        id: id.clone(),
                    };
                    let record = service.audio_info(input.clone())?;
                    let bytes = service.audio_bytes(input)?;
                    let extension = std::path::Path::new(&id)
                        .extension()
                        .and_then(|e| e.to_str())
                        .filter(|e| e.chars().all(|c| c.is_ascii_alphanumeric()))
                        .unwrap_or("bin")
                        .to_owned();
                    let mut temp = tempfile::Builder::new()
                        .prefix("ag-audio-")
                        .suffix(&format!(".{extension}"))
                        .tempfile()?;
                    temp.write_all(&bytes)?;
                    temp.as_file().sync_all()?;
                    let path = temp.path().to_path_buf();
                    _temp = Some(temp);
                    (path, record, format!("fetched:{}", hosts[0].name))
                }
            };
            let label = record
                .text("title")
                .map(str::to_owned)
                .or_else(|| (!record.label().is_empty()).then(|| record.label().to_owned()))
                .unwrap_or_else(|| id.clone());
            if !as_json {
                eprintln!(
                    "{}",
                    terminal_text(&format!("▶ {label} · {source} · Ctrl-C stops"))
                );
            }
            let (output, completed) = service.runtime.block_on(ag::audio_play::play(
                &path,
                &label,
                &ag::audio_play::PlayOptions {
                    backend,
                    server,
                    sink,
                    volume,
                    start_seconds: start,
                },
            ))?;
            let receipt = ag::audio_play::PlayReceipt {
                id,
                source,
                output,
                completed,
            };
            if as_json {
                json(&receipt)?;
            } else {
                text(&terminal_text(&format!(
                    "{} {label} via {}{}{}",
                    if completed { "played" } else { "stopped" },
                    receipt.output.backend,
                    receipt
                        .output
                        .sink
                        .as_deref()
                        .map(|s| format!(" · sink {s}"))
                        .unwrap_or_default(),
                    receipt
                        .output
                        .server
                        .as_deref()
                        .map(|s| format!(" · server {s}"))
                        .unwrap_or_default()
                )))?;
            }
            Ok(0)
        }
    }
}

fn execute(cli: Cli) -> Result<u8> {
    if let Commands::Completions { shell } = cli.command {
        clap_complete::generate(shell, &mut Cli::command(), "ag", &mut io::stdout());
        return Ok(0);
    }
    if let Commands::Config { command } = cli.command {
        let output = config::manager()
            .execute(
                cli.config.as_deref(),
                command.unwrap_or(ConfigCommand::Show),
            )
            .map_err(|e| Error::Config(e.to_string()))?;
        if cli.json {
            json(output.json)?;
        } else {
            print!("{}", output.human);
        }
        return Ok(0);
    }
    if let Commands::Node { command } = cli.command {
        return node(command);
    }
    let mut config = config::load(cli.config.as_deref())?;
    if let Some(path) = cli.tts_feed {
        config.paths.tts_feed = Some(path.clone());
        for host in &mut config.hosts {
            host.paths.tts_feed = Some(path.clone());
        }
    }
    if let Some(path) = cli.image_dir {
        config.paths.image_dir = Some(path.clone());
        for host in &mut config.hosts {
            host.paths.image_dir = Some(path.clone());
        }
    }
    if let Some(path) = cli.audio_dir {
        config.paths.audio_dir = Some(path.clone());
        for host in &mut config.hosts {
            host.paths.audio_dir = Some(path.clone());
        }
    }
    if let Some(path) = cli.mute_state {
        config.paths.tts_mute = Some(path.clone());
        for host in &mut config.hosts {
            host.paths.tts_mute = Some(path.clone());
        }
    }
    let service = Service::new(config, cli.config)?;
    let selection = Selection {
        hosts: cli.hosts,
        local: cli.local,
    };
    match cli.command {
        Commands::Hosts => {
            let hosts = service.hosts(&selection)?;
            if cli.json {
                json(hosts)?;
            } else {
                for host in hosts {
                    text(&terminal_text(&format!(
                        "{}\t{}\t{}",
                        host.name,
                        if host.local {
                            "local".into()
                        } else {
                            format!(
                                "{}@{}:{}",
                                host.username.as_deref().unwrap_or("(ssh default)"),
                                host.address,
                                host.port
                            )
                        },
                        host.command
                    )))?;
                }
            }
        }
        Commands::Tts { command } => {
            let output = SpeechOutput::new(cli.color);
            return match command {
                TtsCommand::Mute(types) => show_speech_control(
                    service.speech_mute(SpeechControlInput {
                        selection,
                        kinds: types.kinds(),
                        confirmed: true,
                    })?,
                    cli.json,
                ),
                TtsCommand::Unmute(types) => show_speech_control(
                    service.speech_unmute(SpeechControlInput {
                        selection,
                        kinds: types.kinds(),
                        confirmed: true,
                    })?,
                    cli.json,
                ),
                TtsCommand::Status => {
                    show_speech_control(service.speech_status(selection)?, cli.json)
                }
                TtsCommand::List(args) => {
                    finite_tts(&service, selection, args.limit, cli.json, &output)
                }
                TtsCommand::Tail {
                    lines,
                    no_follow: true,
                } => finite_tts(&service, selection, lines, cli.json, &output),
                TtsCommand::Tail {
                    lines,
                    no_follow: false,
                } => follow(&service, selection, lines, cli.json, &output),
            };
        }
        Commands::Image { command, options } => match command {
            None | Some(ImageCommand::View(_)) | Some(ImageCommand::Pull(_)) => {
                let pull_only = matches!(command, Some(ImageCommand::Pull(_)));
                let options = match command {
                    Some(ImageCommand::View(inner) | ImageCommand::Pull(inner)) => GalleryArgs {
                        cache_dir: inner.cache_dir.or(options.cache_dir),
                        offline: inner.offline || options.offline,
                        no_open: inner.no_open || options.no_open,
                        checksum: inner.checksum || options.checksum,
                    },
                    _ => options,
                };
                let result = service.image_gallery(ag::gallery::GalleryInput {
                    selection,
                    cache_dir: options.cache_dir,
                    offline: options.offline,
                    checksum: options.checksum,
                    confirmed: true,
                })?;
                let partial = result.hosts.iter().any(|host| {
                    host.state == "unavailable" || host.invalid > 0 || !host.warnings.is_empty()
                });
                if cli.json {
                    json(&result)?;
                } else {
                    for host in &result.hosts {
                        eprintln!(
                            "{}",
                            terminal_text(&format!(
                                "[{}] {} · {} images{}",
                                host.host,
                                host.state,
                                host.images,
                                if host.warnings.is_empty() {
                                    String::new()
                                } else {
                                    format!(" · {}", host.warnings.join("; "))
                                }
                            ))
                        );
                    }
                    text(&terminal_text(&format!(
                        "{} images · {}\n{}",
                        result.images,
                        if options.offline {
                            "cached / offline"
                        } else {
                            "local fleet snapshot"
                        },
                        result.index.display()
                    )))?;
                    if !pull_only && !options.no_open {
                        ag::gallery::open_viewer(&result.index)?;
                    }
                }
                return Ok(if partial { 3 } else { 0 });
            }
            Some(ImageCommand::List { limit, agent }) => {
                let result = service.image_list(ListInput {
                    selection,
                    limit,
                    agent,
                })?;
                let partial = result.hosts.iter().any(|h| h.error.is_some());
                if cli.json {
                    json(&result)?;
                } else {
                    let mut records = vec![];
                    for host in &result.hosts {
                        if let Some(error) = &host.error {
                            eprintln!(
                                "[{}] {}",
                                terminal_text(&host.host),
                                terminal_text(&error.message)
                            );
                        }
                        if let Some(data) = &host.data {
                            for w in &data.warnings {
                                eprintln!("[{}] {}", terminal_text(&host.host), terminal_text(w));
                            }
                            records.extend(data.records.iter().map(|r| (&host.host, r)));
                        }
                    }
                    records.sort_by(|a, b| b.1.timestamp.cmp(&a.1.timestamp).then(a.0.cmp(b.0)));
                    for (host, record) in records {
                        text(&terminal_text(&format!(
                            "{} [{}] {} {} ({} bytes)",
                            record.timestamp, host, record.agent, record.id, record.bytes
                        )))?;
                    }
                }
                return Ok(if partial { 3 } else { 0 });
            }
            Some(ImageCommand::Info { id }) => {
                json(service.image_info(ImageInput { selection, id })?)?
            }
            Some(ImageCommand::Get { id, output }) => {
                let bytes = service.image_bytes(ImageInput { selection, id })?;
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&output)?;
                if let Err(error) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
                    drop(file);
                    let _ = std::fs::remove_file(&output);
                    return Err(error.into());
                }
                if cli.json {
                    json(serde_json::json!({"path":output,"bytes":bytes.len()}))?;
                } else {
                    text(&terminal_text(&format!(
                        "{} ({} bytes)",
                        output.display(),
                        bytes.len()
                    )))?;
                }
            }
        },
        Commands::Audio { command, options } => {
            return audio_command(&service, selection, options, command, cli.json);
        }
        Commands::Canvas { command, options } => {
            return canvas_command(&service, selection, options, command, cli.json);
        }
        Commands::Sync {
            images,
            audio,
            offline,
            checksum,
            image_cache_dir,
            audio_cache_dir,
        } => {
            let kinds = [(images, MediaKind::Image), (audio, MediaKind::Audio)]
                .into_iter()
                .filter_map(|(selected, kind)| selected.then_some(kind))
                .collect();
            let receipt = service.sync(ag::gallery::SyncInput {
                phones_cached: false,
                selection,
                kinds,
                image_cache_dir,
                audio_cache_dir,
                offline,
                checksum,
                confirmed: true,
            })?;
            if cli.json {
                json(&receipt)?;
            } else {
                for (kind, error) in &receipt.errors {
                    eprintln!("[{kind}] {}", terminal_text(error));
                }
                let mode = if offline {
                    "cached / offline"
                } else {
                    "local fleet snapshot"
                };
                if let Some(r) = &receipt.images {
                    for h in &r.hosts {
                        eprintln!(
                            "{}",
                            terminal_text(&host_line(
                                "images",
                                &h.host,
                                &h.state,
                                h.images,
                                &h.warnings
                            ))
                        );
                    }
                    text(&terminal_text(&format!(
                        "{} images · {mode}\n{}",
                        r.images,
                        r.index.display()
                    )))?;
                }
                if let Some(r) = &receipt.audio {
                    for h in &r.hosts {
                        eprintln!(
                            "{}",
                            terminal_text(&host_line(
                                "audio",
                                &h.host,
                                &h.state,
                                h.clips,
                                &h.warnings
                            ))
                        );
                    }
                    text(&terminal_text(&format!(
                        "{} audio clips · {} · {mode}\n{}",
                        r.clips,
                        clock(r.duration_ms),
                        r.index.display()
                    )))?;
                }
            }
            return Ok(if receipt.partial() { 3 } else { 0 });
        }
        Commands::Choices { interval, command } => {
            return match command {
                None => {
                    if !(5..=3600).contains(&interval) {
                        return Err(Error::Invalid("--interval must be 5–3600 seconds".into()));
                    }
                    let targets = service.choice_targets(&selection)?;
                    service.runtime.block_on(ag::choices_tui::run(
                        service.config.clone(),
                        targets,
                        std::time::Duration::from_secs(interval),
                    ))?;
                    Ok(0)
                }
                Some(ChoicesCommand::List { all }) => {
                    let fleet = service.choices(ag::paratenic::ChoicesInput { selection, all })?;
                    if cli.json {
                        json(&fleet)?;
                        Ok(if fleet.nodes.iter().any(|n| n.state == "error") {
                            3
                        } else {
                            0
                        })
                    } else {
                        print_choices(&fleet, color_enabled(cli.color))
                    }
                }
                Some(ChoicesCommand::Answer {
                    node,
                    session,
                    request,
                    option,
                    text: reply,
                    answers,
                    response,
                    revision,
                    files,
                }) => {
                    let answers = answers
                        .map(|a| {
                            serde_json::from_str::<
                                std::collections::BTreeMap<String, serde_json::Value>,
                            >(&a)
                        })
                        .transpose()?
                        .unwrap_or_default();
                    let receipt = service.answer(ag::paratenic::AnswerInput {
                        host: node,
                        session,
                        request_id: request,
                        response: Some(response),
                        answers,
                        option,
                        text: reply,
                        revision,
                        confirmed: true,
                        files,
                    })?;
                    let accepted = matches!(receipt.state, ag::paratenic::AnswerState::Accepted);
                    if cli.json {
                        json(&receipt)?;
                    } else {
                        text(&terminal_text(
                            &format!(
                                "{:?}{}",
                                receipt.state,
                                receipt
                                    .reason
                                    .as_deref()
                                    .map(|r| format!(": {r}"))
                                    .unwrap_or_default()
                            )
                            .to_lowercase(),
                        ))?;
                    }
                    Ok(if accepted { 0 } else { 3 })
                }
                Some(ChoicesCommand::Media {
                    node,
                    session,
                    uri,
                    out,
                }) => {
                    let (bytes, mime) = service.choice_media(&node, &session, &uri)?;
                    std::fs::write(&out, &bytes)?;
                    let (path, size) = (out.display().to_string(), bytes.len());
                    if cli.json {
                        json(serde_json::json!({"path": path, "mime_type": mime, "size": size}))?;
                    } else {
                        text(&terminal_text(&format!("{path} ({mime}, {size} bytes)")))?;
                    }
                    Ok(0)
                }
            };
        }
        Commands::Switchboard { command } => {
            use ag::switchboard::{
                NarrateSpeech, SwitchboardInput, SwitchboardProbeInput, SwitchboardSendInput,
                SwitchboardSetInput, TtsSpeech,
            };
            let color = color_enabled(cli.color);
            let receipt = match command {
                None | Some(SwitchboardCommand::Repin) => {
                    let board = if command.is_some() {
                        service.switchboard_repin(SwitchboardInput { selection })?
                    } else {
                        service.switchboard(SwitchboardInput { selection })?
                    };
                    return if cli.json {
                        json(&board)?;
                        Ok(0)
                    } else {
                        print_switchboard(&board, color)
                    };
                }
                Some(SwitchboardCommand::Send {
                    agents,
                    exclusive,
                    source,
                    command,
                    args,
                }) => service.switchboard_send(SwitchboardSendInput {
                    selection,
                    agents,
                    command,
                    args: args.join(" "),
                    exclusive,
                    source,
                    confirmed: true,
                })?,
                Some(SwitchboardCommand::Defaults) => {
                    let board = service.switchboard(SwitchboardInput { selection })?;
                    return if cli.json {
                        json(&board.defaults)?;
                        Ok(0)
                    } else {
                        print_defaults(&board, color)
                    };
                }
                Some(SwitchboardCommand::Follow {
                    settings,
                    agents,
                    expect,
                }) => service.switchboard_set(SwitchboardSetInput {
                    selection,
                    agents,
                    follow: settings,
                    expect,
                    confirmed: true,
                    ..SwitchboardSetInput::default()
                })?,
                Some(SwitchboardCommand::Set {
                    default: true,
                    sink,
                    narrate_sink,
                    voice,
                    speed,
                    style,
                    prefix,
                    suffix,
                    choices,
                    rewrite,
                    priority,
                    narrate_phases,
                    narrate_speed,
                    narrate_style,
                    narrate_prefix,
                    narrate_suffix,
                    reasoning_summaries,
                    ..
                }) => {
                    let receipt = service.switchboard_default(&ag::defaults::DefaultInput {
                        tts: TtsSpeech {
                            voice,
                            speed,
                            style,
                            prefix,
                            suffix,
                            choices: choices.map(|c| c == "on"),
                            rewrite,
                            priority,
                        },
                        narrate: NarrateSpeech {
                            phases: narrate_phases,
                            speed: narrate_speed,
                            style: narrate_style,
                            prefix: narrate_prefix,
                            suffix: narrate_suffix,
                            reasoning_summaries: reasoning_summaries.map(|r| r == "on"),
                        },
                        sinks: ag::defaults::Sinks {
                            tts: sink,
                            narrate: narrate_sink,
                        },
                    })?;
                    return if cli.json {
                        json(&receipt)?;
                        Ok(if receipt.error.is_some() { 3 } else { 0 })
                    } else {
                        print_default(&receipt, color)
                    };
                }
                Some(SwitchboardCommand::Set {
                    agents,
                    voice,
                    speed,
                    style,
                    prefix,
                    suffix,
                    choices,
                    rewrite,
                    priority,
                    narrate_phases,
                    narrate_speed,
                    narrate_style,
                    narrate_prefix,
                    narrate_suffix,
                    reasoning_summaries,
                    ..
                }) => service.switchboard_set(SwitchboardSetInput {
                    selection,
                    agents,
                    follow: vec![],
                    expect: None,
                    tts: TtsSpeech {
                        voice,
                        speed,
                        style,
                        prefix,
                        suffix,
                        choices: choices.map(|c| c == "on"),
                        rewrite,
                        priority,
                    },
                    narrate: NarrateSpeech {
                        phases: narrate_phases,
                        speed: narrate_speed,
                        style: narrate_style,
                        prefix: narrate_prefix,
                        suffix: narrate_suffix,
                        reasoning_summaries: reasoning_summaries.map(|r| r == "on"),
                    },
                    confirmed: true,
                })?,
                Some(SwitchboardCommand::Probe { agents }) => {
                    service.switchboard_probe(SwitchboardProbeInput {
                        selection,
                        agents,
                        confirmed: true,
                    })?
                }
            };
            if cli.json {
                json(&receipt)?;
            } else {
                print_receipts(&receipt, color)?;
            }
            return Ok(if receipt.failed > 0 { 3 } else { 0 });
        }
        Commands::Loops { command } => {
            let (agent, number, action) = match command {
                None => {
                    let fleet = service.loops(ag::loops::LoopsInput { selection })?;
                    return if cli.json {
                        json(&fleet)?;
                        Ok(0)
                    } else {
                        print_loops(&fleet, color_enabled(cli.color))
                    };
                }
                Some(LoopsCommand::Stop { agent, number }) => (agent, number, "stop"),
                Some(LoopsCommand::Resume { agent, number }) => (agent, number, "resume"),
            };
            let receipt = service.loops_send(ag::loops::LoopsSendInput {
                selection,
                agent,
                number,
                action: action.into(),
                confirmed: true,
            })?;
            let failed = usize::from(!receipt.ok);
            let receipt = ag::switchboard::SendReceipt {
                sent: 1 - failed,
                failed,
                receipts: vec![receipt],
                undo: None,
            };
            if cli.json {
                json(&receipt)?;
            } else {
                print_receipts(&receipt, color_enabled(cli.color))?;
            }
            return Ok(if failed > 0 { 3 } else { 0 });
        }
        Commands::Sessions {
            command,
            full,
            rule,
        } => {
            use ag::sessions::{SessionsActInput, SessionsInput, SessionsSetInput};
            let color = color_enabled(cli.color);
            let act = |action: &str, sessions: Vec<String>, all: bool| SessionsActInput {
                selection: selection.clone(),
                sessions,
                all,
                action: action.to_owned(),
                confirmed: true,
                ..SessionsActInput::default()
            };
            // A change by rule is shown first: it is made once --expect says
            // how many there are.
            let looked = match &command {
                Some(
                    SessionsCommand::Set { rule, expect, .. }
                    | SessionsCommand::Send { rule, expect, .. }
                    | SessionsCommand::Stop { rule, expect, .. }
                    | SessionsCommand::KillJobs { rule, expect, .. }
                    | SessionsCommand::Archive { rule, expect, .. },
                ) if expect.is_none() => rule.clone(),
                _ => None,
            };
            if looked.is_some() {
                let board = service.sessions(SessionsInput {
                    selection,
                    rule: looked,
                    ..SessionsInput::default()
                })?;
                if cli.json {
                    json(&board)?;
                    return Ok(0);
                }
                let code = print_sessions(&board, color)?;
                text(&match board.sessions.len() {
                    0 => "Nothing to change.".to_owned(),
                    1 => "Nothing was changed. For this one, add --expect 1".to_owned(),
                    n => format!("Nothing was changed. For these {n}, add --expect {n}"),
                })?;
                return Ok(code);
            }
            let receipt = match command {
                None => {
                    let board = service.sessions(SessionsInput {
                        selection,
                        full,
                        stopped: false,
                        rule,
                    })?;
                    return if cli.json {
                        json(&board)?;
                        Ok(0)
                    } else {
                        print_sessions(&board, color)
                    };
                }
                Some(SessionsCommand::Set {
                    sessions,
                    all,
                    rule,
                    expect,
                    model,
                    thinking,
                    context,
                    compact,
                    thoughts,
                    thoughts_style,
                    cacophony,
                }) => service.sessions_set(SessionsSetInput {
                    selection,
                    sessions,
                    all,
                    rule,
                    expect,
                    model,
                    thinking,
                    context,
                    compact,
                    thoughts,
                    thoughts_style,
                    cacophony,
                    confirmed: true,
                })?,
                Some(SessionsCommand::Send {
                    sessions,
                    all,
                    rule,
                    expect,
                    queue,
                    text,
                }) => service.sessions_act(SessionsActInput {
                    rule,
                    expect,
                    text: Some(text.join(" ")),
                    when_busy: queue.then(|| "queue".to_owned()),
                    ..act("message", sessions, all)
                })?,
                Some(SessionsCommand::Stopped) => {
                    let board = service.sessions(SessionsInput {
                        selection,
                        stopped: true,
                        ..SessionsInput::default()
                    })?;
                    return if cli.json {
                        json(&board)?;
                        Ok(0)
                    } else {
                        print_stopped(&board, color)
                    };
                }
                Some(SessionsCommand::Continue { sessions, all }) => {
                    service.sessions_act(act("continue", sessions, all))?
                }
                Some(SessionsCommand::Leave { sessions, all }) => {
                    service.sessions_act(act("leave", sessions, all))?
                }
                Some(SessionsCommand::Stop {
                    sessions,
                    all,
                    rule,
                    expect,
                }) => service.sessions_act(SessionsActInput {
                    rule,
                    expect,
                    ..act("stop", sessions, all)
                })?,
                Some(SessionsCommand::KillJobs {
                    sessions,
                    all,
                    rule,
                    expect,
                }) => service.sessions_act(SessionsActInput {
                    rule,
                    expect,
                    ..act("jobs", sessions, all)
                })?,
                Some(SessionsCommand::Archive {
                    sessions,
                    rule,
                    expect,
                }) => service.sessions_act(SessionsActInput {
                    rule,
                    expect,
                    ..act("archive", sessions, false)
                })?,
                Some(SessionsCommand::Undo { id }) => service.sessions_act(SessionsActInput {
                    text: id,
                    ..act("undo", vec![], false)
                })?,
                Some(SessionsCommand::Rename { session, title }) => {
                    service.sessions_act(SessionsActInput {
                        title: Some(title.join(" ")),
                        ..act("rename", vec![session], false)
                    })?
                }
            };
            if cli.json {
                json(&receipt)?;
            } else {
                print_receipts(&receipt, color)?;
            }
            return Ok(if receipt.failed > 0 { 3 } else { 0 });
        }
        Commands::Mail { all, command } => {
            use ag::mail::{MailActInput, MailInput, MailShowInput};
            let color = color_enabled(cli.color);
            let receipt = match command {
                None => {
                    let board = service.mail(MailInput { selection })?;
                    return if cli.json {
                        json(&board)?;
                        Ok(0)
                    } else {
                        print_mail(&board, all, color)
                    };
                }
                Some(MailCommand::Show { session, task_id }) => {
                    let detail = service.mail_show(MailShowInput {
                        selection,
                        session,
                        task_id,
                    })?;
                    return if cli.json {
                        json(&detail)?;
                        Ok(0)
                    } else {
                        print_mail_detail(&detail, color)
                    };
                }
                Some(MailCommand::Wake {
                    sessions,
                    all_idle,
                    task,
                    note,
                }) => service.mail_act(MailActInput {
                    selection,
                    sessions,
                    all_idle,
                    action: "wake".into(),
                    task_id: task,
                    items: vec![],
                    note,
                    confirmed: true,
                })?,
                Some(MailCommand::Cancel {
                    sessions,
                    task,
                    all_held,
                }) => service.mail_act(MailActInput {
                    selection,
                    sessions,
                    all_idle: false,
                    action: if all_held { "cancel_all" } else { "cancel" }.into(),
                    task_id: task,
                    items: vec![],
                    note: None,
                    confirmed: true,
                })?,
            };
            if cli.json {
                json(&receipt)?;
            } else {
                print_receipts(&receipt, color)?;
            }
            return Ok(if receipt.failed > 0 { 3 } else { 0 });
        }
        Commands::Doctor => {
            let report = service.doctor(ag::doctor::DoctorInput { selection })?;
            return if cli.json {
                json(&report)?;
                Ok(if report.status == ag::doctor::Status::Error {
                    3
                } else {
                    0
                })
            } else {
                print_doctor(&report, color_enabled(cli.color))
            };
        }
        Commands::Keys {
            dash,
            mic,
            board,
            list,
        } => {
            let mut config = service.config.keys.clone();
            config.dash = dash.unwrap_or(config.dash);
            config.mic = mic.unwrap_or(config.mic);
            config.board = board.unwrap_or(config.board);
            if !list {
                if cli.json {
                    return Err(Error::Invalid(
                        "ag keys runs until it is stopped: --json goes with --list".into(),
                    ));
                }
                service.runtime.block_on(ag::keys::run(config))?;
                return Ok(0);
            }
            let seats = service.runtime.block_on(ag::keys::list(&config))?;
            if cli.json {
                json(
                    seats
                        .iter()
                        .enumerate()
                        .filter_map(|(i, seat)| Some((i, seat.as_ref()?)))
                        .map(|(i, seat)| serde_json::json!({"key_index": i, "seat": seat}))
                        .collect::<Vec<_>>(),
                )?;
                return Ok(0);
            }
            for (i, seat) in seats.iter().enumerate() {
                let Some(seat) = seat else { continue };
                println!(
                    "{:>3}  row {} key {:<2}  {:<15}  {}",
                    i + 1,
                    i / 10 + 1,
                    i % 10 + 1,
                    seat.look.name(),
                    ag::terminal_text(&seat.title)
                );
            }
        }
        Commands::Dash {
            bind,
            access,
            public_origin,
            token_file,
            no_open,
            no_images,
            no_audio,
            no_tts,
            tts_lines,
            cache_dir,
            audio_cache_dir,
            refresh,
            image_refresh,
            no_canvases,
            no_switchboard,
            no_sessions,
            no_mail,
            canvas_refresh,
            canvas_cache_dir,
            answers,
        } => {
            let bind = match bind {
                Some(bind) => bind,
                None => service
                    .config
                    .dash
                    .bind
                    .parse()
                    .map_err(|_| Error::Config("dash.bind".into()))?,
            };
            let refresh = refresh.unwrap_or(service.config.dash.refresh_seconds);
            let image_refresh = image_refresh.unwrap_or(service.config.dash.image_refresh_seconds);
            let canvas_refresh =
                canvas_refresh.unwrap_or(service.config.dash.canvas_refresh_seconds);
            if !(10..=86_400).contains(&refresh)
                || !(30..=86_400).contains(&image_refresh)
                || !(30..=86_400).contains(&canvas_refresh)
            {
                return Err(Error::Invalid(
                    "refresh 10–86400s, image and canvas refresh 30–86400s".into(),
                ));
            }
            let targets = service.node_targets(&selection)?;
            let tts_lines = tts_lines.unwrap_or(service.config.dash.tts_lines);
            ag::store::check_limit(tts_lines)?;
            let options = ag::dash::DashOptions {
                selection,
                bind,
                public_origin: public_origin.or_else(|| service.config.dash.public_origin.clone()),
                access: access.unwrap_or(service.config.dash.access),
                token_file: token_file
                    .or_else(|| service.config.dash.token_file.clone())
                    .map(|p| config::expand_home(&p))
                    .transpose()?,
                refresh: std::time::Duration::from_secs(refresh),
                image_refresh: std::time::Duration::from_secs(image_refresh),
                images: !no_images,
                audio: !no_audio && service.config.dash.audio,
                tts: !no_tts && service.config.dash.tts,
                tts_lines,
                cache_dir,
                audio_cache_dir,
                canvases: !no_canvases
                    && service.config.dash.canvases
                    && service.config.canvases.enabled,
                canvas_refresh: std::time::Duration::from_secs(canvas_refresh),
                canvas_cache_dir,
                switchboard: !no_switchboard && service.config.switchboard.enabled,
                sessions: !no_sessions && service.config.sessions.enabled,
                mail: !no_mail && service.config.mail.enabled,
                answers: answers
                    .as_deref()
                    .map(ag::answers::AnswersConfig::load)
                    .transpose()?,
            };
            let as_json = cli.json;
            service.runtime.block_on(ag::dash::run(service.config.clone(), targets, options, |started| {
                if as_json {
                    let _ = json(serde_json::json!({"url": started.url, "address": started.address.to_string(), "access": started.access, "token_file": started.token_file}));
                } else {
                    let _ = text(&format!("ag dash · {}\nCtrl-C to stop", started.url));
                    if started.access == "open" {
                        let _ = text("Open: no token (loopback/tailnet listener; --access token to require one)");
                    }
                    if let Some(path) = &started.token_file {
                        let _ = text(&format!("Access token: {} (append ?token=<token> on first visit)", terminal_text(&path.display().to_string())));
                    }
                }
                if !no_open && !as_json {
                    if let Err(error) = ag::gallery::open_viewer(std::path::Path::new(&started.url)) {
                        eprintln!("ag: {}", terminal_text(&error.to_string()));
                    }
                }
            }))?;
        }
        Commands::Tools => json(service::router().tool_metadata())?,
        Commands::Call { tool, input } => {
            if input.len() > MAX_RECORD_BYTES {
                return Err(Error::Limit("input exceeds 8 MiB".into()));
            }
            let result =
                service::router().call_tool(&service, &tool, serde_json::from_str(&input)?);
            let failed = result.is_error();
            raw_json(&result)?;
            return Ok(if failed { 1 } else { 0 });
        }
        Commands::Mcp { .. } => service::server()
            .serve_stdio(&service)
            .map_err(|e| Error::Transport(e.to_string()))?,
        _ => unreachable!(),
    }
    Ok(0)
}
fn main() {
    let cli = Cli::parse();
    let as_json = cli.json
        || matches!(
            cli.command,
            Commands::Node {
                command: NodeCommand::TtsList { .. }
                    | NodeCommand::TtsMute { .. }
                    | NodeCommand::TtsUnmute { .. }
                    | NodeCommand::TtsStatus { .. }
                    | NodeCommand::ImageList { .. }
                    | NodeCommand::ImageInfo { .. }
                    | NodeCommand::AudioList { .. }
                    | NodeCommand::AudioInfo { .. }
            } | Commands::Call { .. }
        );
    let code = match execute(cli) {
        Ok(code) => code,
        Err(Error::Io(e)) if e.kind() == io::ErrorKind::BrokenPipe => 0,
        Err(error) => {
            if as_json {
                let _ = raw_json(&JsonEnvelope::<serde_json::Value>::error(
                    JsonError::from_error(&error),
                ));
            } else {
                eprintln!("ag: {}", terminal_text(&error.to_string()));
            }
            1
        }
    };
    std::process::exit(code.into());
}
