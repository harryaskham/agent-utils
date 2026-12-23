//! What the answers experiment hears: Lifetail's transcript, the agents'
//! streams on a Pulse server, and the classifier. Each keeps its connection
//! while the experiment is on, and comes back by itself.
use super::{AnswersConfig, Event, JudgeConfig, at_ms, now_ms};
use crate::{Error, Result, http, paratenic, switchboard};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::{collections::BTreeMap, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    sync::mpsc::Sender,
};
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, http::HeaderValue, protocol::WebSocketConfig,
};

pub(super) type Events = Sender<(u64, Event)>;

const TIMEOUT: Duration = Duration::from_secs(10);
/// Lifetail pings every 15 s: a link silent for longer is gone.
const SILENT: Duration = Duration::from_secs(45);
const RETRY: Duration = Duration::from_secs(2);
const RETRY_MAX: Duration = Duration::from_secs(60);
const MAX_BODY: usize = 2 * 1024 * 1024;
/// Marks of stretches that may still be open when listening starts.
const MARKS_BACK: &str = "4h";

fn bearer(path: &str) -> Result<String> {
    let path = crate::config::expand_home(path)?;
    Ok(format!("Bearer {}", paratenic::read_token(&path)?))
}

/// Run `link` again and again, saying how it stands; the wait grows while it
/// fails and starts over once it held for a while.
async fn keep<F: Future<Output = Error>>(
    tx: &Events,
    say: impl Fn(String) -> Event,
    link: impl Fn() -> F,
) {
    let mut wait = RETRY;
    loop {
        let began = tokio::time::Instant::now();
        let error = link().await;
        let _ = tx
            .send((now_ms(), say(paratenic::redact(&error.to_string()))))
            .await;
        if tx.is_closed() {
            return;
        }
        if began.elapsed() > RETRY_MAX {
            wait = RETRY;
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(RETRY_MAX);
    }
}

pub(super) async fn lifetail(config: AnswersConfig, tx: Events) {
    let link = || async {
        match follow(&config, &tx).await {
            Ok(()) => Error::Transport("Lifetail closed the stream".into()),
            Err(error) => error,
        }
    };
    keep(&tx, Event::Lifetail, link).await;
}

/// A frame of Lifetail's stream, or a mark from its list.
fn heard(frame: &Value) -> Option<Event> {
    let text = |key: &str| frame.get(key)?.as_str().map(str::to_owned);
    match frame.get("type")?.as_str()? {
        "record" => {
            let began = at_ms(&text("t")?)?;
            let ended = text("end").and_then(|t| at_ms(&t)).unwrap_or(began);
            Some(Event::Record {
                seq: frame.get("seq")?.as_u64()?,
                utt: text("utt")?,
                began,
                ended: ended.max(began),
                text: text("text")?,
            })
        }
        "partial" => Some(Event::Partial { utt: text("utt")? }),
        "mark" => Some(Event::Mark {
            label: text("label")?,
            at: at_ms(&text("t")?)?,
        }),
        _ => None,
    }
}

async fn follow(config: &AnswersConfig, tx: &Events) -> Result<()> {
    let base = http::base(&config.lifetail)?;
    let token = bearer(&config.lifetail_token_file)?;
    let url = format!(
        "{}/v1/stream?partials=true&marks=true",
        base.replacen("http", "ws", 1)
    );
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|e| Error::Config(format!("{base}: {e}")))?;
    let value = HeaderValue::from_str(&token)
        .map_err(|_| Error::Config("token contains invalid header characters".into()))?;
    request.headers_mut().insert("authorization", value);
    let limits = WebSocketConfig::default()
        .max_message_size(Some(MAX_BODY))
        .max_frame_size(Some(MAX_BODY));
    let connect = tokio_tungstenite::connect_async_with_config(request, Some(limits), true);
    let (mut socket, _) = tokio::time::timeout(TIMEOUT, connect)
        .await
        .map_err(|_| Error::Transport("Lifetail did not answer".into()))?
        .map_err(|e| Error::Transport(format!("Lifetail: {e}")))?;
    // Listed after the stream is open, so none falls between the two.
    let marks = get(&format!("{base}/v1/marks?since={MARKS_BACK}"), &token).await?;
    for mark in marks["marks"].as_array().into_iter().flatten() {
        let mut mark = mark.clone();
        mark["type"] = json!("mark");
        if let Some(event) = heard(&mark) {
            send(tx, event).await?;
        }
    }
    send(tx, Event::Lifetail("listening".into())).await?;
    loop {
        let message = tokio::time::timeout(SILENT, socket.next())
            .await
            .map_err(|_| Error::Transport("Lifetail went silent".into()))?;
        let text = match message {
            None | Some(Ok(Message::Close(_))) => return Ok(()),
            Some(Err(error)) => return Err(Error::Transport(format!("Lifetail: {error}"))),
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(_)) => continue,
        };
        if let Some(event) = serde_json::from_str(&text).ok().as_ref().and_then(heard) {
            send(tx, event).await?;
        }
    }
}

