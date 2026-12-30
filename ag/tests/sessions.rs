//! The sessions' runtime settings and the loops' control at the process
//! boundary: the `ag` binary (CLI and dash) against an in-process fake
//! pi-daemon speaking `/chord`. No real daemon, Pi settings or operator state
//! is touched; every test has its own HOME, state and config.
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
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

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

struct Fixture {
    temp: TempDir,
    config: PathBuf,
    fake: Arc<Mutex<Fake>>,
}

impl Fixture {
    /// One node, `vega`, whose pi-daemon is the fake; `extra` is merged over
    /// the fake's defaults, `config` is appended to ag's.
    fn new(extra: Fake, config: &str) -> Self {
        let now = now_ms();
        let day = 24 * 3_600_000;
        let row = |id: &str,
                   title: &str,
                   profile: &str,
                   age: u64,
                   working: bool,
                   model: &str,
                   level: &str| {
            json!({"id": id, "name": null, "title": title, "profile": profile, "cwd": format!("/work/{title}"),
                   "activeAt": now - age, "liveWork": working, "isArchived": false,
                   "model": model, "thinkingLevel": level})
        };
        let mut managed = row(
            "vega-dev-0",
            "vega-dev-0",
            "cacophony",
            120_000,
            false,
            "copilot/big",
            "high",
        );
        managed["cwd"] = json!("/home/u/.cacophony/agents/proj/vega-dev-0/checkout");
        let (daemon, fake) = fake_ahp::fake_host_with(Fake {
            pi_daemon: true,
            bridge: Some(false),
            chord_sessions: vec![
                row(
                    "chord-a",
                    "planner",
                    "personal",
                    1_000,
                    true,
                    "copilot/big",
                    "high",
                ),
                row(
                    "chord-b",
                    "builder",
                    "personal",
                    60_000,
                    false,
                    "copilot/small",
                    "low",
                ),
                managed,
                row(
                    "chord-old",
                    "long idle",
                    "personal",
                    3 * day,
                    false,
                    "copilot/big",
                    "high",
                ),
                json!({"id": "chord-e", "title": "archived", "profile": "personal", "activeAt": now, "isArchived": true}),
            ],
            models: vec![
                json!({"provider": "copilot", "modelId": "big", "name": "Big", "thinkingLevels": ["off", "high", "xhigh"], "contextWindow": 1_000_000}),
                json!({"provider": "copilot", "modelId": "small", "name": "Small", "thinkingLevels": ["off", "low"], "contextWindow": 200_000}),
            ],
            usage: vec![
                (
                    "chord-a".into(),
                    json!({"context": {"state": "measured", "tokens": 175_300, "contextWindow": 1_000_000},
                           "compaction": {"compactAt": 500_000, "backgroundAt": 400_000}}),
                ),
                (
                    "chord-b".into(),
                    json!({"context": {"state": "compacted"}, "compaction": {"compactAt": 160_000}}),
                ),
            ],
            states: vec![
                (
                    "chord-b visual-thoughts".into(),
                    json!({"values": {"settings": {"choice": "on", "epoch": 1, "overrides": {"style": "ink on paper", "opacity": 0.4}}}}),
                ),
                (
                    "chord-a context-limit".into(),
                    json!({"values": {"limit": 400_000}}),
                ),
                (
                    "chord-a cacophony".into(),
                    json!({"values": {"identity": {"agentId": "visiting-1a2b", "project": "proj", "sessionId": "chord-a", "registeredAt": 1, "guidance": "…"}}}),
                ),
            ],
            loops_docs: vec![(
                "chord-a".into(),
                json!({"last": 4, "loops": {
                    "1": {"taskId": "1", "prompt": "check the inbox", "intervalSecs": 300, "startedAt": now - 1000},
                    "2": {"taskId": "2", "kind": "cron", "prompt": "morning report", "cron": {"expression": "0 9 * * 1-5"}, "nextAt": now + 5000, "startedAt": 1},
                    "3": {"taskId": "3", "kind": "goal", "prompt": "all tests pass", "nudges": 20, "maxNudges": 20, "startedAt": 5, "paused": "its nudge limit"},
                    "4": {"taskId": "4", "kind": "after", "prompt": "ping", "nextAt": now + 9000, "startedAt": 1},
                }}),
            )],
            ..extra
        });
        let temp = tempfile::tempdir().unwrap();
        let token = temp.path().join("token");
        std::fs::write(&token, format!("{TOKEN}\n")).unwrap();
        let pi_settings = temp.path().join("pi-settings.json");
        std::fs::write(
            &pi_settings,
            json!({"client": {"tokenFile": token.display().to_string(), "hosts": [{"name": "vega", "url": format!("ws://{daemon}")}]}})
                .to_string(),
        )
        .unwrap();
        let path = temp.path().join("config.yaml");
        std::fs::write(
            &path,
            format!(
                "version: 1\nparatenic:\n  enabled: false\npi_daemon:\n  settings: {}\n  bridge: false\nswitchboard:\n  enabled: false\n{config}hosts:\n  - name: vega\n    address: vega\n",
                pi_settings.display(),
            ),
        )
        .unwrap();
        Self {
            temp,
            config: path,
            fake,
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
    /// What was submitted to sessions since last asked: `(session, text)`.
    fn submits(&self) -> Vec<(String, String)> {
        std::mem::take(&mut self.fake.lock().unwrap().submits)
    }
    /// The configure and compact calls since last asked.
    fn calls(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut self.fake.lock().unwrap().calls)
    }
}

fn session<'a>(board: &'a Value, title: &str) -> &'a Value {
    board["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["title"] == title)
        .unwrap_or_else(|| panic!("no session {title} in {board}"))
}
fn pair(owned: &[(String, String)]) -> Vec<(&str, &str)> {
    owned
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect()
}
/// Each receipt as `(what was done, ok)`.
fn outcomes(receipt: &Value) -> Vec<(&str, bool)> {
    receipt["receipts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r["text"].as_str().unwrap(), r["ok"].as_bool().unwrap()))
        .collect()
}

#[test]
fn each_live_session_is_listed_with_its_model_context_and_visual_thoughts() {
    let fixture = Fixture::new(Fake::default(), "");
    let (code, listed) = fixture.json(&["sessions"]);
    assert_eq!(code, 0, "{listed}");
    let board = &listed["data"];
    assert_eq!(board["nodes"][0]["state"], "ok");
    assert_eq!(
        (
            &board["nodes"][0]["sessions"],
            &board["nodes"][0]["skipped"]
        ),
        (&json!(4), &json!(0)),
        "only the archived session is left out"
    );
    let titles: Vec<&str> = board["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["title"].as_str().unwrap())
        .collect();
    assert_eq!(
        titles,
        ["builder", "long idle", "planner", "vega-dev-0"],
        "by title"
    );
    assert_eq!(board["working"], 1);
    assert_eq!(board["window_minutes"], 1440);
    assert_eq!(session(board, "planner")["recent"], true);
    assert_eq!(session(board, "long idle")["recent"], false);

    // The node's models, once, with their thinking levels.
    assert_eq!(
        board["nodes"][0]["models"],
        json!(["copilot/big", "copilot/small"])
    );
    assert_eq!(
        board["models"][0],
        json!({"id": "copilot/big", "name": "Big", "thinking": ["off", "high", "xhigh"], "window": 1_000_000})
    );

    let planner = session(board, "planner");
    assert_eq!(planner["key"], "vega/chord-a");
    assert_eq!(
        (&planner["model"], &planner["thinking"], &planner["working"]),
        (&json!("copilot/big"), &json!("high"), &json!(true))
    );
    // What it holds, the window, where it compacts, and its own limit.
    assert_eq!(
        planner["context"],
        json!({"tokens": 175_300, "window": 1_000_000, "compact_at": 500_000, "limit": 400_000})
    );
    // Never set: the node's setting decides.
    assert_eq!(planner["thoughts"], json!({"choice": "auto"}));
    assert_eq!(
        planner["commands"],
        json!([
            "context",
            "thoughts",
            "caco-agent-register",
            "caco-agent-deregister"
        ])
    );
    // What it is to Cacophony: a visitor with its id and project; never the
    // guidance its registration carried.
    assert_eq!(
        planner["cacophony"],
        json!({"kind": "visiting", "agent": "visiting-1a2b", "project": "proj"})
    );

    // Just compacted: nothing is measured. Its own style, and what else it set.
    let builder = session(board, "builder");
    assert_eq!(builder["context"], json!({"compact_at": 160_000}));
    assert_eq!(
        builder["thoughts"],
        json!({"choice": "on", "style": "ink on paper", "own": ["opacity"]})
    );
    // Cacophony's own agent is marked as one; a session that is neither says nothing.
    assert_eq!(
        session(board, "vega-dev-0")["cacophony"],
        json!({"kind": "managed", "agent": "vega-dev-0", "project": "proj"})
    );
    assert!(builder.get("cacophony").is_none());

    // Reading changes nothing.
    assert!(fixture.submits().is_empty() && fixture.calls().is_empty());

    // For a person: one line a session.
    let out = fixture.command().arg("sessions").output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(
        text.contains("planner")
            && text.contains("copilot/big")
            && text.contains("175k of 500k · own limit"),
        "{text}"
    );
    assert!(text.contains("on · ink on paper"), "{text}");
    assert!(
        text.contains("proj · visiting-1a2b") && text.contains("proj · managed"),
        "{text}"
    );
    assert!(text.contains("4 sessions · 1 working"), "{text}");
}

#[test]
fn watched_sessions_rotate_worker_reads_without_hiding_idle_rows() {
    let fixture = Fixture::new(Fake::default(), "");
    {
        let mut state = fixture.fake.lock().unwrap();
        state.chord_sessions = (0..220)
            .map(|i| {
                json!({
                    "id":format!("s-{i:03}"), "title":format!("worker-{i:03}"),
                    "profile":"personal", "activeAt":1, "liveWork":i<60,"model":"copilot/small"
                })
            })
            .collect();
        state.states.push((
            "s-219 context-limit".into(),
            json!({"values":{"limit":120_000}}),
        ));
        state.usage.push((
            "s-219".into(),
            json!({"context":{"state":"measured","tokens":1234}}),
        ));
    }
    let (_server, address) = dash(&fixture);
    let first = get_json(address, "/api/sessions?fresh=1");
    assert_eq!(first["sessions"].as_array().unwrap().len(), 220);
    {
        let s = fixture.fake.lock().unwrap();
        assert_eq!(s.usage_reads, 4);
        assert!(s.model_reads <= 32);
        assert!(s.documents["pi-daemon.module-state"] <= 96);
    }
    let last = session(&first, "worker-219");
    assert_eq!(last["context_pending"], true);
    assert_eq!(last["settings_pending"], true);
    // Even more than a flight of continuously working agents cannot crowd out the last row.
    let mut board = first;
    for _ in 0..14 {
        board = get_json(address, "/api/sessions?fresh=1");
    }
    let last = session(&board, "worker-219");
    assert_eq!(last["settings_pending"], false);
    assert_eq!(last["model"], "copilot/small");
    assert_eq!(last["context"]["limit"], 120_000);
    assert!(fixture.fake.lock().unwrap().usage_reads <= 60);
    // All 160 idle sessions are cached. Only working agents use the next budget.
    {
        let mut s = fixture.fake.lock().unwrap();
        for row in &mut s.chord_sessions {
            row["liveWork"] = json!(false);
        }
        s.model_reads = 0;
        s.documents.insert("pi-daemon.module-state".into(), 0);
    }
    get_json(address, "/api/sessions?fresh=1");
    {
        let s = fixture.fake.lock().unwrap();
        assert_eq!(s.model_reads, 0);
        assert_eq!(s.documents["pi-daemon.module-state"], 0);
    }
    {
        let mut s = fixture.fake.lock().unwrap();
        s.chord_sessions[219]["activeAt"] = json!(999);
        s.chord_sessions[219]["model"] = json!("copilot/big");
    }
    let changed = get_json(address, "/api/sessions?fresh=1");
    assert_eq!(session(&changed, "worker-219")["model"], "copilot/big");
    assert_eq!(fixture.fake.lock().unwrap().model_reads, 1);
    let mail = get_json(address, "/api/mail?fresh=1");
    assert!(mail["nodes"][0]["unchecked"].as_u64().unwrap() >= 28);
    let state = get_json(address, "/api/state");
    assert_eq!(state["loops"]["nodes"][0]["unchecked"], 124);
    let s = fixture.fake.lock().unwrap();
    assert_eq!(s.documents["agent-utils.loops"], 96);
    assert!(s.documents["pi-daemon.a2a"] <= 192);
}

#[test]
fn a_tab_left_open_leaves_a_quiet_session_closed_until_its_row_says_it_changed() {
    let fixture = Fixture::new(Fake::default(), "");
    fixture.fake.lock().unwrap().chord_sessions = (0..10)
        .map(|i| {
            json!({
                "id":format!("s-{i}"), "title":format!("worker-{i}"), "profile":"personal",
                "activeAt":1, "changedAt":1, "model":"copilot/small"
            })
        })
        .collect();
    let (_server, address) = dash(&fixture);
    let read = || get_json(address, "/api/sessions?fresh=1");
    // Each session's settings, then its context a few at a time.
    for _ in 0..4 {
        read();
    }
    let opened = || {
        let s = fixture.fake.lock().unwrap();
        (s.model_reads, s.usage_reads, s.documents.clone())
    };
    let before = opened();
    assert_eq!((before.0, before.1), (10, 10));
    for _ in 0..12 {
        read();
    }
    assert_eq!(opened(), before);
    // A `/model` typed in the idle session moves `changedAt` alone.
    {
        let mut s = fixture.fake.lock().unwrap();
        s.chord_sessions[7]["changedAt"] = json!(2);
        s.chord_sessions[7]["model"] = json!("copilot/big");
    }
    assert_eq!(session(&read(), "worker-7")["model"], "copilot/big");
    assert_eq!((opened().0, opened().1), (11, 11));
}

#[test]
fn ordinary_sweeps_never_eventually_open_every_cold_worker() {
    let fixture = Fixture::new(Fake::default(), "");
    fixture.fake.lock().unwrap().chord_sessions = (0..513)
        .map(|i| {
            json!({
                "id":format!("s-{i}"), "title":format!("alpha-{i}"),"activeAt":1,
                "profile":"personal","model":"copilot/small"
            })
        })
        .collect();
    let (_server, addr) = dash(&fixture);
    for _ in 0..10 {
        let board = get_json(addr, "/api/sessions?fresh=1");
        assert_eq!(board["sessions"].as_array().unwrap().len(), 513);
        assert_eq!(session(&board, "alpha-512")["settings_pending"], true);
    }
    assert_eq!(fixture.fake.lock().unwrap().model_reads, 256);
    let focus = "/api/sessions?focus=vega%2Fs-512";
    assert_eq!(http(addr, "GET", focus, &[], None).0, 403);
    assert_eq!(http(addr, "GET", focus, &["x-ag-dash: 1"], None).0, 204);
    assert_eq!(fixture.fake.lock().unwrap().model_reads, 256);
    let board = get_json(addr, "/api/sessions?fresh=1");
    assert_eq!(session(&board, "alpha-512")["model"], "copilot/small");
    assert_eq!(fixture.fake.lock().unwrap().model_reads, 257);
}

#[test]
fn archived_rows_never_require_workers_even_on_mixed_pages() {
    let fixture = Fixture::new(Fake::default(), "");
    {
        let mut state = fixture.fake.lock().unwrap();
        state.chord_sessions=(0..2435).map(|i|json!({"id":format!("s-{i}"), "profile":"personal", "isArchived": i%52!=0, "model":"copilot/small"})).collect();
    }
    let (code, board) = fixture.json(&["sessions"]);
    assert_eq!(code, 0);
    let rows = board["data"]["sessions"].as_array().unwrap();
    assert_eq!(rows.len(), 47);
    assert!(rows.iter().all(|s| s["model"] == "copilot/small"));
    let (code, loops) = fixture.json(&["loops"]);
    assert_eq!(code, 0);
    assert_eq!(loops["data"]["nodes"][0]["read"], 47);
    let s = fixture.fake.lock().unwrap();
    assert_eq!(s.model_reads, 47);
    assert_eq!(s.usage_reads, 4);
    assert_eq!(s.documents["pi-daemon.module-state"], 141);
    assert_eq!(s.documents["agent-utils.loops"], 47);
}

#[test]
fn archiving_by_name_only_needs_the_catalogue() {
    let fixture = Fixture::new(Fake::default(), "");
    let (code, reply) = fixture.json(&["sessions", "archive", "-a", "planner"]);
    assert_eq!(code, 0, "{reply}");
    let state = fixture.fake.lock().unwrap();
    assert_eq!(state.model_reads + state.usage_reads, 0);
    assert!(state.documents.is_empty());
    assert_eq!(state.calls[0].0, "session.mark");
}
#[test]
fn all_reaches_idle_sessions_past_ten_pages_once() {
    let fixture = Fixture::new(Fake::default(), "");
    {
        let mut state = fixture.fake.lock().unwrap();
        state.chord_sessions = (0..705).map(|i| json!({
            "id": format!("s-{i}"), "title": format!("worker-{i}"),
            "profile": "personal", "activeAt": 1, "model": "copilot/small", "thinkingLevel": "low"
        })).collect();
        let repeated = state.chord_sessions[0].clone();
        state.chord_sessions.push(repeated);
    }
    let (code, listed) = fixture.json(&["sessions", "--full"]);
    assert_eq!(code, 0);
    assert_eq!(listed["data"]["sessions"].as_array().unwrap().len(), 705);
    assert_eq!(
        session(&listed["data"], "worker-704")["model"],
        "copilot/small"
    );
    assert!(fixture.calls().is_empty());
    let (code, changed) = fixture.json(&["sessions", "set", "--all", "--model", "copilot/big"]);
    assert_eq!(code, 0);
    assert_eq!(changed["data"]["sent"], 705);
    assert_eq!(fixture.calls().len(), 705);
    assert_eq!(
        fixture.fake.lock().unwrap().usage_reads,
        705,
        "only the full snapshot measures usage, not the change"
    );
    assert!(
        fixture
            .fake
            .lock()
            .unwrap()
            .chord_sessions
            .iter()
            .take(705)
            .all(|row| row["model"] == "copilot/big")
    );
}

#[test]
fn a_change_is_applied_part_by_part_and_the_next_read_shows_it() {
    let fixture = Fixture::new(Fake::default(), "");
    let (code, sent) = fixture.json(&[
        "sessions",
        "set",
        "-a",
        "planner",
        "--model",
        "copilot/small",
        "--thinking",
        "low",
        "--context",
        "150k",
        "--thoughts",
        "on",
        "--thoughts-style",
        "blue  ink",
        "--compact",
    ]);
    assert_eq!(code, 0, "{sent}");
    let receipt = &sent["data"];
    assert_eq!(
        outcomes(receipt),
        [
            ("model copilot/small · thinking low", true),
            ("/context 150000", true),
            ("/thoughts on", true),
            ("/thoughts style blue ink", true),
            ("compact", true),
        ]
    );
    assert_eq!(
        (&receipt["sent"], &receipt["failed"]),
        (&json!(5), &json!(0))
    );
    assert!(
        receipt["receipts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["agent"] == "vega/chord-a")
    );
    // The model and level go as pi-daemon's own change, the rest as the
    // session's commands, and the compaction last.
    assert_eq!(
        fixture.calls(),
        [
            (
                "conversation.configure".to_owned(),
                json!({"sessionId": "chord-a", "model": {"provider": "copilot", "modelId": "small"}, "thinkingLevel": "low"})
            ),
            (
                "conversation.compact".to_owned(),
                json!({"sessionId": "chord-a"})
            ),
        ]
    );
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-a", "/context 150000"),
            ("chord-a", "/thoughts on"),
            ("chord-a", "/thoughts style blue ink"),
        ]
    );
    let (_, listed) = fixture.json(&["sessions"]);
    let planner = session(&listed["data"], "planner");
    assert_eq!(
        (&planner["model"], &planner["thinking"]),
        (&json!("copilot/small"), &json!("low"))
    );
    assert_eq!(planner["context"]["limit"], 150_000);
    assert!(planner["context"].get("tokens").is_none(), "compacted");
    assert_eq!(
        planner["thoughts"],
        json!({"choice": "on", "style": "blue ink"})
    );

    // Several sessions at once, each with its own receipt; one already there.
    let (code, sent) = fixture.json(&[
        "sessions",
        "set",
        "-a",
        "vega/chord-a",
        "-a",
        "builder",
        "--thinking",
        "low",
        "--thoughts-style",
        "",
    ]);
    assert_eq!(code, 0, "{sent}");
    let receipts = sent["data"]["receipts"].as_array().unwrap();
    assert_eq!(receipts.len(), 4);
    assert!(receipts.iter().all(|r| r["ok"] == true));
    assert_eq!(receipts[0]["notices"], json!(["already so"]));
    assert!(fixture.calls().is_empty(), "both were on low already");
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-a", "/thoughts style none"),
            ("chord-b", "/thoughts style none")
        ]
    );

    // Every listed session of the node; a Cacophony agent's record is not ours.
    let (code, sent) = fixture.json(&[
        "--host",
        "vega",
        "sessions",
        "set",
        "--all",
        "--model",
        "copilot/big",
    ]);
    assert_eq!(code, 0, "{sent}");
    let receipts = sent["data"]["receipts"].as_array().unwrap();
    assert_eq!(receipts.len(), 4);
    let managed = receipts
        .iter()
        .find(|r| r["agent"] == "vega/vega-dev-0")
        .unwrap();
    assert_eq!(
        managed["notices"],
        json!(["already so"]),
        "it ran big already"
    );
    assert_eq!(fixture.calls().len(), 2, "the two that were on small");
    let (code, sent) = fixture.json(&[
        "sessions",
        "set",
        "-a",
        "vega-dev-0",
        "--model",
        "copilot/small",
    ]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        sent["data"]["receipts"][0]["notices"],
        json!(["Cacophony still records its old model"])
    );
}

