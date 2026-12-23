//! Answer a question by colour. When an agent's question is about to be read
//! aloud, its voice asks here first. If the switch is on and the board is
//! free, each choice gets a colour: the voice names it, its key lights, and a
//! press answers. Two seconds pass before the answer goes, and any press in
//! that time takes it back.
//!
//! The board is held only while such a question waits. If it can't be had, the
//! voice is told so at once and reads the question as it always did.
use super::{Answers, UNDO_MS, guard};
use crate::{
    Error, Result,
    board::{Board, KEYS, LEVEL, Rgb},
    paratenic::{self, AnswerInput, AnswerState, Choice, Connection, Endpoint},
    switchboard::on_node,
};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::mpsc,
    time::{Instant, sleep_until},
};

/// The colours, in the order they are given out: told apart by ear and by eye.
const COLOURS: [(&str, Rgb); 6] = [
    ("Green", [0, LEVEL, 0]),
    ("Blue", [0, 0, LEVEL]),
    ("Pink", [LEVEL, 0, 56]),
    ("Yellow", [LEVEL, 72, 0]),
    ("White", [LEVEL; 3]),
    ("Red", [LEVEL, 0, 0]),
];
/// The row the choices are in. Holding a top and a bottom corner key resets
/// the keyboard, so none is ever a corner.
const ROW: usize = 3;
/// The voice waits a little longer than this before it goes on without.
const TAKE: Duration = Duration::from_millis(2_000);
/// Not a word from the voice after this long: light every key.
const SILENT: Duration = Duration::from_secs(12);
/// A question still unanswered this long after the board was taken is left to
/// ag's list, and the board is given back.
const HOLD: Duration = Duration::from_secs(120);
const LOOK: Duration = Duration::from_secs(1);
/// The question shows in the session a moment after its voice asks.
const APPEARS: Duration = Duration::from_secs(10);
const MAX_LABEL: usize = 4 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeysConfig {
    /// Keygrid's pipe to the board, `ssh HOST …` in front where it is on
    /// another machine.
    #[serde(default = "local_board")]
    pub board: Vec<String>,
}
fn local_board() -> Vec<String> {
    ["keygrid", "--device", "c100", "io"]
        .map(str::to_owned)
        .into()
}
impl KeysConfig {
    pub(super) fn check(&self) -> Result<()> {
        if self.board.is_empty() || self.board.len() > 32 || self.board[0].is_empty() {
            return Err(Error::Config("answers.keys.board: a command".into()));
        }
        Ok(())
    }
}

/// A voice about to read a question.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ask {
    /// The machine and pi-daemon session that ask.
    pub host: String,
    pub session: String,
    pub choices: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Coloured {
    pub id: String,
    pub colours: Vec<&'static str>,
}
/// What the voice says of a question it was given colours for.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Telling {
    pub id: String,
    /// When it names each colour, in milliseconds from now.
    #[serde(default)]
    pub at: Vec<u64>,
    /// It will not be heard: give the board back.
    #[serde(default)]
    pub stop: bool,
}

/// What the dash shows.
#[derive(Clone, Debug, Serialize)]
pub struct KeysView {
    pub on: bool,
    /// Empty: nothing has happened. `asking`, `answered`, `left` (not
    /// answered here), or why it did not work.
    pub state: String,
}

/// The question that has the board: its id, and where its voice reports.
#[derive(Default)]
pub(super) struct Current {
    id: Option<String>,
    voice: Option<mpsc::Sender<Telling>>,
    pub state: String,
}

/// Held from the moment a question asks until the board is back.
struct Turn(Arc<Answers>);
impl Drop for Turn {
    fn drop(&mut self) {
        let mut current = guard(&self.0.keys);
        (current.id, current.voice) = (None, None);
    }
}

/// The keys of `n` choices, spread over the row: three are 32, 34 and 36.
fn places(n: usize) -> Vec<usize> {
    let step = if n <= 5 { 2 } else { 1 };
    let first = (10 - (step * (n - 1) + 1)) / 2;
    (0..n).map(|i| ROW * 10 + first + i * step).collect()
}