async fn send(tx: &Events, event: Event) -> Result<()> {
    tell(tx, now_ms(), event).await
}

async fn get(url: &str, token: &str) -> Result<Value> {
    let headers = [("Authorization", token)];
    let reply = http::request("GET", url, None, &headers, MAX_BODY, TIMEOUT).await?;
    if reply.status != 200 {
        return Err(Error::Transport(format!("Lifetail: HTTP {}", reply.status)));
    }
    Ok(serde_json::from_slice(&reply.body)?)
}

/// Lifetail's records `first` to `last`.
pub(super) async fn records(config: &AnswersConfig, first: u64, last: u64) -> Result<Vec<Value>> {
    let base = http::base(&config.lifetail)?;
    let url = format!(
        "{base}/v1/after?after={}&limit={}",
        first.saturating_sub(1),
        (last.saturating_sub(first) + 1).min(500)
    );
    let mut page = get(&url, &bearer(&config.lifetail_token_file)?).await?;
    let records = page["records"].as_array_mut().map(std::mem::take);
    Ok(records
        .unwrap_or_default()
        .into_iter()
        .filter(|r| r["seq"].as_u64().is_some_and(|n| n >= first && n <= last))
        .collect())
}

/// Tell which agents' streams open and close on a server. Pulse says so
/// itself; nothing is polled.
pub(super) async fn pulse(program: String, server: String, index: usize, tx: Events) {
    let link = || async {
        match watch(&program, &server, index, &tx).await {
            Ok(()) => Error::Transport(format!("{server} closed the connection")),
            Err(error) => error,
        }
    };
    keep(&tx, |state| Event::Pulse(index, state), link).await;
}

/// `Event 'new' on sink-input #12` → (opened, 12). Other events, such as a
/// loopback re-tuning its rate each second, open and close nothing.
fn stream_event(line: &str) -> Option<(bool, u64)> {
    let (event, index) = line.split_once(" on sink-input #")?;
    let opened = match event {
        "Event 'new'" => true,
        "Event 'remove'" => false,
        _ => return None,
    };
    Some((opened, index.trim().parse().ok()?))
}

/// The events carry a stream's number and not its name, and a list of the
/// names can take seconds from a busy phone. So the times are those of the
/// events, and the names follow, one list at a time.
async fn watch(program: &str, server: &str, on: usize, tx: &Events) -> Result<()> {
    let mut child = tokio::process::Command::new(program)
        .args(["-s", server, "subscribe"])
        .env("LC_ALL", "C.UTF-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| Error::Transport(format!("{program}: {e}")))?;
    let mut lines = BufReader::new(child.stdout.take().expect("a piped stdout")).lines();
    let list = |wait: Duration| async move {
        // Streams often open together: name them together.
        tokio::time::sleep(wait).await;
        let asked = now_ms();
        let list = switchboard::pactl(program, server, &["list", "sink-inputs"]).await?;
        Ok::<_, Error>((asked, streams(&list, &["tts", "narrate", "choices"])))
    };
    // Streams without a name yet, by number: when each opened, and closed.
    let mut unnamed: BTreeMap<u64, (u64, Option<u64>)> = BTreeMap::new();
    let mut listing = Some(Box::pin(list(Duration::ZERO)));
    let mut first = true;
    loop {
        tokio::select! {
            line = lines.next_line() => {
                let Some(line) = line? else { return Ok(()) };
                match stream_event(&line) {
                    Some((true, index)) => {
                        unnamed.insert(index, (now_ms(), None));
                    }
                    Some((false, index)) => match unnamed.get_mut(&index) {
                        Some((_, closed)) => *closed = Some(now_ms()),
                        None => send(tx, Event::Closed(on, index)).await?,
                    },
                    None => {}
                }
            }
            named = async { listing.as_mut().expect("a list under way").await }, if listing.is_some() => {
                listing = None;
                let (asked, open) = named?;
                if first {
                    send(tx, Event::Pulse(on, "listening".into())).await?;
                }
                for (index, label, host) in open {
                    let (opened, closed) = match unnamed.remove(&index) {
                        Some(times) => times,
                        // Open since before anyone listened.
                        None if first => (asked, None),
                        None => continue,
                    };
                    let event = Event::Opened { server: on, index, label, host };
                    tell(tx, opened, event).await?;
                    if let Some(closed) = closed {
                        tell(tx, closed, Event::Closed(on, index)).await?;
                    }
                }
                first = false;
                // Opened before the list was asked for and not an agent's.
                unnamed.retain(|_, (opened, _)| *opened >= asked);
            }
        }
        if listing.is_none() && !unnamed.is_empty() {
            listing = Some(Box::pin(list(Duration::from_millis(300))));
        }
    }
}

async fn tell(tx: &Events, at: u64, event: Event) -> Result<()> {
    tx.send((at, event))
        .await
        .map_err(|_| Error::Transport("no longer listening".into()))
}

/// The agents' streams in a `pactl list`, as (index, label, host).
fn streams(list: &Value, kinds: &[&str]) -> Vec<(u64, String, String)> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|stream| {
            let props = stream.get("properties")?;
            let name = props.get("application.name")?.as_str()?;
            let (kind, label) = switchboard::stream_kind(name)?;
            let host = props
                .get("application.process.host")
                .and_then(Value::as_str);
            let muted = stream.get("mute").and_then(Value::as_bool) == Some(true);
            (kinds.contains(&kind) && !muted).then(|| {
                (
                    stream.get("index").and_then(Value::as_u64).unwrap_or(0),
                    label.to_owned(),
                    host.unwrap_or_default().to_owned(),
                )
            })
        })
        .collect()
}

