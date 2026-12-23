//! Bounded, process-owned projection of the same collector as `ag tts`.
//! Browsers subscribe to a journal, never to SSH/file readers. A watch channel
//! only wakes readers: a slow consumer is reset explicitly, not backpressure.
//!
//! A record names its agent as its producer did when it spoke: a pi-daemon
//! session by its directory, whatever the session is called now. The journal
//! shows each session under its current title instead ([`Feed::rename`], from
//! the node's catalogue), so `/name` reaches speech already listed too.
use crate::{
    config::{Config, Host},
    model::{FleetEvent, TailEvent},
    service,
};
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{Semaphore, mpsc, watch};
use tokio_util::sync::CancellationToken;

pub const MAX_EVENTS: usize = 500;
pub const MAX_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TEXT: usize = 16 * 1024;
pub const MAX_CLIENTS: usize = 32;
/// Bytes of a session id or name.
const MAX_NAME: usize = 200;
/// Sessions one `renamed` entry names.
const MAX_RENAMED: usize = 128;

fn clipped(value: &str, max: usize) -> String {
    let mut end = value.len().min(max);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}
fn optional(value: Option<String>) -> Option<String> {
    value.map(|v| clipped(&v, 512))
}

#[derive(Clone, Debug, Serialize)]
pub struct NodeStatus {
    pub host: String,
    pub state: String,
    pub message: String,
    pub updated_ms: u64,
    pub last_speech_ms: Option<u64>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Speech {
    pub timestamp: String,
    pub kind: String,
    #[serde(flatten)]
    pub decision: Option<crate::model::SpeechPriority>,
    pub agent: Option<String>,
    pub session: Option<String>,
    pub cwd: Option<String>,
    pub text: String,
    pub truncated: bool,
}
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EventData {
    Speech {
        record: Speech,
        node: NodeStatus,
    },
    Status {
        node: NodeStatus,
    },
    /// Sessions of `node` (by id) whose listed speech is now under these names.
    Renamed {
        node: NodeStatus,
        names: BTreeMap<String, String>,
    },
}
#[derive(Clone, Debug, Serialize)]
pub struct Entry {
    pub id: String,
    pub received_ms: u64,
    #[serde(flatten)]
    pub data: EventData,
    #[serde(skip)]
    seq: u64,
}
struct Encoded {
    entry: Arc<Entry>,
    json: Arc<str>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Summary {
    pub enabled: bool,
    pub running: bool,
    pub event_id: String,
    pub retained_events: usize,
    pub retained_bytes: usize,
    pub evicted_events: u64,
    pub subscribers: usize,
    pub received_speech: u64,
    pub nodes: Vec<NodeStatus>,
}
#[derive(Serialize)]
pub struct Snapshot {
    pub version: u8,
    pub reason: String,
    #[serde(flatten)]
    pub summary: Summary,
    pub records: Vec<Arc<Entry>>,
}
struct Journal {
    running: bool,
    seq: u64,
    entries: VecDeque<Encoded>,
    bytes: usize,
    evicted: u64,
    speech: u64,
    nodes: BTreeMap<String, NodeStatus>,
    /// What each node's sessions are called now, by session id.
    names: BTreeMap<String, HashMap<String, String>>,
}
pub struct Feed {
    enabled: bool,
    epoch: String,
    journal: Mutex<Journal>,
    pub changed: watch::Sender<u64>,
    pub clients: Arc<Semaphore>,
}
pub enum Delivery {
    Reset(Snapshot),
    Event { id: String, json: Arc<str> },
}
impl Feed {
    pub fn new(enabled: bool, hosts: &[Host]) -> Arc<Self> {
        Arc::new(Self {
            enabled,
            epoch: uuid::Uuid::new_v4().simple().to_string(),
            journal: Mutex::new(Journal {
                running: enabled,
                seq: 0,
                entries: VecDeque::new(),
                bytes: 0,
                evicted: 0,
                speech: 0,
                nodes: hosts
                    .iter()
                    .map(|h| {
                        (
                            h.name.clone(),
                            NodeStatus {
                                host: h.name.clone(),
                                state: if enabled { "connecting" } else { "disabled" }.into(),
                                message: String::new(),
                                updated_ms: 0,
                                last_speech_ms: None,
                            },
                        )
                    })
                    .collect(),
                names: BTreeMap::new(),
            }),
            changed: watch::channel(0).0,
            clients: Arc::new(Semaphore::new(MAX_CLIENTS)),
        })
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, Journal> {
        self.journal.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn id(&self, seq: u64) -> String {
        format!("{}:{seq}", self.epoch)
    }
    fn summary_locked(&self, j: &Journal) -> Summary {
        Summary {
            enabled: self.enabled,
            running: j.running,
            event_id: self.id(j.seq),
            retained_events: j.entries.len(),
            retained_bytes: j.bytes,
            evicted_events: j.evicted,
            received_speech: j.speech,
            subscribers: MAX_CLIENTS - self.clients.available_permits(),
            nodes: j.nodes.values().cloned().collect(),
        }
    }
    pub fn summary(&self) -> Summary {
        self.summary_locked(&self.lock())
    }
    fn snapshot_locked(&self, j: &Journal, reason: &str) -> Snapshot {
        Snapshot {
            version: 1,
            reason: reason.into(),
            summary: self.summary_locked(j),
            records: j
                .entries
                .iter()
                .filter(|e| matches!(e.entry.data, EventData::Speech { .. }))
                .map(|e| e.entry.clone())
                .collect(),
        }
    }
    /// The retained speech with its node and when it arrived, the oldest first.
    pub fn recent(&self) -> Vec<(String, Speech, u64)> {
        let j = self.lock();
        j.entries
            .iter()
            .filter_map(|e| match &e.entry.data {
                EventData::Speech { record, node } => {
                    Some((node.host.clone(), record.clone(), e.entry.received_ms))
                }
                _ => None,
            })
            .collect()
    }
    /// Every session the nodes' catalogues list: node, id and title.
    pub fn names(&self) -> Vec<(String, String, String)> {
        let j = self.lock();
        j.names
            .iter()
            .flat_map(|(host, names)| {
                names
                    .iter()
                    .map(move |(id, title)| (host.clone(), id.clone(), title.clone()))
            })
            .collect()
    }
    pub fn snapshot(&self) -> Snapshot {
        self.snapshot_locked(&self.lock(), "snapshot")
    }

    /// Snapshot and replay cursor are obtained under the same narrow lock. No
    /// serialization, socket send or async operation holds it on the read path.
    pub fn next(&self, after: Option<&str>) -> Option<Delivery> {
        let j = self.lock();
        let reset = |reason| Some(Delivery::Reset(self.snapshot_locked(&j, reason)));
        let Some(after) = after else {
            return reset("initial");
        };
        let Some((epoch, seq)) = after.split_once(':') else {
            return reset("invalid");
        };
        if epoch != self.epoch {
            return reset("restarted");
        }
        let Ok(seq) = seq.parse::<u64>() else {
            return reset("invalid");
        };
        if seq > j.seq {
            return reset("invalid");
        }
        if j.entries
            .front()
            .is_some_and(|e| seq < e.entry.seq.saturating_sub(1))
        {
            return reset("expired");
        }
        j.entries
            .iter()
            .find(|e| e.entry.seq > seq)
            .map(|e| Delivery::Event {
                id: e.entry.id.clone(),
                json: e.json.clone(),
            })
    }
    pub fn publish(&self, event: FleetEvent) {
        if matches!(event.event, TailEvent::Checkpoint { .. }) {
            return;
        }
        let now = crate::doctor::now_ms();
        let mut guard = self.lock();
        let j = &mut *guard;
        // What the session is called now, where the node's catalogue lists it.
        let named = match &event.event {
            TailEvent::Speech { record, .. } => record
                .session
                .as_deref()
                .and_then(|session| j.names.get(&event.host)?.get(session))
                .cloned(),
            _ => None,
        };
        // Only configured hosts belong in the projection. Never grow a map
        // from peer-supplied identities (FleetEvent.host is transport-owned).
        let Some(node) = j.nodes.get_mut(&event.host) else {
            return;
        };
        node.updated_ms = now;
        let data = match event.event {
            TailEvent::Speech { record, .. } => {
                node.state = "connected".into();
                node.message.clear();
                node.last_speech_ms = Some(now);
                EventData::Speech {
                    node: node.clone(),
                    record: Speech {
                        timestamp: clipped(&record.timestamp, 128),
                        kind: clipped(&record.kind, 64),
                        decision: record.priority(),
                        agent: named.or_else(|| optional(record.agent)),
                        session: optional(record.session),
                        cwd: optional(record.cwd),
                        truncated: record.text.len() > MAX_TEXT,
                        text: clipped(&record.text, MAX_TEXT),
                    },
                }
            }
            TailEvent::Status { state, message } => {
                node.state = match state.as_str() {
                    "reset" => "connected",
                    "offline" if crate::paratenic::offline_reason(&message).is_none() => "error",
                    "connected" | "waiting" | "warning" | "offline" => &state,
                    _ => "warning",
                }
                .into();
                node.message = clipped(&message, 512);
                EventData::Status { node: node.clone() }
            }
            TailEvent::Checkpoint { .. } => unreachable!(),
        };
        if matches!(data, EventData::Speech { .. }) {
            j.speech += 1;
        }
        let seq = self.append(j, data, now);
        drop(guard);
        self.changed.send_replace(seq);
    }
    /// Add an entry at the journal's end, keeping it within its bounds.
    fn append(&self, j: &mut Journal, data: EventData, now: u64) -> u64 {
        j.seq += 1;
        let seq = j.seq;
        let entry = Arc::new(Entry {
            id: self.id(seq),
            received_ms: now,
            data,
            seq,
        });
        // Bounded fields make each frame <128 KiB even with JSON escaping.
        let json: Arc<str> = serde_json::to_string(&entry)
            .expect("speech view serializes")
            .into();
        j.bytes += json.len();
        j.entries.push_back(Encoded { entry, json });
        Self::bound(j);
        seq
    }
    fn bound(j: &mut Journal) {
        while j.entries.len() > MAX_EVENTS || j.bytes > MAX_BYTES {
            if let Some(old) = j.entries.pop_front() {
                j.bytes -= old.json.len();
                j.evicted += 1;
            }
        }
    }
    /// What `host`'s sessions are called now: `(session id, title)` from its
    /// pi-daemon's catalogue. Speech arriving later is listed under these
    /// names; retained speech of a session whose name differs is relabelled in
    /// place (same ids, so nothing is replayed) and a `renamed` entry tells
    /// connected browsers which sessions changed. A session the catalogue no
    /// longer lists keeps the name it has.
    pub fn rename(&self, host: &str, titles: &[(String, String)]) {
        if !self.enabled {
            return;
        }
        let now = crate::doctor::now_ms();
        let mut guard = self.lock();
        let j = &mut *guard;
        let Some(node) = j.nodes.get(host).cloned() else {
            return;
        };
        let names: HashMap<String, String> = titles
            .iter()
            .filter(|(id, title)| !id.is_empty() && !title.trim().is_empty())
            .map(|(id, title)| (clipped(id, MAX_NAME), clipped(title.trim(), MAX_NAME)))
            .collect();
        let mut changed = BTreeMap::new();
        for encoded in j.entries.iter_mut() {
            let EventData::Speech { record, node: at } = &encoded.entry.data else {
                continue;
            };
            let Some((session, title)) = record
                .session
                .as_ref()
                .filter(|_| at.host == host)
                .and_then(|session| Some((session, names.get(session)?)))
            else {
                continue;
            };
            if record.agent.as_ref() == Some(title) {
                continue;
            }
            changed.insert(session.clone(), title.clone());
            let mut entry = (*encoded.entry).clone();
            if let EventData::Speech { record, .. } = &mut entry.data {
                record.agent = Some(title.clone());
            }
            let json: Arc<str> = serde_json::to_string(&entry)
                .expect("speech view serializes")
                .into();
            j.bytes = j.bytes - encoded.json.len() + json.len();
            *encoded = Encoded {
                entry: Arc::new(entry),
                json,
            };
        }
        j.names.insert(host.to_owned(), names);
        if changed.is_empty() {
            return;
        }
        let mut seq = j.seq;
        let mut changed = changed.into_iter().peekable();
        while changed.peek().is_some() {
            let names = changed.by_ref().take(MAX_RENAMED).collect();
            let data = EventData::Renamed {
                node: node.clone(),
                names,
            };
            seq = self.append(j, data, now);
        }
        Self::bound(j);
        drop(guard);
        self.changed.send_replace(seq);
    }
    pub async fn run(
        self: Arc<Self>,
        config: Config,
        hosts: Vec<Host>,
        lines: usize,
        cancel: CancellationToken,
    ) {
        if !self.enabled {
            return;
        }
        let (tx, mut rx) = mpsc::channel(32);
        let producer_cancel = cancel.clone();
        let mut producer = tokio::spawn(service::follow_hosts(
            config,
            hosts,
            lines,
            tx,
            producer_cancel,
        ));
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                event = rx.recv() => match event { Some(event) => self.publish(event), None => break },
            }
        }
        // A dead collector must be visible; it never silently restarts another
        // set of tails while old tasks might still exist.
        cancel.cancel();
        let result = tokio::time::timeout(Duration::from_secs(3), &mut producer).await;
        if result.is_err() {
            producer.abort();
            let _ = producer.await;
        }
        self.lock().running = false;
        self.changed.send_replace(u64::MAX);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Cursor, SpeechRecord};
    fn speech(text: &str) -> FleetEvent {
        FleetEvent {
            host: "local".into(),
            event: TailEvent::Speech {
                record: SpeechRecord {
                    version: None,
                    id: None,
                    timestamp: "now".into(),
                    kind: "tts".into(),
                    agent: None,
                    session: None,
                    host: None,
                    cwd: None,
                    text: text.into(),
                    extra: BTreeMap::new(),
                },
                cursor: Cursor::default(),
            },
        }
    }
    #[test]
    fn ordered_replay_reset_and_silent_checkpoints() {
        let feed = Feed::new(true, &[Host::local()]);
        let Delivery::Reset(initial) = feed.next(None).unwrap() else {
            panic!()
        };
        feed.publish(speech("one"));
        feed.publish(speech("two"));
        let Delivery::Event { id, json } = feed.next(Some(&initial.summary.event_id)).unwrap()
        else {
            panic!()
        };
        assert!(json.contains("one"));
        let Delivery::Event { id: last, json } = feed.next(Some(&id)).unwrap() else {
            panic!()
        };
        assert!(json.contains("two"));
        assert!(feed.next(Some(&last)).is_none());
        feed.publish(FleetEvent {
            host: "local".into(),
            event: TailEvent::Checkpoint {
                cursor: Cursor::default(),
            },
        });
        assert!(feed.next(Some(&last)).is_none());
        let Delivery::Reset(reset) = feed.next(Some("retired:100")).unwrap() else {
            panic!()
        };
        assert_eq!(reset.reason, "restarted");
        assert_eq!(reset.records.len(), 2);
    }
    fn said(text: &str, agent: &str, session: &str) -> FleetEvent {
        let mut event = speech(text);
        if let TailEvent::Speech { record, .. } = &mut event.event {
            record.agent = Some(agent.into());
            record.session = Some(session.into());
        }
        event
    }
    fn agents(feed: &Feed) -> Vec<(String, String)> {
        feed.snapshot()
            .records
            .iter()
            .map(|e| match &e.data {
                EventData::Speech { record, .. } => (
                    record.text.clone(),
                    record.agent.clone().unwrap_or_default(),
                ),
                _ => unreachable!("a snapshot is speech"),
            })
            .collect()
    }
    fn pair(a: &str, b: &str) -> (String, String) {
        (a.into(), b.into())
    }
    #[test]
    fn speech_is_listed_under_what_its_session_is_called_now() {
        let feed = Feed::new(true, &[Host::local()]);
        feed.publish(said("one", "pi-daemon-work", "chord-1"));
        feed.publish(said("two", "tui agent", "pi-uuid"));
        let start = feed.summary().event_id;
        // The catalogue lists the first session; the other keeps its own name.
        feed.rename(
            "local",
            &[pair("chord-1", "release"), pair("chord-9", "idle")],
        );
        assert_eq!(
            agents(&feed),
            [pair("one", "release"), pair("two", "tui agent")]
        );
        // Connected browsers are told once, by session; nothing is replayed.
        let Delivery::Event { id, json } = feed.next(Some(&start)).unwrap() else {
            panic!()
        };
        let told: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(told["type"], "renamed");
        assert_eq!(told["node"]["host"], "local");
        assert_eq!(told["names"], serde_json::json!({"chord-1": "release"}));
        assert!(feed.next(Some(&id)).is_none());
        // Later speech arrives already named; the same names say nothing new.
        feed.publish(said("three", "pi-daemon-work", "chord-1"));
        feed.rename("local", &[pair("chord-1", "release")]);
        let Delivery::Event { id, json } = feed.next(Some(&id)).unwrap() else {
            panic!()
        };
        assert!(json.contains("three") && json.contains(r#""agent":"release""#));
        assert!(feed.next(Some(&id)).is_none());
        // `/name`: every listed line of the session follows.
        feed.rename("local", &[pair("chord-1", "release 2")]);
        assert_eq!(
            agents(&feed),
            [
                pair("one", "release 2"),
                pair("two", "tui agent"),
                pair("three", "release 2")
            ]
        );
        // A session the catalogue dropped keeps its name; no title, no change.
        feed.rename("local", &[pair("chord-1", "  ")]);
        feed.rename("local", &[]);
        assert_eq!(agents(&feed)[0], pair("one", "release 2"));
        // Another node's sessions, or an unknown node's, name nothing here.
        feed.rename("elsewhere", &[pair("pi-uuid", "wrong")]);
        assert_eq!(agents(&feed)[1], pair("two", "tui agent"));
        // The retained bytes are those of the entries as they now read.
        let j = feed.lock();
        assert_eq!(
            j.bytes,
            j.entries.iter().map(|e| e.json.len()).sum::<usize>()
        );
        assert!(
            j.entries
                .iter()
                .all(|e| { serde_json::to_string(&e.entry).unwrap() == *e.json })
        );
    }
    #[test]
    fn a_long_idle_session_keeps_its_name_past_the_first_4096() {
        let feed = Feed::new(true, &[Host::local()]);
        let titles: Vec<_> = (0..4100)
            .map(|i| pair(&format!("chord-{i}"), &format!("agent-{i}")))
            .collect();
        feed.rename("local", &titles);
        feed.publish(said("update", "old", "chord-4099"));
        assert_eq!(agents(&feed), [pair("update", "agent-4099")]);
    }

    #[test]
    fn renames_are_bounded() {
        let feed = Feed::new(true, &[Host::local()]);
        for i in 0..300 {
            feed.publish(said("x", "old", &format!("chord-{i}")));
        }
        let start = feed.summary().event_id;
        let titles: Vec<_> = (0..300)
            .map(|i| pair(&format!("chord-{i}"), &"n".repeat(4000)))
            .collect();
        feed.rename("local", &titles);
        let mut after = start;
        let mut named = 0;
        while let Some(Delivery::Event { id, json }) = feed.next(Some(&after)) {
            assert!(json.len() < 128 * 1024, "{}", json.len());
            let told: serde_json::Value = serde_json::from_str(&json).unwrap();
            let names = told["names"].as_object().unwrap();
            assert!(names.len() <= MAX_RENAMED);
            assert!(
                names
                    .values()
                    .all(|n| n.as_str().unwrap().len() == MAX_NAME)
            );
            named += names.len();
            after = id;
        }
        assert_eq!(named, 300);
        let summary = feed.summary();
        assert!(summary.retained_events <= MAX_EVENTS && summary.retained_bytes <= MAX_BYTES);
    }
    #[test]
    fn slow_readers_reset_and_memory_is_bounded_by_count_and_bytes() {
        let feed = Feed::new(true, &[Host::local()]);
        let old = feed.summary().event_id;
        for _ in 0..MAX_EVENTS + 20 {
            feed.publish(speech("short"));
        }
        assert_eq!(feed.summary().retained_events, MAX_EVENTS);
        let Delivery::Reset(reset) = feed.next(Some(&old)).unwrap() else {
            panic!()
        };
        assert_eq!(reset.reason, "expired");
        for _ in 0..MAX_EVENTS {
            feed.publish(speech(&"世".repeat(MAX_TEXT)));
        }
        let snapshot = feed.snapshot();
        assert!(snapshot.summary.retained_bytes <= MAX_BYTES);
        assert!(snapshot.summary.retained_events < MAX_EVENTS);
        assert!(snapshot.records.iter().all(|e| match &e.data {
            EventData::Speech { record, .. } => record.truncated && record.text.len() <= MAX_TEXT,
            _ => false,
        }));
    }
}