/// What shows: the keys named so far, or only the one pressed.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Shown {
    named: usize,
    pressed: Option<usize>,
}
fn frame(n: usize, shown: Shown, dark_keys: bool) -> [Rgb; KEYS] {
    // A board that can't go dark is white around them.
    let mut keys = [if dark_keys { [0; 3] } else { [LEVEL; 3] }; KEYS];
    for (i, key) in places(n).into_iter().enumerate() {
        if i < shown.named && shown.pressed.is_none_or(|p| p == i) {
            keys[key] = COLOURS[i].1;
        }
    }
    keys
}

/// A question that has the board.
#[derive(Clone)]
struct Question {
    endpoint: Endpoint,
    host: String,
    session: String,
    choices: Vec<String>,
}
impl Question {
    /// It, among what its session waits for.
    fn find(&self, waiting: Vec<Choice>) -> Option<Choice> {
        waiting.into_iter().find(|c| {
            let [question] = c.questions.as_slice() else {
                return false;
            };
            c.actionable
                && question.kind == "single-select"
                && question.options.len() >= self.choices.len()
                && self
                    .choices
                    .iter()
                    .zip(&question.options)
                    .all(|(said, option)| said.trim() == option.label.trim())
        })
    }
}

impl Answers {
    pub(super) fn keys_view(&self, on: bool) -> Option<KeysView> {
        self.config.keys.as_ref()?;
        let state = guard(&self.keys).state.clone();
        Some(KeysView { on, state })
    }
    pub fn set_keys(&self, on: bool) -> Result<()> {
        if self.config.keys.is_none() {
            return Err(Error::Invalid("keys are not set up on this dash".into()));
        }
        guard(&self.keys).state.clear();
        self.update(|saved| saved.keys = on)?;
        self.keys_on.send_replace(on);
        Ok(())
    }
    fn keys_say(&self, state: &str) {
        guard(&self.keys).state = state.to_owned();
        self.changed.send_modify(|n| *n += 1);
    }

    /// The pi-daemon a session is on, by its id where the feed knows it, else
    /// by the machine's name.
    fn daemon_of(&self, ask: &Ask) -> Option<(String, Endpoint)> {
        let known = self.feed.names().into_iter();
        let known = known
            .filter(|(_, session, _)| *session == ask.session)
            .map(|(host, ..)| host)
            .find(|host| self.nodes.contains_key(host));
        let node = known.or_else(|| self.nodes.keys().find(|n| on_node(&ask.host, n)).cloned())?;
        let endpoint = self.nodes.get(&node)?.clone();
        Some((node, endpoint))
    }

    /// Colours for a question's choices, or `None`: read it as before.
    pub async fn ask_keys(self: &Arc<Self>, ask: Ask) -> Result<Option<Coloured>> {
        let long = |s: &String| s.len() > MAX_LABEL;
        if ask.session.is_empty() || ask.session.len() > 256 || ask.choices.iter().any(long) {
            return Err(Error::Invalid("not a question".into()));
        }
        let n = ask.choices.len();
        let Some(config) = &self.config.keys else {
            return Ok(None);
        };
        if !*self.keys_on.borrow() || !(2..=COLOURS.len()).contains(&n) {
            return Ok(None);
        }
        let Some((host, endpoint)) = self.daemon_of(&ask) else {
            return Ok(None);
        };
        let id = uuid::Uuid::new_v4().simple().to_string();
        let (tx, rx) = mpsc::channel(8);
        {
            let mut current = guard(&self.keys);
            if current.id.is_some() {
                return Ok(None);
            }
            (current.id, current.voice) = (Some(id.clone()), Some(tx));
        }
        let turn = Turn(self.clone());
        let taken = async {
            let Some(mut board) = Board::take(&config.board).await? else {
                return Err(Error::Transport("another program has the keyboard".into()));
            };
            // White is the rest of a board that can't go dark.
            if !board.dark_keys && n > 4 {
                board.give_back().await?;
                return Ok(None);
            }
            board
                .paint(&frame(n, Shown::default(), board.dark_keys))
                .await?;
            Ok::<_, Error>(Some(board))
        };
        let board = match tokio::time::timeout(TAKE, taken).await {
            Ok(Ok(Some(board))) => board,
            Ok(Ok(None)) => return Ok(None),
            Ok(Err(error)) => {
                self.keys_say(&paratenic::redact(&error.to_string()));
                return Ok(None);
            }
            Err(_) => {
                self.keys_say("the board did not answer in time");
                return Ok(None);
            }
        };
        self.keys_say("asking");
        let question = Question {
            endpoint,
            host,
            session: format!("ahp-session:/{}", ask.session),
            choices: ask.choices,
        };
        let answers = self.clone();
        tokio::spawn(async move {
            let how = answers.hold(board, question, rx).await;
            answers.keys_say(&match how {
                Ok(how) => how.to_owned(),
                Err(error) => paratenic::redact(&error.to_string()),
            });
            drop(turn);
        });
        let colours = COLOURS[..n].iter().map(|(name, _)| *name).collect();
        Ok(Some(Coloured { id, colours }))
    }

