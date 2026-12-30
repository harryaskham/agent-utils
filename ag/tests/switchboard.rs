//! The speech switchboard at the process boundary: the `ag` binary (CLI and
//! dash) against an in-process fake pi-daemon speaking `/chord`, and a fake
//! `pactl`. No real daemon, Pulse server, Pi settings or operator state is
//! touched; every test has its own HOME, state and config.
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::TempDir;

#[path = "support/fake_ahp.rs"]
mod fake_ahp;
use fake_ahp::{Fake, TOKEN};

const BIN: &str = env!("CARGO_BIN_EXE_ag");
const SERVER: &str = "127.0.0.1:4713";

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

/// The fleet's Pulse server as `pactl -f json` shows it: the agents' sinks,
/// two microphones, one speech stream of `alpha one` and another client's.
fn pactl_script(log: &std::path::Path) -> String {
    let list = json!({
        "sinks": [
            {"index": 1, "name": "vsink_tts", "description": "Agent TTS", "state": "RUNNING"},
            {"index": 2, "name": "vsink_narrate", "state": "IDLE"},
            {"index": 3, "name": "vsink_call", "state": "SUSPENDED"},
            {"index": 4, "name": "vsink_music", "state": "RUNNING"},
        ],
        "sources": [
            {"index": 10, "name": "source.bt", "state": "SUSPENDED"},
            {"index": 11, "name": "source.phone", "state": "RUNNING"},
            {"index": 12, "name": "vsink_music.monitor", "state": "IDLE"},
        ],
        "sink_inputs": [
            {"driver": "protocol-native.c", "sink": 1, "mute": false, "corked": false,
             "properties": {"application.name": "/tts:alpha-one", "application.process.host": "alpha"}},
            {"driver": "protocol-native.c", "sink": 4, "properties": {"application.name": "player"}},
        ],
        "source_outputs": [
            {"driver": "protocol-native.c", "source": 10,
             "properties": {"application.name": "/call:on-a-call", "application.process.host": "alpha"}},
        ],
    });
    let info = json!({"default_sink_name": "vsink_music", "default_source_name": "source.phone"});
    format!(
        "#!/bin/sh\necho \"$*\" >> '{log}'\n[ \"$2\" = '{SERVER}' ] || {{ echo 'Connection failure: Connection refused' >&2; exit 1; }}\ncase \"$5\" in\n  list) cat <<'JSON'\n{list}\nJSON\n  ;;\n  info) cat <<'JSON'\n{info}\nJSON\n  ;;\n  *) exit 2 ;;\nesac\n",
        log = log.display(),
    )
}

struct Fixture {
    temp: TempDir,
    config: PathBuf,
    fake: Arc<Mutex<Fake>>,
    pactl_log: PathBuf,
}

impl Fixture {
    /// One node, `alpha`, whose pi-daemon is the fake; `extra` is merged over
    /// the fake's defaults.
    fn new(extra: Fake) -> Self {
        let now = now_ms();
        let hour = 3_600_000;
        let row = |id: &str, title: &str, profile: &str, age: u64, working: bool| {
            json!({"id": id, "name": null, "title": title, "profile": profile, "cwd": format!("/work/{title}"),
                   "activeAt": now - age, "liveWork": working, "isArchived": false})
        };
        let (daemon, fake) = fake_ahp::fake_host_with(Fake {
            pi_daemon: true,
            bridge: Some(false),
            chord_sessions: vec![
                row("chord-a", "alpha one", "personal", 1_000, true),
                row("chord-b", "beta two", "personal", 60_000, false),
                row(
                    "alpha-caco-dev-0",
                    "alpha-caco-dev-0",
                    "cacophony",
                    120_000,
                    false,
                ),
                // Both idle agents are listed, including the one without a call.
                row("chord-c", "on a call", "personal", 3 * hour, false),
                row("chord-d", "long idle", "personal", 720 * hour, false),
                json!({"id": "chord-e", "title": "archived", "profile": "personal", "activeAt": now, "isArchived": true}),
            ],
            speech: vec![
                (
                    "chord-d".into(),
                    json!({"tts":{"enabled":false}, "narrate":{"enabled":false}}),
                ),
                (
                    "chord-b".into(),
                    json!({"version": 1, "tts": {"enabled": false, "speech": {}, "routing": {"focus": false, "solo": false}},
                       "narrate": {"enabled": true, "sink": "vsink_music"}}),
                ),
            ],
            voice: vec![(
                "chord-c".into(),
                json!({"settings": {}, "seq": 4, "call": {
                    "number": 1, "kind": "call", "mode": "vad", "startedAt": now - hour, "phase": "listening",
                    "talking": false, "muted": false, "sent": 2, "end": null, "label": "on-a-call",
                    "input": {"device": "source.bt"},
                    "overlay": {"alias": "bt", "voice": {"source": "source.bt"}, "output": {"sink": "vsink_call", "tts": true}}}}),
            )],
            ..extra
        });
        let temp = tempfile::tempdir().unwrap();
        let token = temp.path().join("token");
        std::fs::write(&token, format!("{TOKEN}\n")).unwrap();
        let pactl = temp.path().join("fake-pactl");
        let pactl_log = temp.path().join("pactl.log");
        std::fs::write(&pactl, pactl_script(&pactl_log)).unwrap();
        std::fs::set_permissions(&pactl, PermissionsExt::from_mode(0o755)).unwrap();
        // Pi's settings here: pi-client's hosts and the fleet's speech defaults.
        let pi_settings = temp.path().join("pi-settings.json");
        std::fs::write(
            &pi_settings,
            json!({
                "client": {"tokenFile": token.display().to_string(), "hosts": [{"name": "alpha", "url": format!("ws://{daemon}")}]},
                "agentUtils": {
                    "tts": {"enabled": {"$boolCommand": "true"}, "backend": "pulse", "server": SERVER, "device": "vsink_tts"},
                    "narrate": {"sink": "vsink_narrate"},
                    "choice": {"sink": "vsink_tts"},
                    "voice": {"aliases": {"bt": "source=source.bt sink=vsink_call pan=0"}},
                },
            })
            .to_string(),
        )
        .unwrap();
        let config = temp.path().join("config.yaml");
        std::fs::write(
            &config,
            format!(
                "version: 1\nparatenic:\n  enabled: false\npi_daemon:\n  settings: {}\n  bridge: false\nswitchboard:\n  pactl: {}\nhosts:\n  - name: alpha\n    address: alpha\n",
                pi_settings.display(),
                pactl.display()
            ),
        )
        .unwrap();
        Self {
            temp,
            config,
            fake,
            pactl_log,
        }
    }
    fn command(&self) -> Command {
        let mut command = Command::new(BIN);
        command
            .env("HOME", self.temp.path())
            .env("XDG_STATE_HOME", self.temp.path().join("state"))
            .env("XDG_CONFIG_HOME", self.temp.path().join("xdg"))
            .env("XDG_CACHE_HOME", self.temp.path().join("cache"))
            .env_remove("PI_AGENT_UTILS_STATE_DIR")
            .env_remove("AG_STATE_DIR")
            .env_remove("PI_CODING_AGENT_DIR")
            .env_remove("PULSE_SERVER")
            .env_remove("AG_CONFIG")
            .arg("--config")
            .arg(&self.config);
        command
    }
    fn json(&self, args: &[&str]) -> (i32, Value) {
        let out = self.command().arg("--json").args(args).output().unwrap();
        let value = serde_json::from_slice(&out.stdout).unwrap_or_else(|_| {
            panic!(
                "non-JSON stdout for {args:?}: {}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            )
        });
        (out.status.code().unwrap_or(-1), value)
    }
    fn submits(&self) -> Vec<(String, String)> {
        std::mem::take(&mut self.fake.lock().unwrap().submits)
    }
    fn roster(&self) -> PathBuf {
        self.temp.path().join("state/ag/switchboard-roster.json")
    }
}

fn agent<'a>(board: &'a Value, title: &str) -> &'a Value {
    board["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["title"] == title)
        .unwrap_or_else(|| panic!("no agent {title} in {board}"))
}
fn port<'a>(board: &'a Value, list: &str, name: &str) -> &'a Value {
    board[list]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["name"] == name)
        .unwrap_or_else(|| panic!("no {name} in {list}"))
}
fn pair(owned: &[(String, String)]) -> Vec<(&str, &str)> {
    owned
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect()
}

