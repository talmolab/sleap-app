//! `sleap-mcp`: the stdio helper every AI app launches to reach SLEAP.
//!
//! AI apps (Claude Desktop, Cursor, VS Code, Codex, Claude Code, …) start this
//! as a local command and talk MCP over stdin/stdout, one JSON-RPC message per
//! line. For each message the helper reads SLEAP's port and this launch's
//! token from `~/.sleap/app/` (written by mcp_bridge.rs while "Allow AI apps to
//! control SLEAP" is on) and POSTs it to the loopback endpoint. So no token is
//! ever written into an AI app's config, and a SLEAP restart (new token) is
//! picked up on the next message.
//!
//! While SLEAP is closed, any program on this computer can listen on its port.
//! So on every connection the helper first makes the other end prove it knows
//! the token, without sending it: the helper sends a random nonce and expects
//! back an HMAC of it keyed with the token ([`server_proof`]). Only then do
//! the token and the message go out, on that same connection.
//!
//! It is the SLEAP app binary itself, run as `sleap-app --mcp-stdio` (or under
//! the name `sleap-mcp`): see `is_shim_invocation`. `install_launcher` puts a
//! stable `~/.sleap/app/bin/sleap-mcp` next to the user's other files so AI
//! app configs survive app updates, moves and AppImage remounts.
//!
//! When SLEAP is closed or the switch is off, the helper still answers
//! `initialize` and `tools/list` (from `mcp-tools.json`, which the app writes),
//! so the AI app shows SLEAP's tools instead of "failed to start"; every tool
//! call then returns [`CLOSED_MESSAGE`]. It never opens SLEAP itself.

use std::io::{BufRead, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use ring::hmac;
use serde_json::{json, Value};

/// What every tool call says while SLEAP can't be reached.
pub const CLOSED_MESSAGE: &str = "SLEAP isn't open, or \"Allow AI apps to control SLEAP\" is off. Ask the user to open SLEAP and turn on \"Allow AI apps to control SLEAP\" (Preferences ▸ Privacy & integrations, or the Environment panel ▸ AI apps), then try again.";
/// What every tool call says when something on SLEAP's port answers but isn't the SLEAP this helper expects.
pub const MISMATCH_MESSAGE: &str = "A different version of SLEAP, or another program, is answering where SLEAP should be, so nothing was sent to it. Ask the user to quit every open SLEAP, open SLEAP again, and turn \"Allow AI apps to control SLEAP\" off and on (Preferences ▸ Privacy & integrations, or the Environment panel ▸ AI apps), then try again.";
/// The flag that runs the app binary as the helper.
pub const SHIM_FLAG: &str = "--mcp-stdio";
/// The helper's name (the stable launcher, and the binary name that selects shim mode).
pub const SHIM_NAME: &str = "sleap-mcp";
/// The protocol version we answer with when SLEAP is closed and the client sent none.
const FALLBACK_PROTOCOL: &str = "2025-06-18";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
/// A little over the bridge's 60 s, so the bridge's own timeout message wins.
const READ_TIMEOUT: Duration = Duration::from_secs(75);
/// Where the endpoint proves it is SLEAP (GET, with a [`NONCE_HEADER`]).
pub const PROOF_PATH: &str = "/mcp/proof";
/// The helper's random challenge: 64 hex digits.
pub const NONCE_HEADER: &str = "Sleap-Mcp-Nonce";
/// How long the other end has to prove it's SLEAP (it doesn't ask the window).
const PROOF_TIMEOUT: Duration = Duration::from_secs(5);
/// Most bytes read before the other end has proved it's SLEAP.
const MAX_PROOF_REPLY: usize = 4096;

/// True when this process should run as the helper instead of the app:
/// `--mcp-stdio` as the first argument, or the binary is named `sleap-mcp`.
pub fn is_shim_invocation(args: &[String]) -> bool {
    if args.get(1).map(String::as_str) == Some(SHIM_FLAG) {
        return true;
    }
    // Split on both separators: a Windows path must be recognized wherever this is compiled.
    args.first()
        .and_then(|a0| a0.rsplit(['/', '\\']).next())
        .map(|file| file.strip_suffix(".exe").unwrap_or(file))
        .is_some_and(|stem| stem == SHIM_NAME)
}

/// One HTTP answer from the endpoint.
#[derive(Debug)]
pub struct HttpReply {
    pub status: u16,
    pub session: Option<String>,
    pub body: String,
}

/// Why a message didn't reach SLEAP.
#[derive(Debug, PartialEq)]
pub enum PostError {
    /// Nothing (usable) answers.
    Unreachable(String),
    /// Something answers, but couldn't prove it is the SLEAP that wrote the token file.
    NotSleap,
}

impl From<String> for PostError {
    fn from(e: String) -> Self {
        Self::Unreachable(e)
    }
}

impl From<&str> for PostError {
    fn from(e: &str) -> Self {
        Self::Unreachable(e.into())
    }
}

/// Where SLEAP is, as its files say right now.
#[derive(Debug, Clone, PartialEq)]
pub struct Endpoint {
    pub port: u16,
    pub auth: String,
}

/// Read the port (mcp.json) and the Authorization header (mcp-headers.json).
pub fn read_endpoint(dir: &Path) -> Option<Endpoint> {
    let cfg: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("mcp.json")).ok()?).ok()?;
    let port = u16::try_from(cfg.get("port")?.as_u64()?).ok()?;
    let headers: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("mcp-headers.json")).ok()?).ok()?;
    let auth = headers.get("Authorization")?.as_str()?.to_string();
    Some(Endpoint { port, auth })
}