    /// The voice begins, or will not be heard.
    pub fn tell_keys(&self, telling: Telling) -> Result<()> {
        let current = guard(&self.keys);
        match (&current.id, &current.voice) {
            (Some(id), Some(voice)) if *id == telling.id => {
                let _ = voice.try_send(telling);
                Ok(())
            }
            _ => Err(Error::Invalid("that question has gone".into())),
        }
    }

    /// Keep the board for this question until it is answered, goes away, or
    /// has waited long enough.
    async fn hold(
        &self,
        mut board: Board,
        question: Question,
        voice: mpsc::Receiver<Telling>,
    ) -> Result<&'static str> {
        let done = self.follow(&mut board, &question, voice).await;
        let back = board.give_back().await;
        let how = done?;
        back.map(|()| how)
    }

    async fn follow(
        &self,
        board: &mut Board,
        question: &Question,
        mut voice: mpsc::Receiver<Telling>,
    ) -> Result<&'static str> {
        let n = question.choices.len();
        let places = places(n);
        let began = Instant::now();
        let end = began + HOLD;
        let mut on = self.keys_on.subscribe();
        // When each choice's key lights.
        let mut lights = vec![began + SILENT; n];
        let mut pressed: Option<(usize, Instant)> = None;
        let mut painted = Shown::default();
        // Read apart from this loop, so that a slow node delays no light.
        let (tx, mut seen) = mpsc::channel(1);
        let mut looker = tokio::task::JoinSet::new();
        looker.spawn(look(question.clone(), tx));
        let mut found: Option<Choice> = None;
        loop {
            let now = Instant::now();
            let shown = Shown {
                named: lights.iter().take_while(|at| **at <= now).count(),
                pressed: pressed.map(|(i, _)| i),
            };
            if shown != painted {
                board.paint(&frame(n, shown, board.dark_keys)).await?;
                painted = shown;
            }
            match (pressed, &found) {
                (Some((i, due)), Some(choice)) if due <= now => {
                    return self.settle(question, choice, i).await;
                }
                (Some((_, due)), None) if due + APPEARS <= now => {
                    return Err(Error::Transport("the question could not be read".into()));
                }
                _ => {}
            }
            let light = lights.iter().copied().find(|at| *at > now);
            let due = pressed.map(|(_, due)| match found {
                Some(_) => due,
                None => due + APPEARS,
            });
            // What was pressed in time is still sent.
            let end = pressed.is_none().then_some(end);
            let next = [light, due, end].into_iter().flatten().min();
            let next = next.expect("an end, or a press");
            tokio::select! {
                key = board.press() => {
                    let key = key?;
                    let choice = places.iter().position(|p| *p == key);
                    pressed = match (pressed, choice) {
                        // Any key takes it back.
                        (Some(_), _) => None,
                        (None, Some(i)) if i < shown.named => {
                            Some((i, Instant::now() + Duration::from_millis(UNDO_MS)))
                        }
                        (None, _) => None,
                    };
                }
                Some(telling) = voice.recv() => {
                    if telling.stop {
                        return Ok("left");
                    }
                    let mut last = Duration::ZERO;
                    for (i, light) in lights.iter_mut().enumerate() {
                        let at = telling.at.get(i).copied().unwrap_or(0);
                        last = last.max(Duration::from_millis(at.min(60_000)));
                        *light = now + last;
                    }
                }
                _ = on.changed() => if !*on.borrow() { return Ok("left") },
                Some(there) = seen.recv() => {
                    match (&found, &there) {
                        (Some(before), Some(after)) if before.request_id == after.request_id => {}
                        // Answered elsewhere, or withdrawn.
                        (Some(_), _) => return Ok("left"),
                        (None, None) if began.elapsed() > APPEARS => return Ok("left"),
                        (None, _) => {}
                    }
                    found = there;
                }
                _ = sleep_until(next) => if Some(next) == end { return Ok("left") },
            }
        }
    }

    /// Send it by the path every other answer takes.
    async fn settle(&self, question: &Question, choice: &Choice, i: usize) -> Result<&'static str> {
        let input = AnswerInput {
            host: question.host.clone(),
            session: question.session.clone(),
            request_id: choice.request_id.clone(),
            option: Some(choice.questions[0].options[i].id.clone()),
            revision: Some(choice.revision.clone()),
            confirmed: true,
            ..Default::default()
        };
        let receipt = paratenic::answer(&self.settings, &question.endpoint, input).await?;
        match receipt.state {
            AnswerState::Accepted => Ok("answered"),
            AnswerState::Gone => Ok("left"),
            _ => Err(Error::Transport(
                receipt.reason.unwrap_or("not answered".into()),
            )),
        }
    }
}

