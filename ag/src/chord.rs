//! A minimal client of pi-daemon's `/chord` WebSocket API: the session
//! catalogue, a session's Durable documents and commands. One connection,
//! requests correlated by id; subscriptions are never opened.
use crate::{
    Error, Result,
    paratenic::{self, Endpoint},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, http::HeaderValue, protocol::WebSocketConfig,
};

/// The `/chord` WebSocket subprotocol.
const CHORD_PROTOCOL: &str = "pi-daemon.chord.v1";
const MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
/// Requests one [`Chord::batch`] sends before reading their replies.
// pi-daemon allows 64 in-flight calls per connection.
pub const MAX_BATCH: usize = 8;
/// Above this size a single read must not fan out to every worker.
const LARGE: usize = 128;
/// Opening a session may start its MCP children. A per-refresh limit
/// alone would still eventually open thousands on a long-lived dash.
/// Catalogue order is newest first. Older rows need a signal or a pick.
const AUTO_DETAILS: usize = 256;

/// The catalogue is cheap. Each per-session read, even of an absent
/// document, goes to a worker. Cache only parsed results, including misses.
/// Each view owns its cache per node, never across endpoints or processes.
#[derive(Default)]
pub(crate) struct Details<T> {
    entries: HashMap<String, Detail<T>>,
    round: u64,
}
struct Detail<T> {
    round: u64,
    checked: std::time::Instant,
    active: u64,
    pending: u64,
    value: Option<T>,
}

impl<T> Details<T> {
    pub fn get(&self, id: &str) -> Option<&T> {
        self.entries.get(id)?.value.as_ref()
    }
    pub fn attempted(&self, id: &str) -> bool {
        self.entries.contains_key(id)
    }
    pub fn invalidate(&mut self, id: &str) {
        self.entries.remove(id);
    }
    pub fn record(&mut self, row: &Value, value: Option<T>) {
        self.entries.insert(
            row["id"].as_str().unwrap().to_owned(),
            Detail {
                round: self.round,
                checked: std::time::Instant::now(),
                active: row["activeAt"].as_u64().unwrap_or(0),
                pending: row["mailPending"].as_u64().unwrap_or(0),
                value,
            },
        );
    }
    /// Give half the budget to changed, live and priority rows, half to
    /// oldest attempts. Even a permanently failing row yields its place.
    pub fn plan<'a>(
        &mut self,
        rows: &'a [Value],
        budget: usize,
        priority: impl Fn(&Value, Option<&T>) -> bool,
    ) -> Vec<&'a Value> {
        self.round += 1;
        let ids: HashSet<_> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
        self.entries.retain(|id, _| ids.contains(id.as_str()));
        if rows.len() <= 16 || budget == usize::MAX {
            return rows.iter().collect();
        }
        let mut due: Vec<_> = rows
            .iter()
            .enumerate()
            .filter_map(|(index, row)| {
                let old = self.entries.get(row["id"].as_str().unwrap());
                let active = row["activeAt"].as_u64().unwrap_or(0);
                let mail = row["mailPending"].as_u64().unwrap_or(0);
                let changed = old.is_some_and(|o| o.active != active || o.pending != mail);
                let urgent = priority(row, old.and_then(|o| o.value.as_ref()));
                if index >= AUTO_DETAILS && !urgent && !changed && row["liveWork"] != true {
                    return None;
                }
                // Do not reopen quiet workers on every watched tick. A
                // changed activity stamp, pending mail, known automation,
                // active work or our own edit bypasses the reuse interval.
                if !urgent
                    && !changed
                    && row["liveWork"] != true
                    && old.is_some_and(|d| {
                        d.value.is_some() && d.checked.elapsed() < Duration::from_secs(300)
                    })
                {
                    return None;
                }
                let round = old.map_or(0, |o| o.round);
                Some((
                    (
                        !urgent,
                        !changed,
                        row["liveWork"] != true,
                        round,
                        std::cmp::Reverse(active),
                    ),
                    row,
                ))
            })
            .collect();
        if rows.len() <= LARGE || due.len() <= budget {
            return due.into_iter().map(|(_, r)| r).collect();
        }
        due.sort_by_key(|(order, _)| *order);
        due[budget / 2..].sort_by_key(|(order, _)| order.3);
        due.into_iter().take(budget).map(|(_, r)| r).collect()
    }
}
/// Page boundary plus an offset into it, for fetching a small model page.
pub(crate) type Position = (Option<String>, usize);

/// Guard against oversized mutation inputs, not a limit on discovery.
pub const MAX_TARGETS: usize = 10_000;

/// `ws://node:7463/chord` from the node's pi-daemon `/ahp` endpoint.
pub fn chord_url(endpoint: &Endpoint) -> Result<String> {
    let mut url =
        url::Url::parse(&endpoint.url).map_err(|e| Error::Config(format!("pi-daemon url: {e}")))?;
    url.set_path("/chord");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string())
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