/// 32 random bytes as hex.
pub fn random_hex() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf).map_err(|e| e.to_string())?;
    Ok(hex(&buf))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.is_ascii() || s.len() % 2 != 0 {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

/// Whether `s` is a nonce the helper could have sent.
pub fn is_nonce(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// What is signed. The port is in it so that a program on another port can't
/// pass SLEAP's answer on as its own.
fn proof_message(port: u16, nonce: &str) -> String {
    format!("sleap-mcp server proof v1\n{port}\n{nonce}")
}

/// SLEAP's answer to a helper's nonce: proof that it holds this launch's token.
pub fn server_proof(token: &str, port: u16, nonce: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, token.as_bytes());
    hex(hmac::sign(&key, proof_message(port, nonce).as_bytes()).as_ref())
}

fn proof_ok(token: &str, port: u16, nonce: &str, proof: &str) -> bool {
    let key = hmac::Key::new(hmac::HMAC_SHA256, token.as_bytes());
    unhex(proof).is_some_and(|p| hmac::verify(&key, proof_message(port, nonce).as_bytes(), &p).is_ok())
}

/// Make the program at the other end of `s` prove it is the SLEAP that wrote
/// the token file. Sends nothing secret. An older SLEAP, which has no
/// [`PROOF_PATH`], is refused like any other program.
fn require_sleap(s: &mut TcpStream, ep: &Endpoint) -> Result<(), PostError> {
    let token = ep.auth.strip_prefix("Bearer ").map(str::trim).filter(|t| !t.is_empty()).ok_or("No token")?;
    let nonce = random_hex()?;
    let req = format!("GET {PROOF_PATH} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n{NONCE_HEADER}: {nonce}\r\n\r\n", ep.port);
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + PROOF_TIMEOUT;
    let mut raw = Vec::new();
    let mut buf = [0u8; 1024];
    let reply = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || raw.len() > MAX_PROOF_REPLY {
            return Err("no proof".into());
        }
        s.set_read_timeout(Some(left)).map_err(|e| e.to_string())?;
        match s.read(&mut buf) {
            Ok(0) => return Err("no proof".into()),
            Ok(n) => raw.extend_from_slice(&buf[..n]),
            Err(e) => return Err(e.to_string().into()),
        }
        if let Ok(r) = parse_http(&raw) {
            break r;
        }
    };
    let proof = serde_json::from_str::<Value>(&reply.body).ok();
    let proof = proof.as_ref().and_then(|v| v.get("proof")).and_then(Value::as_str).unwrap_or("");
    if reply.status == 200 && proof_ok(token, ep.port, &nonce, proof) {
        Ok(())
    } else {
        Err(PostError::NotSleap)
    }
}

/// POST one JSON-RPC message to `127.0.0.1:port/mcp`, once the program there
/// has proved it is SLEAP.
pub fn post(ep: &Endpoint, session: Option<&str>, body: &str) -> Result<HttpReply, PostError> {
    let addr = SocketAddr::from(([127, 0, 0, 1], ep.port));
    let mut s = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT).map_err(|e| e.to_string())?;
    require_sleap(&mut s, ep).map_err(|e| {
        // AI apps keep the helper's stderr in their logs.
        eprintln!("sleap-mcp: the program on port {} didn't prove it is SLEAP ({e:?}); sent it nothing.", ep.port);
        e
    })?;
    s.set_read_timeout(Some(READ_TIMEOUT)).ok();
    let session = session.map(|v| format!("Mcp-Session-Id: {v}\r\n")).unwrap_or_default();
    let req = format!(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n{session}Content-Length: {len}\r\nConnection: close\r\n\r\n",
        port = ep.port,
        auth = ep.auth,
        len = body.len()
    );
    s.write_all(req.as_bytes()).and_then(|_| s.write_all(body.as_bytes())).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    Ok(parse_http(&raw)?)
}

/// Parse a whole HTTP/1.1 response (Content-Length, chunked, or to-EOF body).
pub fn parse_http(raw: &[u8]) -> Result<HttpReply, String> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("Incomplete HTTP response")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut rest = &raw[split + 4..];
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .ok_or("Bad HTTP status line")?;
    let (mut session, mut chunked, mut length) = (None, false, None);
    for line in lines {
        let Some((k, v)) = line.split_once(':') else { continue };
        let (k, v) = (k.trim().to_ascii_lowercase(), v.trim());
        match k.as_str() {
            "mcp-session-id" => session = Some(v.to_string()),
            "transfer-encoding" => chunked = v.eq_ignore_ascii_case("chunked"),
            "content-length" => length = v.parse::<usize>().ok(),
            _ => {}
        }
    }
    let body = if chunked {
        let mut out = Vec::new();
        loop {
            let eol = rest.windows(2).position(|w| w == b"\r\n").ok_or("Bad chunk")?;
            let size_text = String::from_utf8_lossy(&rest[..eol]);
            let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16)
                .map_err(|_| "Bad chunk size")?;
            rest = &rest[eol + 2..];
            if size == 0 {
                break;
            }
            if rest.len() < size {
                return Err("Truncated chunk".into());
            }
            out.extend_from_slice(&rest[..size]);
            rest = rest.get(size + 2..).unwrap_or(&[]);
        }
        out
    } else if let Some(n) = length {
        rest.get(..n).ok_or("Truncated body")?.to_vec()
    } else {
        rest.to_vec()
    };
    Ok(HttpReply { status, session, body: String::from_utf8_lossy(&body).into_owned() })
}