#[test]
fn watched_board_budgets_voice_and_speech_together() {
    let fixture = Fixture::new(Fake::default());
    fixture.fake.lock().unwrap().chord_sessions.extend(
        (0..300)
            .map(|i| json!({"id":format!("idle-{i}"),"title":format!("idle-{i}"), "activeAt":1})),
    );
    let (_server, addr) = dash(&fixture, &[]);
    let first = get_json(addr, "/api/switchboard?fresh=1");
    let rows = first["agents"].as_array().unwrap();
    assert_eq!(rows.len(), 305);
    assert_eq!(
        rows.iter()
            .filter(|a| a["settings_pending"] == true)
            .count(),
        289
    );
    let fake = fixture.fake.lock().unwrap();
    assert_eq!(fake.documents["agent-utils.voice"], 16);
    assert_eq!(fake.documents["pi-daemon.module-state"], 16);
}

#[test]
fn a_board_left_open_leaves_a_quiet_session_closed_until_its_row_says_it_changed() {
    let fixture = Fixture::new(Fake::default());
    {
        let mut fake = fixture.fake.lock().unwrap();
        fake.voice.clear();
        fake.chord_sessions = (0..10)
            .map(|i| json!({"id":format!("idle-{i}"),"title":format!("idle-{i}"),"activeAt":1,"changedAt":1}))
            .collect();
    }
    let (_server, addr) = dash(&fixture, &[]);
    let read = || get_json(addr, "/api/switchboard?fresh=1");
    let opened = || fixture.fake.lock().unwrap().documents.clone();
    read();
    let before = opened();
    assert_eq!(before["agent-utils.voice"], 10);
    for _ in 0..12 {
        read();
    }
    assert_eq!(opened(), before);
    // A `/tts` typed in the idle session moves `changedAt` alone.
    fixture.fake.lock().unwrap().chord_sessions[7]["changedAt"] = json!(2);
    read();
    assert_eq!(opened()["agent-utils.voice"], 11);
}

/// bd-ed5f09: whatever view is asked for, however often, a phone is read when a person
/// opens it, asks or tells one of its agents something, and at the quarters of the hour.
#[test]
fn a_view_asked_for_again_and_again_lets_a_phone_rest() {
    let fixture = Fixture::new(Fake::default());
    let mut config = ag::config::manager()
        .load(Some(&fixture.config))
        .unwrap()
        .config;
    config.hosts[0].username = Some("nix-on-droid".into());
    ag::config::manager()
        .save(&fixture.config, &config)
        .unwrap();
    // At a quarter the phone is read, as it should be: not during this test.
    let quarter = Duration::from_millis(900_000 - now_ms() % 900_000);
    if quarter < Duration::from_secs(60) {
        std::thread::sleep(quarter + Duration::from_secs(1));
    }
    let (_server, addr) = dash(&fixture, &[]);
    let asked = || fixture.fake.lock().unwrap().lists;
    let settled = || {
        std::thread::sleep(Duration::from_millis(1_500));
        asked()
    };
    for (view, rows) in [
        ("/api/switchboard", "agents"),
        ("/api/sessions", "sessions"),
        ("/api/mail", "nodes"),
    ] {
        let shown = || get_json(addr, view)[rows].as_array().unwrap().len();
        let all = shown();
        assert!(all > 0, "{view}: the first read has the phone");
        let before = settled();
        for _ in 0..5 {
            assert_eq!(shown(), all, "{view}: shown as last read");
            std::thread::sleep(Duration::from_millis(200));
        }
        assert_eq!(settled(), before, "{view}: the phone sleeps on");
        // Somebody opens the view, and leaves it open.
        let stream = format!("{view}/events");
        let mut open = TcpStream::connect(addr).unwrap();
        write!(open, "GET {stream} HTTP/1.1\r\nHost: {addr}\r\n\r\n").unwrap();
        assert_eq!(settled(), before + 1, "{view}: opening it reads the phone");
        std::thread::sleep(Duration::from_secs(4));
        assert_eq!(asked(), before + 1, "{view}: once");
        drop(open);
        get_json(addr, &format!("{view}?fresh=1"));
        assert_eq!(asked(), before + 2, "{view}: so does asking for it");
    }
    // Something said to an agent on it.
    let before = settled();
    let headers = ["x-ag-dash: 1", &format!("Origin: http://{addr}")];
    let send = json!({"agents": ["alpha/chord-b"], "command": "tts", "args": "on"});
    let (status, body) = http(addr, "POST", "/api/switchboard/send", &headers, Some(&send));
    assert_eq!(status, 200, "{body}");
    assert!(asked() > before);
}

