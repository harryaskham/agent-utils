//! The answers experiment at the process boundary: the dash with a made-up
//! Lifetail, classifier, Pulse server, speech feed and pi-daemon. No
//! microphone, player, model or operator state is touched, and every word here
//! was made up for the test.
use futures_util::SinkExt;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio_tungstenite::tungstenite::{Message, handshake::server::Request};

#[path = "support/fake_ahp.rs"]
mod fake_ahp;
use fake_ahp::{Fake, TOKEN};

const BIN: &str = env!("CARGO_BIN_EXE_ag");
const SERVER: &str = "127.0.0.1:4713";
const HEARD_TOKEN: &str = "lifetail-token";
/// A keyboard as Keygrid's pipe shows it: what it is told is in `board.log`,
/// what is written to `presses` is pressed, and `held` means another program
/// has it.
const BOARD: &str = r#"
[ -e "$1/held" ] && { echo 'keygrid: another keygrid session owns this keyboard' >&2; exit 1; }
: > "$1/presses"
echo '{"v":1,"type":"ready","probe":{"dark_keys":true}}'
tail -n +1 -f "$1/presses" &
while read -r line; do
  printf '%s\n' "$line" >> "$1/board.log"
  id=$(printf '%s' "$line" | sed 's/.*"id":"\([^"]*\)".*/\1/')
  echo "{\"v\":1,\"type\":\"reply\",\"id\":\"$id\",\"status\":\"acknowledged\"}"
done
kill $!
echo back >> "$1/board.log"
echo '{"v":1,"type":"closed","restoration":{"Ok":"restored"}}'
"#;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}
/// RFC 3339 with milliseconds.
fn at(ms: u64) -> String {
    ag::mail::rfc3339_ms(ms).replace('Z', &format!(".{:03}Z", ms % 1000))
}

/// Lifetail and the classifier on one port.
#[derive(Default)]
struct Ears {
    records: Vec<Value>,
    marks: Vec<Value>,
    streams: Vec<tokio::sync::mpsc::UnboundedSender<Value>>,
    /// How often a stream was opened, and what the classifier was asked.
    opened: usize,
    asked: Vec<String>,
    answer: String,
    /// What Dispatch's receipts were told, and whether it has the words already.
    receipts: Vec<Value>,
    taken: bool,
}
type Shared = Arc<Mutex<Ears>>;

async fn reply(stream: &mut tokio::net::TcpStream, ears: &Shared) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut bytes = vec![];
    let mut chunk = [0; 4096];
    let (head, body) = loop {
        let n = stream.read(&mut chunk).await.unwrap();
        assert!(n > 0, "closed early");
        bytes.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let Some((head, body)) = text.split_once("\r\n\r\n") else {
            continue;
        };
        let length = head
            .lines()
            .find_map(|l| l.strip_prefix("Content-Length: "))
            .map_or(0, |v| v.parse().unwrap());
        if body.len() >= length {
            break (head.to_owned(), body.to_owned());
        }
    };
    let path = head.split(' ').nth(1).unwrap().to_owned();
    let query = |key: &str| {
        path.split(['?', '&'])
            .find_map(|p| p.strip_prefix(key)?.strip_prefix('=')?.parse::<u64>().ok())
    };
    let answer = {
        let mut ears = ears.lock().unwrap();
        if path.starts_with("/v1/chat/completions") {
            ears.asked.push(body);
            json!({"choices": [{"message": {"content": ears.answer}}]})
        } else if path == "/__playground/dispatch" {
            assert!(head.contains("X-Dispatch: 1"), "{head}");
            ears.receipts.push(serde_json::from_str(&body).unwrap());
            match ears.taken {
                true => json!({"ok": true, "conflict": "sent"}),
                false => json!({"ok": true}),
            }
        } else {
            assert!(head.contains(&format!("Bearer {HEARD_TOKEN}")), "{head}");
            if path.starts_with("/v1/marks") {
                json!({"marks": ears.marks})
            } else {
                assert!(path.starts_with("/v1/after"), "{path}");
                let after = query("after").unwrap();
                let rows = ears
                    .records
                    .iter()
                    .filter(|r| r["seq"].as_u64().unwrap() > after)
                    .take(query("limit").unwrap() as usize)
                    .collect::<Vec<_>>();
                json!({"records": rows})
            }
        }
    }
    .to_string();
    let head = format!(
        "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n",
        answer.len()
    );
    stream.write_all((head + &answer).as_bytes()).await.unwrap();
}