/// Transport seam (tests swap in a fake SLEAP).
pub trait Link {
    fn endpoint(&self) -> Option<Endpoint>;
    fn post(&self, ep: &Endpoint, session: Option<&str>, body: &str) -> Result<HttpReply, PostError>;
    /// The cached server description (mcp-tools.json), if SLEAP ever wrote one.
    fn cache(&self) -> Option<Value>;
}

/// The real link: files under `dir`, HTTP to loopback.
pub struct FileLink {
    pub dir: PathBuf,
}

impl Link for FileLink {
    fn endpoint(&self) -> Option<Endpoint> {
        read_endpoint(&self.dir)
    }
    fn post(&self, ep: &Endpoint, session: Option<&str>, body: &str) -> Result<HttpReply, PostError> {
        post(ep, session, body)
    }
    fn cache(&self) -> Option<Value> {
        serde_json::from_str(&std::fs::read_to_string(self.dir.join("mcp-tools.json")).ok()?).ok()
    }
}

/// The helper's state across messages from one AI app.
pub struct Shim<L: Link> {
    link: L,
    /// The client's own `initialize` params, replayed when SLEAP (re)appears.
    init_params: Option<Value>,
    /// Our session with SLEAP, and the token it was made with.
    session: Option<(String, String)>,
}