#[test]
fn sessions_are_registered_with_cacophony_and_deregistered_by_their_own_commands() {
    let fixture = Fixture::new(Fake::default(), "");
    // Every listed session: the unregistered one registers, the visitor is
    // one already, Cacophony's own agent is left alone.
    let (code, sent) = fixture.json(&["sessions", "set", "--all", "--cacophony", "register"]);
    assert_eq!(code, 0, "{sent}");
    let of = |receipt: &Value, agent: &str| -> Value {
        receipt["receipts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["agent"] == agent)
            .unwrap()
            .clone()
    };
    assert_eq!(
        of(&sent["data"], "vega/chord-b")["notices"][0],
        "Registered as Cacophony visiting agent visiting-b in project demo."
    );
    assert!(
        of(&sent["data"], "vega/chord-a")["notices"][0]
            .as_str()
            .unwrap()
            .starts_with("Already the visiting agent visiting-1a2b")
    );
    assert_eq!(
        of(&sent["data"], "vega/vega-dev-0")["notices"],
        json!(["a managed Cacophony agent already"])
    );
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-b", "/caco-agent-register"),
            ("chord-old", "/caco-agent-register"),
            ("chord-a", "/caco-agent-register")
        ],
        "nothing is sent to the managed agent"
    );
    let (_, listed) = fixture.json(&["sessions"]);
    assert_eq!(
        session(&listed["data"], "builder")["cacophony"],
        json!({"kind": "visiting", "agent": "visiting-b", "project": "demo"})
    );

    // Deregistered: it stays so, and says so; the managed agent is refused.
    let (code, sent) = fixture.json(&["sessions", "set", "--all", "--cacophony", "deregister"]);
    assert_eq!(code, 3, "{sent}");
    assert_eq!(
        (&sent["data"]["sent"], &sent["data"]["failed"]),
        (&json!(3), &json!(1))
    );
    assert_eq!(
        of(&sent["data"], "vega/vega-dev-0")["error"],
        "a managed Cacophony agent is not deregistered here"
    );
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-b", "/caco-agent-deregister"),
            ("chord-old", "/caco-agent-deregister"),
            ("chord-a", "/caco-agent-deregister")
        ]
    );
    let (_, listed) = fixture.json(&["sessions"]);
    assert_eq!(
        session(&listed["data"], "planner")["cacophony"],
        json!({"kind": "deregistered"})
    );
    assert_eq!(
        session(&listed["data"], "vega-dev-0")["cacophony"]["kind"],
        "managed"
    );
    let out = fixture
        .command()
        .args(["sessions", "set", "-a", "planner", "--cacophony", "leave"])
        .output()
        .unwrap();
    assert!(!out.status.success());

    // A node whose agent-utils has no deregister command: nothing is sent.
    let older = Fixture::new(
        Fake {
            commands: Some(vec!["context".into(), "caco-agent-register".into()]),
            ..Fake::default()
        },
        "",
    );
    let (code, sent) = older.json(&[
        "sessions",
        "set",
        "-a",
        "planner",
        "--cacophony",
        "deregister",
    ]);
    assert_eq!(code, 3, "{sent}");
    assert_eq!(
        sent["data"]["receipts"][0]["error"],
        "/caco-agent-deregister is not a command in that session"
    );
    assert!(older.submits().is_empty());
}