fn ears() -> (SocketAddr, Shared) {
    let ears = Shared::default();
    let (tx, rx) = std::sync::mpsc::channel();
    let shared = ears.clone();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            tx.send(listener.local_addr().unwrap()).unwrap();
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let ears = shared.clone();
                tokio::spawn(async move {
                    let mut start = [0; 14];
                    while stream.peek(&mut start).await.unwrap() < start.len() {
                        tokio::time::sleep(Duration::from_millis(2)).await;
                    }
                    if &start != b"GET /v1/stream" {
                        return reply(&mut stream, &ears).await;
                    }
                    #[allow(clippy::result_large_err)]
                    let check = |request: &Request, response| {
                        let bearer = &request.headers()["authorization"];
                        assert_eq!(bearer, &format!("Bearer {HEARD_TOKEN}"));
                        assert_eq!(request.uri().query(), Some("partials=true&marks=true"));
                        Ok(response)
                    };
                    let mut socket = tokio_tungstenite::accept_hdr_async(stream, check)
                        .await
                        .unwrap();
                    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
                    {
                        let mut ears = ears.lock().unwrap();
                        ears.opened += 1;
                        ears.streams.push(tx);
                    }
                    let hello = json!({"type":"hello","version":"1.6.0","head":0,"after":0});
                    let _ = socket.send(Message::text(hello.to_string())).await;
                    while let Some(frame) = rx.recv().await {
                        if socket.send(Message::text(frame.to_string())).await.is_err() {
                            break;
                        }
                    }
                });
            }
        })
    });
    (rx.recv().unwrap(), ears)
}