pub struct Chord {
    socket: Socket,
    next: u64,
}

fn reply_error(method: &str, error: &Value) -> Error {
    let code = error.get("code").and_then(Value::as_str).unwrap_or("error");
    let message = error.get("message").and_then(Value::as_str).unwrap_or("");
    Error::Transport(format!(
        "{method}: {code}: {}",
        crate::terminal_text(message)
    ))
}

impl Chord {
    pub async fn connect(endpoint: &Endpoint) -> Result<Self> {
        Self::connect_with_timeout(endpoint, CONNECT_TIMEOUT).await
    }

    /// Retry the connection briefly, not the entire catalogue read. Once a node
    /// is reachable again its sessions still need the full read budget.
    pub async fn reconnect(endpoint: &Endpoint) -> Result<Self> {
        Self::connect_with_timeout(endpoint, Duration::from_secs(3)).await
    }

    async fn connect_with_timeout(endpoint: &Endpoint, timeout: Duration) -> Result<Self> {
        let mut request = chord_url(endpoint)?
            .as_str()
            .into_client_request()
            .map_err(|e| Error::Config(format!("chord url: {e}")))?;
        let headers = request.headers_mut();
        headers.insert(
            "sec-websocket-protocol",
            HeaderValue::from_static(CHORD_PROTOCOL),
        );
        if let Some(path) = &endpoint.token_file {
            let token = paratenic::read_token(path)?;
            let value = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| Error::Config("token contains invalid header characters".into()))?;
            headers.insert("authorization", value);
        }
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE_BYTES))
            .max_frame_size(Some(MAX_MESSAGE_BYTES));
        let (socket, _) = tokio::time::timeout(
            timeout,
            tokio_tungstenite::connect_async_with_config(request, Some(config), true),
        )
        .await
        .map_err(|_| Error::Transport("chord connect timed out".into()))?
        .map_err(|e| {
            Error::Transport(format!(
                "chord connect: {}",
                paratenic::redact(&e.to_string())
            ))
        })?;
        Ok(Self { socket, next: 1 })
    }

    async fn send(&mut self, method: &str, params: Value) -> Result<u64> {
        let id = self.next;
        self.next += 1;
        let request = json!({ "id": id, "method": method, "params": params });
        self.socket
            .send(Message::text(request.to_string()))
            .await
            .map_err(|e| Error::Transport(format!("chord send: {e}")))?;
        Ok(id)
    }

    /// The next reply frame: its id and the whole frame.
    async fn reply(&mut self) -> Result<(u64, Value)> {
        while let Some(message) = self.socket.next().await {
            let message = message.map_err(|e| Error::Transport(format!("chord: {e}")))?;
            let text = match message {
                Message::Text(text) => text.to_string(),
                Message::Close(_) => break,
                _ => continue,
            };
            let Ok(reply) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if let Some(id) = reply.get("id").and_then(Value::as_u64) {
                return Ok((id, reply));
            }
        }
        Err(Error::Transport("chord connection closed".into()))
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.send(method, params).await?;
        let wait = async {
            loop {
                let (got, reply) = self.reply().await?;
                if got != id {
                    continue;
                }
                if let Some(error) = reply.get("error") {
                    return Err(reply_error(method, error));
                }
                return Ok(reply.get("result").cloned().unwrap_or(Value::Null));
            }
        };
        tokio::time::timeout(CALL_TIMEOUT, wait)
            .await
            .map_err(|_| Error::Transport(format!("{method} timed out")))?
    }

    /// Walk the whole catalogue, including sessions without recent activity.
    /// A moving catalogue can repeat a session; never read or act on it twice.
    pub async fn sessions(&mut self, with_model: bool) -> Result<Vec<Value>> {
        self.catalogue(with_model, if with_model { MAX_BATCH } else { 200 }, None)
            .await
    }

    /// Remember page boundaries so a watched view can enrich only the
    /// requested model pages. A withModel list hits one worker per row.
    pub(crate) async fn catalogue(
        &mut self,
        with_model: bool,
        limit: usize,
        mut pages: Option<&mut HashMap<String, Position>>,
    ) -> Result<Vec<Value>> {
        let mut params = json!({"limit": limit});
        if with_model {
            params["withModel"] = json!(true);
        }
        let mut rows = Vec::new();
        let mut ids = HashSet::new();
        let mut cursors = HashSet::new();
        loop {
            let page = self.call("sessions.list", params.clone()).await?;
            let items = page["items"]
                .as_array()
                .ok_or_else(|| Error::Transport("missing sessions.list items".into()))?;
            for (offset, row) in items.iter().enumerate() {
                if let Some(id) = row["id"].as_str().filter(|id| !id.is_empty()) {
                    if ids.insert(id.to_owned()) {
                        if let Some(pages) = pages.as_mut() {
                            pages.insert(
                                id.to_owned(),
                                (params["after"].as_str().map(str::to_owned), offset),
                            );
                        }
                        rows.push(row.clone());
                    }
                }
            }
            let Some(next) = page["next"].as_str().filter(|s| !s.is_empty()) else {
                return Ok(rows);
            };
            if !cursors.insert(next.to_owned()) {
                return Err(Error::Transport("sessions.list repeated a cursor".into()));
            }
            params["after"] = json!(next);
        }
    }

    /// Advance from the nearest catalogue cursor without reading models
    /// along the way. Only the final small page hits the worker pool.
    pub(crate) async fn model_page(
        &mut self,
        (cursor, offset): Position,
        limit: usize,
    ) -> Result<Vec<Value>> {
        let mut params = json!({"limit":offset});
        if let Some(after) = cursor {
            params["after"] = json!(after);
        }
        if offset > 0 {
            let prior = self.call("sessions.list", params.clone()).await?;
            let Some(next) = prior["next"].as_str() else {
                return Ok(vec![]);
            };
            params["after"] = json!(next);
        }
        params["limit"] = json!(limit);
        params["withModel"] = json!(true);
        let mut page = self.call("sessions.list", params).await?;
        page["items"]
            .as_array_mut()
            .map(std::mem::take)
            .ok_or_else(|| Error::Transport("missing model page".into()))
    }

    /// Keep request order across bounded flights. Each result is its own;
    /// a transport failure or the deadline fails the whole read.
    pub async fn batch(&mut self, requests: Vec<(&str, Value)>) -> Result<Vec<Result<Value>>> {
        let mut replies = Vec::with_capacity(requests.len());
        let mut pending = requests.into_iter();
        while pending.len() > 0 {
            let flight = pending.by_ref().take(MAX_BATCH).collect();
            replies.extend(self.flight(flight).await?);
        }
        Ok(replies)
    }

    async fn flight(&mut self, requests: Vec<(&str, Value)>) -> Result<Vec<Result<Value>>> {
        let mut order = Vec::with_capacity(requests.len());
        let mut methods = HashMap::new();
        for (method, params) in requests {
            let id = self.send(method, params).await?;
            methods.insert(id, method.to_owned());
            order.push(id);
        }
        let mut results: HashMap<u64, Result<Value>> = HashMap::new();
        let wait = async {
            while results.len() < order.len() {
                let (id, reply) = self.reply().await?;
                let Some(method) = methods.get(&id) else {
                    continue;
                };
                let result = match reply.get("error") {
                    Some(error) => Err(reply_error(method, error)),
                    None => Ok(reply.get("result").cloned().unwrap_or(Value::Null)),
                };
                results.insert(id, result);
            }
            Ok::<(), Error>(())
        };
        tokio::time::timeout(CALL_TIMEOUT, wait)
            .await
            .map_err(|_| Error::Transport("chord batch timed out".into()))??;
        Ok(order
            .into_iter()
            .map(|id| {
                results
                    .remove(&id)
                    .unwrap_or_else(|| Err(Error::Transport("no reply".into())))
            })
            .collect())
    }

    /// The slash commands a session lists, by name (`session.commands`).
    pub async fn commands(&mut self, session: &str) -> Result<HashSet<String>> {
        Ok(self.command_kinds(session).await?.into_keys().collect())
    }

    /// The slash commands a session lists, each with its kind: `builtin`
    /// (pi-daemon's own), `extension` (a module's), `skill` or `prompt`.
    pub async fn command_kinds(&mut self, session: &str) -> Result<HashMap<String, String>> {
        let listed = self
            .call("session.commands", json!({ "sessionId": session }))
            .await?;
        Ok(listed
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let name = item.get("name").and_then(Value::as_str)?;
                let kind = item.get("kind").and_then(Value::as_str).unwrap_or_default();
                Some((name.to_owned(), kind.to_owned()))
            })
            .collect())
    }

    /// Submit a module's slash command (`/name args`) and return what it
    /// answered. pi-daemon takes text that is not a command there as a prompt
    /// for the agent, so the caller first checks [`Chord::commands`]; a reply
    /// that is not a command's is an error saying it went as a message.
    pub async fn run_command(
        &mut self,
        session: &str,
        text: &str,
        request_id: &str,
    ) -> Result<Vec<String>> {
        let params = json!({ "sessionId": session, "requestId": request_id, "content": text });
        let result = self.call("conversation.submit", params).await?;
        if result.get("command").and_then(Value::as_str).is_none() {
            return Err(Error::Transport(format!(
                "{text} is not a command there: it was sent as a message"
            )));
        }
        Ok(result
            .get("notices")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|n| crate::terminal_text(n).chars().take(2000).collect())
            .collect())
    }

    pub async fn close(mut self) {
        let _ = self.socket.close(None).await;
    }
}