/// Whether a session is on a call or being dictated to: the microphone is
/// then its own. A server that cannot be read says nothing.
pub(super) async fn on_call(program: &str, servers: &[String]) -> bool {
    if program.is_empty() {
        return false;
    }
    for server in servers {
        let list = switchboard::pactl(program, server, &["list", "source-outputs"]).await;
        if list.is_ok_and(|list| !streams(&list, &["call", "stt", "ptt"]).is_empty()) {
            return true;
        }
    }
    false
}

/// One question to the classifier, and what it said.
pub(super) async fn judge(
    judge: &JudgeConfig,
    messages: &Value,
    timeout: Duration,
) -> Result<String> {
    let url = format!("{}/chat/completions", judge.url.trim_end_matches('/'));
    let token = judge.token_file.as_deref().map(bearer).transpose()?;
    let headers: Vec<_> = token
        .iter()
        .map(|t| ("Authorization", t.as_str()))
        .collect();
    let body = json!({"model": judge.model, "messages": messages}).to_string();
    let reply = http::request(
        "POST",
        &url,
        Some(body.as_bytes()),
        &headers,
        MAX_BODY,
        timeout,
    )
    .await?;
    if reply.status != 200 {
        return Err(Error::Transport(format!(
            "the classifier answered HTTP {}",
            reply.status
        )));
    }
    let answer: Value = serde_json::from_slice(&reply.body)?;
    answer["choices"][0]["message"]["content"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| Error::Transport("the classifier said nothing".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_and_streams_are_read_and_others_passed_over() {
        let record = json!({"type":"record","seq":7,"t":"1970-01-01T00:00:02Z",
            "end":"1970-01-01T00:00:03.500Z","text":"Go on","via":"realtime","utt":"u1"});
        assert!(matches!(
            heard(&record),
            Some(Event::Record {
                seq: 7,
                began: 2_000,
                ended: 3_500,
                ..
            })
        ));
        assert!(heard(&json!({"type":"hello","version":"1.6.0","head":9,"after":9})).is_none());
        assert!(heard(&json!({"type":"record","seq":7,"t":"soon","text":"x","utt":"u"})).is_none());
        let mark = json!({"type":"mark","id":1,"t":"1970-01-01T00:00:02Z","label":"ptt:1 start"});
        assert!(matches!(heard(&mark), Some(Event::Mark { at: 2_000, .. })));

        let stream = |index: u64, name: &str, mute: bool| {
            json!({"index": index, "mute": mute, "properties":
                {"application.name": name, "application.process.host": "alpha"}})
        };
        let list = json!([
            stream(3, "/tts:harbour", false),
            stream(4, "/narrate:harbour", true),
            stream(5, "/call:harbour", false),
            stream(6, "Music", false),
            {"index": 7},
        ]);
        assert_eq!(
            streams(&list, &["tts", "narrate"]),
            [(3, "harbour".to_owned(), "alpha".to_owned())]
        );
        assert_eq!(streams(&list, &["call"]).len(), 1);
        assert!(streams(&Value::Null, &["tts"]).is_empty());

        assert_eq!(
            stream_event("Event 'new' on sink-input #12"),
            Some((true, 12))
        );
        assert_eq!(
            stream_event("Event 'remove' on sink-input #12"),
            Some((false, 12))
        );
        for line in [
            "Event 'change' on sink-input #12",
            "Event 'new' on sink #3",
            "Event 'new' on client #9",
            "",
        ] {
            assert_eq!(stream_event(line), None, "{line}");
        }
    }
}