/// bd-ed5f09: a client that waited six seconds for a read of ten asked every node again each
/// time it tried, and never had an answer.
#[test]
fn a_read_goes_on_when_whoever_asked_gives_up() {
    let fixture = Fixture::new(Fake {
        slow_list: Duration::from_millis(1_500),
        ..Fake::default()
    });
    let (_server, addr) = dash(&fixture, &["--no-mail"]);
    // The first round of loops.
    std::thread::sleep(Duration::from_secs(3));
    let before = fixture.fake.lock().unwrap().lists;
    for view in ["/api/switchboard", "/api/sessions"] {
        let mut client = TcpStream::connect(addr).unwrap();
        write!(client, "GET {view} HTTP/1.1\r\nHost: {addr}\r\n\r\n").unwrap();
        std::thread::sleep(Duration::from_millis(300));
        drop(client);
    }
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(fixture.fake.lock().unwrap().lists, before + 2);
    for (view, rows) in [
        ("/api/switchboard", "agents"),
        ("/api/sessions", "sessions"),
    ] {
        let asked = std::time::Instant::now();
        let read = get_json(addr, view);
        assert!(asked.elapsed() < Duration::from_secs(1), "{view}");
        assert_eq!(read[rows].as_array().unwrap().len(), 5, "{view}");
    }
}

#[test]
fn roster_keeps_every_agent_past_512_even_after_a_restart() {
    let fixture = Fixture::new(Fake::default());
    fixture
        .fake
        .lock()
        .unwrap()
        .chord_sessions
        .extend((0..520).map(|i| {
            json!({
                "id":format!("idle-{i}"), "title":format!("idle-{i}"), "activeAt":1
            })
        }));
    for _ in 0..2 {
        let (code, board) = fixture.json(&["switchboard"]);
        assert_eq!(code, 0);
        let agents = board["data"]["agents"].as_array().unwrap();
        assert_eq!(agents.len(), 525);
        assert_eq!(agents[524]["slot"], 525);
        assert_eq!(agents[524]["fresh"], false);
    }
}

#[test]
fn a_view_opened_after_a_pause_shows_everyone_at_once() {
    let fixture = Fixture::new(Fake::default());
    let (_server, address) = dash(&fixture, &[]);
    let views = [
        ("/api/switchboard?fresh=1", "agents"),
        ("/api/sessions?fresh=1", "sessions"),
        ("/api/mail?fresh=1", "mailboxes"),
    ];
    let read = |(path, rows): (&str, &str)| {
        let view = get_json(address, path);
        assert_eq!(view["nodes"][0]["state"], "ok", "{path}: {view}");
        view[rows].as_array().map(Vec::len)
    };
    let before = views.map(read);
    assert_eq!(before[0], Some(5));
    // Nobody watched for a while: pi-daemon closed the kept connections.
    fixture.fake.lock().unwrap().hung_up += 1;
    assert_eq!(views.map(read), before);
}

