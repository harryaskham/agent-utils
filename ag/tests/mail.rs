//! Hermetic tests for `ag mail` and the dash's Mail tab (`/api/mail`,
//! `/api/mail/events`, `/api/mail/message`, `/api/mail/act`) at the real
//! process boundary against in-process fake pi-daemon `/chord` servers.
//! No real daemon, Pi settings or operator state is touched.
#[path = "support/fake_ahp.rs"]
mod fake_ahp;

use ag::{
    config::Host,
    mail::{ActInput, MailFleet, TaskRef},
    paratenic::Endpoint,
};
use fake_ahp::{Fake, TOKEN, fake_host_with};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_ag");

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn write_token(dir: &Path) -> PathBuf {
    let path = dir.join("token");
    std::fs::write(&path, format!("{TOKEN}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    path
}

fn endpoint(addr: SocketAddr, token: &Path) -> Endpoint {
    Endpoint {
        url: format!("ws://{addr}"),
        token_file: Some(token.to_path_buf()),
        allow_plaintext_non_loopback: false,
        source: "ag".into(),
    }
}

fn sample_fake(now: u64) -> Fake {
    let long_body = format!(
        "Critical release check (no wake): verify shard checksums before freeze.\n\n{}",
        "Detailed audit line for shard checksum verification.\n".repeat(15)
    );
    Fake {
        pi_daemon: true,
        bridge: Some(false),
        chord_sessions: vec![
            json!({"id": "s-idle-held", "title": "planner", "profile": "personal", "cwd": "/work/planner", "activeAt": now - 7_200_000, "liveWork": false, "isArchived": false}),
            json!({"id": "s-work-read", "title": "gallery", "profile": "personal", "cwd": "/work/gallery", "activeAt": now - 60_000, "liveWork": true, "isArchived": false}),
            json!({"id": "s-idle-empty", "title": "quiet", "profile": "personal", "cwd": "/work/quiet", "activeAt": now - 900_000, "liveWork": false, "isArchived": false}),
            json!({"id": "s-archived", "title": "old", "profile": "personal", "cwd": "/work/old", "activeAt": now - 10_000, "liveWork": false, "isArchived": true}),
        ],
        mail_docs: vec![
            (
                "s-idle-held".into(),
                json!({"next": 5, "tasks": {
                    "task-crit-001": {
                        "id": "task-crit-001", "n": 4, "messageId": "m4", "contextId": "c1",
                        "at": now - 3_600_000, "updatedAt": now - 3_600_000, "deliver": "next-turn",
                        "from": {"name": "vega-ctrl on vega", "url": "http://vega:7463/a2a/vega-ctrl"},
                        "text": long_body,
                    },
                    "task-noise-002": {
                        "id": "task-noise-002", "n": 3, "messageId": "m3", "contextId": "c1",
                        "at": now - 7_200_000, "updatedAt": now - 7_200_000, "deliver": "next-turn",
                        "expiresAt": now + 3_600_000,
                        "from": {"name": "cron on lyra"},
                        "text": "Routine nightly status broadcast.",
                    },
                    "task-expired-003": {
                        "id": "task-expired-003", "n": 2, "messageId": "m2", "contextId": "c1",
                        "at": now - 14_400_000, "updatedAt": now - 14_400_000, "deliver": "next-turn",
                        "expiresAt": now - 1_000,
                        "from": {"name": "probe on juno"},
                        "text": "Already expired window.",
                    },
                    "task-read-004": {
                        "id": "task-read-004", "n": 1, "messageId": "m1", "contextId": "c1",
                        "at": now - 20_000_000, "updatedAt": now - 19_000_000, "deliver": "now",
                        "submission": 12,
                        "from": {"name": "vega-ctrl on vega"},
                        "text": "Earlier waking instruction.",
                    },
                }}),
            ),
            (
                "s-work-read".into(),
                json!({"next": 2, "tasks": {
                    "task-work-001": {
                        "id": "task-work-001", "n": 1, "messageId": "mw1", "contextId": "cw1",
                        "at": now - 120_000, "updatedAt": now - 110_000, "deliver": "now",
                        "submission": 5,
                        "from": {"name": "renderer on lyra"},
                        "text": "New preview renders are ready.",
                    },
                }}),
            ),
            (
                "s-archived".into(),
                json!({"next": 2, "tasks": {
                    "task-arch-001": {
                        "id": "task-arch-001", "n": 1, "messageId": "ma1", "contextId": "ca1",
                        "at": now - 10_000, "updatedAt": now - 10_000, "deliver": "next-turn",
                        "from": {"name": "someone"},
                        "text": "Should not appear because session is archived.",
                    },
                }}),
            ),
        ],
        ..Default::default()
    }
}

struct Fixture {
    temp: TempDir,
    config: PathBuf,
    fake: Arc<Mutex<Fake>>,
}

impl Fixture {
    fn new(extra_cfg: &str) -> Self {
        let now = now_ms();
        let (daemon, fake) = fake_host_with(sample_fake(now));
        let temp = tempfile::tempdir().unwrap();
        let token = write_token(temp.path());
        let pi_settings = temp.path().join("pi-settings.json");
        std::fs::write(
            &pi_settings,
            json!({"client": {"tokenFile": token.display().to_string(), "hosts": [{"name": "vega", "url": format!("ws://{daemon}")}]}})
                .to_string(),
        )
        .unwrap();
        let config = temp.path().join("config.yaml");
        std::fs::write(
            &config,
            format!(
                "version: 1\nparatenic:\n  enabled: false\npi_daemon:\n  settings: {}\n  bridge: false\nswitchboard:\n  enabled: false\nsessions:\n  enabled: false\n{extra_cfg}hosts:\n  - name: vega\n    address: vega\n",
                pi_settings.display(),
            ),
        )
        .unwrap();
        Self { temp, config, fake }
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
        let value: Value = serde_json::from_slice(&out.stdout).unwrap_or_else(|_| {
            panic!(
                "non-JSON stdout for {args:?}: {}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            )
        });
        (
            out.status.code().unwrap_or(-1),
            value.get("data").cloned().unwrap_or(value),
        )
    }
}

struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn spawn_dash(fixture: &Fixture, extra: &[&str]) -> (ChildGuard, SocketAddr) {
    let mut child = fixture
        .command()
        .args([
            "--json",
            "dash",
            "--no-open",
            "--no-images",
            "--no-audio",
            "--no-tts",
            "--no-canvases",
            "--no-switchboard",
            "--no-sessions",
            "--bind",
            "127.0.0.1:0",
        ])
        .args(extra)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut line = String::new();
    let stdout = child.stdout.take().unwrap();
    BufReader::new(stdout).read_line(&mut line).unwrap();
    let started: Value = serde_json::from_str(&line)
        .unwrap_or_else(|e| panic!("dash did not emit started JSON ({e}): {line:?}"));
    let addr: SocketAddr = started["data"]["address"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    (ChildGuard(child), addr)
}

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

fn object(text: &str) -> Value {
    text.find('{')
        .zip(text.rfind('}'))
        .and_then(|(a, b)| serde_json::from_str(&text[a..=b]).ok())
        .unwrap_or(Value::Null)
}

#[tokio::test]
async fn later_pages_include_idle_mail_even_when_all_of_it_has_settled() {
    let dir = tempfile::tempdir().unwrap();
    let token = write_token(dir.path());
    let mut fake = sample_fake(now_ms());
    fake.chord_sessions[1]["liveWork"] = json!(false);
    fake.chord_sessions[1]["activeAt"] = json!(1);
    let held = fake.mail_docs[0].1.clone();
    for i in 0..202 {
        let id = format!("worker-{i}");
        fake.chord_sessions
            .insert(0, json!({"id":id, "activeAt":1}));
        fake.mail_docs.push((id, held.clone()));
    }
    let (addr, _) = fake_host_with(fake);
    let fleet = MailFleet::new(vec![(
        Host {
            name: "vega".into(),
            ..Host::local()
        },
        Some(endpoint(addr, &token)),
    )]);
    let board = fleet.refresh().await;
    assert_eq!(board.idle_mailboxes, 203);
    assert_eq!(board.mailboxes.len(), 204);
    assert_eq!(board.nodes[0].skipped, 0);
    let settled = board.mailboxes.last().unwrap();
    assert_eq!(settled.title, "gallery");
    assert!(!settled.working && settled.pending == 0);
}

#[tokio::test]
async fn fleet_reads_held_and_working_mailboxes_skips_archived_and_classifies_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let token = write_token(dir.path());
    let now = now_ms();
    let (vega_addr, _vega) = fake_host_with(sample_fake(now));
    let dead_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);

    let fleet = MailFleet::new(vec![
        (
            Host {
                name: "vega".into(),
                ..Host::local()
            },
            Some(endpoint(vega_addr, &token)),
        ),
        (
            Host {
                name: "offline-node".into(),
                ..Host::local()
            },
            Some(endpoint(dead_addr, &token)),
        ),
    ]);

    let board = fleet.refresh().await;
    assert_eq!(board.pending, 2);
    assert_eq!(board.idle_pending, 2);
    assert_eq!(board.waiting_mailboxes, 1);
    assert_eq!(board.idle_mailboxes, 1);
    assert_eq!(board.mailboxes.len(), 2);

    let planner = &board.mailboxes[0];
    assert_eq!(planner.key, "vega/s-idle-held");
    assert!(planner.idle_pending);
    assert_eq!(planner.pending, 2);
    assert_eq!(planner.non_waking_pending, 2);
    assert_eq!(planner.read, 1);
    assert_eq!(planner.expired, 1);
    assert_eq!(planner.items[0].id, "task-crit-001");
    assert_eq!(planner.items[0].state, "held");
    assert_eq!(planner.items[0].deliver, "next-turn");
    assert!(!planner.items[0].wakes);
    assert!(planner.items[0].more);

    let gallery = &board.mailboxes[1];
    assert_eq!(gallery.key, "vega/s-work-read");
    assert!(gallery.working);
    assert_eq!(gallery.pending, 0);
    assert_eq!(gallery.waking_count, 1);
    assert!(gallery.items[0].wakes);

    let off = board
        .nodes
        .iter()
        .find(|n| n.host == "offline-node")
        .unwrap();
    assert_eq!(off.state, "offline");

    let detail = fleet.show("vega/s-idle-held", "task-crit").await.unwrap();
    assert_eq!(detail.id, "task-crit-001");
    assert!(detail.text.len() > ag::mail::MAX_PREVIEW_CHARS);
    assert!(detail.text.contains("Detailed audit line"));
}

#[tokio::test]
async fn cancel_drops_held_mail_without_waking_and_wake_delivers_remaining() {
    let dir = tempfile::tempdir().unwrap();
    let token = write_token(dir.path());
    let now = now_ms();
    let (vega_addr, vega_state) = fake_host_with(sample_fake(now));
    let fleet = MailFleet::new(vec![(
        Host {
            name: "vega".into(),
            ..Host::local()
        },
        Some(endpoint(vega_addr, &token)),
    )]);

    // Unconfirmed action is refused.
    assert!(
        fleet
            .act(&ActInput {
                sessions: vec!["vega/s-idle-held".into()],
                action: "wake".into(),
                confirmed: false,
                ..ActInput::default()
            })
            .await
            .is_err()
    );

    // Cancel one held message: idle session stays idle (no conversation.submit).
    let cancel = fleet
        .act(&ActInput {
            sessions: vec!["vega/s-idle-held".into()],
            action: "cancel".into(),
            task_id: Some("task-noise-002".into()),
            confirmed: true,
            ..ActInput::default()
        })
        .await
        .unwrap();
    assert_eq!(cancel.sent, 1);
    assert_eq!(cancel.failed, 0);
    assert!(vega_state.lock().unwrap().submits.is_empty());

    let after_cancel = fleet.refresh().await;
    assert_eq!(after_cancel.pending, 1);
    assert_eq!(after_cancel.mailboxes[0].canceled, 1);

    // Canceling an already-read message fails cleanly.
    let bad_cancel = fleet
        .act(&ActInput {
            sessions: vec!["vega/s-idle-held".into()],
            action: "cancel".into(),
            task_id: Some("task-read-004".into()),
            confirmed: true,
            ..ActInput::default()
        })
        .await
        .unwrap();
    assert_eq!(bad_cancel.sent, 0);
    assert_eq!(bad_cancel.failed, 1);
    assert!(
        bad_cancel.receipts[0]
            .error
            .as_deref()
            .unwrap_or("")
            .contains("already read")
    );

    // Wake the mailbox prioritizing task-crit-001.
    let wake = fleet
        .act(&ActInput {
            sessions: vec!["vega/s-idle-held".into()],
            action: "wake".into(),
            task_id: Some("task-crit-001".into()),
            note: Some("Please confirm shard-2 first.".into()),
            confirmed: true,
            ..ActInput::default()
        })
        .await
        .unwrap();
    assert_eq!(wake.sent, 1);
    assert_eq!(wake.failed, 0);
    let submits = vega_state.lock().unwrap().submits.clone();
    assert_eq!(submits.len(), 1);
    assert!(submits[0].1.contains("task-cri"));
    assert!(submits[0].1.contains("Please confirm shard-2 first."));

    // Second wake after delivery refuses cleanly instead of waking twice.
    let after_wake = fleet.refresh().await;
    assert_eq!(after_wake.pending, 0);
    let double_wake = fleet
        .act(&ActInput {
            sessions: vec!["vega/s-idle-held".into()],
            action: "wake".into(),
            confirmed: true,
            ..ActInput::default()
        })
        .await
        .unwrap();
    assert_eq!(double_wake.sent, 0);
    assert_eq!(double_wake.failed, 1);
    assert!(
        double_wake.receipts[0]
            .error
            .as_deref()
            .unwrap_or("")
            .contains("no held mail waiting")
    );
}

#[tokio::test]
async fn cancel_all_and_unsafe_task_id_guard() {
    let dir = tempfile::tempdir().unwrap();
    let token = write_token(dir.path());
    let now = now_ms();
    let (vega_addr, vega_state) = fake_host_with(sample_fake(now));
    let fleet = MailFleet::new(vec![(
        Host {
            name: "vega".into(),
            ..Host::local()
        },
        Some(endpoint(vega_addr, &token)),
    )]);

    assert!(
        fleet
            .act(&ActInput {
                action: "cancel".into(),
                items: vec![TaskRef {
                    session: "vega/s-idle-held".into(),
                    task_id: "bad id; rm -rf".into(),
                }],
                confirmed: true,
                ..ActInput::default()
            })
            .await
            .is_err()
    );

    let res = fleet
        .act(&ActInput {
            sessions: vec!["vega/s-idle-held".into()],
            action: "cancel_all".into(),
            confirmed: true,
            ..ActInput::default()
        })
        .await
        .unwrap();
    assert_eq!(res.sent, 1);
    assert_eq!(res.failed, 0);
    assert!(vega_state.lock().unwrap().submits.is_empty());
    assert_eq!(fleet.refresh().await.pending, 0);
}

#[test]
fn soon_only_has_a_timer_while_held_with_a_wake_time() {
    let fixture = Fixture::new("");
    let due = now_ms() + 60_000;
    {
        let mut fake = fixture.fake.lock().unwrap();
        let tasks = &mut fake.mail_docs[0].1["tasks"];
        for id in [
            "task-crit-001",
            "task-noise-002",
            "task-expired-003",
            "task-read-004",
        ] {
            tasks[id]["deliver"] = json!("soon");
            if id != "task-crit-001" {
                tasks[id]["wakeAt"] = json!(due);
            }
        }
    }
    let (code, board) = fixture.json(&["mail"]);
    assert_eq!(code, 0);
    let planner = &board["mailboxes"][0];
    assert_eq!(planner["pending"], 2);
    assert_eq!(planner["non_waking_pending"], 1);
    assert_eq!(planner["waking_count"], 0);
    for item in planner["items"].as_array().unwrap() {
        assert_eq!(item["deliver"], "soon");
        let scheduled = item["id"] == "task-noise-002";
        assert_eq!(item["wakes"], scheduled);
        if scheduled {
            assert_eq!(item["wake_at_ms"], due);
        } else {
            assert!(item.get("wake_at_ms").is_none());
        }
    }
    let (_, detail) = fixture.json(&["mail", "show", "planner", "task-noise"]);
    assert_eq!(detail["wake_at_ms"], due);
    let human = fixture.command().arg("mail").output().unwrap();
    let stdout = String::from_utf8(human.stdout).unwrap();
    assert!(stdout.contains("soon · next turn (no timer)"));
    assert!(stdout.contains("soon · wake at"));
    assert!(fixture.fake.lock().unwrap().submits.is_empty());
}

#[test]
fn cli_and_mcp_mail_commands_list_show_cancel_and_wake() {
    let fixture = Fixture::new("");

    // Human text listing works cleanly without escaped newlines.
    let human = fixture.command().args(["mail"]).output().unwrap();
    assert!(human.status.success());
    let stdout = String::from_utf8_lossy(&human.stdout);
    assert!(stdout.contains("planner"));
    assert!(stdout.contains("2 held"));
    assert!(stdout.contains("next-turn"));
    assert!(!stdout.contains("\\n"));

    // JSON listing.
    let (code, board) = fixture.json(&["mail"]);
    assert_eq!(code, 0);
    assert_eq!(board["pending"], 2);
    assert_eq!(board["idle_pending"], 2);

    // Show full message by unique title and prefix.
    let (code, detail) = fixture.json(&["mail", "show", "planner", "task-crit"]);
    assert_eq!(code, 0);
    assert_eq!(detail["id"], "task-crit-001");
    assert!(detail["text"].as_str().unwrap().len() > ag::mail::MAX_PREVIEW_CHARS);

    // MCP ag_mail_act refuses without confirmed=true.
    let bad = fixture
        .command()
        .args([
            "call",
            "ag_mail_act",
            r#"{"action":"wake","all_idle":true,"confirmed":false}"#,
        ])
        .output()
        .unwrap();
    assert!(!bad.status.success());

    // CLI cancel one message without waking.
    let (code, receipt) = fixture.json(&[
        "mail",
        "cancel",
        "-a",
        "planner",
        "--task",
        "task-noise-002",
    ]);
    assert_eq!(code, 0);
    assert_eq!(receipt["sent"], 1);
    assert!(fixture.fake.lock().unwrap().submits.is_empty());

    // CLI wake --all-idle delivers remaining held mail.
    let (code, wake) = fixture.json(&["mail", "wake", "--all-idle"]);
    assert_eq!(code, 0);
    assert_eq!(wake["sent"], 1);
    assert_eq!(fixture.fake.lock().unwrap().submits.len(), 1);
    let (_, after) = fixture.json(&["mail"]);
    assert_eq!(after["pending"], 0);
}

#[test]
fn watched_mail_prioritizes_new_held_mail_even_on_a_cold_last_page() {
    let fixture = Fixture::new("");
    fixture
        .fake
        .lock()
        .unwrap()
        .chord_sessions
        .extend((0..510).map(|i| json!({"id":format!("cold-{i}"),"activeAt":1})));
    let (_guard, addr) = spawn_dash(&fixture, &[]);
    let read = || {
        let (status, body) = http(addr, "GET", "/api/mail?fresh=1", &[], None);
        assert_eq!(status, 200);
        object(&body)
    };
    let first = read();
    assert!(first["nodes"][0]["unchecked"].as_u64().unwrap() > 0);
    assert_eq!(first["pending"], 2);
    {
        let mut fake = fixture.fake.lock().unwrap();
        let held = fake.mail_docs[0].1.clone();
        fake.mail_docs.push(("cold-509".into(), held));
    }
    let second = read();
    assert_eq!(second["pending"], 4);
    assert!(
        second["mailboxes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == "cold-509")
    );
    assert!(fixture.fake.lock().unwrap().documents["pi-daemon.a2a"] <= 3 * 96);
}
#[test]
fn an_open_page_reads_a_quiet_mailbox_once_on_a_node_of_any_size() {
    let fixture = Fixture::new("");
    let rows = {
        let mut fake = fixture.fake.lock().unwrap();
        for row in &mut fake.chord_sessions {
            row["liveWork"] = json!(false);
        }
        let current = |row: &&Value| row["isArchived"] != true;
        fake.chord_sessions.iter().filter(current).count()
    };
    let (_guard, addr) = spawn_dash(&fixture, &[]);
    let read = || {
        let (status, body) = http(addr, "GET", "/api/mail?fresh=1", &[], None);
        assert_eq!(status, 200);
        object(&body)
    };
    let reads = || fixture.fake.lock().unwrap().documents["pi-daemon.a2a"];
    assert_eq!(read()["pending"], 2);
    assert_eq!(reads(), rows);
    // Held mail is no reason to open its session again: the row counts it.
    for _ in 0..5 {
        assert_eq!(read()["pending"], 2);
    }
    assert_eq!(reads(), rows);
    // One more message: its session is read, and only that one.
    {
        let mut fake = fixture.fake.lock().unwrap();
        let tasks = fake.mail_docs[0].1["tasks"].as_object_mut().unwrap();
        let mut task = tasks
            .values()
            .find(|t| t["submission"].is_null() && t["ended"].is_null())
            .unwrap()
            .clone();
        task["id"] = json!("task-later");
        tasks.insert("task-later".into(), task);
    }
    assert_eq!(read()["pending"], 3);
    assert_eq!(reads(), rows + 1);
}

#[test]
fn dash_serves_mail_endpoints_sse_and_mutation_guards() {
    let fixture = Fixture::new("");
    let (_guard, addr) = spawn_dash(&fixture, &[]);

    // Page & script.
    let (status, page) = http(addr, "GET", "/", &[], None);
    assert_eq!(status, 200);
    assert!(page.contains("id=\"tab-mail\"") && page.contains("/mail.js"));
    let (status, script) = http(addr, "GET", "/mail.js", &[], None);
    assert_eq!(status, 200);
    assert!(script.contains("/api/mail/events"));

    // GET /api/mail?fresh=1 and /api/state badge counts.
    let (status, body) = http(addr, "GET", "/api/mail?fresh=1", &[], None);
    assert_eq!(status, 200);
    let board = object(&body);
    assert_eq!(board["pending"], 2);
    assert_eq!(board["idle_pending"], 2);

    let (status, body) = http(addr, "GET", "/api/state", &[], None);
    assert_eq!(status, 200);
    let state = object(&body);
    assert_eq!(state["mail"]["enabled"], true);
    assert_eq!(state["mail"]["idle_pending"], 2);

    // GET /api/mail/message validation and full body.
    let (status, _) = http(addr, "GET", "/api/mail/message", &[], None);
    assert_eq!(status, 400);
    let (status, body) = http(
        addr,
        "GET",
        "/api/mail/message?session=vega/s-idle-held&id=task-crit-001",
        &[],
        None,
    );
    assert_eq!(status, 200);
    let full = object(&body);
    assert!(full["text"].as_str().unwrap().len() > ag::mail::MAX_PREVIEW_CHARS);

    // Mutation guards: missing header and cross-origin are refused.
    let (status, _) = http(
        addr,
        "POST",
        "/api/mail/act",
        &[],
        Some(&json!({"sessions": ["vega/s-idle-held"], "action": "wake"})),
    );
    assert_eq!(status, 403);
    let (status, _) = http(
        addr,
        "POST",
        "/api/mail/act",
        &["x-ag-dash: 1", "Origin: https://evil.example"],
        Some(&json!({"sessions": ["vega/s-idle-held"], "action": "wake"})),
    );
    assert_eq!(status, 403);

    // Valid cancel mutation returns updated board.
    let origin = format!("Origin: http://{addr}");
    let (status, body) = http(
        addr,
        "POST",
        "/api/mail/act",
        &["x-ag-dash: 1", &origin],
        Some(
            &json!({"sessions": ["vega/s-idle-held"], "action": "cancel", "task_id": "task-noise-002"}),
        ),
    );
    assert_eq!(status, 200);
    let acted = object(&body);
    assert_eq!(acted["sent"], 1);
    assert_eq!(acted["mail"]["pending"], 1);

    // SSE /api/mail/events streams initial `event: mail`.
    let mut sse = TcpStream::connect(addr).unwrap();
    sse.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    sse.write_all(
        format!(
            "GET /api/mail/events HTTP/1.1\r\nHost: {addr}\r\nAccept: text/event-stream\r\n\r\n"
        )
        .as_bytes(),
    )
    .unwrap();
    let mut buf = [0u8; 4096];
    let mut seen = String::new();
    while !seen.contains("\n\n") || !seen.contains("event: mail") {
        let n = sse.read(&mut buf).unwrap();
        assert!(n > 0);
        seen.push_str(&String::from_utf8_lossy(&buf[..n]));
    }
    assert!(seen.contains("event: mail"));
    assert!(seen.contains("task-crit-001"));
}

#[test]
fn dash_no_mail_hides_tab_and_returns_404() {
    let fixture = Fixture::new("");
    let (_guard, addr) = spawn_dash(&fixture, &["--no-mail"]);

    let (status, body) = http(addr, "GET", "/api/state", &[], None);
    assert_eq!(status, 200);
    assert_eq!(object(&body)["mail"]["enabled"], false);

    let (status, _) = http(addr, "GET", "/api/mail", &[], None);
    assert_eq!(status, 404);

    let origin = format!("Origin: http://{addr}");
    let (status, _) = http(
        addr,
        "POST",
        "/api/mail/act",
        &["x-ag-dash: 1", &origin],
        Some(&json!({"sessions": ["vega/s-idle-held"], "action": "wake"})),
    );
    assert_eq!(status, 404);
}
