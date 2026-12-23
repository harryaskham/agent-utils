//! `ag keys` against a stand-in dash and a stand-in board: what the keys show,
//! what a press, a second press and a hold send, and that the board is given
//! back. No keyboard, no fleet, no sound.
#![cfg(unix)]
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const BIN: &str = env!("CARGO_BIN_EXE_ag");

/// Keygrid's pipe: what `ag` paints goes to `frames`, and each line of
/// `presses` (`5 down 1000`) comes back as an edge.
const BOARD: &str = r#"
import json, os, sys, threading, time
root = sys.argv[1]
out = lambda v: (sys.stdout.write(json.dumps(v) + "\n"), sys.stdout.flush())
if os.path.exists(root + "/taken"):
    print("keygrid: another program owns this keyboard", file=sys.stderr)
    sys.exit(1)
out({"type": "ready", "v": 1, "probe": {"dark_keys": True}})
def presses():
    seen = 0
    while True:
        try: lines = open(root + "/presses").read().splitlines()
        except FileNotFoundError: lines = []
        for line in lines[seen:]:
            key, state, ms = line.split()
            out({"type": "key", "v": 1, "index": int(key), "state": state, "observed_ms": int(ms)})
        seen = len(lines)
        time.sleep(0.02)
threading.Thread(target=presses, daemon=True).start()
frame = [[0, 0, 0]] * 100
for line in sys.stdin:
    ask = json.loads(line)
    for cell in ask.get("cells", []): frame[cell["index"]] = cell["rgb"]
    if "cells" in ask:
        with open(root + "/frames", "a") as f: f.write(json.dumps(frame) + "\n")
    out({"type": "reply", "v": 1, "id": ask["id"], "status": "acknowledged" if "cells" in ask else "ok", "data": {}})
open(root + "/given-back", "w").close()
out({"type": "closed", "v": 1, "restoration": {"Ok": None}})
"#;

struct Dash {
    address: String,
    /// Every request that was not a stream: its path and its body.
    asked: Arc<Mutex<Vec<(String, Value)>>>,
}
fn serve(mut stream: TcpStream, asked: &Mutex<Vec<(String, Value)>>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut head = String::new();
    while reader.read_line(&mut head).unwrap_or(0) > 2 {}
    let path = head.split_whitespace().nth(1).unwrap_or("").to_owned();
    let length = head
        .lines()
        .find_map(|l| {
            l.to_ascii_lowercase()
                .strip_prefix("content-length:")?
                .trim()
                .parse()
                .ok()
        })
        .unwrap_or(0);
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    let agent = |slot: usize, name: &str| json!({"key": format!("a/{name}"), "title": name, "slot": slot, "voice": "en-GB-SoniaNeural"});
    let event = match path.as_str() {
        "/api/switchboard/events?for=keys" => (
            "board",
            json!({"agents": [agent(1, "planner"), agent(2, "tester"), agent(3, "notes")]}),
        ),
        // Every session of a large fleet comes in one event, past a megabyte.
        "/api/sessions/events?for=keys" => (
            "sessions",
            json!({"models": "m".repeat(3 << 20), "sessions": [{"key": "a/planner", "working": true}, {"key": "a/notes"},
            {"key": "a/tester", "stopped": {"kind": "failed", "why": "It couldn't renew its sign-in", "said": "Next is the export.", "since_ms": 1, "next": "continue", "seen": false}}]}),
        ),
        "/api/events" => ("choices", json!({"choices": []})),
        _ => {
            asked.lock().unwrap().push((
                path.clone(),
                serde_json::from_slice(&body).unwrap_or(Value::Null),
            ));
            let reply = match path.starts_with("/api/sessions/said") {
                true => json!({"said": "All three pages are drawn."}),
                false => {
                    json!({"receipts": [{"agent": "a/x", "ok": true}], "sent": 1, "failed": 0})
                }
            }
            .to_string();
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                reply.len()
            );
            return;
        }
    };
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: {}\ndata: {}\n\n",
        event.0, event.1
    );
    // Held open, as a dash's stream is.
    let _ = stream.read(&mut [0]);
}
impl Dash {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let asked = Arc::new(Mutex::new(vec![]));
        let to = asked.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let to = to.clone();
                std::thread::spawn(move || serve(stream, &to));
            }
        });
        Self { address, asked }
    }
    fn asked(&self, path: &str) -> Vec<Value> {
        let asked = self.asked.lock().unwrap();
        asked
            .iter()
            .filter(|(p, _)| p == path)
            .map(|(_, b)| b.clone())
            .collect()
    }
}

