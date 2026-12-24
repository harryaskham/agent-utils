//! A keyboard with a light under every key, through Keygrid's pipe
//! (`keygrid --device c100 io`): take it, paint it, hear its presses, give it
//! back. What a key means is the caller's business. The command may run on
//! another machine (`ssh board-host keygrid … io`).
//!
//! One program has the board at a time; Keygrid refuses a second. It puts the
//! board's own lighting back when its input closes, so dropping a [`Board`],
//! or this process dying, gives the board back too.
use crate::{Error, Result};
use serde_json::{Value, json};
use std::{collections::VecDeque, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

pub const KEYS: usize = 100;
/// The one brightness every lit key has; a colour's largest part is this.
pub const LEVEL: u8 = 96;
pub type Rgb = [u8; 3];
/// How Keygrid says that another program has the board.
const HELD: &str = "owns this keyboard";
const CLOSE: Duration = Duration::from_secs(3);
/// A board that takes longer than this to do as it is told has gone, as when
/// its network link stalls.
const ANSWER: Duration = Duration::from_secs(3);

/// A key went down or came up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Edge {
    /// From 0 at the top left, row by row.
    pub key: usize,
    pub down: bool,
    /// When, in milliseconds since the board was taken: only to compare.
    pub at_ms: u64,
}

pub struct Board {
    child: Child,
    input: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    requests: u64,
    revision: u64,
    /// Heard while a reply was awaited.
    heard: VecDeque<Edge>,
    /// Black is a dark key here. Otherwise every key is lit.
    pub dark_keys: bool,
}

impl Board {
    /// Take the board and hear its top 60 keys. `None`: another program has
    /// it. Fails when those keys would type as well.
    pub async fn take(command: &[String]) -> Result<Option<Self>> {
        let [program, args @ ..] = command else {
            return Err(Error::Config("the board's command is empty".into()));
        };
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // A terminal's Ctrl-C is for this program, which then gives the
            // board back; Keygrid, stopped with it, would not say how it went.
            .process_group(0)
            .spawn()
            .map_err(|e| Error::Transport(format!("{program}: {e}")))?;
        let mut board = Self {
            input: child.stdin.take().expect("a piped stdin"),
            lines: BufReader::new(child.stdout.take().expect("a piped stdout")).lines(),
            child,
            requests: 0,
            revision: 0,
            heard: VecDeque::new(),
            dark_keys: false,
        };
        let ready = match board.message().await {
            Err(Error::Transport(said)) if said.contains(HELD) => return Ok(None),
            ready => ready?,
        };
        board.dark_keys = ready["probe"]["dark_keys"] == true;
        board
            .request(json!({"op": "input.subscribe", "region": "top60"}))
            .await?;
        Ok(Some(board))
    }

    async fn message(&mut self) -> Result<Value> {
        if let Some(line) = self.lines.next_line().await? {
            return Ok(serde_json::from_str(&line)?);
        }
        // It says why it stopped on stderr.
        let mut said = String::new();
        if let Some(stderr) = self.child.stderr.take() {
            let _ = stderr.take(4096).read_to_string(&mut said).await;
        }
        let said = said.lines().last().unwrap_or_default().trim();
        Err(Error::Transport(match said {
            "" => "the board's program ended".into(),
            said => said.to_owned(),
        }))
    }

    /// Note a key; a lost keyboard is an error.
    fn note(&mut self, message: &Value) -> Result<()> {
        match message["type"].as_str() {
            Some("key") => {
                let key = message["index"].as_u64().unwrap_or(u64::MAX) as usize;
                if key < KEYS {
                    self.heard.push_back(Edge {
                        key,
                        down: message["state"] == "down",
                        at_ms: message["observed_ms"].as_u64().unwrap_or(0),
                    });
                }
                Ok(())
            }
            Some("connection") if message["connected"] == false => {
                Err(Error::Transport("the board was unplugged".into()))
            }
            Some("closed") => Err(Error::Transport("the board's program ended".into())),
            _ => Ok(()),
        }
    }

    async fn request(&mut self, request: Value) -> Result<()> {
        tokio::time::timeout(ANSWER, self.settle(request))
            .await
            .unwrap_or_else(|_| Err(Error::Transport("the board stopped answering".into())))
    }
    async fn settle(&mut self, mut request: Value) -> Result<()> {
        self.requests += 1;
        let id = format!("ag-{}", self.requests);
        request["v"] = json!(1);
        request["id"] = json!(id);
        self.input
            .write_all(format!("{request}\n").as_bytes())
            .await?;
        self.input.flush().await?;
        loop {
            let message = self.message().await?;
            if message["id"] != id.as_str() {
                self.note(&message)?;
                continue;
            }
            return match message["status"].as_str() {
                Some("accepted") => continue,
                Some("ok" | "acknowledged") => Ok(()),
                _ => Err(Error::Transport(
                    message["data"]["message"]
                        .as_str()
                        .unwrap_or("the board refused")
                        .to_owned(),
                )),
            };
        }
    }