#[test]
fn what_a_session_cannot_take_is_refused_and_nothing_reaches_an_agent_as_a_prompt() {
    let fixture = Fixture::new(
        Fake {
            // This node's sessions have /context but no visual thoughts.
            commands: Some(vec!["context".into(), "loop".into(), "goal".into()]),
            ..Fake::default()
        },
        "",
    );
    let (_, listed) = fixture.json(&["sessions"]);
    assert_eq!(
        session(&listed["data"], "planner")["commands"],
        json!(["context"])
    );

    // A model the node lacks, a level the model lacks, a limit past the
    // window and a command the session lacks: each part says why, and the
    // rest of the change still applies.
    let (code, sent) = fixture.json(&[
        "sessions",
        "set",
        "-a",
        "planner",
        "--model",
        "copilot/other",
        "--context",
        "2m",
        "--thoughts",
        "on",
        "--compact",
    ]);
    assert_eq!(code, 3, "{sent}");
    let receipts = sent["data"]["receipts"].as_array().unwrap();
    assert_eq!(
        outcomes(&sent["data"]),
        [
            ("model copilot/other", false),
            ("/context 2000000", false),
            ("/thoughts on", false),
            ("compact", true),
        ]
    );
    assert!(
        receipts[0]["error"]
            .as_str()
            .unwrap()
            .contains("not a model of its personal profile")
    );
    assert!(
        receipts[1]["error"]
            .as_str()
            .unwrap()
            .contains("must be under its window")
    );
    assert_eq!(
        receipts[2]["error"],
        "/thoughts is not a command in that session"
    );
    assert_eq!(pair(&fixture.submits()), [("chord-a", "/context 2000000")]);
    assert_eq!(fixture.calls().len(), 1, "only the compaction");

    let (code, sent) = fixture.json(&["sessions", "set", "-a", "planner", "--thinking", "low"]);
    assert_eq!(code, 3);
    assert!(
        sent["data"]["receipts"][0]["error"]
            .as_str()
            .unwrap()
            .contains("copilot/big has no thinking level low (off, high, xhigh)")
    );
    assert!(fixture.calls().is_empty());

    // Checked before anything is read or sent.
    for bad in [
        vec!["sessions", "set", "-a", "planner"],
        vec!["sessions", "set", "--compact"],
        vec!["sessions", "set", "-a", "planner", "--model", "big"],
        vec!["sessions", "set", "-a", "planner", "--thinking", "extreme"],
        vec!["sessions", "set", "-a", "planner", "--context", "lots"],
        vec!["sessions", "set", "-a", "planner", "--thoughts", "maybe"],
        vec!["sessions", "set", "-a", "nobody", "--compact"],
        vec!["sessions", "set", "-a", "archived", "--compact"],
    ] {
        let out = fixture.command().arg("--json").args(&bad).output().unwrap();
        assert!(!out.status.success(), "{bad:?}");
    }
    assert!(fixture.submits().is_empty() && fixture.calls().is_empty());

    // A node whose agent-utils has none of the commands: pi-daemon would take
    // "/context 300k" as a prompt for the agent. It is never submitted.
    let bare = Fixture::new(
        Fake {
            speech_defaults: Some(json!({"commands": false})),
            ..Fake::default()
        },
        "",
    );
    let (code, sent) = bare.json(&[
        "sessions",
        "set",
        "--all",
        "--context",
        "300k",
        "--thoughts",
        "off",
    ]);
    assert_eq!(code, 3, "{sent}");
    assert_eq!(sent["data"]["failed"], 8);
    assert!(
        sent["data"]["receipts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["error"]
                .as_str()
                .unwrap()
                .ends_with("is not a command in that session"))
    );
    assert!(bare.submits().is_empty(), "nothing reached an agent");
    let (code, refused) = bare.json(&["loops", "stop", "vega/chord-a", "1"]);
    assert_ne!(code, 0, "{refused}");
    assert_eq!(
        refused["error"]["message"],
        "/loop is not a command in that session"
    );
    assert!(bare.submits().is_empty(), "nothing reached an agent");
}