struct Fixture {
    temp: tempfile::TempDir,
    ears: Shared,
    fake: Arc<Mutex<Fake>>,
    config: PathBuf,
    answers: PathBuf,
    seq: std::cell::Cell<u64>,
}
struct Dash(Child, SocketAddr);
impl Drop for Dash {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Fixture {
    fn new(judge: bool) -> Self {
        let (heard, ears) = ears();
        let row = |id: &str, title: &str| json!({"id": id, "title": title, "profile": "personal", "activeAt": now_ms()});
        let (daemon, fake) = fake_ahp::fake_host_with(Fake {
            pi_daemon: true,
            bridge: Some(false),
            chord_sessions: vec![
                row("chord-s", "suplex-site"),
                row("chord-h", "Harbour · nightly"),
            ],
            ..Fake::default()
        });
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("token"), TOKEN).unwrap();
        std::fs::write(root.join("heard-token"), HEARD_TOKEN).unwrap();
        std::fs::write(root.join("speech.jsonl"), "").unwrap();
        std::fs::write(root.join("sinks.json"), "[]").unwrap();
        std::fs::write(root.join("sources.json"), "[]").unwrap();
        std::fs::write(root.join("pulse.log"), "").unwrap();
        let pactl = root.join("pactl");
        let dir = root.display();
        std::fs::write(
            &pactl,
            format!(
                "#!/bin/sh\n[ \"$2\" = '{SERVER}' ] || exit 1\ncase \"$*\" in\n  *subscribe) exec tail -n +1 -f '{dir}/pulse.log' ;;\n  *'list sink-inputs') exec cat '{dir}/sinks.json' ;;\n  *'list source-outputs') exec cat '{dir}/sources.json' ;;\n  *) exit 2 ;;\nesac\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&pactl, PermissionsExt::from_mode(0o755)).unwrap();
        let settings = json!({
            "client": {"tokenFile": root.join("token"), "hosts": [{"name": "alpha", "url": format!("ws://{daemon}")}]},
            "agentUtils": {"tts": {"server": SERVER}},
        });
        std::fs::write(root.join("pi.json"), settings.to_string()).unwrap();
        let config = root.join("config.json");
        let settings = json!({"version": 1, "poll_ms": 100, "paratenic": {"enabled": false},
            "pi_daemon": {"settings": root.join("pi.json"), "bridge": false},
            "switchboard": {"pactl": pactl},
            "hosts": [{"name": "alpha", "local": true, "paratenic": {"culture_host": "alpha"}, "paths": {"tts_feed": root.join("speech.jsonl")}}]});
        std::fs::write(&config, settings.to_string()).unwrap();
        let answers = root.join("answers.json");
        let mut settings = json!({"lifetail": format!("http://{heard}"), "lifetail_token_file": root.join("heard-token")});
        if judge {
            settings["judge"] = json!({"url": format!("http://{heard}/v1"), "model": "made-up"});
            settings["send"] = json!({"dispatch": format!("http://{heard}"), "after": 2});
        }
        let board = root.join("board.sh");
        std::fs::write(&board, BOARD).unwrap();
        settings["keys"] = json!({"board": ["sh", board, root]});
        std::fs::write(&answers, settings.to_string()).unwrap();
        Self {
            temp,
            ears,
            fake,
            config,
            answers,
            seq: std::cell::Cell::new(40),
        }
    }
    fn dash(&self, offered: bool) -> Dash {
        let root = self.temp.path();
        let mut command = Command::new(BIN);
        command
            .env("HOME", root)
            .env("XDG_STATE_HOME", root.join("state"))
            .env("XDG_CONFIG_HOME", root.join("xdg"))
            .env("XDG_CACHE_HOME", root.join("cache"))
            .env_remove("PI_AGENT_UTILS_STATE_DIR")
            .env_remove("PI_TTS_FEED_PATH")
            .env_remove("AG_STATE_DIR")
            .env_remove("PI_CODING_AGENT_DIR")
            .args(["--json", "--config"])
            .arg(&self.config)
            .args([
                "dash",
                "--no-open",
                "--no-images",
                "--no-audio",
                "--no-canvases",
            ])
            .args(["--bind", "127.0.0.1:0"]);
        if offered {
            command.arg("--answers").arg(&self.answers);
        }
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        let ready: Value = serde_json::from_str(&ready).unwrap();
        let address = ready["data"]["address"].as_str().unwrap().parse().unwrap();
        Dash(child, address)
    }
    /// `title` speaks: its request, then its stream opens.
    fn speaks(&self, session: &str, title: &str, text: &str) {
        let root = self.temp.path();
        let line = json!({"kind": "tts", "agent": title, "session": session, "text": text, "timestamp": at(now_ms())});
        let mut feed = std::fs::OpenOptions::new()
            .append(true)
            .open(root.join("speech.jsonl"))
            .unwrap();
        writeln!(feed, "{line}").unwrap();
        let label = title.split_whitespace().collect::<Vec<_>>().join("-");
        let stream = json!([{"index": 7, "mute": false, "properties":
            {"application.name": format!("/tts:{label}"), "application.process.host": "alpha"}}]);
        self.pulse("sinks.json", &stream, "'new' on sink-input #7");
    }
    fn stops(&self) {
        self.pulse("sinks.json", &json!([]), "'remove' on sink-input #7");
    }
    fn pulse(&self, file: &str, list: &Value, event: &str) {
        let root = self.temp.path();
        std::fs::write(root.join(file), list.to_string()).unwrap();
        let mut log = std::fs::OpenOptions::new()
            .append(true)
            .open(root.join("pulse.log"))
            .unwrap();
        writeln!(log, "Event {event}").unwrap();
    }
    /// The keys lit in each picture the board was given, and `back` each time
    /// it was given back.
    fn board(&self) -> Vec<Vec<u64>> {
        let log = std::fs::read_to_string(self.temp.path().join("board.log")).unwrap_or_default();
        log.lines()
            .filter_map(|line| {
                if line == "back" {
                    return Some(vec![BACK]);
                }
                let request: Value = serde_json::from_str(line).unwrap();
                let cells = request["cells"].as_array()?;
                let lit = cells.iter().filter(|c| c["rgb"] != json!([0, 0, 0]));
                Some(lit.map(|c| c["index"].as_u64().unwrap()).collect())
            })
            .collect()
    }
    fn shows(&self, what: &str, pictures: &[&[u64]]) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while self.board() != pictures {
            assert!(Instant::now() < deadline, "{what}: {:?}", self.board());
            std::thread::sleep(Duration::from_millis(30));
        }
    }
    fn presses(&self, key: u64) {
        let mut presses = std::fs::OpenOptions::new()
            .append(true)
            .open(self.temp.path().join("presses"))
            .unwrap();
        for state in ["down", "up"] {
            let event =
                json!({"v": 1, "type": "key", "index": key, "state": state, "observed_ms": 1});
            writeln!(presses, "{event}").unwrap();
        }
    }
    fn send(&self, frame: Value) {
        let mut ears = self.ears.lock().unwrap();
        ears.streams.retain(|s| s.send(frame.clone()).is_ok());
    }
    /// He says something now; its record number.
    fn says(&self, text: &str) -> u64 {
        let seq = self.seq.get() + 1;
        self.seq.set(seq);
        let now = now_ms();
        let record = json!({"type": "record", "seq": seq, "t": at(now), "end": at(now + 20), "text": text,
            "via": "realtime", "utt": format!("u{seq}")});
        self.ears.lock().unwrap().records.push(record.clone());
        self.send(record);
        seq
    }
}

fn http(address: SocketAddr, method: &str, path: &str, head: &str, body: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(address).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    write!(
        stream,
        "{method} {path} HTTP/1.0\r\nHost: {address}\r\n{head}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let mut out = String::new();
    stream.read_to_string(&mut out).unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, body.to_owned())
}
fn post(address: SocketAddr, path: &str, body: Value) -> (u16, Value) {
    let (status, said) = http(address, "POST", path, "x-ag-dash: 1\r\n", &body.to_string());
    (status, serde_json::from_str(&said).unwrap_or(Value::Null))
}
fn view(address: SocketAddr) -> Value {
    let (status, body) = http(address, "GET", "/api/answers", "", "");
    assert_eq!(status, 200, "{body}");
    serde_json::from_str(&body).unwrap()
}
fn wait(what: &str, address: SocketAddr, ready: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let now = view(address);
        if ready(&now) {
            return now;
        }
        assert!(Instant::now() < deadline, "{what}: {now}");
        std::thread::sleep(Duration::from_millis(50));
    }
}
/// Switched on, connected, and every session's name read.
fn watching(fixture: &Fixture) -> Dash {
    let dash = fixture.dash(true);
    let (status, _) = post(dash.1, "/api/answers/set", json!({"mode": "watch"}));
    assert_eq!(status, 200);
    wait("listening", dash.1, |v| {
        v["lifetail"] == "listening" && v["pulse"] == "listening"
    });
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let (_, state) = http(dash.1, "GET", "/api/state?part=loops", "", "");
        let state: Value = serde_json::from_str(&state).unwrap();
        if state["loops"]["nodes"][0]["state"] == "ok" {
            return dash;
        }
        assert!(Instant::now() < deadline, "no catalogue: {state}");
        std::thread::sleep(Duration::from_millis(50));
    }
}
/// `alpha`'s session `durable-1` is about to read its question.
fn asks(address: SocketAddr) -> Value {
    let ask = json!({"host": "alpha", "session": "durable-1", "choices": ["Keep", "Discard"]});
    let (status, given) = post(address, "/api/answers/ask", ask);
    assert_eq!(status, 200, "{given}");
    given
}
/// No key is numbered so.
const BACK: u64 = 100;

