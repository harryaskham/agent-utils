//! The second half of the answers experiment: a pick's words go to its agent.
//! They wait two seconds first, longer while he is speaking, because that may
//! be his "no". Dispatch's receipts are claimed before anything is sent, so
//! that what goes from here cannot go from there too. The words are only ever
//! in memory.
use super::{Answers, MOVE_MS, Mode, Pick, UNDO_MS, listen, now_ms, pick::Agent, pick::Said};
use crate::{Error, Result, chord::Chord, http};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

const TIMEOUT: Duration = Duration::from_secs(8);
/// Told to the agent with the words.
const NOTE: &str = "[Said aloud just after you spoke, and transcribed. It may be misheard: ask if it makes no sense.]";

/// A message that waits, or has just gone.
#[derive(Clone, Debug)]
pub(super) struct Message {
    /// Its pick's id.
    pub pick: String,
    /// Lifetail's records it is made of, as first and last of each thing said.
    spans: Vec<(u64, u64)>,
    words: String,
    to: Agent,
    pub due: u64,
    /// Who got the words before he moved them, to be told so.
    wrongly: Option<Agent>,
}
#[derive(Default)]
pub(super) struct Hand {
    pub waiting: Option<Message>,
    /// The latest thing said, sent or not, should he say it was for another.
    last: Option<Last>,
}
struct Last {
    pick: String,
    said: Said,
    span: (u64, u64),
    to: Option<Agent>,
}

impl Answers {
    fn mark(&self, id: &str, sent: &str) {
        let _ = self.update(|saved| {
            if let Some(pick) = saved.picks.iter_mut().rev().find(|p| p.id == id) {
                pick.sent = Some(sent.into());
            }
        });
    }

    /// Its message has left: it is on its way, or may have arrived.
    fn gone(&self, id: &str) -> bool {
        let saved = super::guard(&self.saved);
        let pick = saved.picks.iter().rev().find(|p| p.id == id);
        pick.and_then(|p| p.sent.as_deref())
            .is_some_and(|sent| matches!(sent, "waiting" | "sent" | "unsure"))
    }

    /// Write a pick down and, when sending is on, let its words wait to go.
    pub(super) fn hand_over(
        self: &Arc<Self>,
        hand: &mut Hand,
        said: Said,
        pick: Pick,
        rest: usize,
    ) {
        let sending = *self.mode.borrow() == Mode::Send;
        let moved = pick.why == "moved";
        let (id, to, span) = (pick.id.clone(), pick.to.clone(), (pick.first, pick.last));
        // Without a player that can be read, nobody knows who spoke last or
        // whether a session is on a call.
        let sure = moved
            || pick.why == "named"
            || (pick.why == "judged"
                && pick
                    .after
                    .iter()
                    .any(|a| to.as_ref() == Some(&a.agent) && a.played));
        let sure = sure && self.player_heard();
        self.write_down(pick);
        if !sending {
            *hand = Hand::default();
            return;
        }
        let mut before = hand
            .last
            .take()
            .filter(|last| moved && said.began.saturating_sub(last.said.ended) <= MOVE_MS);
        match (moved, hand.waiting.take()) {
            (true, Some(waiting)) => self.mark(&waiting.pick, "moved"),
            (true, None) => {}
            // He went on to something else: that was no "no".
            (false, Some(waiting)) => self.dispatch(waiting),
            (false, None) => {}
        }
        if let Some(before) = &mut before
            && !self.gone(&before.pick)
        {
            before.to = None;
        }
        let mut message = Message {
            pick: id,
            spans: vec![span],
            words: said.text.clone(),
            to: Agent {
                host: String::new(),
                session: String::new(),
                title: String::new(),
            },
            due: now_ms() + UNDO_MS,
            wrongly: None,
        };
        let mut last = Last {
            pick: message.pick.clone(),
            said: said.clone(),
            span,
            to: None,
        };
        if moved {
            // "No, Harbour" is nothing by itself: what it moves is.
            let Some(before) = before else { return };
            message.words = match rest {
                0 => before.said.text.clone(),
                _ => format!("{} {}", before.said.text, said.text),
            };
            message.wrongly = before.to.filter(|agent| to.as_ref() != Some(agent));
            // What has gone is claimed already.
            if message.wrongly.is_none() {
                message.spans.insert(0, before.span);
            }
            last.said.text = message.words.clone();
        }
        if let Some(to) = to.filter(|_| sure) {
            last.to = Some(to.clone());
            message.to = to;
            self.mark(&message.pick, "waiting");
            hand.waiting = Some(message);
        }
        hand.last = Some(last);
    }