#[test]
fn a_loop_is_stopped_by_its_own_command_and_a_paused_goal_resumed() {
    let fixture = Fixture::new(Fake::default(), "");
    let (_, listed) = fixture.json(&["loops"]);
    let loops = &listed["data"]["nodes"][0]["sessions"][0]["loops"];
    assert_eq!(loops.as_array().unwrap().len(), 4);
    assert_eq!(loops[2]["paused"], "its nudge limit");
    assert!(loops[0].get("paused").is_none());

    for (number, text) in [
        ("2", "/cron stop 2"),
        ("4", "/after cancel 4"),
        ("1", "/loop stop 1"),
    ] {
        let (code, sent) = fixture.json(&["loops", "stop", "vega/chord-a", number]);
        assert_eq!(code, 0, "{sent}");
        assert_eq!(outcomes(&sent["data"]), [(text, true)]);
    }
    let (code, sent) = fixture.json(&["loops", "resume", "vega/chord-a", "3"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(outcomes(&sent["data"]), [("/goal resume 3", true)]);
    assert!(
        sent["data"]["receipts"][0]["notices"][0]
            .as_str()
            .unwrap()
            .starts_with("Goal #3 resumed")
    );
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-a", "/cron stop 2"),
            ("chord-a", "/after cancel 4"),
            ("chord-a", "/loop stop 1"),
            ("chord-a", "/goal resume 3"),
        ]
    );
    let (_, listed) = fixture.json(&["loops"]);
    let loops = listed["data"]["nodes"][0]["sessions"][0]["loops"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(loops.len(), 1, "only the goal is left");
    assert!(loops[0].get("paused").is_none(), "and it is nudged again");

    // Not paused, not there, not a session, not an action: nothing is sent.
    for bad in [
        vec!["loops", "resume", "vega/chord-a", "3"],
        vec!["loops", "stop", "vega/chord-a", "9"],
        vec!["loops", "stop", "vega/chord-b", "1"],
        vec!["loops", "stop", "chord-a", "3"],
        vec!["loops", "stop", "lyra/chord-a", "3"],
    ] {
        let out = fixture.command().arg("--json").args(&bad).output().unwrap();
        assert!(!out.status.success(), "{bad:?}");
    }
    assert!(fixture.submits().is_empty());
    let (code, sent) = fixture.json(&["loops", "stop", "vega/chord-a", "3"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(pair(&fixture.submits()), [("chord-a", "/goal stop 3")]);
}

#[test]
fn a_message_reaches_the_selected_agents_and_a_session_is_stopped_renamed_or_archived() {
    let fixture = Fixture::new(Fake::default(), "");
    // One message to several agents: read at the next step by default.
    let (code, sent) = fixture.json(&[
        "sessions",
        "send",
        "-a",
        "planner",
        "-a",
        "vega/chord-b",
        "wrap up",
        "and commit",
    ]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        outcomes(&sent["data"]),
        [("message", true), ("message", true)]
    );
    assert_eq!(
        pair(&fixture.submits()),
        [
            ("chord-a", "wrap up and commit"),
            ("chord-b", "wrap up and commit")
        ]
    );
    let busy = || std::mem::take(&mut fixture.fake.lock().unwrap().busy);
    assert_eq!(pair(&busy()), [("chord-a", "steer"), ("chord-b", "steer")]);
    // Every listed session, after its turn.
    let (code, sent) = fixture.json(&[
        "sessions",
        "send",
        "--all",
        "--queue",
        "report -v when done",
    ]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(sent["data"]["sent"], 4);
    assert_eq!(fixture.submits().len(), 4);
    assert!(busy().iter().all(|(_, mode)| mode == "followUp"));

    // A session's own command runs there, and says what it did; pi-daemon's
    // own, an unknown one and a shell command are no messages.
    let (code, sent) = fixture.json(&["sessions", "send", "-a", "planner", "/thoughts off"]);
    assert_eq!(code, 0, "{sent}");
    assert!(
        sent["data"]["receipts"][0]["notices"][0]
            .as_str()
            .unwrap()
            .contains("visual thoughts")
    );
    assert_eq!(pair(&fixture.submits()), [("chord-a", "/thoughts off")]);
    let (code, sent) =
        fixture.json(&["sessions", "send", "-a", "planner", "/skill:notes", "today"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        pair(&fixture.submits()),
        [("chord-a", "/skill:notes today")]
    );
    for (text, why) in [
        (
            "/compact",
            "/compact is pi-daemon's own command: it is not sent as a message",
        ),
        ("/thoughs off", "/thoughs is not a command in that session"),
        (
            "/home/u/notes is stale",
            "/home/u/notes is not a command in that session",
        ),
    ] {
        let (code, sent) = fixture.json(&["sessions", "send", "-a", "planner", text]);
        assert_eq!(code, 3, "{sent}");
        assert_eq!(sent["data"]["receipts"][0]["error"], why);
    }
    for bad in [
        vec!["sessions", "send", "-a", "planner", "!rm -rf x"],
        vec!["sessions", "send", "-a", "planner", "  "],
        vec!["sessions", "send", "hello"],
        vec!["sessions", "send", "-a", "nobody", "hello"],
        vec!["sessions", "rename", "planner", "  "],
        vec!["sessions", "archive"],
        vec!["sessions", "stop"],
    ] {
        let out = fixture.command().arg("--json").args(&bad).output().unwrap();
        assert!(!out.status.success(), "{bad:?}");
    }
    assert!(fixture.submits().is_empty() && fixture.calls().is_empty());

    // The turn in progress ends; its background jobs are stopped by
    // pi-daemon's own command, which says so during a run.
    let (code, sent) = fixture.json(&["sessions", "kill-jobs", "-a", "planner", "-a", "builder"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        outcomes(&sent["data"]),
        [("/jobs kill all", true), ("/jobs kill all", true)]
    );
    assert_eq!(
        sent["data"]["receipts"][0]["notices"],
        json!(["Stopped 2 background jobs."])
    );
    let (code, sent) = fixture.json(&["sessions", "stop", "-a", "planner"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(outcomes(&sent["data"]), [("stop", true)]);
    let (_, listed) = fixture.json(&["sessions"]);
    assert_eq!(session(&listed["data"], "planner")["working"], false);

    // A title, then out of the list.
    let (code, sent) = fixture.json(&["sessions", "rename", "vega/planner", "release", " planner"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(outcomes(&sent["data"]), [("rename release planner", true)]);
    let (code, sent) = fixture.json(&[
        "sessions",
        "archive",
        "-a",
        "release planner",
        "-a",
        "builder",
    ]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        outcomes(&sent["data"]),
        [("archive", true), ("archive", true)]
    );
    assert_eq!(
        fixture.calls(),
        [
            (
                "conversation.command".to_owned(),
                json!({"sessionId": "chord-a", "text": "/jobs kill all"})
            ),
            (
                "conversation.command".to_owned(),
                json!({"sessionId": "chord-b", "text": "/jobs kill all"})
            ),
            (
                "conversation.abort".to_owned(),
                json!({"sessionId": "chord-a"})
            ),
            (
                "session.rename".to_owned(),
                json!({"sessionId": "chord-a", "title": "release planner"})
            ),
            (
                "session.mark".to_owned(),
                json!({"sessionId": "chord-a", "isArchived": true})
            ),
            (
                "session.mark".to_owned(),
                json!({"sessionId": "chord-b", "isArchived": true})
            ),
        ]
    );
    let (_, listed) = fixture.json(&["sessions"]);
    let titles: Vec<&str> = listed["data"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["long idle", "vega-dev-0"]);
}

struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The last turn of an agent: what it was told, and its replies as
/// `(stop reason, words, the provider's error)`.
fn turn(prompt: &str, replies: &[(&str, &str, &str)]) -> Value {
    let mut entries = vec![json!({"id": 1, "kind": "pi.user",
        "model": [{"role": "user", "content": prompt}]})];
    for (at, (stop, words, error)) in replies.iter().enumerate() {
        let mut reply = json!({"role": "assistant", "stopReason": stop,
            "content": [{"type": "text", "text": words}]});
        if !error.is_empty() {
            reply["errorMessage"] = json!(error);
        }
        entries.push(json!({"id": at + 2, "kind": "pi.assistant", "model": [reply]}));
    }
    json!({"running": false, "entries": entries})
}

/// `builder`'s last run failed, `vega-dev-0` asks in words and `long idle`
/// finished; `planner` works.
fn stopping() -> Fixture {
    let fixture = Fixture::new(Fake::default(), "");
    let mut fake = fixture.fake.lock().unwrap();
    for row in &mut fake.chord_sessions {
        if row["id"] == "chord-b" {
            row["failed"] = json!(true);
        }
    }
    fake.history = vec![
        (
            "chord-b".into(),
            turn(
                "Go on",
                &[
                    ("toolUse", "The tests pass. I'll open the pull request.", ""),
                    (
                        "error",
                        "",
                        "Credential store modify failed: Lock file is already being held",
                    ),
                ],
            ),
        ),
        (
            "vega-dev-0".into(),
            turn(
                "Compare them",
                &[(
                    "stop",
                    "Both layouts work.\n\nWhich **one** do you prefer?",
                    "",
                )],
            ),
        ),
        (
            "chord-old".into(),
            turn("Merge it", &[("stop", "It is merged and live.", "")]),
        ),
    ];
    drop(fake);
    fixture
}

#[test]
fn a_slash_command_after_it_stopped_does_not_hide_how() {
    let fixture = stopping();
    for (at, commands) in [2, 1].into_iter().enumerate() {
        fixture.fake.lock().unwrap().history[at].1["commands"] = json!(commands);
    }
    let (code, board) = fixture.json(&["sessions", "stopped"]);
    assert_eq!(code, 0, "{board}");
    let said: Vec<_> = board["data"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["stopped"]["said"].as_str().unwrap())
        .collect();
    assert_eq!(
        said,
        [
            "The tests pass. I'll open the pull request.",
            "Which one do you prefer?"
        ]
    );
    let mut read = fixture.fake.lock().unwrap().history_reads.clone();
    read.sort();
    assert_eq!(
        read,
        ["chord-b", "chord-b", "chord-b", "vega-dev-0", "vega-dev-0"]
    );
}

#[test]
fn agents_that_stopped_short_are_listed_with_why_and_continued_on_a_press() {
    let fixture = stopping();
    let reads = || std::mem::take(&mut fixture.fake.lock().unwrap().history_reads);
    let (code, board) = fixture.json(&["sessions", "stopped"]);
    assert_eq!(code, 0, "{board}");
    let listed: Vec<_> = board["data"]["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            let stop = &s["stopped"];
            (
                s["title"].as_str().unwrap(),
                stop["kind"].as_str().unwrap(),
                stop["why"].as_str().unwrap(),
                stop["said"].as_str().unwrap(),
                stop["next"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        listed,
        [
            (
                "builder",
                "failed",
                "It couldn't renew its sign-in",
                "The tests pass. I'll open the pull request.",
                "continue"
            ),
            (
                "vega-dev-0",
                "asked",
                "It asked you, but only in words",
                "Which one do you prefer?",
                "reply"
            ),
        ]
    );
    assert_eq!(board["data"]["endings_pending"], 0);
    // Neither the one at work nor an archived one is read, and an old ending
    // only where the run failed.
    let mut read = reads();
    read.sort();
    assert_eq!(read, ["chord-b", "vega-dev-0"]);
    // Listing them tells no agent anything.
    assert!(fixture.submits().is_empty());

    // Only the one a push may be enough for.
    let (code, sent) = fixture.json(&["sessions", "continue", "--all"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(outcomes(&sent["data"]), [("continue", true)]);
    assert_eq!(pair(&fixture.submits()), [("chord-b", "continue")]);
    // It works now: a second press adds nothing to its turn.
    let (code, sent) = fixture.json(&["sessions", "continue", "-a", "builder"]);
    assert_eq!(code, 3, "{sent}");
    assert!(fixture.submits().is_empty());

    // Left as it is, it is not counted among those to look at.
    let (code, sent) = fixture.json(&["sessions", "leave", "-a", "vega-dev-0"]);
    assert_eq!(code, 0, "{sent}");
    assert_eq!(
        fixture.calls(),
        [(
            "session.mark".to_owned(),
            json!({"sessionId": "vega-dev-0", "isRead": true})
        )]
    );
    let (_, board) = fixture.json(&["sessions", "stopped"]);
    let left = &board["data"]["sessions"];
    assert_eq!(left.as_array().unwrap().len(), 1, "{board}");
    assert_eq!(left[0]["stopped"]["seen"], true);
    let (code, sent) = fixture.json(&["sessions", "continue", "--all"]);
    assert_eq!((code, &sent["data"]["sent"]), (0, &json!(0)), "{sent}");
}

#[test]
fn an_ending_is_read_once_and_not_at_all_where_the_daemon_keeps_it() {
    let fixture = stopping();
    let (_server, address) = dash(&fixture);
    let reads = || std::mem::take(&mut fixture.fake.lock().unwrap().history_reads).len();
    let board = get_json(address, "/api/sessions?fresh=1");
    // One read for each that stopped, over as many watched reads as it takes.
    assert_eq!(session(&board, "builder")["stopped"]["kind"], "failed");
    for _ in 0..3 {
        get_json(address, "/api/sessions");
        std::thread::sleep(Duration::from_millis(300));
    }
    let board = get_json(address, "/api/sessions?fresh=1");
    assert_eq!(
        session(&board, "builder")["stopped"]["why"],
        "It couldn't renew its sign-in"
    );
    assert_eq!(session(&board, "long idle")["stopped"], Value::Null);
    assert!(reads() <= 2);
    // pi-daemon says itself how the next run ended.
    {
        let mut fake = fixture.fake.lock().unwrap();
        let row = fake
            .chord_sessions
            .iter_mut()
            .find(|r| r["id"] == "chord-b")
            .unwrap();
        row["failed"] = json!(false);
        row["activeAt"] = json!(now_ms());
        row["ended"] = json!({"how": "aborted", "tail": "Halfway through the rename."});
    }
    let board = get_json(address, "/api/sessions?fresh=1");
    let stop = &session(&board, "builder")["stopped"];
    assert_eq!(
        (&stop["kind"], &stop["said"]),
        (&json!("cut"), &json!("Halfway through the rename."))
    );
    assert_eq!(reads(), 0);
}

fn dash(fixture: &Fixture) -> (Running, SocketAddr) {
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

/// One HTTP/1.1 exchange; the status and the body.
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
/// The body's one JSON object (it may be chunked).
fn object(text: &str) -> Value {
    text.find('{')
        .zip(text.rfind('}'))
        .and_then(|(a, b)| serde_json::from_str(&text[a..=b]).ok())
        .unwrap_or(Value::Null)
}
fn get_json(address: SocketAddr, path: &str) -> Value {
    let (status, body) = http(address, "GET", path, &[], None);
    assert_eq!(status, 200, "{path}: {body}");
    object(&body)
}
fn post_json(address: SocketAddr, path: &str, headers: &[&str], body: &Value) -> (u16, Value) {
    let (status, text) = http(address, "POST", path, headers, Some(body));
    (status, object(&text))
}

#[test]
fn the_dash_serves_the_sessions_live_and_changes_them_only_for_its_own_page() {
    let fixture = Fixture::new(Fake::default(), "");
    let (_server, address) = dash(&fixture);
    let mine = ["x-ag-dash: 1"];

    // The page and its script.
    let (status, page) = http(address, "GET", "/", &[], None);
    assert_eq!(status, 200);
    assert!(page.contains("id=\"tab-sessions\"") && page.contains("/sessions.js"));
    let (status, script) = http(address, "GET", "/sessions.js", &[], None);
    assert_eq!(status, 200);
    assert!(script.contains("/api/sessions/events"));

    // The sessions, read when first asked for.
    let board = get_json(address, "/api/sessions");
    assert_eq!(session(&board, "planner")["model"], "copilot/big");
    let state = get_json(address, "/api/state");
    assert_eq!(
        state["sessions"],
        json!({"enabled": true, "sessions": 4, "working": 1, "observed_ms": board["observed_ms"]})
    );

    // The live stream starts with them.
    {
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        write!(
            stream,
            "GET /api/sessions/events HTTP/1.1\r\nHost: {address}\r\nAccept: text/event-stream\r\n\r\n"
        )
        .unwrap();
        let mut seen = String::new();
        let mut buffer = [0u8; 4096];
        while !seen.contains("\"window_minutes\"") {
            let read = stream.read(&mut buffer).unwrap();
            assert!(read > 0, "the stream ended: {seen}");
            seen.push_str(&String::from_utf8_lossy(&buffer[..read]));
        }
        assert!(seen.contains("event: sessions"), "{seen}");
    }
    // The keyboard's keys follow a short form: who works or stopped, no more.
    {
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        write!(
            stream,
            "GET /api/sessions/events?for=keys HTTP/1.1\r\nHost: {address}\r\nAccept: text/event-stream\r\n\r\n"
        )
        .unwrap();
        let mut seen = String::new();
        let mut buffer = [0u8; 4096];
        while !seen.contains("\"brief\":true") {
            let read = stream.read(&mut buffer).unwrap();
            assert!(read > 0, "the stream ended: {seen}");
            seen.push_str(&String::from_utf8_lossy(&buffer[..read]));
        }
        assert!(seen.contains("event: sessions"), "{seen}");
        assert!(
            !seen.contains("window_minutes") && !seen.contains("\"model\""),
            "{seen}"
        );
    }

    // Another origin may neither watch nor change anything.
    let (status, _) = http(
        address,
        "GET",
        "/api/sessions/events",
        &["Origin: http://evil.example"],
        None,
    );
    assert_eq!(status, 403);
    let change =
        json!({"sessions": ["vega/chord-a", "vega/chord-b"], "thinking": "off", "thoughts": "off"});
    let (status, _) = post_json(address, "/api/sessions/set", &[], &change);
    assert_eq!(status, 403, "the dash's own header is required");
    let (status, _) = post_json(
        address,
        "/api/sessions/set",
        &["x-ag-dash: 1", "Origin: http://evil.example"],
        &change,
    );
    assert_eq!(status, 403);
    let stop = json!({"agent": "vega/chord-a", "number": 1, "action": "stop"});
    let (status, _) = post_json(address, "/api/loops/send", &[], &stop);
    assert_eq!(status, 403);
    assert!(fixture.submits().is_empty() && fixture.calls().is_empty());

    // The page's own change: receipts, and the sessions read after it.
    let (status, done) = post_json(address, "/api/sessions/set", &mine, &change);
    assert_eq!(status, 200, "{done}");
    assert_eq!((&done["sent"], &done["failed"]), (&json!(4), &json!(0)));
    assert_eq!(session(&done["sessions"], "planner")["thinking"], "off");
    assert_eq!(
        session(&done["sessions"], "builder")["thoughts"]["choice"],
        "off"
    );
    assert_eq!(fixture.calls().len(), 2);
    assert_eq!(
        pair(&fixture.submits()),
        [("chord-a", "/thoughts off"), ("chord-b", "/thoughts off")]
    );
    // A change that says nothing, or that the page could not have made.
    let (status, refused) = post_json(
        address,
        "/api/sessions/set",
        &mine,
        &json!({"sessions": ["vega/chord-a"]}),
    );
    assert_eq!(status, 400, "{refused}");
    assert!(
        refused["error"]
            .as_str()
            .unwrap()
            .contains("nothing to change")
    );
    let (status, done) = post_json(
        address,
        "/api/sessions/set",
        &mine,
        &json!({"sessions": ["vega/chord-e"], "compact": true}),
    );
    assert_eq!(status, 200);
    assert_eq!(done["receipts"][0]["error"], "not a session listed now");
    assert!(fixture.calls().is_empty());

    // A message to the selection, and an action; another origin sends none.
    let message = json!({"sessions": ["vega/chord-a", "vega/chord-b"], "action": "message", "text": "status?", "when_busy": "queue"});
    let (status, _) = post_json(address, "/api/sessions/act", &[], &message);
    assert_eq!(status, 403);
    assert!(fixture.submits().is_empty());
    let (status, done) = post_json(address, "/api/sessions/act", &mine, &message);
    assert_eq!(status, 200, "{done}");
    assert_eq!((&done["sent"], &done["failed"]), (&json!(2), &json!(0)));
    assert_eq!(
        pair(&fixture.submits()),
        [("chord-a", "status?"), ("chord-b", "status?")]
    );
    let (status, done) = post_json(
        address,
        "/api/sessions/act",
        &mine,
        &json!({"sessions": ["vega/chord-b"], "action": "rename", "title": "the builder"}),
    );
    assert_eq!(status, 200, "{done}");
    assert_eq!(
        session(&done["sessions"], "the builder")["key"],
        "vega/chord-b"
    );
    for refused in [
        json!({"sessions": ["vega/chord-a"], "action": "restart"}),
        json!({"sessions": ["vega/chord-a"], "action": "stop", "text": "now"}),
        json!({"sessions": ["vega/chord-a", "vega/chord-b"], "action": "rename", "title": "both"}),
        json!({"sessions": ["vega/chord-a"], "action": "message", "text": "!ls"}),
    ] {
        let (status, body) = post_json(address, "/api/sessions/act", &mine, &refused);
        assert_eq!(status, 400, "{refused}: {body}");
    }
    assert_eq!(fixture.calls().len(), 1, "only the rename");

    // A loop stopped from the Loops view; the loops are read again.
    let (status, done) = post_json(address, "/api/loops/send", &mine, &stop);
    assert_eq!(status, 200, "{done}");
    assert_eq!(done["receipts"][0]["text"], "/loop stop 1");
    assert_eq!(done["receipts"][0]["ok"], true);
    assert_eq!(pair(&fixture.submits()), [("chord-a", "/loop stop 1")]);
    let (status, refused) = post_json(
        address,
        "/api/loops/send",
        &mine,
        &json!({"agent": "vega/chord-a", "number": 1, "action": "stop"}),
    );
    assert_eq!(status, 400, "{refused}");
    for _ in 0..50 {
        let state = get_json(address, "/api/state");
        let left = state["loops"]["nodes"][0]["sessions"][0]["loops"]
            .as_array()
            .map(Vec::len);
        if left == Some(3) && state["loops_refreshing"] == false {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("the stopped loop is still listed");
}

/// Nothing in a session's row says that its paused goal was resumed: the dash, which told it
/// so, reads it again all the same.
#[test]
fn a_goal_resumed_from_the_dash_is_shown_as_resumed() {
    let fixture = Fixture::new(Fake::default(), "");
    fixture.fake.lock().unwrap().loops_docs = vec![(
        "chord-b".into(),
        json!({"next": 2, "loops": {
            "1": {"taskId": "1", "kind": "goal", "prompt": "all tests pass", "nudges": 20,
                  "maxNudges": 20, "startedAt": 5, "paused": "its nudge limit"},
        }}),
    )];
    let (_server, address) = dash(&fixture);
    let paused = |expected: Value| {
        for _ in 0..50 {
            let state = get_json(address, "/api/state");
            let goal = &state["loops"]["nodes"][0]["sessions"][0]["loops"][0];
            if goal["kind"] == "goal" && goal["paused"] == expected {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    };
    assert!(paused(json!("its nudge limit")));
    let origin = format!("Origin: http://{address}");
    let mine = ["x-ag-dash: 1", origin.as_str()];
    let resume = json!({"agent": "vega/chord-b", "number": 1, "action": "resume"});
    let (status, done) = post_json(address, "/api/loops/send", &mine, &resume);
    assert_eq!(status, 200, "{done}");
    assert_eq!(done["receipts"][0]["ok"], true, "{done}");
    assert!(paused(Value::Null), "still shown as paused");
}

#[test]
fn the_dash_reads_out_what_an_agent_last_said() {
    let fixture = stopping();
    fixture.fake.lock().unwrap().history[2].1["commands"] = json!(2);
    let (_server, address) = dash(&fixture);
    let said = |path: &str, headers: &[&str]| {
        let (status, text) = http(address, "GET", path, headers, None);
        (status, object(&text)["said"].clone())
    };
    let old = "/api/sessions/said?session=vega/chord-old";
    assert_eq!(
        said(old, &[]).0,
        403,
        "only for a client that says it is one"
    );
    // Past the commands it was given since.
    let mine = ["x-ag-dash: 1"];
    assert_eq!(said(old, &mine), (200, json!("It is merged and live.")));
    let planner = "/api/sessions/said?session=vega/chord-a";
    assert_eq!(said(planner, &mine), (200, json!("")));
    assert_eq!(said("/api/sessions/said?session=nobody", &mine).0, 400);
    assert!(fixture.calls().is_empty());
}

#[test]
fn the_dash_without_the_sessions_view_serves_none() {
    let fixture = Fixture::new(Fake::default(), "sessions:\n  enabled: false\n");
    let (_server, address) = dash(&fixture);
    let state = get_json(address, "/api/state");
    assert_eq!(state["sessions"]["enabled"], false);
    for path in ["/api/sessions", "/api/sessions/events"] {
        let (status, _) = http(address, "GET", path, &[], None);
        assert_eq!(status, 404, "{path}");
    }
    let (status, _) = post_json(
        address,
        "/api/sessions/set",
        &["x-ag-dash: 1"],
        &json!({"sessions": ["vega/chord-a"], "compact": true}),
    );
    assert_eq!(status, 404);
    let out = fixture
        .command()
        .args(["--json", "sessions"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(fixture.calls().is_empty());
}

/// The titles a listing holds, in its order.
fn titles(board: &Value) -> Vec<&str> {
    let sessions = board["sessions"].as_array().unwrap();
    sessions
        .iter()
        .map(|s| s["title"].as_str().unwrap())
        .collect()
}

#[test]
fn a_rule_picks_sessions_and_changes_only_the_number_that_was_seen() {
    let fixture = Fixture::new(Fake::default(), "");
    for (rule, picked) in [
        ("model:big", vec!["long idle", "planner", "vega-dev-0"]),
        ("model:big idle:>2d", vec!["long idle"]),
        ("-model:big", vec!["builder"]),
        ("state:working", vec!["planner"]),
        ("context:>100k", vec!["planner"]),
        ("project:proj", vec!["vega-dev-0"]),
        ("name:*idle", vec!["long idle"]),
        ("idle:>400d", vec![]),
    ] {
        let (code, listed) = fixture.json(&["sessions", "--rule", rule]);
        assert_eq!(code, 0, "{listed}");
        assert_eq!(titles(&listed["data"]), picked, "{rule}");
        assert!(listed["data"].get("untold").is_none(), "{rule}: {listed}");
    }
    let (code, refused) = fixture.json(&["sessions", "--rule", "modle:big"]);
    assert_ne!(code, 0);
    assert!(
        refused.to_string().contains("no rule is named"),
        "{refused}"
    );

    // Shown first; changed only for the number seen.
    let set = [
        "sessions",
        "set",
        "--rule",
        "model:big idle:>1m",
        "--thinking",
        "xhigh",
    ];
    let (code, shown) = fixture.json(&set);
    assert_eq!(code, 0, "{shown}");
    assert_eq!(titles(&shown["data"]), ["long idle", "vega-dev-0"]);
    assert!(fixture.calls().is_empty(), "looking changes nothing");
    let expect = |n: &'static str| [&set[..], &["--expect", n]].concat();
    let (code, refused) = fixture.json(&expect("3"));
    assert_ne!(code, 0);
    let said = refused.to_string();
    assert!(
        said.contains("picks 2 sessions") && said.contains("vega/long idle"),
        "{said}"
    );
    assert!(fixture.calls().is_empty());
    let (code, sent) = fixture.json(&expect("2"));
    assert_eq!(code, 0, "{sent}");
    let mut told: Vec<Value> = fixture.calls().into_iter().map(|(_, p)| p).collect();
    told.sort_by_key(|p| p["sessionId"].to_string());
    assert_eq!(
        told,
        [
            json!({"sessionId": "chord-old", "thinkingLevel": "xhigh"}),
            json!({"sessionId": "vega-dev-0", "thinkingLevel": "xhigh"}),
        ]
    );
    // A rule for everything, or beside names, is refused.
    let empty = ["sessions", "stop", "--rule", " ", "--expect", "4"];
    assert_ne!(fixture.json(&empty).0, 0);
    let both = ["sessions", "stop", "--rule", "idle:>1d", "-a", "planner"];
    let out = fixture.command().args(both).output().unwrap();
    assert!(!out.status.success());
    assert!(fixture.calls().is_empty() && fixture.submits().is_empty());
}

#[test]
fn a_model_a_name_and_an_archived_session_are_put_back() {
    let fixture = Fixture::new(Fake::default(), "");
    let undo = |args: &[&str]| fixture.json(&[&["sessions", "undo"], args].concat());
    let row = |id: &str, key: &str| {
        let fake = fixture.fake.lock().unwrap();
        let row = fake.chord_sessions.iter().find(|r| r["id"] == id).unwrap();
        row[key].clone()
    };
    assert_ne!(undo(&[]).0, 0, "nothing was done yet");

    let (_, sent) = fixture.json(&[
        "sessions",
        "set",
        "-a",
        "planner",
        "-a",
        "builder",
        "--model",
        "copilot/small",
        "--thinking",
        "low",
    ]);
    let model = sent["data"]["undo"].as_str().unwrap().to_owned();
    assert_eq!(row("chord-a", "model"), "copilot/small");
    let (_, sent) = fixture.json(&[
        "sessions",
        "archive",
        "--rule",
        "name:builder",
        "--expect",
        "1",
    ]);
    assert!(sent["data"]["undo"].is_string(), "{sent}");
    fixture.json(&["sessions", "rename", "planner", "release", "planner"]);
    assert_eq!(row("chord-a", "title"), "release planner");
    let (_, sent) = fixture.json(&["sessions", "send", "-a", "release planner", "hello"]);
    assert!(
        sent["data"].get("undo").is_none(),
        "a message is not undone"
    );

    // The last first, then an earlier one by its id.
    let (code, back) = undo(&[]);
    assert_eq!(code, 0, "{back}");
    assert_eq!(row("chord-a", "title"), "planner");
    let (code, back) = undo(&[]);
    assert_eq!(code, 0, "{back}");
    assert_eq!(row("chord-b", "isArchived"), false);
    let (code, back) = undo(&[&model]);
    assert_eq!(code, 0, "{back}");
    assert_eq!(
        (row("chord-a", "model"), row("chord-a", "thinkingLevel")),
        (json!("copilot/big"), json!("high"))
    );
    assert_eq!(
        back["data"]["receipts"].as_array().unwrap().len(),
        1,
        "builder was so already"
    );
    assert_ne!(undo(&[&model]).0, 0, "each once");

    // Changed again since: left as it is.
    fixture.json(&["sessions", "set", "-a", "builder", "--thinking", "off"]);
    let mut fake = fixture.fake.lock().unwrap();
    let builder = fake
        .chord_sessions
        .iter_mut()
        .find(|r| r["id"] == "chord-b")
        .unwrap();
    builder["thinkingLevel"] = json!("low");
    drop(fake);
    let (code, back) = undo(&[]);
    assert_eq!(code, 3, "{back}");
    assert_eq!(row("chord-b", "thinkingLevel"), "low");
}