fn picks(n: usize) -> impl Fn(&Value) -> bool {
    move |v| v["total"] == n
}

#[test]
fn it_is_off_until_switched_on_and_then_only_writes_down() {
    let fixture = Fixture::new(true);
    let dash = fixture.dash(true);
    let first = view(dash.1);
    assert_eq!(
        (&first["mode"], &first["lifetail"]),
        (&json!("off"), &json!("off"))
    );
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(
        fixture.ears.lock().unwrap().opened,
        0,
        "off, it hears nothing"
    );
    drop(dash);

    let dash = watching(&fixture);
    fixture.ears.lock().unwrap().answer = "A".into();
    fixture.speaks(
        "chord-s",
        "suplex-site",
        "In the opening film nobody moves until halfway.",
    );
    std::thread::sleep(Duration::from_millis(1_500));
    fixture.stops();
    std::thread::sleep(Duration::from_millis(1_500));
    let first = fixture.says("Cut the first minute.");
    let last = fixture.says("Then ship it.");
    let seen = wait("a reply", dash.1, picks(1));
    let pick = &seen["picks"][0];
    assert_eq!(
        pick["to"],
        json!({"host": "alpha", "session": "chord-s", "title": "suplex-site"})
    );
    assert_eq!(
        (&pick["why"], &pick["words"]),
        (&json!("judged"), &json!(7))
    );
    assert_eq!(
        (&pick["first"], &pick["last"]),
        (&json!(first), &json!(last))
    );
    assert_eq!(pick["after"][0]["played"], true);
    {
        // The classifier was asked once, with both sides.
        let ears = fixture.ears.lock().unwrap();
        assert_eq!(ears.asked.len(), 1);
        assert!(ears.asked[0].contains("Then ship it") && ears.asked[0].contains("nobody moves"));
    }

    // The words are read back for a pick, for the dash's own page only, and
    // are in no file of ag's.
    let id = pick["id"].as_str().unwrap();
    let (_, words) = post(dash.1, "/api/answers/words", json!({"pick": id}));
    assert_eq!(words["text"], "Cut the first minute. Then ship it.");
    let body = json!({"pick": id}).to_string();
    assert_eq!(http(dash.1, "POST", "/api/answers/words", "", &body).0, 403);
    let foreign = "x-ag-dash: 1\r\nOrigin: http://elsewhere.test\r\n";
    assert_eq!(
        http(dash.1, "POST", "/api/answers/words", foreign, &body).0,
        403
    );
    assert_eq!(
        post(dash.1, "/api/answers/words", json!({"pick": "a1-900"})).0,
        400
    );
    let saved = fixture.temp.path().join("state/ag/answers.json");
    let text = std::fs::read_to_string(&saved).unwrap();
    assert!(text.contains("chord-s") && !text.contains("minute") && !text.contains("nobody moves"));
    assert_eq!(
        std::fs::metadata(&saved).unwrap().permissions().mode() & 0o077,
        0
    );

    // His word on it; a restart keeps the mode, the pick and the verdict.
    assert_eq!(
        post(
            dash.1,
            "/api/answers/set",
            json!({"pick": id, "verdict": "right"})
        )
        .0,
        200
    );
    assert_eq!(
        post(
            dash.1,
            "/api/answers/set",
            json!({"pick": id, "verdict": "maybe"})
        )
        .0,
        400
    );
    assert_eq!(
        post(dash.1, "/api/answers/set", json!({"mode": "send"})).0,
        400,
        "not before two are judged"
    );
    drop(dash);
    let dash = fixture.dash(true);
    let again = view(dash.1);
    assert_eq!(
        (&again["mode"], &again["right"]),
        (&json!("watch"), &json!(1))
    );

    // Off again: the stream is let go.
    wait("listening", dash.1, |v| v["lifetail"] == "listening");
    assert_eq!(
        post(dash.1, "/api/answers/set", json!({"mode": "off"})).0,
        200
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        fixture.send(json!({"type": "partial", "utt": "x", "t": at(now_ms()), "text": "x"}));
        if fixture.ears.lock().unwrap().streams.is_empty() {
            break;
        }
        assert!(Instant::now() < deadline, "still listening");
        std::thread::sleep(Duration::from_millis(50));
    }
    let fake = fixture.fake.lock().unwrap();
    assert!(
        fake.submits.is_empty() && fake.calls.is_empty(),
        "nothing is sent"
    );
}