    /// Show these colours, by key from the top left, and wait until they show.
    pub async fn paint(&mut self, colours: &[Rgb; KEYS]) -> Result<()> {
        self.show("frame.replace", colours.iter().copied().enumerate())
            .await
    }
    /// Change only these keys.
    pub async fn patch(&mut self, keys: &[(usize, Rgb)]) -> Result<()> {
        self.show("frame.patch", keys.iter().copied()).await
    }
    async fn show(&mut self, op: &str, keys: impl Iterator<Item = (usize, Rgb)>) -> Result<()> {
        self.revision += 1;
        let cells: Vec<_> = keys
            .map(|(index, rgb)| json!({"index": index, "rgb": rgb}))
            .collect();
        self.request(json!({"op": op, "base_revision": self.revision, "cells": cells}))
            .await
    }

    /// The next key to go down or come up. Nothing is lost if this is dropped.
    pub async fn edge(&mut self) -> Result<Edge> {
        loop {
            if let Some(edge) = self.heard.pop_front() {
                return Ok(edge);
            }
            let message = self.message().await?;
            self.note(&message)?;
        }
    }
    /// The next key pressed.
    pub async fn press(&mut self) -> Result<usize> {
        loop {
            let edge = self.edge().await?;
            if edge.down {
                return Ok(edge.key);
            }
        }
    }

    /// Give it back, and hear that its lighting is as it was.
    pub async fn give_back(self) -> Result<()> {
        let Self {
            mut child,
            input,
            mut lines,
            ..
        } = self;
        drop(input);
        let closed = async {
            while let Some(line) = lines.next_line().await? {
                let message: Value = serde_json::from_str(&line)?;
                if message["type"] == "closed" {
                    let _ = child.wait().await;
                    return match message["restoration"]["Err"].as_str() {
                        Some(error) => Err(Error::Transport(format!(
                            "the board's lighting was not put back: {error}"
                        ))),
                        None => Ok(()),
                    };
                }
            }
            Err(Error::Transport("the board's program ended early".into()))
        };
        tokio::time::timeout(CLOSE, closed)
            .await
            .unwrap_or_else(|_| Err(Error::Transport("the board was slow to close".into())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn board(script: &str) -> Vec<String> {
        ["sh", "-c", script].map(str::to_owned).into()
    }
    const READY: &str = r#"echo '{"type":"ready","probe":{"dark_keys":true}}'; read x; echo '{"type":"reply","id":"ag-1","status":"ok"}'"#;

    #[tokio::test]
    async fn keys_heard_while_it_paints_are_kept_with_their_times() {
        let script = format!(
            r#"{READY}; read x
echo '{{"type":"key","index":7,"state":"down","observed_ms":40}}'
echo '{{"type":"key","index":7,"state":"up","observed_ms":190}}'
echo '{{"type":"reply","id":"ag-2","status":"accepted"}}'
echo '{{"type":"reply","id":"ag-2","status":"acknowledged"}}'
read x; echo '{{"type":"closed","restoration":{{"Ok":"restored"}}}}'"#
        );
        let mut board = Board::take(&board(&script)).await.unwrap().unwrap();
        assert!(board.dark_keys);
        board.patch(&[(7, [LEVEL, 0, 0])]).await.unwrap();
        let edge = |down, at_ms| Edge {
            key: 7,
            down,
            at_ms,
        };
        assert_eq!(board.edge().await.unwrap(), edge(true, 40));
        assert_eq!(board.edge().await.unwrap(), edge(false, 190));
        board.give_back().await.unwrap();
    }

    #[tokio::test]
    async fn one_that_is_held_or_goes_quiet_is_not_waited_for() {
        let held = "echo 'keygrid: another keygrid session owns this keyboard' >&2; exit 1";
        assert!(Board::take(&board(held)).await.unwrap().is_none());
        let error = Board::take(&board("echo 'no keyboard' >&2")).await.err();
        assert!(error.unwrap().to_string().contains("no keyboard"));

        let quiet = format!("{READY}; read x; read x");
        let mut board = Board::take(&board(&quiet)).await.unwrap().unwrap();
        let error = board.paint(&[[0; 3]; KEYS]).await.unwrap_err();
        assert!(error.to_string().contains("stopped answering"), "{error}");
    }
}