/// Read what the question's session waits for each second, over one connection.
/// A node that can't be read just now says nothing.
async fn look(question: Question, seen: mpsc::Sender<Option<Choice>>) {
    let mut link: Option<Connection> = None;
    loop {
        if link.is_none() {
            let wait = Duration::from_secs(5);
            link = Connection::open(&question.endpoint, wait).await.ok();
        }
        if let Some(open) = &link {
            match open.session(&question.session).await {
                Ok(state) => {
                    let (host, session) = (&question.host, &question.session);
                    let waiting = paratenic::choices_for(host, session, &state, true, None);
                    if seen.send(question.find(waiting)).await.is_err() {
                        return;
                    }
                }
                Err(_) => link = None,
            }
        }
        tokio::time::sleep(LOOK).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn choices_have_room_between_them_and_never_a_corner() {
        assert_eq!(places(2), [33, 35]);
        assert_eq!(places(3), [32, 34, 36]);
        assert_eq!(places(5), [30, 32, 34, 36, 38]);
        assert_eq!(places(6), [32, 33, 34, 35, 36, 37]);
        for n in 2..=COLOURS.len() {
            assert!(places(n).iter().all(|k| (30..40).contains(k)), "{n}");
        }
    }

    #[test]
    fn a_key_lights_when_it_is_named_and_alone_once_pressed() {
        let lit = |named, pressed, dark| {
            let keys = frame(3, Shown { named, pressed }, dark);
            let rest = if dark { [0; 3] } else { [LEVEL; 3] };
            (0..KEYS).filter(|k| keys[*k] != rest).collect::<Vec<_>>()
        };
        assert_eq!(lit(0, None, true), [0; 0]);
        assert_eq!(lit(2, None, true), [32, 34]);
        assert_eq!(lit(3, Some(1), true), [34]);
        assert_eq!(lit(3, None, false), [32, 34, 36]);
        // Keygrid takes one brightness only.
        for (name, rgb) in COLOURS {
            assert_eq!(rgb.iter().max(), Some(&LEVEL), "{name}");
        }
    }
}