#[test]
fn a_name_wins_and_what_is_not_for_an_agent_goes_nowhere() {
    let fixture = Fixture::new(true);
    let dash = watching(&fixture);
    // Nobody has spoken: only a name can say whom he means.
    fixture.says("What shall we have for dinner?");
    let seen = wait("no agent", dash.1, |v| v["aside"]["nobody_spoke"] == 1);
    assert_eq!(seen["total"], 0);
    fixture.says("Harbour, how is yours going?");
    let seen = wait("a name", dash.1, picks(1));
    assert_eq!(seen["picks"][0]["to"]["session"], "chord-h");
    assert_eq!(seen["picks"][0]["why"], "named");

    // "No, …" moves it, and says the pick before was wrong.
    fixture.says("No, suplex site.");
    let seen = wait("a move", dash.1, picks(2));
    assert_eq!(seen["picks"][0]["to"]["session"], "chord-s");
    assert_eq!(
        (&seen["picks"][0]["why"], &seen["wrong"]),
        (&json!("moved"), &json!(1))
    );

    // After an agent, but to someone in the room.
    fixture.ears.lock().unwrap().answer = "NONE".into();
    fixture.speaks(
        "chord-h",
        "Harbour · nightly",
        "The nightly build is green.",
    );
    std::thread::sleep(Duration::from_millis(1_300));
    // The agent's own voice in the microphone is no reply.
    fixture.says("The nightly build is green");
    wait("an echo", dash.1, |v| v["aside"]["echo"] == 1);
    fixture.stops();
    std::thread::sleep(Duration::from_millis(1_300));
    fixture.says("Can you pass me that cable?");
    let seen = wait("not meant", dash.1, picks(3));
    assert_eq!(seen["picks"][0]["to"], Value::Null);
    assert_eq!(seen["picks"][0]["why"], "not_meant");

    // Telepath takes the words, and says so after the pick was made.
    fixture.ears.lock().unwrap().answer = "A".into();
    let said = now_ms();
    fixture.says("Scroll down a little");
    let seen = wait("a pick", dash.1, picks(4));
    assert_eq!(seen["picks"][0]["to"]["session"], "chord-h");
    let mark = |label: &str, t: u64| json!({"type": "mark", "id": 1, "t": at(t), "label": label, "created": at(now_ms())});
    fixture.send(mark("telepath:5 start", said - 10));
    fixture.send(mark("telepath:5 end", said + 500));
    let seen = wait("Telepath", dash.1, |v| v["picks"][0]["why"] == "telepath");
    assert_eq!(seen["picks"][0]["to"], Value::Null);

    // A session on a call has the microphone.
    let call = json!([{"index": 9, "properties": {"application.name": "/call:harbour", "application.process.host": "alpha"}}]);
    fixture.pulse("sources.json", &call, "'new' on source-output #9");
    fixture.says("Harbour, rebase it");
    wait("a call", dash.1, |v| v["aside"]["call"] == 1);
    assert!(fixture.fake.lock().unwrap().submits.is_empty());
}