#[test]
fn the_board_lists_sinks_microphones_and_each_live_sessions_routes() {
    let fixture = Fixture::new(Fake::default());
    let (code, listed) = fixture.json(&["switchboard"]);
    assert_eq!(code, 0, "{listed}");
    let board = &listed["data"];
    assert_eq!(board["servers"], json!([{"server": SERVER, "state": "ok"}]));
    assert_eq!(board["nodes"][0]["state"], "ok");

    // All unarchived sessions. In roster order: on a
    // call first, then working, then most recently active.
    let titles: Vec<&str> = board["agents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["title"].as_str().unwrap())
        .collect();
    assert_eq!(
        titles,
        [
            "on a call",
            "alpha one",
            "beta two",
            "alpha-caco-dev-0",
            "long idle"
        ],
        "only the archived session is left out"
    );
    let slots: Vec<u64> = board["agents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["slot"].as_u64().unwrap())
        .collect();
    assert_eq!(slots, [1, 2, 3, 4, 5]);
    assert_eq!(agent(board, "long idle")["tts"]["basis"], "set");

    // Nothing saved: the fleet's defaults, marked as assumed; its speech
    // stream is open on the server.
    let one = agent(board, "alpha one");
    assert_eq!(one["key"], "alpha/chord-a");
    assert_eq!(
        one["tts"],
        json!({"on": true, "port": format!("{SERVER}/vsink_tts"), "basis": "assumed", "live": true, "muted": false})
    );
    assert_eq!(one["narrate"]["port"], format!("{SERVER}/vsink_narrate"));
    assert_eq!(one["working"], true);
    // Saved settings: /tts off, narration on a sink of its own.
    let two = agent(board, "beta two");
    assert_eq!(
        (&two["tts"]["on"], &two["tts"]["basis"]),
        (&json!(false), &json!("set"))
    );
    assert_eq!(two["narrate"]["port"], format!("{SERVER}/vsink_music"));
    // A managed agent is taken as silent.
    let managed = agent(board, "alpha-caco-dev-0");
    assert_eq!(
        (
            &managed["tts"]["on"],
            &managed["narrate"]["on"],
            &managed["tts"]["basis"]
        ),
        (&json!(false), &json!(false), &json!("assumed"))
    );
    // A live call: its microphone, and its own output carries the speech.
    let call = &agent(board, "on a call")["call"];
    assert_eq!(call["kind"], "call");
    assert_eq!(call["phase"], "listening");
    assert_eq!(call["alias"], "bt");
    assert_eq!(call["source"], format!("{SERVER}/source.bt"));
    assert_eq!(call["sink"], format!("{SERVER}/vsink_call"));
    assert_eq!(call["live"], true, "its capture stream is open");
    assert_eq!(agent(board, "on a call")["tts"]["basis"], "call");

    // Sinks: configured roles first, with who is routed and who speaks now.
    let tts = port(board, "sinks", "vsink_tts");
    assert_eq!(tts["roles"], json!(["tts", "choices"]));
    assert_eq!(
        (&tts["state"], &tts["routes"], &tts["live"]),
        (&json!("running"), &json!(1), &json!(1))
    );
    assert_eq!(
        port(board, "sinks", "vsink_call")["roles"],
        json!(["call:bt"])
    );
    let music = port(board, "sinks", "vsink_music");
    assert_eq!(music["others"], json!(["player"]));
    assert_eq!(music["pinned"], true, "in use by a session");
    let sources: Vec<&str> = board["sources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        sources,
        ["source.bt", "source.phone"],
        "monitors are not microphones"
    );
    assert_eq!(board["aliases"][0]["source"], format!("{SERVER}/source.bt"));
    assert_eq!((&board["routed"], &board["calls"]), (&json!(3), &json!(1)));

    // Read with the daemon's bearer over /chord, and pactl against the server.
    {
        let fake = fixture.fake.lock().unwrap();
        assert!(
            fake.auth
                .iter()
                .all(|a| a.as_deref() == Some(&format!("Bearer {TOKEN}")))
        );
        assert!(
            fake.protocols
                .iter()
                .all(|p| p.as_deref() == Some("pi-daemon.chord.v1"))
        );
        assert!(fake.submits.is_empty(), "reading sends no command");
    }
    let pactl = std::fs::read_to_string(&fixture.pactl_log).unwrap();
    assert!(
        pactl.contains(&format!("-s {SERVER} -f json list")),
        "{pactl}"
    );

    // The roster is kept privately, and holds its order.
    let roster = fixture.roster();
    assert_eq!(
        std::fs::metadata(&roster).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let saved: Value = serde_json::from_slice(&std::fs::read(&roster).unwrap()).unwrap();
    assert_eq!(saved["keys"][0], "alpha/chord-c");
    assert_eq!(saved["pinned"], 5);

    // The text view names each route.
    let out = fixture
        .command()
        .args(["--color", "never", "switchboard"])
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "{text}");
    assert!(text.contains("tts→vsink_tts?"), "{text}");
    assert!(text.contains("call listening←source.bt"), "{text}");
}

#[test]
fn commands_reach_the_named_agents_and_the_board_follows() {
    let fixture = Fixture::new(Fake::default());
    // By title, and by roster slot (2 is alpha one).
    let (code, sent) = fixture.json(&["switchboard", "send", "-a", "alpha one", "tts", "off"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        (&sent["data"]["sent"], &sent["data"]["failed"]),
        (&json!(1), &json!(0))
    );
    assert_eq!(
        sent["data"]["receipts"][0]["notices"][0],
        "tts:off · scope:session"
    );
    assert_eq!(pair(&fixture.submits()), [("chord-a", "/tts off")]);
    let (_, listed) = fixture.json(&["switchboard"]);
    let one = agent(&listed["data"], "alpha one");
    assert_eq!(
        (&one["tts"]["on"], &one["tts"]["basis"]),
        (&json!(false), &json!("set"))
    );

    // Several agents, a sink: slots and HOST/TITLE.
    let (code, sent) = fixture.json(&[
        "switchboard",
        "send",
        "-a",
        "2",
        "-a",
        "alpha/beta two",
        "narrate",
        "sink=vsink_music",
    ]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-a", "/narrate sink=vsink_music"),
            ("chord-b", "/narrate sink=vsink_music")
        ]
    );
    let (_, listed) = fixture.json(&["switchboard"]);
    assert_eq!(
        agent(&listed["data"], "alpha one")["narrate"]["port"],
        format!("{SERVER}/vsink_music")
    );
    assert_eq!(port(&listed["data"], "sinks", "vsink_music")["routes"], 2);

    // A microphone, one agent at a time: whoever is on it is hung up first.
    let (code, sent) = fixture.json(&[
        "switchboard",
        "send",
        "--exclusive",
        "--source",
        "source.bt",
        "-a",
        "beta two",
        "call",
        "bt",
    ]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        pair(&fixture.submits()),
        [("chord-c", "/call hangup"), ("chord-b", "/call bt")]
    );
    let (_, listed) = fixture.json(&["switchboard"]);
    assert_eq!(
        agent(&listed["data"], "beta two")["call"]["source"],
        format!("{SERVER}/source.bt")
    );
    assert!(agent(&listed["data"], "on a call").get("call").is_none());
    assert_eq!(listed["data"]["calls"], 1);

    // What a session refuses is a failed receipt, with what it said.
    let (code, sent) = fixture.json(&["switchboard", "send", "-a", "alpha one", "tts", "bogus"]);
    assert_eq!(code, 3, "{sent}");
    assert_eq!(sent["data"]["receipts"][0]["ok"], false);
    assert_eq!(
        sent["data"]["receipts"][0]["notices"][0],
        "/tts: unexpected argument 'bogus'"
    );
    fixture.submits();

    // Only speech commands, one line, and agents that are on the board.
    for (args, why) in [
        (
            vec!["switchboard", "send", "-a", "alpha one", "model", "x"],
            "command must be one of",
        ),
        (
            vec!["switchboard", "send", "-a", "nobody", "tts", "off"],
            "no live agent is named",
        ),
        (
            vec!["switchboard", "send", "-a", "99", "tts", "off"],
            "no agent in slot 99",
        ),
    ] {
        let out = fixture.command().args(&args).output().unwrap();
        assert!(!out.status.success(), "{args:?}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stderr.contains(why), "{args:?}: {stderr}");
    }
    assert!(fixture.submits().is_empty(), "nothing refused was sent");

    // Probe: the agents whose routes are assumed are asked for their own status.
    let (code, probed) = fixture.json(&["switchboard", "probe"]);
    assert_eq!(code, 0, "{probed}");
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-c", "/tts status"),
            ("chord-c", "/narrate status"),
            ("alpha-caco-dev-0", "/tts status"),
            ("alpha-caco-dev-0", "/narrate status")
        ],
        "the two that never set anything; hung up, the first keeps its slot"
    );
    assert_eq!(
        probed["data"]["receipts"][2]["agent"],
        "alpha/alpha-caco-dev-0"
    );
    assert!(
        probed["data"]["receipts"][2]["notices"][0]
            .as_str()
            .unwrap()
            .starts_with("tts:on"),
        "it speaks after all: {probed}"
    );

    // Repin: the live set again, busiest first.
    let (code, pinned) = fixture.json(&["switchboard", "repin"]);
    assert_eq!(code, 0, "{pinned}");
    let titles: Vec<&str> = pinned["data"]["agents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["title"].as_str().unwrap())
        .collect();
    assert_eq!(
        titles,
        [
            "beta two",
            "alpha one",
            "alpha-caco-dev-0",
            "on a call",
            "long idle"
        ],
        "the one on a call first; the oldest idle one last"
    );
}

#[test]
fn speech_settings_change_how_agents_sound_and_not_whether_they_speak() {
    let fixture = Fixture::new(Fake::default());
    // One that never set anything (asked first), one whose /tts is off.
    let (code, sent) = fixture.json(&[
        "switchboard",
        "set",
        "-a",
        "alpha one",
        "-a",
        "beta two",
        "--voice",
        "en-GB-SoniaNeural",
        "--speed",
        "1.2",
        "--prefix",
        "Build agent: ",
        "--choices",
        "off",
        "--priority",
        "P1",
        "--narrate-phases",
        "both",
    ]);
    assert_eq!(code, 0, "{sent}");
    let tts =
        "/tts voice=en-GB-SoniaNeural speed=1.2 prefix='Build agent: ' choices=off priority=p1";
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-a", "/tts status"),
            ("chord-a", tts),
            ("chord-a", "/narrate status"),
            ("chord-a", "/narrate phases=both enabled=on"),
            ("chord-b", tts),
            ("chord-b", "/tts off"),
            ("chord-b", "/narrate phases=both enabled=on"),
        ],
        "the assumed one is asked; the silent one is silenced again"
    );
    assert_eq!(
        (&sent["data"]["sent"], &sent["data"]["failed"]),
        (&json!(7), &json!(0))
    );
    let (_, listed) = fixture.json(&["switchboard"]);
    let one = agent(&listed["data"], "alpha one");
    assert_eq!(
        one["speech"],
        json!({"tts": {"voice": "en-GB-SoniaNeural", "speed": 1.2, "prefix": "Build agent: ", "choices": false, "priority":"p1"},
               "narrate": {"phases": "both"}})
    );
    assert_eq!(
        (&one["tts"]["on"], &one["narrate"]["on"]),
        (&json!(true), &json!(true))
    );
    let two = agent(&listed["data"], "beta two");
    assert_eq!(two["speech"]["tts"]["voice"], "en-GB-SoniaNeural");
    assert_eq!(
        (
            &two["tts"]["on"],
            &two["narrate"]["on"],
            &two["narrate"]["port"]
        ),
        (
            &json!(false),
            &json!(true),
            &json!(format!("{SERVER}/vsink_music"))
        ),
        "still silent, still narrating on its own sink"
    );
    // The listing says what is a session's own.
    let out = fixture.command().args(["switchboard"]).output().unwrap();
    let printed = String::from_utf8_lossy(&out.stdout);
    assert!(
        printed.contains("Sonia · 1.2× · prefix · choices off · priority P1 · narrate both"),
        "{printed}"
    );

    // Now that both said: nothing is asked. Quotes and backslashes arrive as typed.
    let (code, sent) = fixture.json(&[
        "switchboard",
        "set",
        "-a",
        "alpha one",
        "--suffix",
        r"it's a \ here",
        "--style",
        "auto",
        "--narrate-speed",
        "2",
        "--reasoning-summaries",
        "off",
    ]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-a", r"/tts style=auto suffix='it\'s a \\ here'"),
            (
                "chord-a",
                "/narrate speed=2 reasoning_summaries=off enabled=on"
            ),
        ]
    );
    let (_, listed) = fixture.json(&["switchboard"]);
    let speech = &agent(&listed["data"], "alpha one")["speech"];
    assert_eq!(speech["tts"]["suffix"], r"it's a \ here");
    assert_eq!(speech["tts"]["style"], "auto");
    assert_eq!(
        speech["narrate"],
        json!({"phases": "both", "speed": 2.0, "reasoning_summaries": false})
    );
    // An empty prefix is none again; a style of none is none.
    let (code, _) = fixture.json(&[
        "switchboard",
        "set",
        "-a",
        "alpha one",
        "--prefix",
        "",
        "--style",
        "none",
    ]);
    assert_eq!(code, 0);
    assert_eq!(
        pair(&fixture.submits()),
        [("chord-a", "/tts style=none prefix=''")]
    );
    let (_, listed) = fixture.json(&["switchboard"]);
    let tts = &agent(&listed["data"], "alpha one")["speech"]["tts"];
    assert!(
        tts.get("prefix").is_none() && tts.get("style").is_none(),
        "{tts}"
    );

    // Refused before anything is sent: what a session would read from its
    // own environment, what is no setting, and who is not on the board.
    for (args, why) in [
        (vec!["--voice", "$HOME"], "/tts voice must be a name"),
        (vec!["--style", "a b"], "/tts style must be a name"),
        (
            vec!["--prefix", "the key is $AZURE_SPEECH_API_KEY"],
            "/tts prefix cannot contain $",
        ),
        (
            vec!["--narrate-suffix", "two\nlines"],
            "/narrate suffix must be one line",
        ),
        (vec!["--speed", "9"], "/tts speed must be 0.25 to 4"),
        (
            vec!["--narrate-speed", "0"],
            "/narrate speed must be 0.25 to 4",
        ),
        (vec![], "name a setting"),
    ] {
        let out = fixture
            .command()
            .args(["switchboard", "set", "-a", "alpha one"])
            .args(&args)
            .output()
            .unwrap();
        assert!(!out.status.success(), "{args:?}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(stderr.contains(why), "{args:?}: {stderr}");
    }
    let out = fixture
        .command()
        .args(["switchboard", "set", "-a", "nobody", "--voice", "x"])
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&out.stderr).contains("no live agent is named"));
    assert!(fixture.submits().is_empty(), "nothing refused was sent");
}

