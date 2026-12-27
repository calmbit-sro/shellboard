//! Localhost endpoint that receives Claude Code / Codex hook events and forwards
//! them to the frontend as `agent://{ptyId}/state`.

use std::sync::OnceLock;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::pty::PtyManager;

// Hook payloads carry the tool input: a PermissionRequest for a large Write
// includes the whole file. 256 KB answered those with 413, so the "waiting"
// state never showed. Only a request with the right token gets its body read
// (see `read_request`), and at most MAX_CONNECTIONS are served at once.
const MAX_BODY: usize = 16 * 1024 * 1024;
const MAX_HEADERS: usize = 8 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(2);
// The hook sends its headers at once. Without this, idle connections could
// hold all MAX_CONNECTIONS slots for READ_TIMEOUT each and starve real hooks.
const HEADER_TIMEOUT: Duration = Duration::from_millis(300);
const MAX_CONNECTIONS: usize = 32;

pub struct AgentServerInfo {
    pub port: u16,
    pub token: String,
}

static SERVER: OnceLock<AgentServerInfo> = OnceLock::new();

/// Where hooks must send events; `None` when the listener couldn't be bound.
pub fn server_info() -> Option<&'static AgentServerInfo> {
    SERVER.get()
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentState {
    Working,
    Waiting,
    Done,
    Failed,
    #[serde(rename = "none")]
    Clear,
}

/// The state a hook event puts its terminal into; `None` for events to ignore.
pub fn map_event(agent: &str, payload: &serde_json::Value) -> Option<AgentState> {
    use AgentState::*;
    let event = payload["hook_event_name"].as_str()?;
    match (agent, event) {
        ("claude" | "codex", "UserPromptSubmit" | "PreToolUse" | "PostToolUse") => Some(Working),
        ("claude" | "codex", "PermissionRequest") => Some(Waiting),
        // The turn ended, but agents it started in the background still run.
        ("claude", "Stop") if has_background_agents(payload) => Some(Working),
        ("claude" | "codex", "Stop") => Some(Done),
        ("claude", "ElicitationResult") => Some(Working),
        ("claude", "Elicitation") => Some(Waiting),
        ("claude", "Notification") => match payload["notification_type"].as_str()? {
            "permission_prompt" | "elicitation_dialog" => Some(Waiting),
            _ => None,
        },
        ("claude", "StopFailure") => Some(Failed),
        ("claude", "SessionEnd") => Some(Clear),
        ("codex", "Interrupt" | "SessionStart") => Some(Clear),
        _ => None,
    }
}

/// Whether the main agent ended its turn but agents it started still run; it
/// resumes by itself (`UserPromptSubmit`) when they report back. `None` for an
/// event from inside a subagent, which doesn't tell if the main agent waits.
fn background(payload: &serde_json::Value) -> Option<bool> {
    if payload["agent_id"].is_string() {
        return None;
    }
    Some(payload["hook_event_name"] == "Stop" && has_background_agents(payload))
}

/// `background_tasks` lists only what is in flight. Shells and monitors don't
/// count: a dev server would keep the terminal "working" forever.
fn has_background_agents(payload: &serde_json::Value) -> bool {
    payload["background_tasks"].as_array().is_some_and(|tasks| {
        tasks
            .iter()
            .any(|task| matches!(task["type"].as_str(), Some("subagent" | "workflow")))
    })
}

#[derive(Debug)]
pub struct AgentRequest {
    pub pane: String,
    pub agent: String,
    pub body: Vec<u8>,
}

/// Request line and headers of a request whose header block is complete.
struct Head<'a> {
    method: &'a str,
    target: &'a str,
    token: &'a str,
    content_length: usize,
    expects_continue: bool,
    body_start: usize,
}

/// `None` until the blank line ending the headers has arrived.
fn parse_head(buf: &[u8]) -> Option<Result<Head<'_>, u16>> {
    let end = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
    let Ok(text) = std::str::from_utf8(&buf[..end]) else {
        return Some(Err(400));
    };
    let mut lines = text.split("\r\n");
    let mut request_line = lines.next().unwrap_or("").split(' ');
    let mut head = Head {
        method: request_line.next().unwrap_or(""),
        target: request_line.next().unwrap_or(""),
        token: "",
        content_length: 0,
        expects_continue: false,
        body_start: end + 4,
    };
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if name.eq_ignore_ascii_case("x-shellboard-token") {
            head.token = value;
        } else if name.eq_ignore_ascii_case("content-length") {
            match value.parse() {
                Ok(length) => head.content_length = length,
                Err(_) => return Some(Err(400)),
            }
        } else if name.eq_ignore_ascii_case("expect") {
            head.expects_continue = value.eq_ignore_ascii_case("100-continue");
        }
    }
    Some(Ok(head))
}