#[test]
fn once_judged_and_switched_on_it_sends_and_a_no_stops_it() {
    let fixture = Fixture::new(true);
    let dash = watching(&fixture);
    let submits = || fixture.fake.lock().unwrap().submits.clone();
    let steps = || {
        let ears = fixture.ears.lock().unwrap();
        let op = |r: &Value| r["op"].as_str().unwrap().to_owned();
        ears.receipts.iter().map(op).collect::<Vec<_>>()
    };
    let sent = |how: &'static str| move |v: &Value| v["picks"][0]["sent"] == how;
    for (n, words) in ["Harbour, one.", "Suplex site, two."].iter().enumerate() {
        fixture.says(words);
        let seen = wait("to judge", dash.1, picks(n + 1));
        let id = seen["picks"][0]["id"].clone();
        let body = json!({"pick": id, "verdict": "right"});
        assert_eq!(post(dash.1, "/api/answers/set", body).0, 200);
    }
    assert!(submits().is_empty(), "watching sends nothing");
    assert_eq!(
        post(dash.1, "/api/answers/set", json!({"mode": "send"})).0,
        200
    );
    let ready = |v: &Value| v["lifetail"] == "listening" && v["pulse"] == "listening";
    wait("listening again", dash.1, ready);
    std::thread::sleep(Duration::from_millis(300));

    // An answer to the last speaker goes to it, claimed first and kept after.
    fixture.ears.lock().unwrap().answer = "A".into();
    fixture.speaks(
        "chord-h",
        "Harbour · nightly",
        "Two ways to fix the login. Which one?",
    );
    std::thread::sleep(Duration::from_millis(1_500));
    fixture.stops();
    std::thread::sleep(Duration::from_millis(1_300));
    let seq = fixture.says("Yes, go with the second one.");
    wait("waiting", dash.1, sent("waiting"));
    assert!(submits().is_empty(), "two seconds to say no");
    wait("sent", dash.1, sent("sent"));
    let (to, text) = submits().pop().unwrap();
    assert_eq!(to, "chord-h");
    assert!(text.starts_with("Yes, go with the second one.\n\n[Said aloud"));
    assert_eq!(steps(), ["claim", "commit"]);
    let first = fixture.ears.lock().unwrap().receipts[0].clone();
    assert_eq!(first["ids"], json!([format!("c-{seq}-{seq}-ag")]));
    assert_eq!(first["owner"].as_str().unwrap().len(), 32);

    // "No, …" sends it to the other agent, and tells the first one.
    fixture.says("No, suplex site.");
    wait("moved", dash.1, |v| {
        v["total"] == 4 && v["picks"][0]["sent"] == "sent"
    });
    let all = submits();
    assert_eq!(all.len(), 3);
    assert_eq!(all[1].0, "chord-s");
    assert!(all[1].1.starts_with("Yes, go with the second one."));
    assert_eq!(all[2].0, "chord-h");
    assert!(all[2].1.contains("meant for suplex-site"));

    // A bare no in time: nothing goes. So does Stop on the page.
    fixture.says("Harbour, delete the old branch.");
    wait("waiting", dash.1, |v| {
        v["total"] == 5 && v["picks"][0]["sent"] == "waiting"
    });
    fixture.says("No.");
    // The pick and the count are written one after the other: wait for both.
    let seen = wait("stopped", dash.1, |v| {
        v["picks"][0]["sent"] == "stopped" && v["aside"]["undone"] == 1
    });
    assert_eq!(seen["total"], 5, "the no is no pick of its own");
    fixture.says("Harbour, delete the new one.");
    let seen = wait("waiting", dash.1, |v| {
        v["total"] == 6 && v["picks"][0]["sent"] == "waiting"
    });
    let stop = json!({"pick": seen["picks"][0]["id"], "stop": true});
    assert_eq!(post(dash.1, "/api/answers/set", stop).0, 200);
    wait("stopped", dash.1, sent("stopped"));

    // Dispatch has it already: it stays there.
    fixture.ears.lock().unwrap().taken = true;
    fixture.says("Harbour, ship it.");
    wait("taken", dash.1, |v| {
        v["total"] == 7 && v["picks"][0]["sent"] == "taken"
    });
    assert_eq!(submits().len(), 3);
    let saved = fixture.temp.path().join("state/ag/answers.json");
    assert!(
        !std::fs::read_to_string(saved)
            .unwrap()
            .contains("second one")
    );
}