#[test]
fn a_silent_session_stays_silent_and_a_command_goes_only_where_it_is_listed() {
    // Sessions that follow a node where speech is off, and say so when asked.
    let fixture = Fixture::new(Fake {
        speech_defaults: Some(
            json!({"tts": false, "narrate": false, "sink": "vsink_tts", "narrate_sink": "vsink_narrate"}),
        ),
        ..Fake::default()
    });
    let (code, sent) = fixture.json(&[
        "switchboard",
        "set",
        "-a",
        "alpha one",
        "--voice",
        "en-US-AvaNeural",
        "--narrate-style",
        "auto",
    ]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-a", "/tts status"),
            ("chord-a", "/tts voice=en-US-AvaNeural"),
            ("chord-a", "/tts off"),
            ("chord-a", "/narrate status"),
            ("chord-a", "/narrate style=auto enabled=off"),
        ]
    );
    let (_, listed) = fixture.json(&["switchboard"]);
    let one = agent(&listed["data"], "alpha one");
    assert_eq!(
        (&one["tts"]["on"], &one["narrate"]["on"]),
        (&json!(false), &json!(false)),
        "as it was"
    );
    assert_eq!(one["speech"]["tts"]["voice"], "en-US-AvaNeural");
    assert_eq!(one["speech"]["narrate"]["style"], "auto");

    // A session that lists /narrate and not /tts: pi-daemon would hand
    // "/tts …" to its agent as a prompt, so it is not sent.
    let fixture = Fixture::new(Fake {
        commands: Some(vec!["narrate".into()]),
        ..Fake::default()
    });
    let (code, sent) = fixture.json(&[
        "switchboard",
        "set",
        "-a",
        "beta two",
        "--voice",
        "en-US-AvaNeural",
        "--narrate-phases",
        "after",
    ]);
    assert_eq!(code, 3, "{sent}");
    assert_eq!(
        pair(&fixture.submits()),
        [("chord-b", "/narrate phases=after enabled=on")]
    );
    let receipts = sent["data"]["receipts"].as_array().unwrap();
    assert_eq!(
        (&receipts[0]["ok"], &receipts[0]["error"]),
        (
            &json!(false),
            &json!("/tts is not a command in that session")
        )
    );
    assert_eq!(receipts[1]["ok"], true);
}