/// Parses a complete request. `Err` is the HTTP status to answer with.
pub fn parse_request(buf: &[u8]) -> Result<AgentRequest, u16> {
    let head = parse_head(buf).ok_or(400u16)??;
    if head.method != "POST" {
        return Err(405);
    }
    let (path, query) = head.target.split_once('?').unwrap_or((head.target, ""));
    if path != "/agent" {
        return Err(404);
    }
    if head.content_length > MAX_BODY {
        return Err(413);
    }
    let param = |key: &str| {
        query
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .find(|(k, _)| *k == key)
            .map(|(_, v)| v)
    };
    let pane = param("pane").filter(|p| !p.is_empty()).ok_or(400u16)?;
    let agent = param("agent")
        .filter(|a| matches!(*a, "claude" | "codex"))
        .ok_or(400u16)?;
    let body = buf[head.body_start..]
        .get(..head.content_length)
        .ok_or(400u16)?;
    Ok(AgentRequest {
        pane: pane.to_string(),
        agent: agent.to_string(),
        body: body.to_vec(),
    })
}

/// Compares tokens without stopping at the first differing byte.
fn token_matches(given: &str, expected: &str) -> bool {
    given.len() == expected.len()
        && given
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// Reads until the request is complete, over the size limits, or the peer stops
/// sending. A request without the right token stops at its headers, so nobody
/// without the token can make us buffer a body. Whatever is returned still has
/// to pass `dispatch`.
async fn read_request<S>(stream: &mut S, token: &str) -> std::io::Result<Vec<u8>>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let mut continued = false;
    let header_deadline = tokio::time::Instant::now() + HEADER_TIMEOUT;
    loop {
        match parse_head(&buf) {
            Some(Ok(head)) => {
                if !token_matches(head.token, token)
                    || head.content_length > MAX_BODY
                    || buf.len() >= head.body_start + head.content_length
                {
                    break;
                }
                if head.expects_continue && !continued {
                    continued = true;
                    stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
                }
            }
            Some(Err(_)) => break,
            None if buf.len() > MAX_HEADERS => break,
            None => {}
        }
        let n = if parse_head(&buf).is_none() {
            match tokio::time::timeout_at(header_deadline, stream.read(&mut chunk)).await {
                Ok(read) => read?,
                Err(_) => break, // headers too slow: answered 400
            }
        } else {
            stream.read(&mut chunk).await?
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Ok(buf)
}

fn status_line(status: u16) -> &'static str {
    match status {
        204 => "204 No Content",
        403 => "403 Forbidden",
        404 => "404 Not Found",
        405 => "405 Method Not Allowed",
        413 => "413 Content Too Large",
        _ => "400 Bad Request",
    }
}

/// Checks the request and forwards its event. Returns the status to answer with.
fn dispatch(app: &AppHandle, buf: &[u8], token: &str) -> u16 {
    // Checked first: `read_request` didn't read the body of such a request.
    if let Some(Ok(head)) = parse_head(buf)
        && !token_matches(head.token, token)
    {
        return 403;
    }
    let request = match parse_request(buf) {
        Ok(request) => request,
        Err(status) => return status,
    };
    if !app.state::<PtyManager>().has_session(&request.pane) {
        return 404;
    }
    // A payload we can't read is ignored like any other unknown event.
    let payload: serde_json::Value = serde_json::from_slice(&request.body).unwrap_or_default();
    if let Some(state) = map_event(&request.agent, &payload) {
        let _ = app.emit(
            &format!("agent://{}/state", request.pane),
            serde_json::json!({
                "agent": request.agent,
                "state": state,
                "event": payload["hook_event_name"],
                "background": background(&payload),
            }),
        );
    }
    204
}

async fn handle(app: AppHandle, mut stream: TcpStream, token: &str) {
    let Ok(Ok(buf)) = tokio::time::timeout(READ_TIMEOUT, read_request(&mut stream, token)).await else {
        return;
    };
    let status = dispatch(&app, &buf, token);
    let response = format!(
        "HTTP/1.1 {}\r\nConnection: close\r\n\r\n",
        status_line(status)
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

fn bind() -> std::io::Result<(std::net::TcpListener, u16)> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    Ok((listener, port))
}

/// Starts the endpoint. Binding happens here (it doesn't block), so
/// `server_info` is already set for the first PTY; serving runs on tokio.
pub fn start(app: AppHandle) {
    let (listener, port) = match bind() {
        Ok(bound) => bound,
        Err(e) => {
            eprintln!("shellboard: agent status endpoint unavailable: {e}");
            return;
        }
    };
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let info = SERVER.get_or_init(|| AgentServerInfo { port, token });
    let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    tauri::async_runtime::spawn(async move {
        // Needs the runtime context, hence in here.
        let listener = match TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(e) => {
                eprintln!("shellboard: agent status endpoint unavailable: {e}");
                return;
            }
        };
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    // Over the limit: close at once rather than queue.
                    let Ok(slot) = slots.clone().try_acquire_owned() else {
                        drop(stream);
                        continue;
                    };
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        handle(app, stream, &info.token).await;
                        drop(slot);
                    });
                }
                // e.g. out of file descriptors: back off instead of spinning.
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn event(agent: &str, name: &str) -> Option<AgentState> {
        map_event(agent, &json!({ "hook_event_name": name }))
    }

    fn notification(kind: &str) -> Option<AgentState> {
        map_event(
            "claude",
            &json!({ "hook_event_name": "Notification", "notification_type": kind }),
        )
    }

    #[test]
    fn map_claude_events() {
        for name in [
            "UserPromptSubmit",
            "PreToolUse",
            "PostToolUse",
            "ElicitationResult",
        ] {
            assert_eq!(event("claude", name), Some(AgentState::Working), "{name}");
        }
        for name in ["PermissionRequest", "Elicitation"] {
            assert_eq!(event("claude", name), Some(AgentState::Waiting), "{name}");
        }
        assert_eq!(notification("permission_prompt"), Some(AgentState::Waiting));
        assert_eq!(
            notification("elicitation_dialog"),
            Some(AgentState::Waiting)
        );
        assert_eq!(notification("idle_prompt"), None);
        assert_eq!(notification("auth_success"), None);
        assert_eq!(event("claude", "Stop"), Some(AgentState::Done));
        assert_eq!(event("claude", "StopFailure"), Some(AgentState::Failed));
        assert_eq!(event("claude", "SessionEnd"), Some(AgentState::Clear));
        assert_eq!(event("claude", "SomethingElse"), None);
        assert_eq!(map_event("claude", &json!({})), None);
    }

    // Payload shapes as sent by Claude Code 2.1.358.
    #[test]
    fn stop_with_agents_in_background_is_working() {
        let stop = |tasks: serde_json::Value| {
            json!({ "hook_event_name": "Stop", "background_tasks": tasks })
        };
        for kind in ["subagent", "workflow"] {
            let payload = stop(json!([{ "id": "a", "type": kind, "status": "running" }]));
            assert_eq!(map_event("claude", &payload), Some(AgentState::Working), "{kind}");
            assert_eq!(background(&payload), Some(true), "{kind}");
        }
        // A dev server or a monitor may run forever: the turn is done.
        for kind in ["shell", "monitor", "teammate"] {
            let payload = stop(json!([{ "id": "a", "type": kind, "status": "running" }]));
            assert_eq!(map_event("claude", &payload), Some(AgentState::Done), "{kind}");
            assert_eq!(background(&payload), Some(false), "{kind}");
        }
        assert_eq!(map_event("claude", &stop(json!([]))), Some(AgentState::Done));
    }

    #[test]
    fn subagent_events_say_nothing_about_background() {
        let main = json!({ "hook_event_name": "PreToolUse" });
        let sub = json!({ "hook_event_name": "PreToolUse", "agent_id": "a" });
        assert_eq!(background(&main), Some(false));
        assert_eq!(background(&sub), None);
    }

    #[test]
    fn map_codex_events() {
        for name in ["UserPromptSubmit", "PreToolUse", "PostToolUse"] {
            assert_eq!(event("codex", name), Some(AgentState::Working), "{name}");
        }
        assert_eq!(
            event("codex", "PermissionRequest"),
            Some(AgentState::Waiting)
        );
        assert_eq!(event("codex", "Stop"), Some(AgentState::Done));
        assert_eq!(event("codex", "Interrupt"), Some(AgentState::Clear));
        assert_eq!(event("codex", "SessionStart"), Some(AgentState::Clear));
        assert_eq!(event("codex", "SomethingElse"), None);
        assert_eq!(event("other", "Stop"), None);
    }

    #[test]
    fn states_serialize_lowercase() {
        assert_eq!(json!(AgentState::Working), json!("working"));
        assert_eq!(json!(AgentState::Clear), json!("none"));
    }

    #[test]
    fn parse_ok() {
        let buf: &[u8] = b"POST /agent?pane=abc&agent=claude HTTP/1.1\r\nHost: x\r\nx-shellboard-token: T\r\nContent-Length: 2\r\n\r\n{}";
        let req = parse_request(buf).unwrap();
        assert_eq!(req.pane, "abc");
        assert_eq!(req.agent, "claude");
        assert!(matches!(parse_head(buf), Some(Ok(h)) if h.token == "T"));
        assert_eq!(req.body, b"{}");
    }

    fn status(request: &str) -> u16 {
        parse_request(request.as_bytes()).unwrap_err()
    }

    #[test]
    fn parse_rejects() {
        assert_eq!(
            status("GET /agent?pane=a&agent=claude HTTP/1.1\r\n\r\n"),
            405
        );
        assert_eq!(
            status("POST /other?pane=a&agent=claude HTTP/1.1\r\n\r\n"),
            404
        );
        assert_eq!(status("POST /agent?agent=claude HTTP/1.1\r\n\r\n"), 400);
        assert_eq!(status("POST /agent?pane=a&agent=vim HTTP/1.1\r\n\r\n"), 400);
        assert_eq!(status("POST /agent?pane=a HTTP/1.1\r\n\r\n"), 400);
        assert_eq!(
            status("POST /agent?pane=a&agent=codex HTTP/1.1\r\nContent-Length: 20000000\r\n\r\n"),
            413
        );
        assert_eq!(
            status("POST /agent?pane=a&agent=codex HTTP/1.1\r\nContent-Length: 5\r\n\r\n{}"),
            400
        );
        assert_eq!(status("POST /agent?pane=a&agent=codex HTTP/1.1\r\n"), 400);
    }

    // curl holds back a larger body until it sees `100 Continue` (or for 1 s),
    // which would stall the agent on every such hook.
    #[tokio::test]
    async fn read_request_answers_expect_continue() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        let reader = tokio::spawn(async move { read_request(&mut server, "T").await });
        client
            .write_all(
                b"POST /agent?pane=a&agent=claude HTTP/1.1\r\nx-shellboard-token: T\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\n",
            )
            .await
            .unwrap();
        let mut interim = [0u8; 25];
        client.read_exact(&mut interim).await.unwrap();
        assert_eq!(&interim, b"HTTP/1.1 100 Continue\r\n\r\n");
        client.write_all(b"{}").await.unwrap();
        let buf = reader.await.unwrap().unwrap();
        assert_eq!(parse_request(&buf).unwrap().body, b"{}");
    }

    // Without the token the body is never read: the reader returns at the
    // headers although the client announced (and never sends) 10 MB.
    #[tokio::test]
    async fn read_request_stops_at_headers_without_token() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client
            .write_all(
                b"POST /agent?pane=a&agent=claude HTTP/1.1\r\nx-shellboard-token: nope\r\nExpect: 100-continue\r\nContent-Length: 10000000\r\n\r\n",
            )
            .await
            .unwrap();
        let buf = tokio::time::timeout(Duration::from_secs(1), read_request(&mut server, "T"))
            .await
            .expect("must not wait for the body")
            .unwrap();
        assert!(matches!(parse_head(&buf), Some(Ok(h)) if !token_matches(h.token, "T")));
    }

    // A connection that never finishes its headers gives up its slot fast.
    #[tokio::test]
    async fn read_request_gives_up_on_slow_headers() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client.write_all(b"POST /agent HTTP/1.1\r\n").await.unwrap();
        let started = std::time::Instant::now();
        let buf = read_request(&mut server, "T").await.unwrap();
        assert!(started.elapsed() < READ_TIMEOUT);
        assert!(parse_head(&buf).is_none());
        drop(client);
    }

    #[test]
    fn token_comparison() {
        assert!(token_matches("abc", "abc"));
        assert!(!token_matches("abd", "abc"));
        assert!(!token_matches("ab", "abc"));
        assert!(!token_matches("", "abc"));
    }
}