#[test]
fn a_dash_without_the_experiment_has_no_such_routes() {
    let fixture = Fixture::new(false);
    let dash = fixture.dash(false);
    assert_eq!(http(dash.1, "GET", "/api/answers", "", "").0, 404);
    assert_eq!(
        post(dash.1, "/api/answers/set", json!({"mode": "watch"})).0,
        404
    );
    let (_, state) = http(dash.1, "GET", "/api/state?part=answers", "", "");
    assert_eq!(
        serde_json::from_str::<Value>(&state).unwrap()["answers"],
        false
    );
    std::fs::write(
        &fixture.answers,
        r#"{"lifetail":"https://a.test/x","lifetail_token_file":"x"}"#,
    )
    .unwrap();
    let bad = Command::new(BIN)
        .env("HOME", fixture.temp.path())
        .arg("--config")
        .arg(&fixture.config)
        .args(["dash", "--no-open", "--bind", "127.0.0.1:0", "--answers"])
        .arg(&fixture.answers)
        .output()
        .unwrap();
    assert!(!bad.status.success());
}

#[test]
fn a_question_is_answered_by_colour_and_can_be_taken_back() {
    let fixture = Fixture::new(false);
    let dash = fixture.dash(true);
    // Off, as it starts: the board isn't touched.
    assert_eq!(asks(dash.1), json!({"colours": null}));
    assert_eq!(view(dash.1)["keys"], json!({"on": false, "state": ""}));
    assert!(fixture.board().is_empty());

    let (status, _) = post(dash.1, "/api/answers/set", json!({"keys": true}));
    assert_eq!(status, 200);
    let given = asks(dash.1);
    assert_eq!(given["colours"], json!(["Green", "Blue"]));
    fixture.shows("dark until it speaks", &[&[]]);
    // The board is this question's: another is read as before.
    assert_eq!(asks(dash.1), json!({"colours": null}));

    let telling = json!({"id": given["id"], "at": [0, 400]});
    assert_eq!(post(dash.1, "/api/answers/telling", telling).0, 200);
    fixture.shows("lit as they are named", &[&[], &[33], &[33, 35]]);
    // Dark keys mean nothing. The pressed one stays; any key takes it back.
    fixture.presses(50);
    fixture.presses(33);
    fixture.shows("pressed", &[&[], &[33], &[33, 35], &[33]]);
    fixture.presses(33);
    let both: &[u64] = &[33, 35];
    fixture.shows("taken back", &[&[], &[33], both, &[33], both]);
    std::thread::sleep(Duration::from_millis(2_400));
    assert!(fixture.fake.lock().unwrap().dispatches.is_empty());

    fixture.presses(35);
    let seen = wait("answered", dash.1, |v| v["keys"]["state"] == "answered");
    let whole: &[&[u64]] = &[&[], &[33], both, &[33], both, &[35], &[BACK]];
    fixture.shows("given back", whole);
    let sent = fixture.fake.lock().unwrap().dispatches.clone();
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["action"]["requestId"], "12");
    assert!(sent[0].to_string().contains("Discard"), "{}", sent[0]);
    // It listens to nobody for this.
    assert_eq!(
        (&seen["mode"], &seen["lifetail"]),
        (&json!("off"), &json!("off"))
    );
    assert_eq!(fixture.ears.lock().unwrap().opened, 0);
}