#[test]
fn a_node_without_the_commands_and_an_unreachable_server_are_reported() {
    let fixture = Fixture::new(Fake {
        speech_defaults: Some(json!({"commands": false})),
        ..Fake::default()
    });
    // A node whose agent-utils lacks the commands takes them as a message: said so.
    let (code, sent) = fixture.json(&["switchboard", "send", "-a", "alpha one", "tts", "off"]);
    assert_eq!(code, 3, "{sent}");
    let receipt = &sent["data"]["receipts"][0];
    assert_eq!(receipt["ok"], false);
    assert!(
        receipt["error"]
            .as_str()
            .unwrap()
            .contains("not a command there"),
        "{receipt}"
    );

    // Another Pulse server: unreachable is reported, routes are still listed.
    let settings = fixture.temp.path().join("pi-settings.json");
    let mut value: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    value["agentUtils"]["tts"]["server"] = json!("127.0.0.1:1");
    std::fs::write(&settings, value.to_string()).unwrap();
    let (code, listed) = fixture.json(&["switchboard"]);
    assert_eq!(code, 0, "{listed}");
    let board = &listed["data"];
    assert_eq!(board["servers"][0]["state"], "unreachable");
    assert!(
        board["servers"][0]["error"]
            .as_str()
            .unwrap()
            .contains("Connection refused"),
        "{board}"
    );
    let tts = port(board, "sinks", "vsink_tts");
    assert_eq!(
        (&tts["state"], &tts["routes"]),
        (&json!("unknown"), &json!(1))
    );
    assert_eq!(agent(board, "alpha one")["tts"]["live"], false);
}

// ---------------------------------------------------------------------------
// The dash.

struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn dash(fixture: &Fixture, extra: &[&str]) -> (Running, SocketAddr) {
    let mut server = Running(
        fixture
            .command()
            .args([
                "--json",
                "dash",
                "--no-images",
                "--no-audio",
                "--no-canvases",
                "--no-tts",
                "--no-open",
                "--bind",
                "127.0.0.1:0",
            ])
            .args(extra)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let mut line = String::new();
    BufReader::new(server.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let ready: Value = serde_json::from_str(&line).unwrap();
    let address = ready["data"]["address"].as_str().unwrap().parse().unwrap();
    (server, address)
}

/// One HTTP/1.1 exchange; the status line and the body.
fn http(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &[&str],
    body: Option<&Value>,
) -> (u16, String) {
    let mut stream = TcpStream::connect(address).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    let body = body.map(Value::to_string).unwrap_or_default();
    let mut request =
        format!("{method} {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n");
    for header in headers {
        request.push_str(header);
        request.push_str("\r\n");
    }
    if method == "POST" {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    request.push_str("\r\n");
    request.push_str(&body);
    stream.write_all(request.as_bytes()).unwrap();
    let mut data = String::new();
    let _ = stream.read_to_string(&mut data);
    let status = data
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let body = data.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
    (status, body.to_owned())
}
fn get_json(address: SocketAddr, path: &str) -> Value {
    let (status, body) = http(address, "GET", path, &[], None);
    assert_eq!(status, 200, "{path}: {body}");
    // The body may be chunked: the JSON is its one object.
    let start = body.find('{').unwrap();
    let end = body.rfind('}').unwrap();
    serde_json::from_str(&body[start..=end]).unwrap_or_else(|e| panic!("{path}: {e}: {body}"))
}
fn post_json(address: SocketAddr, path: &str, headers: &[&str], body: &Value) -> (u16, Value) {
    let (status, text) = http(address, "POST", path, headers, Some(body));
    let value = text
        .find('{')
        .zip(text.rfind('}'))
        .and_then(|(a, b)| serde_json::from_str(&text[a..=b]).ok())
        .unwrap_or(Value::Null);
    (status, value)
}

#[test]
fn the_dash_serves_the_board_live_and_sends_only_same_origin_commands() {
    let fixture = Fixture::new(Fake::default());
    let (_server, address) = dash(&fixture, &[]);
    let mine = ["x-ag-dash: 1"];

    // The page and its script.
    let (status, page) = http(address, "GET", "/", &[], None);
    assert_eq!(status, 200);
    assert!(page.contains("id=\"tab-switchboard\"") && page.contains("/switchboard.js"));
    let (status, script) = http(address, "GET", "/switchboard.js", &[], None);
    assert_eq!(status, 200);
    assert!(script.contains("/api/switchboard/events"));

    // The board, read when first asked for.
    let board = get_json(address, "/api/switchboard");
    assert_eq!(agent(&board, "alpha one")["tts"]["basis"], "assumed");
    assert_eq!(board["calls"], 1);
    let state = get_json(address, "/api/state");
    assert_eq!(state["switchboard"]["enabled"], true);
    assert_eq!(
        (
            &state["switchboard"]["agents"],
            &state["switchboard"]["calls"]
        ),
        (&json!(5), &json!(1))
    );

    // The live stream starts with the board.
    {
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        write!(
            stream,
            "GET /api/switchboard/events HTTP/1.1\r\nHost: {address}\r\nAccept: text/event-stream\r\n\r\n"
        )
        .unwrap();
        let mut seen = String::new();
        let mut buffer = [0u8; 4096];
        while !seen.contains("\"window_minutes\"") {
            let read = stream.read(&mut buffer).unwrap();
            assert!(read > 0, "the stream ended: {seen}");
            seen.push_str(&String::from_utf8_lossy(&buffer[..read]));
        }
        assert!(seen.contains("event: board"), "{seen}");
        assert!(
            seen.to_lowercase()
                .contains("content-type: text/event-stream")
        );
    }
    // Another origin may neither watch nor send.
    let (status, _) = http(
        address,
        "GET",
        "/api/switchboard/events",
        &["Origin: http://evil.example"],
        None,
    );
    assert_eq!(status, 403);
    let command = json!({"agents": ["alpha/chord-a"], "command": "tts", "args": "off"});
    let (status, _) = post_json(address, "/api/switchboard/send", &[], &command);
    assert_eq!(status, 403, "the dash's own header is required");
    let (status, _) = post_json(
        address,
        "/api/switchboard/send",
        &["x-ag-dash: 1", "Origin: http://evil.example"],
        &command,
    );
    assert_eq!(status, 403);
    assert!(fixture.submits().is_empty());

    // A command: receipts, and the board read after it.
    let (status, done) = post_json(address, "/api/switchboard/send", &mine, &command);
    assert_eq!(status, 200, "{done}");
    assert_eq!((&done["sent"], &done["failed"]), (&json!(1), &json!(0)));
    assert_eq!(pair(&fixture.submits()), [("chord-a", "/tts off")]);
    let one = agent(&done["board"], "alpha one");
    assert_eq!(
        (&one["tts"]["on"], &one["tts"]["basis"]),
        (&json!(false), &json!("reported")),
        "what the session answered"
    );

    // Reroute two agents; a refused command is a 400 and sends nothing.
    let (status, done) = post_json(
        address,
        "/api/switchboard/send",
        &mine,
        &json!({"agents": ["alpha/chord-a", "alpha/chord-b"], "command": "tts", "args": "sink=vsink_music"}),
    );
    assert_eq!(status, 200, "{done}");
    for title in ["alpha one", "beta two"] {
        let tts = &agent(&done["board"], title)["tts"];
        assert_eq!(
            (&tts["on"], &tts["port"]),
            (&json!(true), &json!(format!("{SERVER}/vsink_music"))),
            "{title}"
        );
    }
    fixture.submits();
    for refused in [
        json!({"agents": ["alpha/chord-a"], "command": "compact", "args": ""}),
        json!({"agents": ["alpha/chord-a"], "command": "tts", "args": "on\n/quit"}),
        json!({"agents": [], "command": "tts", "args": "off"}),
        json!({"agents": ["nowhere"], "command": "tts", "args": "off"}),
    ] {
        let (status, body) = post_json(address, "/api/switchboard/send", &mine, &refused);
        assert_eq!(status, 400, "{refused}: {body}");
    }
    assert!(fixture.submits().is_empty());
    // A node that is not configured: a failed receipt, nothing sent.
    let (status, done) = post_json(
        address,
        "/api/switchboard/send",
        &mine,
        &json!({"agents": ["elsewhere/chord-z"], "command": "tts", "args": "off"}),
    );
    assert_eq!((status, &done["failed"]), (200, &json!(1)), "{done}");
    assert!(fixture.submits().is_empty());

    // Voice: one at a time on a microphone, then hang up.
    let (status, done) = post_json(
        address,
        "/api/switchboard/send",
        &mine,
        &json!({"agents": ["alpha/chord-a"], "command": "call", "args": "bt", "exclusive": true, "source": format!("{SERVER}/source.bt")}),
    );
    assert_eq!(status, 200, "{done}");
    assert_eq!(
        pair(&fixture.submits()),
        [("chord-c", "/call hangup"), ("chord-a", "/call bt")]
    );
    assert_eq!(agent(&done["board"], "alpha one")["call"]["alias"], "bt");

    // How the agents speak: the dash's header and origin, as a command.
    let voice = json!({"agents": ["alpha/chord-b"], "tts": {"voice": "en-GB-SoniaNeural", "choices": false}, "narrate": {"phases": "both"}});
    let (status, _) = post_json(address, "/api/switchboard/set", &[], &voice);
    assert_eq!(status, 403);
    let (status, _) = post_json(
        address,
        "/api/switchboard/set",
        &["x-ag-dash: 1", "Origin: http://evil.example"],
        &voice,
    );
    assert_eq!(status, 403);
    for refused in [
        json!({"agents": ["alpha/chord-b"]}),
        json!({"agents": ["alpha/chord-b"], "tts": {"voice": "$HOME"}}),
        json!({"agents": ["alpha/chord-b"], "tts": {"prefix": "a $SECRET"}}),
        json!({"agents": ["alpha/chord-b"], "narrate": {"phases": "never"}}),
        json!({"agents": ["alpha/chord-b"], "tts": {"sink": "vsink_music"}}),
        json!({"agents": [], "tts": {"voice": "x"}}),
    ] {
        let (status, body) = post_json(address, "/api/switchboard/set", &mine, &refused);
        assert!(status == 400 || status == 422, "{refused}: {status} {body}");
    }
    assert!(fixture.submits().is_empty());
    let (status, done) = post_json(address, "/api/switchboard/set", &mine, &voice);
    assert_eq!(status, 200, "{done}");
    assert_eq!(done["failed"], 0, "{done}");
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-b", "/tts voice=en-GB-SoniaNeural choices=off"),
            ("chord-b", "/narrate phases=both enabled=on"),
        ],
        "its /tts was switched on above: it stays on"
    );
    assert_eq!(
        agent(&done["board"], "beta two")["speech"],
        json!({"tts": {"voice": "en-GB-SoniaNeural", "choices": false}, "narrate": {"phases": "both"}})
    );

    // Probe and repin.
    let (status, done) = post_json(
        address,
        "/api/switchboard/probe",
        &mine,
        &json!({"agents": ["alpha/alpha-caco-dev-0"]}),
    );
    assert_eq!(status, 200, "{done}");
    let managed = agent(&done["board"], "alpha-caco-dev-0");
    assert_eq!(
        (&managed["tts"]["on"], &managed["tts"]["basis"]),
        (&json!(true), &json!("reported")),
        "asked, it speaks: assumed no longer"
    );
    let (status, _) = post_json(address, "/api/switchboard/repin", &[], &json!({}));
    assert_eq!(status, 403);
    let (status, done) = post_json(address, "/api/switchboard/repin", &mine, &json!({}));
    assert_eq!(status, 200, "{done}");
    assert_eq!(
        done["board"]["agents"][0]["title"], "alpha one",
        "on a call now: first"
    );
    assert!(fixture.roster().is_file());
}

#[test]
fn the_dash_without_the_switchboard_serves_none() {
    let fixture = Fixture::new(Fake::default());
    let (_server, address) = dash(&fixture, &["--no-switchboard"]);
    let (status, _) = http(address, "GET", "/api/switchboard", &[], None);
    assert_eq!(status, 404);
    let (status, _) = post_json(
        address,
        "/api/switchboard/send",
        &["x-ag-dash: 1"],
        &json!({"agents": ["alpha/chord-a"], "command": "tts", "args": "off"}),
    );
    assert_eq!(status, 404);
    assert_eq!(
        get_json(address, "/api/state")["switchboard"]["enabled"],
        false
    );
    assert!(fixture.submits().is_empty());
    assert!(!fixture.roster().exists());
}

/// A git checkout of Pi's settings with an upstream, as every node of the
/// fleet has one, and a second checkout of the same: another node.
fn share_settings(fixture: &Fixture) -> (PathBuf, PathBuf) {
    let root = fixture.temp.path();
    let git = |dir: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .env("HOME", root)
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    std::fs::write(
        root.join(".gitconfig"),
        "[user]\n name = Test\n email = test@example.com\n[init]\n defaultBranch = main\n[pull]\n rebase = true\n",
    )
    .unwrap();
    let (here, other) = (root.join("collective"), root.join("other-node"));
    git(root, &["init", "--quiet", "--bare", "origin.git"]);
    git(root, &["clone", "--quiet", "origin.git", "collective"]);
    let settings = root.join("pi-settings.json");
    let kept = here.join("settings.json");
    let value: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    std::fs::write(&kept, serde_json::to_string_pretty(&value).unwrap()).unwrap();
    std::fs::remove_file(&settings).unwrap();
    std::os::unix::fs::symlink(&kept, &settings).unwrap();
    git(&here, &["add", "."]);
    git(&here, &["commit", "--quiet", "-m", "settings"]);
    git(&here, &["push", "--quiet", "-u", "origin", "main"]);
    git(root, &["clone", "--quiet", "origin.git", "other-node"]);
    (here, other)
}

#[test]
fn a_default_changes_for_who_follows_it_and_the_rest_are_brought_back() {
    let fixture = Fixture::new(Fake::default());
    let (here, other) = share_settings(&fixture);
    let at = |dir: &std::path::Path| std::fs::read_to_string(dir.join("settings.json")).unwrap();
    {
        // One keeps today's default as its own, one another value.
        let mut fake = fixture.fake.lock().unwrap();
        fake.speech.push((
            "chord-a".into(),
            json!({"version": 1, "tts": {"speech": {"sink": "vsink_tts"}, "priority": "p1"}}),
        ));
        let b = fake.speech.iter_mut().find(|(id, _)| id == "chord-b");
        b.unwrap().1["tts"]["priority"] = json!("p3");
    }
    let row = |setting: &str| {
        let (_, listed) = fixture.json(&["switchboard", "defaults"]);
        let rows = listed["data"].as_array().unwrap().clone();
        let row = rows.iter().find(|r| r["setting"] == setting).unwrap();
        ["value", "follow", "copies", "differ"].map(|key| row[key].clone())
    };
    assert_eq!(
        row("tts priority"),
        [json!("p3"), json!(3), json!(1), json!(1)]
    );
    assert_eq!(
        row("tts sink"),
        [json!("vsink_tts"), json!(4), json!(1), json!(0)]
    );

    // Changed once: here, in the shared repository, and so on every node that pulls.
    let before = at(&here);
    let (code, done) = fixture.json(&["switchboard", "set", "--default", "--priority", "P1"]);
    assert_eq!(code, 0, "{done}");
    assert_eq!(
        (&done["data"]["shared"], &done["data"]["changed"]),
        (
            &json!("collective main"),
            &json!([{"setting": "tts priority", "from": "p3", "to": "p1"}])
        )
    );
    let pull = Command::new("git")
        .env("HOME", fixture.temp.path())
        .arg("-C")
        .arg(&other)
        .args(["pull", "--quiet"])
        .status()
        .unwrap();
    assert!(pull.success());
    assert_eq!(at(&here), at(&other), "another node has it");
    let value: Value = serde_json::from_str(&at(&here)).unwrap();
    assert_eq!(value["agentUtils"]["tts"]["priority"]["threshold"], "p1");
    assert_eq!(
        at(&here).lines().filter(|l| !before.contains(*l)).count(),
        1,
        "one line is new"
    );
    assert_eq!(
        row("tts priority"),
        [json!("p1"), json!(3), json!(1), json!(1)]
    );
    assert!(fixture.submits().is_empty(), "no agent was told anything");

    // The two that kept their own come back, once their number is said.
    let (code, refused) = fixture.json(&["switchboard", "follow", "tts priority"]);
    assert_ne!(code, 0);
    assert!(
        refused.to_string().contains("2 agents keep their own"),
        "{refused}"
    );
    assert!(fixture.submits().is_empty());
    let (code, sent) = fixture.json(&["switchboard", "follow", "tts priority", "--expect", "2"]);
    assert_eq!(code, 0, "{sent}");
    let mut told = fixture.submits();
    told.sort();
    assert_eq!(
        pair(&told),
        [
            ("chord-a", "/tts default priority"),
            ("chord-b", "/tts default priority")
        ]
    );
    assert_eq!(
        row("tts priority"),
        [json!("p1"), json!(5), json!(0), json!(0)]
    );

    // A change someone else left there is not swept up with this one.
    std::fs::write(here.join("settings.json"), format!("{}\n", at(&here))).unwrap();
    let (code, refused) = fixture.json(&["switchboard", "set", "--default", "--speed", "1.5"]);
    assert_ne!(code, 0);
    assert!(refused.to_string().contains("not committed"), "{refused}");
    assert!(!at(&here).contains("1.5"));
}

#[test]
fn the_dash_changes_a_default_and_brings_agents_back() {
    let fixture = Fixture::new(Fake::default());
    let (_server, address) = dash(&fixture, &[]);
    let same = "x-ag-dash: 1";
    let ask = json!({"narrate": {"phases": "both"}});
    let (status, _) = post_json(address, "/api/switchboard/default", &[], &ask);
    assert_eq!(status, 403, "another site cannot change it");
    let (status, done) = post_json(address, "/api/switchboard/default", &[same], &ask);
    assert_eq!(status, 200, "{done}");
    assert_eq!(
        done["default"]["shared"],
        Value::Null,
        "no checkout: this machine only"
    );
    let row = |board: &Value, setting: &str| {
        let rows = board["defaults"].as_array().unwrap();
        rows.iter()
            .find(|r| r["setting"] == setting)
            .unwrap()
            .clone()
    };
    assert_eq!(row(&done["board"], "narrate phases")["value"], "both");
    // chord-b narrates on a sink of its own.
    let sink = row(&done["board"], "narrate sink");
    assert_eq!((&sink["follow"], &sink["differ"]), (&json!(4), &json!(1)));
    let back = json!({"settings": ["narrate sink"], "expect": 1});
    let (status, sent) = post_json(address, "/api/switchboard/follow", &[same], &back);
    assert_eq!((status, &sent["sent"]), (200, &json!(1)), "{sent}");
    assert_eq!(
        pair(&fixture.submits()),
        [("chord-b", "/narrate default sink")]
    );
    assert_eq!(row(&sent["board"], "narrate sink")["differ"], 0);
    let (status, _) = post_json(address, "/api/switchboard/follow", &[same], &back);
    assert_eq!(status, 400, "nobody is left to bring back");
}