struct Keys(Child);
impl Drop for Keys {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn python() -> String {
    std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|dir| dir.join("python3"))
        .find(|p| p.is_file())
        .expect("python3 on PATH for the stand-in board")
        .display()
        .to_string()
}
fn start(root: &Path, dash: &Dash) -> Keys {
    fs::write(root.join("board.py"), BOARD).unwrap();
    let speak = root.join("speak");
    fs::write(
        &speak,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> {}\n",
            root.join("spoken").display()
        ),
    )
    .unwrap();
    fs::set_permissions(&speak, fs::Permissions::from_mode(0o755)).unwrap();
    let config = json!({"version": 1, "hosts": [{"name": "local", "local": true}], "keys": {
        "dash": format!("http://{}", dash.address), "speak": [speak], "board": [python(), root.join("board.py"), root]}});
    fs::write(root.join("config.json"), config.to_string()).unwrap();
    Keys(
        Command::new(BIN)
            .env("HOME", root)
            .env("AG_STATE_DIR", root.join("state"))
            .arg("--config")
            .arg(root.join("config.json"))
            .arg("keys")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(fs::File::create(root.join("log")).unwrap())
            .process_group(0)
            .spawn()
            .unwrap(),
    )
}
fn until<T>(root: &Path, what: &str, mut ready: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(value) = ready() {
            return value;
        }
        assert!(
            Instant::now() < end,
            "never: {what}\n{}",
            fs::read_to_string(root.join("log")).unwrap_or_default()
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}
fn read(root: &Path, name: &str) -> String {
    fs::read_to_string(root.join(name)).unwrap_or_default()
}
fn frame(root: &Path) -> Option<Vec<[u8; 3]>> {
    serde_json::from_str(read(root, "frames").lines().last()?).ok()
}
/// All at once, with the board's own times: how loaded this machine is does
/// not make a press a hold.
fn edges(root: &Path, edges: &[(usize, &str, u64)]) {
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("presses"))
        .unwrap();
    let lines: String = edges
        .iter()
        .map(|(key, state, ms)| format!("{key} {state} {ms}\n"))
        .collect();
    file.write_all(lines.as_bytes()).unwrap();
}

#[test]
fn the_agents_are_on_their_keys_and_a_press_a_second_and_a_hold_reach_them() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let dash = Dash::new();
    let mut keys = start(root, &dash);

    // Working is blue, stopped is red, one with nothing to say is dark.
    until(root, "the keys show the agents", || {
        let f = frame(root)?;
        (f[0] == [0, 40, 96] && f[1] == [96, 0, 0] && f[2] == [0, 0, 0] && f[99] == [0, 0, 0])
            .then_some(())
    });

    // A press: why it stopped and its last words, in its voice.
    edges(root, &[(1, "down", 1000), (1, "up", 1080)]);
    until(root, "the stopped one is heard", || {
        read(root, "spoken").contains("--voice en-GB-SoniaNeural -- tester. It couldn't renew its sign-in. Next is the export.").then_some(())
    });
    // One that finished: its last words are fetched.
    edges(root, &[(2, "down", 3000), (2, "up", 3080)]);
    until(root, "the finished one is heard", || {
        read(root, "spoken")
            .contains("notes. All three pages are drawn.")
            .then_some(())
    });
    assert!(dash.asked("/api/sessions/act").is_empty());
    assert_eq!(dash.asked("/api/sessions/said?session=a%2Fnotes").len(), 1);

    // A key nobody has does nothing. A second press right after the first: go on.
    edges(
        root,
        &[
            (40, "down", 5000),
            (40, "up", 5080),
            (1, "down", 6000),
            (1, "up", 6080),
            (1, "down", 6250),
            (1, "up", 6330),
        ],
    );
    until(root, "it is told to go on", || {
        dash.asked("/api/sessions/act").first().cloned()
    });
    assert_eq!(
        dash.asked("/api/sessions/act"),
        [json!({"sessions": ["a/tester"], "action": "continue"})]
    );
    // One at work is not: it is said instead.
    edges(
        root,
        &[
            (0, "down", 8000),
            (0, "up", 8080),
            (0, "down", 8250),
            (0, "up", 8330),
        ],
    );
    until(root, "it says why not", || {
        read(root, "spoken")
            .contains("It is already working.")
            .then_some(())
    });
    assert_eq!(dash.asked("/api/sessions/act").len(), 1);

    // Held: the microphone opens to it and to no other, and its key says so;
    // let go, what was said is sent.
    let send = "/api/switchboard/send?read=0";
    edges(root, &[(2, "down", 10_000)]);
    until(root, "its key says it listens", || {
        (frame(root)?[2] == [96, 0, 80]).then_some(())
    });
    assert_eq!(
        dash.asked(send),
        [json!({"agents": ["a/notes"], "command": "ptt", "args": "talk", "exclusive": true})]
    );
    edges(root, &[(2, "up", 14_000)]);
    until(root, "what was said is sent", || {
        dash.asked(send).get(1).cloned()
    });
    assert_eq!(
        dash.asked(send)[1],
        json!({"agents": ["a/notes"], "command": "ptt", "args": "send"})
    );
    until(root, "its key is dark again", || {
        (frame(root)?[2] == [0, 0, 0]).then_some(())
    });

    // Stopped with Ctrl-C, which a terminal sends to all it started, it closes
    // the microphone it opened and gives the board back.
    Command::new("kill")
        .args(["-INT", "--", &format!("-{}", keys.0.id())])
        .status()
        .unwrap();
    assert!(keys.0.wait().unwrap().success(), "{}", read(root, "log"));
    assert_eq!(dash.asked(send).last().unwrap()["args"], "off");
    assert!(root.join("given-back").exists());
}

#[test]
fn a_board_another_program_has_is_waited_for() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("taken"), "").unwrap();
    let dash = Dash::new();
    let _keys = start(root, &dash);
    until(root, "it says who has it", || {
        read(root, "log")
            .contains("another program has the board")
            .then_some(())
    });
    assert!(frame(root).is_none());
    fs::remove_file(root.join("taken")).unwrap();
    until(root, "it takes the board", || {
        (frame(root)?[1] == [96, 0, 0]).then_some(())
    });
    assert_eq!(
        read(root, "log")
            .matches("another program has the board")
            .count(),
        1
    );
}