#[test]
fn a_board_that_is_taken_or_a_question_that_goes_leaves_nothing_lit() {
    let fixture = Fixture::new(false);
    let dash = fixture.dash(true);
    post(dash.1, "/api/answers/set", json!({"keys": true}));
    let held = fixture.temp.path().join("held");
    std::fs::write(&held, "").unwrap();
    assert_eq!(asks(dash.1), json!({"colours": null}));
    wait("why", dash.1, |v| {
        v["keys"]["state"]
            .as_str()
            .unwrap()
            .contains("another program has the keyboard")
    });
    std::fs::remove_file(&held).unwrap();

    // The voice will not be heard.
    let given = asks(dash.1);
    let telling = json!({"id": given["id"], "stop": true});
    post(dash.1, "/api/answers/telling", telling.clone());
    wait("left", dash.1, |v| v["keys"]["state"] == "left");
    fixture.shows("given back unheard", &[&[], &[BACK]]);
    assert_eq!(post(dash.1, "/api/answers/telling", telling).0, 400);

    // Answered elsewhere.
    let given = asks(dash.1);
    let telling = json!({"id": given["id"], "at": [0, 0]});
    post(dash.1, "/api/answers/telling", telling);
    let first: &[&[u64]] = &[&[], &[BACK], &[], &[33, 35]];
    fixture.shows("lit", first);
    std::thread::sleep(Duration::from_millis(1_500));
    fixture.fake.lock().unwrap().answered.push("12".into());
    fixture.shows("given back", &[first, &[&[BACK]]].concat());

    // And it stays as it was left when the dash starts again.
    drop(dash);
    let dash = fixture.dash(true);
    assert_eq!(view(dash.1)["keys"]["on"], true);
}