fn rpc_result(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// The tool list we show when SLEAP never wrote a cache: one tool, so the AI
/// app has something to call that explains how to connect.
fn fallback_tools() -> Value {
    json!([{
        "name": "get_session",
        "title": "What's open in SLEAP",
        "description": "What SLEAP has open. If SLEAP isn't running or AI access is off, this says how to turn it on.",
        "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
        "annotations": { "readOnlyHint": true }
    }])
}

enum Outcome {
    /// SLEAP answered (body may be empty: a notification).
    Answered(HttpReply),
    /// SLEAP can't be reached (closed, switch off, stale token, window closed, not SLEAP): what to tell the AI app.
    Offline(&'static str),
    /// SLEAP is there but failed this request (timeout, …): pass the message on.
    Failed(String),
}

impl<L: Link> Shim<L> {
    pub fn new(link: L) -> Self {
        Self { link, init_params: None, session: None }
    }

    fn classify(reply: Result<HttpReply, PostError>) -> Outcome {
        match reply {
            Err(PostError::NotSleap) => Outcome::Offline(MISMATCH_MESSAGE),
            Err(PostError::Unreachable(_)) => Outcome::Offline(CLOSED_MESSAGE),
            Ok(r) if matches!(r.status, 200 | 202 | 404) => Outcome::Answered(r),
            // 401: the token file is from another launch; 503: the window closed or the switch went off.
            Ok(r) if matches!(r.status, 401 | 403 | 503) => Outcome::Offline(CLOSED_MESSAGE),
            Ok(r) => {
                let msg = serde_json::from_str::<Value>(&r.body)
                    .ok()
                    .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_else(|| format!("SLEAP answered HTTP {}", r.status));
                Outcome::Failed(msg)
            }
        }
    }

    /// Make sure we hold a session with the SLEAP that's running now.
    fn ensure_session(&mut self, ep: &Endpoint) -> Result<String, Outcome> {
        if let Some((s, auth)) = &self.session {
            if auth == &ep.auth {
                return Ok(s.clone());
            }
        }
        self.session = None;
        let params = self.init_params.clone().unwrap_or_else(|| {
            json!({ "protocolVersion": FALLBACK_PROTOCOL, "capabilities": {}, "clientInfo": { "name": "unknown", "version": "0" } })
        });
        let init = json!({ "jsonrpc": "2.0", "id": "sleap-mcp-init", "method": "initialize", "params": params });
        match Self::classify(self.link.post(ep, None, &init.to_string())) {
            Outcome::Answered(r) if r.status == 200 => {
                let Some(s) = r.session else { return Err(Outcome::Failed("SLEAP gave no session".into())) };
                let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
                let _ = self.link.post(ep, Some(&s), &note.to_string());
                self.session = Some((s.clone(), ep.auth.clone()));
                Ok(s)
            }
            Outcome::Answered(_) => Err(Outcome::Offline(CLOSED_MESSAGE)),
            other => Err(other),
        }
    }

    /// Forward one message (not `initialize`) to SLEAP, re-initializing once if
    /// SLEAP no longer knows our session.
    fn forward(&mut self, body: &str) -> Outcome {
        for _ in 0..2 {
            let Some(ep) = self.link.endpoint() else { return Outcome::Offline(CLOSED_MESSAGE) };
            let session = match self.ensure_session(&ep) {
                Ok(s) => s,
                Err(o) => return o,
            };
            match Self::classify(self.link.post(&ep, Some(&session), body)) {
                Outcome::Answered(r) if r.status == 404 => {
                    self.session = None; // SLEAP restarted its server: start a new session
                }
                other => return other,
            }
        }
        Outcome::Offline(CLOSED_MESSAGE)
    }

    /// The answer to `initialize` when SLEAP can't be reached (`why`): what the cache says.
    fn offline_initialize(&self, id: &Value, params: &Value, why: &str) -> Value {
        let cache = self.link.cache();
        let protocol = params.get("protocolVersion").and_then(Value::as_str).unwrap_or(FALLBACK_PROTOCOL);
        let server_info = cache
            .as_ref()
            .and_then(|c| c.get("serverInfo").cloned())
            .unwrap_or_else(|| json!({ "name": "sleap", "title": "SLEAP", "version": env!("CARGO_PKG_VERSION") }));
        let mut capabilities = json!({ "tools": {} });
        if cache.as_ref().and_then(|c| c.get("prompts")).is_some() {
            capabilities["prompts"] = json!({});
        }
        let instructions = cache
            .as_ref()
            .and_then(|c| c.get("instructions").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_default();
        let instructions = format!("{instructions}\n\nRight now SLEAP can't be reached: {why}").trim().to_string();
        rpc_result(
            id,
            json!({ "protocolVersion": protocol, "capabilities": capabilities, "serverInfo": server_info, "instructions": instructions }),
        )
    }

    /// The answer to a request while SLEAP can't be reached (`why`).
    fn offline_answer(&self, id: &Value, method: &str, why: &str) -> Value {
        let cache = self.link.cache();
        match method {
            "ping" => rpc_result(id, json!({})),
            "tools/list" => {
                let tools = cache.as_ref().and_then(|c| c.get("tools").cloned()).unwrap_or_else(fallback_tools);
                rpc_result(id, json!({ "tools": tools }))
            }
            "prompts/list" => {
                let prompts = cache.as_ref().and_then(|c| c.get("prompts").cloned()).unwrap_or_else(|| json!([]));
                rpc_result(id, json!({ "prompts": prompts }))
            }
            "resources/list" => rpc_result(id, json!({ "resources": [] })),
            "resources/templates/list" => rpc_result(id, json!({ "resourceTemplates": [] })),
            "tools/call" => rpc_result(id, json!({ "content": [{ "type": "text", "text": why }], "isError": true })),
            _ => rpc_error(id, -32000, why),
        }
    }

    /// Handle one line from the AI app; returns the line to write back, if any.
    pub fn handle_line(&mut self, line: &str) -> Option<String> {
        let line = line.trim();
        if line.is_empty() {
            return None;
        }
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return Some(rpc_error(&Value::Null, -32700, "Parse error").to_string()),
        };
        let method = msg.get("method").and_then(Value::as_str).map(str::to_string);
        let id = msg.get("id").cloned();
        let Some(method) = method else {
            return None; // a response from the client: we never ask it anything
        };
        let Some(id) = id.filter(|v| !v.is_null()) else {
            // A notification: pass it on if SLEAP is there; nothing to answer.
            if method != "notifications/initialized" || self.session.is_some() {
                let _ = self.forward(line);
            }
            return None;
        };

        if method == "initialize" {
            let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
            self.init_params = Some(params.clone());
            self.session = None;
            let mut why = CLOSED_MESSAGE;
            if let Some(ep) = self.link.endpoint() {
                match Self::classify(self.link.post(&ep, None, line)) {
                    Outcome::Answered(r) if r.status == 200 && !r.body.is_empty() => {
                        if let Some(s) = r.session {
                            self.session = Some((s, ep.auth.clone()));
                        }
                        return Some(r.body);
                    }
                    Outcome::Offline(message) => why = message,
                    _ => {}
                }
            }
            return Some(self.offline_initialize(&id, &params, why).to_string());
        }

        match self.forward(line) {
            Outcome::Answered(r) if !r.body.is_empty() => Some(r.body),
            Outcome::Answered(_) => Some(rpc_error(&id, -32603, "SLEAP sent no answer").to_string()),
            Outcome::Offline(why) => Some(self.offline_answer(&id, &method, why).to_string()),
            Outcome::Failed(msg) if method == "tools/call" => Some(
                rpc_result(&id, json!({ "content": [{ "type": "text", "text": msg }], "isError": true })).to_string(),
            ),
            Outcome::Failed(msg) => Some(rpc_error(&id, -32000, &msg).to_string()),
        }
    }
}

/// `~/.sleap/app` (see `sleap_home.rs`), where SLEAP writes the port, token and
/// tool cache. The helper doesn't import an old `~/.sleap-app` itself (the app
/// does, at launch); until then this resolves to the old folder.
pub fn sleap_dir() -> Option<PathBuf> {
    crate::sleap_home::app_dir()
}

/// Run as the helper: stdin → SLEAP → stdout until stdin closes.
pub fn run_stdio() {
    let Some(dir) = sleap_dir() else {
        eprintln!("sleap-mcp: couldn't find the home folder");
        std::process::exit(1);
    };
    let mut shim = Shim::new(FileLink { dir });
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if let Some(reply) = shim.handle_line(&line) {
            // MCP stdio framing: one message per line, no embedded newlines.
            let reply = reply.replace('\n', " ");
            if writeln!(out, "{reply}").and_then(|_| out.flush()).is_err() {
                break;
            }
        }
    }
}

// ---- the stable launcher at ~/.sleap/app/bin/sleap-mcp ----

/// The path AI app configs use. Never changes between launches or versions,
/// except once: it moved from `~/.sleap-app/bin` with the shared `~/.sleap`
/// layout, and `~/.sleap-app` is left as a link to `~/.sleap/app` so configs
/// written before keep working (see `sleap_home.rs`).
pub fn launcher_path(dir: &Path) -> PathBuf {
    let name = if cfg!(windows) { format!("{SHIM_NAME}.exe") } else { SHIM_NAME.to_string() };
    dir.join("bin").join(name)
}

/// The program the launcher should run: the AppImage file (not its temporary
/// mount) on Linux AppImages, else this executable.
pub fn app_program(appimage: Option<&str>, exe: &Path) -> PathBuf {
    match appimage {
        Some(a) if !a.is_empty() => PathBuf::from(a),
        _ => exe.to_path_buf(),
    }
}

/// The Unix launcher script: run SLEAP's binary as the helper.
pub fn launcher_script(program: &Path) -> String {
    let quoted = program.to_string_lossy().replace('\'', r"'\''");
    format!(
        "#!/bin/sh\n# sleap-mcp: lets AI apps reach SLEAP. Rewritten by SLEAP; do not edit.\nexec '{quoted}' {SHIM_FLAG} \"$@\"\n"
    )
}

/// The program an existing Unix launcher script runs, if it's one of ours.
pub fn launcher_target(script: &str) -> Option<PathBuf> {
    let line = script.lines().find(|l| l.starts_with("exec '"))?;
    let rest = &line["exec '".len()..];
    let end = rest.find(&format!("' {SHIM_FLAG}"))?;
    Some(PathBuf::from(rest[..end].replace(r"'\''", "'")))
}

/// Whether a development build (`tauri dev`, a `target/debug` binary) should
/// leave the launcher alone: it already runs an installed SLEAP that still
/// exists. Otherwise every dev or worktree run would repoint AI apps at a
/// binary that goes away with the worktree.
pub fn dev_build_keeps_launcher(existing_target: Option<&Path>, target_exists: bool) -> bool {
    match existing_target {
        Some(t) => target_exists && !is_dev_binary(t),
        None => false,
    }
}

fn is_dev_binary(p: &Path) -> bool {
    let s = p.to_string_lossy().replace('\\', "/");
    s.contains("/target/debug/") || s.contains("/target/release/")
}

/// Put (or refresh) the launcher. Unix: a small script that runs this binary
/// with `--mcp-stdio`. Windows: a copy of this binary named `sleap-mcp.exe`
/// (selects shim mode by name), refreshed when the size differs; if an AI app
/// is running the old copy, it is left as is.
pub fn install_launcher(dir: &Path, program: &Path) -> Result<PathBuf, String> {
    // The startup refresh and turning AI access on can both run at launch;
    // they share one temp file, so one at a time.
    static INSTALL: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one_at_a_time = INSTALL.lock().unwrap_or_else(|e| e.into_inner());
    let path = launcher_path(dir);
    let parent = path.parent().ok_or("bad launcher path")?;
    std::fs::create_dir_all(parent).map_err(|e| format!("Couldn't create {}: {e}", parent.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if cfg!(debug_assertions) {
            let target = std::fs::read_to_string(&path).ok().as_deref().and_then(launcher_target);
            let exists = target.as_deref().is_some_and(Path::exists);
            if dev_build_keeps_launcher(target.as_deref(), exists) {
                return Ok(path);
            }
        }
        let script = launcher_script(program);
        if std::fs::read_to_string(&path).ok().as_deref() != Some(script.as_str()) {
            let tmp = path.with_extension("tmp");
            std::fs::write(&tmp, &script).map_err(|e| format!("Couldn't write {}: {e}", tmp.display()))?;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
            std::fs::rename(&tmp, &path).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
        }
    }
    #[cfg(windows)]
    {
        // A dev build never replaces an existing copy (it can't tell whose it is).
        if cfg!(debug_assertions) && path.exists() {
            return Ok(path);
        }
        let want = std::fs::metadata(program).map(|m| m.len()).ok();
        let have = std::fs::metadata(&path).map(|m| m.len()).ok();
        if want != have {
            let tmp = path.with_extension("tmp");
            if std::fs::copy(program, &tmp).is_ok() && std::fs::rename(&tmp, &path).is_err() {
                let _ = std::fs::remove_file(&tmp);
                if have.is_none() {
                    return Err(format!("Couldn't write {}", path.display()));
                }
            }
        }
    }
    Ok(path)
}

/// Install the launcher for this running app (used by mcp_start and at startup).
pub fn install_for_this_app(dir: &Path) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let appimage = std::env::var("APPIMAGE").ok();
    install_launcher(dir, &app_program(appimage.as_deref(), &exe))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    // Why: the app binary must only become the helper when asked to.
    #[test]
    fn shim_mode_is_selected_by_flag_or_name() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert!(is_shim_invocation(&s(&["/Applications/SLEAP.app/Contents/MacOS/sleap-app", "--mcp-stdio"])));
        assert!(is_shim_invocation(&s(&["C:\\Users\\a\\.sleap-app\\bin\\sleap-mcp.exe"])));
        assert!(is_shim_invocation(&s(&["/home/a/.sleap-app/bin/sleap-mcp"])));
        assert!(!is_shim_invocation(&s(&["/usr/bin/sleap-app"])));
        assert!(!is_shim_invocation(&s(&["/usr/bin/sleap-app", "project.slp"])));
        assert!(!is_shim_invocation(&s(&[])));
    }

    // Why: hand-test/overnight review: every `tauri dev` run repointed AI apps at a worktree binary
    // that later disappeared. A dev build must keep a launcher that runs an installed SLEAP.
    #[test]
    fn dev_builds_keep_an_installed_apps_launcher() {
        let installed = launcher_script(Path::new("/Applications/SLEAP.app/Contents/MacOS/sleap-app"));
        let t = launcher_target(&installed).unwrap();
        assert_eq!(t, Path::new("/Applications/SLEAP.app/Contents/MacOS/sleap-app"));
        assert!(dev_build_keeps_launcher(Some(&t), true));
        assert!(!dev_build_keeps_launcher(Some(&t), false), "installed app gone: repoint");
        let dev = launcher_target(&launcher_script(Path::new("/w/tree/src-tauri/target/debug/sleap-app"))).unwrap();
        assert!(!dev_build_keeps_launcher(Some(&dev), true), "another dev build's launcher: repoint");
        assert!(!dev_build_keeps_launcher(None, false), "no launcher yet: write it");
        let quoted = launcher_target(&launcher_script(Path::new("/A/it's/sleap-app"))).unwrap();
        assert_eq!(quoted, Path::new("/A/it's/sleap-app"));
    }

    // Why: the endpoint's replies must be read whatever framing tiny_http uses.
    #[test]
    fn parses_http_replies() {
        let r = parse_http(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nMcp-Session-Id: abc\r\n\r\n{}xx").unwrap();
        assert_eq!((r.status, r.session.as_deref(), r.body.as_str()), (200, Some("abc"), "{}"));
        let r = parse_http(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n{\"a\r\n4\r\n\":1}\r\n0\r\n\r\n").unwrap();
        assert_eq!(r.body, "{\"a\":1}");
        let r = parse_http(b"HTTP/1.1 202 Accepted\r\n\r\n").unwrap();
        assert_eq!((r.status, r.body.as_str()), (202, ""));
        assert!(parse_http(b"garbage").is_err());
    }

    /// A program squatting on SLEAP's port: answers everything with `reply`, and
    /// returns all it was sent.
    fn squatter(reply: impl Fn(u16, &str) -> String + Send + 'static) -> (u16, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            s.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
            let (mut got, mut buf) = (String::new(), [0u8; 4096]);
            while let Ok(n) = s.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                got.push_str(&text);
                let body = reply(port, &text);
                let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len());
            }
            got
        });
        (port, h)
    }

    fn sent_nonce(req: &str) -> String {
        req.lines().find_map(|l| l.strip_prefix(&format!("{NONCE_HEADER}: "))).unwrap_or("").trim().to_string()
    }

    // Why: with SLEAP closed any local program can take its port. It must get neither the token nor the AI app's
    // message, and its answer must never reach the AI app.
    #[test]
    fn sends_nothing_to_a_program_that_isnt_sleap() {
        type Answer = fn(u16, &str) -> String;
        let answers: [Answer; 4] = [
            // A plausible MCP answer, no proof at all.
            |_, _| r#"{"jsonrpc":"2.0","id":2,"result":{}}"#.into(),
            // A proof made with the wrong token.
            |port, req| json!({ "proof": server_proof("guess", port, &sent_nonce(req)) }).to_string(),
            // A real proof for another port (passed on from SLEAP), or for another nonce (replayed).
            |port, req| json!({ "proof": server_proof("s3cret-token", port ^ 1, &sent_nonce(req)) }).to_string(),
            |port, _| json!({ "proof": server_proof("s3cret-token", port, &"a".repeat(64)) }).to_string(),
        ];
        for answer in answers {
            let (port, h) = squatter(answer);
            let ep = Endpoint { port, auth: "Bearer s3cret-token".into() };
            assert_eq!(post(&ep, Some("sess"), r#"{"private":"message"}"#).unwrap_err(), PostError::NotSleap);
            let got = h.join().unwrap();
            assert!(!got.contains("s3cret-token") && !got.contains("private") && !got.contains("sess"), "{got}");
        }
    }

    // Why: the proof is what stands between the token and a squatter, so it must need the exact token, port and nonce.
    #[test]
    fn a_proof_only_fits_its_token_port_and_nonce() {
        let (n, other) = ("a".repeat(64), "b".repeat(64));
        let p = server_proof("t", 5, &n);
        assert!(proof_ok("t", 5, &n, &p));
        assert!(!proof_ok("u", 5, &n, &p) && !proof_ok("t", 6, &n, &p) && !proof_ok("t", 5, &other, &p));
        for bad in ["", "zz", "abc", "é", &p[..62]] {
            assert!(!proof_ok("t", 5, &n, bad));
        }
        assert!(is_nonce(&random_hex().unwrap()));
        assert!(!is_nonce("") && !is_nonce(&"g".repeat(64)) && !is_nonce(&"a".repeat(63)));
    }

    // Why: the launcher must run this binary in shim mode, even from a path with spaces/quotes.
    #[test]
    fn launcher_script_quotes_the_program() {
        let s = launcher_script(Path::new("/Applications/SLEAP App.app/Contents/MacOS/it's"));
        assert!(s.starts_with("#!/bin/sh\n"));
        assert!(s.contains(r"exec '/Applications/SLEAP App.app/Contents/MacOS/it'\''s' --mcp-stdio"));
        assert_eq!(app_program(Some("/home/a/SLEAP.AppImage"), Path::new("/tmp/.mount_x/sleap")), PathBuf::from("/home/a/SLEAP.AppImage"));
        assert_eq!(app_program(None, Path::new("/usr/bin/sleap-app")), PathBuf::from("/usr/bin/sleap-app"));
    }

    #[cfg(unix)]
    #[test]
    fn installs_an_executable_launcher() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("sleap-mcp-test-{}", std::process::id()));
        let path = install_launcher(&dir, Path::new("/opt/sleap")).unwrap();
        assert_eq!(path, dir.join("bin").join("sleap-mcp"));
        assert!(std::fs::read_to_string(&path).unwrap().contains("exec '/opt/sleap' --mcp-stdio"));
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o755);
        // Re-running with a new program path rewrites it.
        install_launcher(&dir, Path::new("/opt/sleap2")).unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("/opt/sleap2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Why: at launch the startup refresh and "turn AI access on" install at the
    // same time; neither may fail because the other moved the temp file away.
    #[cfg(unix)]
    #[test]
    fn concurrent_installs_all_succeed() {
        let dir = std::env::temp_dir().join(format!("sleap-mcp-race-{}", std::process::id()));
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let dir = dir.clone();
                std::thread::spawn(move || install_launcher(&dir, Path::new(&format!("/opt/sleap{i}"))))
            })
            .collect();
        for h in handles {
            assert!(h.join().unwrap().is_ok());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A fake SLEAP: `up` decides whether it answers; records what it got.
    struct Fake {
        up: RefCell<bool>,
        /// Something else (or another version) answers on SLEAP's port.
        not_sleap: bool,
        auth: RefCell<String>,
        /// Sessions SLEAP knows.
        sessions: RefCell<Vec<String>>,
        made: RefCell<u32>,
        seen: RefCell<Vec<(Option<String>, Value)>>,
        cache: Option<Value>,
    }
    impl Fake {
        fn new(up: bool) -> Self {
            Self {
                up: RefCell::new(up),
                not_sleap: false,
                auth: RefCell::new("Bearer t1".into()),
                sessions: RefCell::default(),
                made: RefCell::new(0),
                seen: RefCell::default(),
                cache: None,
            }
        }
    }
    impl Link for &Fake {
        fn endpoint(&self) -> Option<Endpoint> {
            Some(Endpoint { port: 1, auth: self.auth.borrow().clone() })
        }
        fn post(&self, ep: &Endpoint, session: Option<&str>, body: &str) -> Result<HttpReply, PostError> {
            if self.not_sleap {
                return Err(PostError::NotSleap);
            }
            if !*self.up.borrow() {
                return Err("refused".into());
            }
            if ep.auth != *self.auth.borrow() {
                return Ok(HttpReply { status: 401, session: None, body: "{}".into() });
            }
            let msg: Value = serde_json::from_str(body).unwrap();
            self.seen.borrow_mut().push((session.map(str::to_string), msg.clone()));
            let id = msg.get("id").cloned();
            if msg["method"] == "initialize" {
                *self.made.borrow_mut() += 1;
                let s = format!("s{}", self.made.borrow());
                self.sessions.borrow_mut().push(s.clone());
                let body = rpc_result(id.as_ref().unwrap(), json!({ "serverInfo": { "name": "sleap" } })).to_string();
                return Ok(HttpReply { status: 200, session: Some(s), body });
            }
            if !session.is_some_and(|s| self.sessions.borrow().iter().any(|k| k == s)) {
                return Ok(HttpReply { status: 404, session: None, body: "{}".into() });
            }
            let body = match id {
                Some(id) => rpc_result(&id, json!({ "ok": msg["method"] })).to_string(),
                None => String::new(),
            };
            Ok(HttpReply { status: if body.is_empty() { 202 } else { 200 }, session: None, body })
        }
        fn cache(&self) -> Option<Value> {
            self.cache.clone()
        }
    }

    const INIT: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","clientInfo":{"name":"Cursor","version":"1"}}}"#;
    const CALL: &str = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_session","arguments":{}}}"#;

    fn parse(s: Option<String>) -> Value {
        serde_json::from_str(&s.expect("an answer")).unwrap()
    }

    // Why: with SLEAP open, messages pass straight through with SLEAP's session.
    #[test]
    fn forwards_while_sleap_is_open() {
        let fake = Fake::new(true);
        let mut shim = Shim::new(&fake);
        let r = parse(shim.handle_line(INIT));
        assert_eq!(r["result"]["serverInfo"]["name"], "sleap");
        assert_eq!(shim.handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#), None);
        let r = parse(shim.handle_line(CALL));
        assert_eq!(r["result"]["ok"], "tools/call");
        assert_eq!(r["id"], 2);
        let seen = fake.seen.borrow();
        assert_eq!(seen[0].0, None);
        assert!(seen[1..].iter().all(|(s, _)| s.as_deref() == Some("s1")));
    }

    // Why: SLEAP closed must not look like a broken server: tools list from the cache, calls say "open SLEAP".
    #[test]
    fn answers_from_the_cache_while_sleap_is_closed() {
        let mut fake = Fake::new(false);
        fake.cache = Some(json!({
            "serverInfo": { "name": "sleap", "version": "9" },
            "instructions": "SLEAP is a pose-tracking app.",
            "tools": [{ "name": "list_qc_flags" }],
            "prompts": [{ "name": "review-qc-flags" }]
        }));
        let mut shim = Shim::new(&fake);
        let r = parse(shim.handle_line(INIT));
        assert_eq!(r["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(r["result"]["serverInfo"]["version"], "9");
        assert!(r["result"]["capabilities"]["prompts"].is_object());
        assert!(r["result"]["instructions"].as_str().unwrap().contains("open SLEAP"));
        let r = parse(shim.handle_line(r#"{"jsonrpc":"2.0","id":5,"method":"tools/list"}"#));
        assert_eq!(r["result"]["tools"][0]["name"], "list_qc_flags");
        let r = parse(shim.handle_line(CALL));
        assert_eq!(r["result"]["isError"], true);
        assert_eq!(r["result"]["content"][0]["text"], CLOSED_MESSAGE);
        assert!(CLOSED_MESSAGE.contains("Preferences ▸ Privacy & integrations"), "where the switch is");
        assert!(CLOSED_MESSAGE.contains("Environment panel ▸ AI apps"), "and its other place");
        let r = parse(shim.handle_line(r#"{"jsonrpc":"2.0","id":6,"method":"ping"}"#));
        assert!(r["result"].is_object());
        let r = parse(shim.handle_line(r#"{"jsonrpc":"2.0","id":7,"method":"prompts/get","params":{"name":"x"}}"#));
        assert_eq!(r["error"]["message"], CLOSED_MESSAGE);
    }

    // Why: "SLEAP isn't open" is wrong, and no help, when an older SLEAP (or another program) is answering.
    #[test]
    fn says_when_what_answers_isnt_the_expected_sleap() {
        let mut fake = Fake::new(true);
        fake.not_sleap = true;
        let mut shim = Shim::new(&fake);
        let r = parse(shim.handle_line(INIT));
        let instructions = r["result"]["instructions"].as_str().unwrap();
        assert!(instructions.contains(MISMATCH_MESSAGE) && !instructions.contains(CLOSED_MESSAGE));
        let r = parse(shim.handle_line(CALL));
        assert_eq!(r["result"]["isError"], true);
        assert_eq!(r["result"]["content"][0]["text"], MISMATCH_MESSAGE);
        let r = parse(shim.handle_line(r#"{"jsonrpc":"2.0","id":5,"method":"tools/list"}"#));
        assert_eq!(r["result"]["tools"][0]["name"], "get_session", "still lists tools");
    }

    // Why: an older SLEAP has no proof to give (404); refuse it, and tell it from nothing answering at all.
    #[test]
    fn tells_an_older_sleap_from_a_closed_one() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let _ = s.read(&mut [0u8; 4096]);
            let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\n{}");
        });
        let ep = Endpoint { port, auth: "Bearer t".into() };
        assert_eq!(post(&ep, None, "{}").unwrap_err(), PostError::NotSleap);
        h.join().unwrap();
        assert!(matches!(post(&ep, None, "{}").unwrap_err(), PostError::Unreachable(_)));
    }

    // Why: with no cache yet, the AI app still gets a tool that explains how to connect.
    #[test]
    fn falls_back_to_one_tool_without_a_cache() {
        let fake = Fake::new(false);
        let mut shim = Shim::new(&fake);
        shim.handle_line(INIT);
        let r = parse(shim.handle_line(r#"{"jsonrpc":"2.0","id":5,"method":"tools/list"}"#));
        assert_eq!(r["result"]["tools"][0]["name"], "get_session");
    }

    // Why: opening SLEAP mid-chat (or restarting it: new token, new server) must just work.
    #[test]
    fn reconnects_when_sleap_appears_or_restarts() {
        let fake = Fake::new(false);
        let mut shim = Shim::new(&fake);
        shim.handle_line(INIT);
        // SLEAP opens: the next call replays the client's initialize first.
        *fake.up.borrow_mut() = true;
        let r = parse(shim.handle_line(CALL));
        assert_eq!(r["result"]["ok"], "tools/call");
        {
            let seen = fake.seen.borrow();
            assert_eq!(seen[0].1["method"], "initialize");
            assert_eq!(seen[0].1["params"]["clientInfo"]["name"], "Cursor");
            assert_eq!(seen[1].1["method"], "notifications/initialized");
            assert_eq!(seen[2].0.as_deref(), Some("s1"));
        }
        // SLEAP restarts: new token, sessions forgotten.
        *fake.auth.borrow_mut() = "Bearer t2".into();
        fake.sessions.borrow_mut().clear();
        let r = parse(shim.handle_line(CALL));
        assert_eq!(r["result"]["ok"], "tools/call");
        assert_eq!(fake.seen.borrow().last().unwrap().0.as_deref(), Some("s2"));
        // SLEAP's server restarts but the token stays: a 404 makes a new session.
        fake.sessions.borrow_mut().clear();
        let r = parse(shim.handle_line(CALL));
        assert_eq!(r["result"]["ok"], "tools/call");
        assert_eq!(fake.seen.borrow().last().unwrap().0.as_deref(), Some("s3"));
    }

    // Why: garbage on stdin gets a JSON-RPC parse error, not a crash.
    #[test]
    fn bad_input_gets_a_parse_error() {
        let fake = Fake::new(false);
        let mut shim = Shim::new(&fake);
        let r = parse(shim.handle_line("{nope"));
        assert_eq!(r["error"]["code"], -32700);
        assert_eq!(shim.handle_line("   "), None);
    }
}