    /// He said no, or pressed Stop on `id`.
    pub(super) fn stop(&self, hand: &mut Hand, id: Option<&str>) {
        if let Some(waiting) = hand.waiting.take_if(|w| id.is_none_or(|id| id == w.pick)) {
            self.mark(&waiting.pick, "stopped");
        }
    }
    /// Drop what waits if its pick was taken back (Telepath had the words).
    pub(super) fn recall(&self, hand: &mut Hand) {
        let gone = |id: &str| {
            let saved = super::guard(&self.saved);
            saved.picks.iter().any(|p| p.id == id && p.to.is_none())
        };
        if hand.waiting.as_ref().is_some_and(|w| gone(&w.pick)) {
            self.stop(hand, None);
        }
    }
    pub fn stop_sending(&self, id: &str) -> Result<()> {
        self.stops
            .send(id.to_owned())
            .map(|_| ())
            .map_err(|_| Error::Invalid("nothing is waiting".into()))
    }
    /// The two seconds are over.
    pub(super) fn go(self: &Arc<Self>, hand: &mut Hand) {
        if let Some(waiting) = hand.waiting.take() {
            self.dispatch(waiting);
        }
    }

    fn dispatch(self: &Arc<Self>, message: Message) {
        let answers = self.clone();
        tokio::spawn(async move {
            let how = answers.deliver(&message).await;
            answers.mark(&message.pick, how);
            eprintln!(
                "ag dash: answers {} {}: {how}",
                message.to.host, message.to.session
            );
        });
    }

    async fn deliver(&self, message: &Message) -> &'static str {
        let Some(config) = &self.config.send else {
            return "failed";
        };
        let owner = uuid::Uuid::new_v4().simple().to_string();
        let receipt = |op: &'static str| receipt(&config.dispatch, op, &message.spans, &owner);
        match receipt("claim").await {
            Ok(true) => {}
            Ok(false) => return "taken",
            Err(error) => {
                eprintln!("ag dash: answers: Dispatch: {error}");
                return "failed";
            }
        }
        // The microphone may have been given to a call since.
        if listen::on_call(&self.pactl, &self.pulse).await {
            let _ = receipt("release").await;
            return "failed";
        }
        let text = format!("{}\n\n{NOTE}", message.words);
        let sent = self.submit(&message.to, &message.pick, &text).await;
        let how = match &sent {
            Ok(true) => "sent",
            // It may have arrived: a second copy is worse than a missing one.
            Ok(false) => "unsure",
            Err(error) => {
                eprintln!("ag dash: answers: {error}");
                "failed"
            }
        };
        let kept = match sent {
            Ok(_) => receipt("commit").await,
            Err(_) => receipt("release").await,
        };
        if let Err(error) = kept {
            eprintln!("ag dash: answers: Dispatch: {error}");
        }
        if let Some(wrongly) = message.wrongly.as_ref().filter(|_| how != "failed") {
            let note = format!(
                "[My last spoken message was meant for {}, not for you. Please leave it.]",
                message.to.title
            );
            let _ = self
                .submit(wrongly, &format!("{}-not", message.pick), &note)
                .await;
        }
        how
    }

    /// `Ok(false)`: no answer came, so it may have arrived.
    async fn submit(&self, to: &Agent, id: &str, text: &str) -> Result<bool> {
        let endpoint = self
            .nodes
            .get(&to.host)
            .ok_or_else(|| Error::Config(format!("{}: no pi-daemon", to.host)))?;
        let mut chord = Chord::connect(endpoint).await?;
        // One id for one message: a daemon that has it already does not take it twice.
        let params = json!({
            "sessionId": to.session,
            "requestId": format!("ag-answers-{id}"),
            "content": text,
            "whenBusy": "steer",
        });
        let method = "conversation.submit";
        let done = chord.call(method, params).await;
        chord.close().await;
        match done {
            Ok(_) => Ok(true),
            // `conversation.submit: CODE: …`: the daemon said no.
            Err(error) if error.to_string().contains(&format!("{method}: ")) => Err(error),
            Err(_) => Ok(false),
        }
    }
}

/// One step with Dispatch's receipts. `Ok(false)`: someone else has the words.
async fn receipt(
    dispatch: &str,
    op: &'static str,
    spans: &[(u64, u64)],
    owner: &str,
) -> Result<bool> {
    let url = format!("{}/__playground/dispatch", http::base(dispatch)?);
    let ids: Vec<_> = spans
        .iter()
        .map(|(first, last)| format!("c-{first}-{last}-ag"))
        .collect();
    let body = json!({"op": op, "ids": ids, "owner": owner}).to_string();
    let headers = [("X-Dispatch", "1")];
    let reply = http::request(
        "POST",
        &url,
        Some(body.as_bytes()),
        &headers,
        64 * 1024,
        TIMEOUT,
    )
    .await?;
    let said: Value = serde_json::from_slice(&reply.body).unwrap_or_default();
    match (reply.status, said["ok"].as_bool()) {
        (200, Some(true)) => Ok(said.get("conflict").is_none()),
        (status, _) => Err(Error::Transport(format!("HTTP {status}"))),
    }
}
