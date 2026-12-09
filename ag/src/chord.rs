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
pub const MAX_BATCH: usize = 512;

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
            CONNECT_TIMEOUT,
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

    /// Send every request, then read their replies: one round trip for many
    /// reads. Each result is its own (a failed request does not fail the
    /// rest); a transport failure or the deadline fails the whole batch.
    pub async fn batch(&mut self, requests: Vec<(&str, Value)>) -> Result<Vec<Result<Value>>> {
        if requests.len() > MAX_BATCH {
            return Err(Error::Limit(format!(
                "a chord batch holds at most {MAX_BATCH} requests"
            )));
        }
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
