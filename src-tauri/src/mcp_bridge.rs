//! Loopback MCP endpoint that lets AI agents (Claude, Cursor, VS Code, Codex, …)
//! control SLEAP.
//!
//! AI agents reach it through the `sleap-mcp` stdio helper (mcp_shim.rs), or
//! directly (Claude Code, Codex). Both talk MCP's Streamable HTTP transport: one JSON-RPC message per
//! `POST /mcp`, the reply in the response body. This module only carries
//! bytes: it checks the request is from this machine and carries the token,
//! hands the body to the SLEAP window that owns the connector (an
//! `mcp:request {id, body, session}` event), and waits for that window's
//! `mcp_response {id, body, session}` to answer. The MCP server itself —
//! tools, schemas, instructions — runs in the window (src/automation/mcpServer.ts).
//!
//! Safety: off until the user turns on "Allow AI agents to control SLEAP"; binds
//! 127.0.0.1 only; every request needs `Authorization: Bearer <token>`; a
//! `Host` or `Origin` that isn't loopback is refused (DNS rebinding). The
//! endpoint also proves itself to the helper (`GET /mcp/proof`, see mcp_shim.rs).
//!
//! Token and port: the token is new every launch and kept only in memory and
//! in `~/.sleap/app/mcp-headers.json` (mode 600), which the `sleap-mcp` helper
//! (or Claude Code's `headersHelper`) reads on every message — so no token is
//! ever written into an AI agent's config. The port is picked once and saved in
//! `~/.sleap/app/mcp.json`; if it's taken later, starting fails with a clear
//! message instead of quietly moving (which would break the saved command).
//! Picking a new port is an explicit choice in the UI.

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// How long a request waits for the window (render_flag decodes a frame).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Largest request body accepted.
const MAX_BODY: u64 = 4 * 1024 * 1024;
/// Most requests waiting for the window at once; more are turned away.
const MAX_PENDING: usize = 32;
/// Event the window listens for.
const REQUEST_EVENT: &str = "mcp:request";
/// The MCP session header (Streamable HTTP).
const SESSION_HEADER: &str = "Mcp-Session-Id";
/// Accept errors in a row before the listener gives up and reports it.
const MAX_ACCEPT_ERRORS: u32 = 50;

/// Where the endpoint listens.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct McpInfo {
    pub port: u16,
    pub url: String,
}

/// What `mcp_status` reports to the Environment panel.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct McpStatus {
    /// The endpoint is listening.
    pub running: bool,
    pub info: Option<McpInfo>,
    /// Label of the window that answers requests.
    pub owner: Option<String>,
    /// Whether that window is still open.
    pub owner_alive: bool,
    /// The last problem (the listener stopped, …), if any.
    pub error: Option<String>,
    /// The command that connects Claude Code over HTTP directly (needs the headers file path).
    pub connect_command: Option<String>,
    /// The stable `sleap-mcp` launcher AI agents run (~/.sleap/app/bin/sleap-mcp).
    pub shim_path: Option<String>,
    /// Why the launcher couldn't be written, if it couldn't.
    pub shim_error: Option<String>,
}

/// One request handed to the window.
#[derive(Serialize, Clone, Debug)]
pub struct RequestPayload {
    pub id: u64,
    pub body: String,
    /// The client's `Mcp-Session-Id`, if it sent one.
    pub session: Option<String>,
}

/// The window's answer: a body (empty = none), for `initialize` a new session
/// id, and an HTTP status when it isn't 200/202 (404 = unknown session).
#[derive(Debug)]
pub struct Reply {
    pub body: String,
    pub session: Option<String>,
    pub status: Option<u16>,
}

/// How requests reach the window (a seam so the HTTP path can be tested without Tauri).
pub trait Deliver: Send + Sync + 'static {
    fn window_alive(&self, label: &str) -> bool;
    fn deliver(&self, label: &str, payload: RequestPayload) -> Result<(), String>;
}

struct TauriDeliver<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Deliver for TauriDeliver<R> {
    fn window_alive(&self, label: &str) -> bool {
        self.0.get_webview_window(label).is_some()
    }
    fn deliver(&self, label: &str, payload: RequestPayload) -> Result<(), String> {
        // emit_to returns Ok even when no window has that label, hence window_alive.
        self.0.emit_to(label, REQUEST_EVENT, payload).map_err(|e| e.to_string())
    }
}

type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Reply>>>>;

struct Running {
    server: Arc<tiny_http::Server>,
    info: McpInfo,
    target: Arc<Mutex<String>>,
    stopped: Arc<AtomicBool>,
    /// Cleared when the listener thread exits.
    listening: Arc<AtomicBool>,
}

pub struct McpBridge {
    running: Mutex<Option<Running>>,
    pending: Pending,
    next_id: Arc<AtomicU64>,
    /// This launch's token (made on first start, never written to mcp.json).
    token: OnceLock<String>,
    last_error: Arc<Mutex<Option<String>>>,
    timeout: Duration,
    /// Where the launcher was installed, or why it wasn't.
    shim: Mutex<Option<Result<String, String>>>,
}

impl Default for McpBridge {
    fn default() -> Self {
        Self::with_timeout(REQUEST_TIMEOUT)
    }
}

/// What to do with a request, decided from its line and headers alone.
#[derive(Debug, PartialEq)]
pub enum Verdict {
    Forward,
    Reject(u16, &'static str),
}

/// `host[:port]` → host, for a Host header or an Origin's authority.
fn host_part(authority: &str) -> &str {
    if let Some(rest) = authority.strip_prefix('[') {
        // [::1]:port
        return rest.split(']').next().unwrap_or("");
    }
    authority.split(':').next().unwrap_or("")
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

/// Constant-time string comparison, so the token can't be guessed byte by byte.
fn same_secret(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// A loopback Host, and a loopback Origin if any (DNS rebinding, web pages).
fn check_local(host: Option<&str>, origin: Option<&str>) -> Result<(), Verdict> {
    match host {
        Some(h) if is_loopback_host(host_part(h)) => {}
        _ => return Err(Verdict::Reject(403, "Forbidden: Host must be 127.0.0.1 or localhost.")),
    }
    if let Some(o) = origin {
        let authority = o
            .strip_prefix("http://")
            .or_else(|| o.strip_prefix("https://"))
            .unwrap_or("");
        if !is_loopback_host(host_part(authority)) {
            return Err(Verdict::Reject(403, "Forbidden: requests from web pages aren't allowed."));
        }
    }
    Ok(())
}

/// Answer the helper's `GET /mcp/proof`: needs no token (the helper sends it
/// only after this), and gives nothing away but that SLEAP holds it.
fn answer_proof(ctx: &HandleCtx, req: tiny_http::Request) {
    let nonce = header(&req, crate::mcp_shim::NONCE_HEADER).unwrap_or("").to_string();
    if let Err(Verdict::Reject(status, msg)) = check_local(header(&req, "Host"), header(&req, "Origin")) {
        respond(req, status, error_body(msg), true, None);
    } else if req.method().as_str() != "GET" || !crate::mcp_shim::is_nonce(&nonce) {
        respond(req, 400, error_body("Send GET with a nonce."), true, None);
    } else {
        let proof = crate::mcp_shim::server_proof(&ctx.token, ctx.port, &nonce);
        respond(req, 200, serde_json::json!({ "proof": proof }).to_string(), true, None);
    }
}

/// Check a request: the path, a loopback Host (and Origin, if any), the token,
/// then the method. Pure, for tests.
pub fn check_request(
    method: &str,
    path: &str,
    host: Option<&str>,
    origin: Option<&str>,
    auth: Option<&str>,
    token: &str,
) -> Verdict {
    let path_only = path.split('?').next().unwrap_or("");
    if path_only != "/mcp" && path_only != "/mcp/" {
        return Verdict::Reject(404, "Not found. The SLEAP MCP endpoint is /mcp.");
    }
    if let Err(reject) = check_local(host, origin) {
        return reject;
    }
    let bearer = auth.and_then(|a| a.strip_prefix("Bearer ")).map(str::trim);
    match bearer {
        Some(t) if same_secret(t, token) => {}
        _ => {
            return Verdict::Reject(
                401,
                "Unauthorized: missing or wrong token. SLEAP makes a new token each launch; connect through ~/.sleap/app/bin/sleap-mcp, which reads it for you.",
            )
        }
    }
    if method != "POST" {
        // No server-to-client stream (GET) or session teardown (DELETE).
        return Verdict::Reject(405, "Method not allowed: send JSON-RPC with POST.");
    }
    Verdict::Forward
}

/// The port to bind: the saved one (exactly), or any free one when there is
/// none saved or the user asked for a new one.
pub fn choose_port(saved: Option<u16>, new_port: bool) -> Option<u16> {
    if new_port {
        None
    } else {
        saved
    }
}

fn new_token() -> Result<String, String> {
    crate::mcp_shim::random_hex().map_err(|e| format!("Couldn't make a token: {e}"))
}

fn header<'a>(req: &'a tiny_http::Request, name: &str) -> Option<&'a str> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str())
}

fn respond(req: tiny_http::Request, status: u16, body: String, json: bool, session: Option<&str>) {
    let mut resp = tiny_http::Response::from_string(body).with_status_code(status);
    let mut add = |k: &str, v: &str| {
        if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
            resp.add_header(h);
        }
    };
    if json {
        add("Content-Type", "application/json");
    }
    if status == 401 {
        add("WWW-Authenticate", "Bearer");
    }
    if let Some(s) = session {
        add(SESSION_HEADER, s);
    }
    let _ = req.respond(resp);
}

fn error_body(msg: &str) -> String {
    serde_json::json!({ "error": msg }).to_string()
}

struct HandleCtx {
    deliver: Arc<dyn Deliver>,
    token: String,
    port: u16,
    target: Arc<Mutex<String>>,
    pending: Pending,
    next_id: Arc<AtomicU64>,
    timeout: Duration,
}

fn handle(ctx: &HandleCtx, mut req: tiny_http::Request) {
    if req.url() == crate::mcp_shim::PROOF_PATH {
        return answer_proof(ctx, req);
    }
    let verdict = check_request(
        req.method().as_str(),
        req.url(),
        header(&req, "Host"),
        header(&req, "Origin"),
        header(&req, "Authorization"),
        &ctx.token,
    );
    if let Verdict::Reject(status, msg) = verdict {
        respond(req, status, error_body(msg), true, None);
        return;
    }
    let mut body = String::new();
    if req.as_reader().take(MAX_BODY + 1).read_to_string(&mut body).is_err() {
        respond(req, 400, error_body("Body must be UTF-8 JSON."), true, None);
        return;
    }
    if body.len() as u64 > MAX_BODY {
        respond(req, 413, error_body("Request too large."), true, None);
        return;
    }
    let label = ctx.target.lock().unwrap().clone();
    if !ctx.deliver.window_alive(&label) {
        respond(
            req,
            503,
            error_body(
                "The SLEAP window AI agents were connected to was closed. Turn on \"Allow AI agents to control SLEAP\" in an open SLEAP window.",
            ),
            true,
            None,
        );
        return;
    }

    let id = ctx.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = mpsc::channel();
    let full = {
        let mut pending = ctx.pending.lock().unwrap();
        let full = pending.len() >= MAX_PENDING;
        if !full {
            pending.insert(id, tx);
        }
        full
    };
    if full {
        respond(req, 429, error_body("SLEAP is busy with other requests. Try again in a moment."), true, None);
        return;
    }
    let session = header(&req, SESSION_HEADER).map(str::to_string);
    if ctx.deliver.deliver(&label, RequestPayload { id, body, session }).is_err() {
        ctx.pending.lock().unwrap().remove(&id);
        respond(req, 503, error_body("The SLEAP window isn't available."), true, None);
        return;
    }
    match rx.recv_timeout(ctx.timeout) {
        Ok(Reply { status: Some(status), body, session }) => {
            let json = !body.is_empty();
            respond(req, status, body, json, session.as_deref())
        }
        Ok(reply) if reply.body.is_empty() => respond(req, 202, String::new(), false, reply.session.as_deref()),
        Ok(reply) => respond(req, 200, reply.body, true, reply.session.as_deref()),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            ctx.pending.lock().unwrap().remove(&id);
            respond(
                req,
                504,
                error_body("SLEAP didn't answer in time. Is the project window open and responsive?"),
                true,
                None,
            );
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            respond(req, 503, error_body("SLEAP turned off AI access."), true, None);
        }
    }
}

impl McpBridge {
    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            running: Mutex::new(None),
            pending: Arc::default(),
            next_id: Arc::default(),
            token: OnceLock::new(),
            last_error: Arc::default(),
            timeout,
            shim: Mutex::new(None),
        }
    }

    /// This launch's token (made once per process).
    pub fn token(&self) -> Result<String, String> {
        if let Some(t) = self.token.get() {
            return Ok(t.clone());
        }
        let t = new_token()?;
        Ok(self.token.get_or_init(|| t).clone())
    }

    /// Start listening on `port` (exactly) or any free port (`None`), with
    /// requests going to window `owner`. Already running: just re-target.
    pub fn start(&self, deliver: Arc<dyn Deliver>, owner: &str, port: Option<u16>) -> Result<McpInfo, String> {
        let mut running = self.running.lock().unwrap();
        if let Some(r) = running.as_ref() {
            if r.listening.load(Ordering::SeqCst) {
                *r.target.lock().unwrap() = owner.to_string();
                return Ok(r.info.clone());
            }
            // The listener died: start over.
            running.take();
        }
        let token = self.token()?;
        let server = match port {
            Some(p) => tiny_http::Server::http(("127.0.0.1", p)).map_err(|e| {
                format!(
                    "PORT_IN_USE: Port {p} (where AI agents expect SLEAP) is in use by another program ({e}). Close that program, or choose a new port."
                )
            })?,
            None => tiny_http::Server::http("127.0.0.1:0").map_err(|e| format!("Couldn't start AI access: {e}"))?,
        };
        let port = server.server_addr().to_ip().map(|a| a.port()).ok_or("Couldn't read the connector's port")?;
        let info = McpInfo { port, url: format!("http://127.0.0.1:{port}/mcp") };
        *self.last_error.lock().unwrap() = None;

        let server = Arc::new(server);
        let target = Arc::new(Mutex::new(owner.to_string()));
        let stopped = Arc::new(AtomicBool::new(false));
        let listening = Arc::new(AtomicBool::new(true));
        let ctx = Arc::new(HandleCtx {
            deliver,
            token,
            port,
            target: target.clone(),
            pending: self.pending.clone(),
            next_id: self.next_id.clone(),
            timeout: self.timeout,
        });
        {
            let (server, stopped, listening, last_error) =
                (server.clone(), stopped.clone(), listening.clone(), self.last_error.clone());
            std::thread::Builder::new()
                .name("sleap-mcp".into())
                .spawn(move || {
                    let mut errors = 0u32;
                    loop {
                        match server.recv() {
                            Ok(req) => {
                                errors = 0;
                                let ctx = ctx.clone();
                                std::thread::spawn(move || handle(&ctx, req));
                            }
                            Err(_) if stopped.load(Ordering::SeqCst) => break,
                            Err(e) => {
                                // A passing accept error: keep listening, but don't spin.
                                errors += 1;
                                log::warn!("AI access: accept error: {e}");
                                if errors >= MAX_ACCEPT_ERRORS {
                                    *last_error.lock().unwrap() =
                                        Some(format!("AI access stopped listening: {e}. Turn it off and on again."));
                                    break;
                                }
                                std::thread::sleep(Duration::from_millis(50));
                            }
                        }
                    }
                    listening.store(false, Ordering::SeqCst);
                })
                .map_err(|e| format!("Couldn't start AI access: {e}"))?;
        }
        *running = Some(Running { server, info: info.clone(), target, stopped, listening });
        Ok(info)
    }

    pub fn stop(&self) {
        if let Some(r) = self.running.lock().unwrap().take() {
            r.stopped.store(true, Ordering::SeqCst);
            r.server.unblock();
        }
        // Requests in flight get "stopped" (their senders drop).
        self.pending.lock().unwrap().clear();
    }

    /// The window's reply to request `id`.
    pub fn respond(&self, id: u64, body: String, session: Option<String>, status: Option<u16>) {
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            let _ = tx.send(Reply { body, session, status });
        }
    }

    /// Record where the `sleap-mcp` launcher is (or why it isn't).
    pub fn set_shim(&self, shim: Result<String, String>) {
        *self.shim.lock().unwrap() = Some(shim);
    }

    pub fn status(&self, deliver: &dyn Deliver) -> McpStatus {
        let running = self.running.lock().unwrap();
        let r = running.as_ref();
        let listening = r.is_some_and(|r| r.listening.load(Ordering::SeqCst));
        let owner = r.map(|r| r.target.lock().unwrap().clone());
        // One lock, taken and released here: a guard in the struct literal below
        // would live to the end of it, and a second lock() would deadlock.
        let shim = self.shim.lock().unwrap().clone();
        McpStatus {
            running: listening,
            info: r.map(|r| r.info.clone()),
            owner_alive: owner.as_deref().is_some_and(|o| deliver.window_alive(o)),
            owner,
            error: self.last_error.lock().unwrap().clone(),
            connect_command: r.and_then(|r| connect_command(&r.info)),
            shim_path: shim.clone().and_then(Result::ok),
            shim_error: shim.and_then(Result::err),
        }
    }
}

// ---- files under ~/.sleap/app (see sleap_home.rs) ----

fn sleap_dir() -> Option<PathBuf> {
    crate::mcp_shim::sleap_dir()
}

/// The port (and URL).
const CONFIG_FILE: &str = "mcp.json";
/// This launch's token.
const HEADERS_FILE: &str = "mcp-headers.json";

fn config_path() -> Option<PathBuf> {
    sleap_dir().map(|d| d.join(CONFIG_FILE))
}

fn headers_path() -> Option<PathBuf> {
    sleap_dir().map(|d| d.join(HEADERS_FILE))
}

fn read_saved_port() -> Option<u16> {
    let text = std::fs::read_to_string(config_path()?).ok()?;
    serde_json::from_str::<McpInfo>(&text).ok().map(|i| i.port)
}

/// Write `text` to `path`, readable only by this user on Unix.
fn write_private(path: &PathBuf, text: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path).map_err(|e| e.to_string())?;
    use std::io::Write;
    f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// [`write_private`] through a temp file and rename: a reader sees the old text
/// or the new, never part of one.
fn replace_private(path: &std::path::Path, text: &str) -> Result<(), String> {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.tmp", std::process::id()));
    let tmp = path.with_file_name(name);
    write_private(&tmp, text)
        .and_then(|_| std::fs::rename(&tmp, path).map_err(|e| e.to_string()))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("Couldn't write {}: {e}", path.display())
        })
}

/// Write the files the helper finds SLEAP by. The token goes first: a helper
/// reading in between has the new token and the old port, where nothing can
/// prove itself with it.
fn write_connection_files(dir: &std::path::Path, info: &McpInfo, token: &str) -> Result<(), String> {
    replace_private(&dir.join(HEADERS_FILE), &headers_json(token))?;
    replace_private(&dir.join(CONFIG_FILE), &serde_json::to_string_pretty(info).unwrap_or_default())
}

/// The headers the helper (or Claude Code's headersHelper) sends.
pub fn headers_json(token: &str) -> String {
    serde_json::json!({ "Authorization": format!("Bearer {token}") }).to_string()
}

/// `claude mcp add-json` with a headersHelper that reads this launch's token.
pub fn connect_command(info: &McpInfo) -> Option<String> {
    let headers = headers_path()?;
    let config = serde_json::json!({
        "type": "http",
        "url": info.url,
        "headersHelper": format!("cat '{}'", headers.display()),
    });
    Some(format!("claude mcp add-json --scope user sleap '{config}'"))
}

fn bridge<R: Runtime>(app: &AppHandle<R>) -> tauri::State<'_, McpBridge> {
    if app.try_state::<McpBridge>().is_none() {
        app.manage(McpBridge::default());
    }
    app.state::<McpBridge>()
}

/// Start the endpoint, owned by the calling window (or make it the owner if
/// running). `new_port`: give up the saved port and pick a free one (the
/// connect command must then be run again).
#[tauri::command]
pub fn mcp_start<R: Runtime>(
    app: AppHandle<R>,
    window: tauri::Window<R>,
    new_port: Option<bool>,
) -> Result<McpStatus, String> {
    let state = bridge(&app);
    let deliver: Arc<dyn Deliver> = Arc::new(TauriDeliver(app.clone()));
    let port = choose_port(read_saved_port(), new_port.unwrap_or(false));
    let info = state.start(deliver.clone(), window.label(), port)?;
    let dir = sleap_dir().ok_or("Couldn't find the home folder")?;
    state.set_shim(crate::mcp_shim::install_for_this_app(&dir).map(|p| p.to_string_lossy().into_owned()));
    write_connection_files(&dir, &info, &state.token()?)?;
    Ok(state.status(deliver.as_ref()))
}

/// Stop the endpoint. AI agents' next call gets "open SLEAP and turn it on".
#[tauri::command]
pub fn mcp_stop<R: Runtime>(app: AppHandle<R>) {
    bridge(&app).stop();
}

/// Whether the endpoint is running, which window owns it, and the connect command.
#[tauri::command]
pub fn mcp_status<R: Runtime>(app: AppHandle<R>) -> McpStatus {
    let deliver = TauriDeliver(app.clone());
    bridge(&app).status(&deliver)
}

/// The window's reply to request `id` (empty body = none; `session` = a new
/// session id to return, on `initialize`; `status` = an HTTP status other
/// than 200/202, e.g. 404 for a session the window doesn't know).
#[tauri::command]
pub fn mcp_response<R: Runtime>(
    app: AppHandle<R>,
    id: u64,
    body: String,
    session: Option<String>,
    status: Option<u16>,
) {
    bridge(&app).respond(id, body, session, status.filter(|s| (200..600).contains(s)));
}

/// What AI agents' setup links may open: only these install deeplinks, and only
/// ones that point at the local `sleap-mcp` launcher (no URLs, no tokens).
pub fn allowed_install_link(link: &str) -> bool {
    const PREFIXES: [&str; 3] = [
        "cursor://anysphere.cursor-deeplink/mcp/install?",
        "vscode:mcp/install?",
        "vscode-insiders:mcp/install?",
    ];
    PREFIXES.iter().any(|p| link.starts_with(p)) && !link.contains(char::is_whitespace) && link.len() < 4096
}

/// Open an AI agent's install deeplink (Cursor, VS Code) so it shows its own
/// "install this MCP server?" dialog.
#[tauri::command]
pub fn mcp_open_install_link(link: String) -> Result<(), String> {
    if !allowed_install_link(&link) {
        return Err("Not an AI agent install link SLEAP can open.".into());
    }
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(&link).spawn();
    #[cfg(target_os = "windows")]
    let r = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", &link]).spawn();
    #[cfg(target_os = "linux")]
    let r = std::process::Command::new("xdg-open").arg(&link).spawn();
    r.map(|_| ()).map_err(|e| format!("Couldn't open the link: {e}"))
}

/// Open a file with the OS (what a double-click does).
fn open_with_os(path: &std::path::Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(path).spawn();
    #[cfg(target_os = "windows")]
    let r = std::process::Command::new("rundll32").arg("url.dll,FileProtocolHandler").arg(path).spawn();
    #[cfg(target_os = "linux")]
    let r = std::process::Command::new("xdg-open").arg(path).spawn();
    r.map(|_| ()).map_err(|e| format!("Couldn't open {}: {e}", path.display()))
}

/// Largest tool cache [`mcp_write_tool_cache`] accepts.
const MAX_TOOL_CACHE_BYTES: usize = 4 << 20;

/// Write what the `sleap-mcp` helper shows an AI agent while SLEAP is closed
/// (`mcp-tools.json`, built by the window's `writeToolCache`). Native because
/// the WebView's fs scope denies the app's folder (it holds the connect key and
/// the bridge token). The path is fixed; the text must be a JSON object.
#[tauri::command]
pub fn mcp_write_tool_cache(json: String) -> Result<(), String> {
    let dir = sleap_dir().ok_or("Couldn't find the home folder.")?;
    write_tool_cache(&dir, &json)
}

fn write_tool_cache(dir: &std::path::Path, json: &str) -> Result<(), String> {
    if json.len() > MAX_TOOL_CACHE_BYTES
        || !serde_json::from_str::<serde_json::Value>(json).is_ok_and(|v| v.is_object())
    {
        return Err("That isn't a SLEAP tool cache.".into());
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
    // Temp file + rename: the helper may read it at any moment.
    let tmp = dir.join(format!("mcp-tools.json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, json).map_err(|e| format!("Couldn't write {}: {e}", tmp.display()))?;
    let path = dir.join("mcp-tools.json");
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Couldn't write {}: {e}", path.display())
    })
}

/// Save the Claude Desktop extension as `~/.sleap/app/SLEAP.mcpb` and open it,
/// so Claude Desktop shows its Install screen. Native because the WebView's fs
/// scope denies `~/.sleap/app`. The path is fixed; the bytes must be a zip.
#[tauri::command]
pub fn mcp_install_claude_extension(data: Vec<u8>) -> Result<(), String> {
    if !data.starts_with(b"PK\x03\x04") || data.len() > 1_000_000 {
        return Err("That isn't a SLEAP extension file.".into());
    }
    let dir = sleap_dir().ok_or("Couldn't find the home folder.")?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
    let path = dir.join("SLEAP.mcpb");
    std::fs::write(&path, &data).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    open_with_os(&path)
}

/// The AI agent config files SLEAP may edit, and nothing else.
fn app_config_path(app: &str) -> Result<PathBuf, String> {
    match app {
        "claude-desktop" => dirs::config_dir()
            .map(|d| d.join("Claude").join("claude_desktop_config.json"))
            .ok_or_else(|| "Couldn't find the config folder.".into()),
        "codex" => dirs::home_dir()
            .map(|h| h.join(".codex").join("config.toml"))
            .ok_or_else(|| "Couldn't find the home folder.".into()),
        _ => Err(format!("SLEAP doesn't edit {app}'s config.")),
    }
}

/// An AI agent's config file as it is now.
#[derive(Debug, Serialize)]
pub struct AppConfig {
    path: String,
    exists: bool,
    contents: String,
}

/// Read Claude Desktop's or Codex's config, so the WebView can merge SLEAP's
/// entry in and show the user what changes.
#[tauri::command]
pub fn mcp_read_app_config(app: String) -> Result<AppConfig, String> {
    let path = app_config_path(&app)?;
    let (exists, contents) = match std::fs::read_to_string(&path) {
        Ok(s) => (true, s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (false, String::new()),
        Err(e) => return Err(format!("Couldn't read {}: {e}", path.display())),
    };
    Ok(AppConfig { path: path.display().to_string(), exists, contents })
}

/// Write an AI agent's config after the user confirmed: back the old file up as
/// `<file>.sleap.bak` first (the first one ever made is kept as `.sleap.bak.1`,
/// so the file as it was before SLEAP is never lost). Returns the backup path, if
/// there was a file.
#[tauri::command]
pub fn mcp_write_app_config(app: String, contents: String) -> Result<Option<String>, String> {
    write_app_config(&app_config_path(&app)?, &contents)
}

fn write_app_config(path: &std::path::Path, contents: &str) -> Result<Option<String>, String> {
    let mut backup = None;
    if path.exists() {
        let mut name = path.file_name().unwrap_or_default().to_os_string();
        name.push(".sleap.bak");
        let bak = path.with_file_name(&name);
        name.push(".1");
        let first = path.with_file_name(&name);
        if bak.exists() && !first.exists() {
            std::fs::rename(&bak, &first).map_err(|e| format!("Couldn't keep {}: {e}", bak.display()))?;
        }
        std::fs::copy(path, &bak).map_err(|e| format!("Couldn't back up {}: {e}", path.display()))?;
        backup = Some(bak.display().to_string());
    } else if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Couldn't create {}: {e}", parent.display()))?;
    }
    // A symlinked config (dotfiles) stays a link: replace the file it points at.
    let path = &if path.is_symlink() { std::fs::canonicalize(path).unwrap_or_else(|_| path.into()) } else { path.into() };
    let mut tmp_name = path.file_name().unwrap_or_default().to_os_string();
    tmp_name.push(".sleap.tmp");
    let tmp = path.with_file_name(tmp_name);
    // Configs can hold API keys: private from the start, then as the old file was.
    write_private(&tmp, contents).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    #[cfg(unix)]
    if let Ok(old) = std::fs::metadata(path) {
        let _ = std::fs::set_permissions(&tmp, old.permissions());
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Couldn't write {}: {e}", path.display())
    })?;
    Ok(backup)
}

/// At launch: refresh the `sleap-mcp` launcher if the user set it up before
/// (so it points at this app after an update or a move). Never creates it:
/// nothing is written for people who never turned AI access on.
pub fn refresh_launcher_at_startup() {
    let Some(dir) = sleap_dir() else { return };
    if crate::mcp_shim::launcher_path(&dir).exists() {
        if let Err(e) = crate::mcp_shim::install_for_this_app(&dir) {
            log::warn!("Couldn't refresh the sleap-mcp launcher: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";
    const AUTH: &str = "Bearer 0123456789abcdef0123456789abcdef";

    // Why: SLEAP may only edit the two known AI-agent configs, never a path the WebView picks.
    #[test]
    fn app_config_path_only_knows_two_apps() {
        assert!(app_config_path("claude-desktop").unwrap().ends_with("Claude/claude_desktop_config.json"));
        assert!(app_config_path("codex").unwrap().ends_with(".codex/config.toml"));
        assert!(app_config_path("../../etc/passwd").is_err());
        assert!(app_config_path("cursor").is_err());
    }

    // Why: the user's existing config must survive as a backup before SLEAP writes it.
    #[test]
    fn write_app_config_backs_up_then_replaces() {
        let dir = std::env::temp_dir().join(format!("sleap-mcp-cfg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("Claude").join("cfg.json");
        assert_eq!(write_app_config(&path, "{\"a\":1}").unwrap(), None, "a new file has no backup");
        let bak = write_app_config(&path, "{\"b\":2}").unwrap().expect("backup");
        assert_eq!(std::fs::read_to_string(&bak).unwrap(), "{\"a\":1}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"b\":2}");
        assert!(!dir.join("Claude").join("cfg.json.sleap.tmp").exists());
        // Setting the app up again must not lose the file as it was before SLEAP.
        write_app_config(&path, "{\"c\":3}").unwrap();
        write_app_config(&path, "{\"d\":4}").unwrap();
        let read = |n: &str| std::fs::read_to_string(dir.join("Claude").join(n)).unwrap();
        assert_eq!(read("cfg.json.sleap.bak.1"), "{\"a\":1}");
        assert_eq!(read("cfg.json.sleap.bak"), "{\"c\":3}");
        assert_eq!(read("cfg.json"), "{\"d\":4}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Why: a config may hold API keys (mode 600) or be a dotfiles link; editing it must keep both.
    #[cfg(unix)]
    #[test]
    fn write_app_config_keeps_the_mode_and_the_link() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("sleap-mcp-cfg-mode-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (real, link) = (dir.join("real.toml"), dir.join("config.toml"));
        std::fs::write(&real, "a").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o640)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_app_config(&link, "b").unwrap();
        assert!(link.is_symlink());
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "b");
        assert_eq!(std::fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o640);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Why: the helper reads the tool cache at any moment; it must be whole, valid JSON.
    #[test]
    fn tool_cache_is_written_whole_and_only_as_json() {
        let dir = std::env::temp_dir().join(format!("sleap-mcp-tools-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        write_tool_cache(&dir, r#"{"tools":[]}"#).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("mcp-tools.json")).unwrap(), r#"{"tools":[]}"#);
        assert!(write_tool_cache(&dir, "not json").is_err());
        assert!(write_tool_cache(&dir, "[1,2]").is_err());
        assert!(write_tool_cache(&dir, &format!("{{\"a\":\"{}\"}}", "x".repeat(MAX_TOOL_CACHE_BYTES))).is_err());
        // Unchanged by the refused writes, and no temp files left behind.
        assert_eq!(std::fs::read_to_string(dir.join("mcp-tools.json")).unwrap(), r#"{"tools":[]}"#);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Why: the extension command writes a fixed file; it must refuse anything that isn't a zip.
    #[test]
    fn install_extension_refuses_non_zip() {
        assert!(mcp_install_claude_extension(b"#!/bin/sh\nrm -rf ~".to_vec()).is_err());
    }

    // Why: the helper reads these on every message; a half-written file, or the new port with the old token, must not
    // be what it finds.
    #[test]
    fn connection_files_are_replaced_whole_token_first() {
        let dir = std::env::temp_dir().join(format!("sleap-mcp-conn-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let info = |port| McpInfo { port, url: format!("http://127.0.0.1:{port}/mcp") };
        write_connection_files(&dir, &info(1), "old").unwrap();
        // A helper that had the file open still reads the old text whole.
        let mut open = std::fs::File::open(dir.join(HEADERS_FILE)).unwrap();
        write_connection_files(&dir, &info(2), "new").unwrap();
        let mut seen = String::new();
        open.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, headers_json("old"));
        let ep = crate::mcp_shim::read_endpoint(&dir).unwrap();
        assert_eq!((ep.port, ep.auth.as_str()), (2, "Bearer new"));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no temp files left");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for f in [HEADERS_FILE, CONFIG_FILE] {
                assert_eq!(std::fs::metadata(dir.join(f)).unwrap().permissions().mode() & 0o777, 0o600);
            }
        }
        // The port file can't be written: the token was already.
        std::fs::remove_file(dir.join(CONFIG_FILE)).unwrap();
        std::fs::create_dir_all(dir.join(CONFIG_FILE).join("x")).unwrap();
        assert!(write_connection_files(&dir, &info(3), "newer").is_err());
        assert_eq!(std::fs::read_to_string(dir.join(HEADERS_FILE)).unwrap(), headers_json("newer"));
        drop(open);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn check(method: &str, host: Option<&str>, origin: Option<&str>, auth: Option<&str>) -> Verdict {
        check_request(method, "/mcp", host, origin, auth, TOKEN)
    }

    // Why: the endpoint must only answer this machine's AI agents, with the token.
    #[test]
    fn forwards_a_good_request() {
        assert_eq!(check("POST", Some("127.0.0.1:5555"), None, Some(AUTH)), Verdict::Forward);
        assert_eq!(check("POST", Some("localhost:5555"), None, Some(AUTH)), Verdict::Forward);
        assert_eq!(check("POST", Some("[::1]:5555"), None, Some(AUTH)), Verdict::Forward);
    }

    // Why: no token, no access — even from this machine.
    #[test]
    fn refuses_a_missing_or_wrong_token() {
        assert!(matches!(check("POST", Some("127.0.0.1:1"), None, None), Verdict::Reject(401, _)));
        assert!(matches!(check("POST", Some("127.0.0.1:1"), None, Some("Bearer nope")), Verdict::Reject(401, _)));
        assert!(matches!(check("POST", Some("127.0.0.1:1"), None, Some(TOKEN)), Verdict::Reject(401, _)));
    }

    // Why: a web page that rebinds its domain to 127.0.0.1 still sends its own Host/Origin.
    #[test]
    fn refuses_a_non_loopback_host_or_origin() {
        assert!(matches!(check("POST", Some("evil.com"), None, Some(AUTH)), Verdict::Reject(403, _)));
        assert!(matches!(check("POST", Some("evil.com:5555"), None, Some(AUTH)), Verdict::Reject(403, _)));
        assert!(matches!(check("POST", None, None, Some(AUTH)), Verdict::Reject(403, _)));
        assert!(matches!(
            check("POST", Some("127.0.0.1:1"), Some("https://evil.com"), Some(AUTH)),
            Verdict::Reject(403, _)
        ));
        assert!(matches!(check("POST", Some("127.0.0.1:1"), Some("null"), Some(AUTH)), Verdict::Reject(403, _)));
        assert_eq!(check("POST", Some("127.0.0.1:1"), Some("http://localhost:1420"), Some(AUTH)), Verdict::Forward);
    }

    // Why: only POST /mcp is served.
    #[test]
    fn refuses_other_paths_and_methods() {
        assert!(matches!(
            check_request("POST", "/other", Some("127.0.0.1:1"), None, Some(AUTH), TOKEN),
            Verdict::Reject(404, _)
        ));
        assert!(matches!(check("GET", Some("127.0.0.1:1"), None, Some(AUTH)), Verdict::Reject(405, _)));
        assert_eq!(check_request("POST", "/mcp?x=1", Some("127.0.0.1:1"), None, Some(AUTH), TOKEN), Verdict::Forward);
    }

    // Why: the token is new each launch (per bridge) and long and random; the port is never silently changed.
    #[test]
    fn tokens_are_per_launch_and_ports_stay_put() {
        let a = McpBridge::default();
        let b = McpBridge::default();
        assert_eq!(a.token().unwrap().len(), 64);
        assert_eq!(a.token().unwrap(), a.token().unwrap());
        assert_ne!(a.token().unwrap(), b.token().unwrap());
        assert_eq!(choose_port(Some(5555), false), Some(5555));
        assert_eq!(choose_port(Some(5555), true), None);
        assert_eq!(choose_port(None, false), None);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&headers_json("t")).unwrap()["Authorization"],
            "Bearer t"
        );
    }

    /// A fake window: answers each request with `reply(body)` (None = never answers).
    struct FakeWindow {
        bridge: Mutex<Option<Arc<McpBridge>>>,
        alive: AtomicBool,
        reply: fn(&RequestPayload) -> Option<Reply>,
        seen: Mutex<Vec<RequestPayload>>,
    }
    impl Deliver for FakeWindow {
        fn window_alive(&self, label: &str) -> bool {
            label == "main" && self.alive.load(Ordering::SeqCst)
        }
        fn deliver(&self, _label: &str, payload: RequestPayload) -> Result<(), String> {
            self.seen.lock().unwrap().push(payload.clone());
            if let Some(r) = (self.reply)(&payload) {
                let bridge = self.bridge.lock().unwrap().clone().unwrap();
                std::thread::spawn(move || bridge.respond(payload.id, r.body, r.session, r.status));
            }
            Ok(())
        }
    }

    fn setup(reply: fn(&RequestPayload) -> Option<Reply>) -> (Arc<McpBridge>, Arc<FakeWindow>, McpInfo) {
        let bridge = Arc::new(McpBridge::with_timeout(Duration::from_millis(300)));
        let win = Arc::new(FakeWindow {
            bridge: Mutex::new(Some(bridge.clone())),
            alive: AtomicBool::new(true),
            reply,
            seen: Mutex::new(Vec::new()),
        });
        let info = bridge.start(win.clone(), "main", None).unwrap();
        (bridge, win, info)
    }

    /// Send a raw HTTP request; returns the whole response text.
    fn post(port: u16, host: &str, auth: Option<&str>, extra: &str, body: &str) -> String {
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        let auth = auth.map(|a| format!("Authorization: {a}\r\n")).unwrap_or_default();
        write!(
            s,
            "POST /mcp HTTP/1.1\r\nHost: {host}\r\n{auth}{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    }

    fn echo(p: &RequestPayload) -> Option<Reply> {
        let session = if p.body.contains("initialize") { Some("s-1".to_string()) } else { None };
        let body = if p.body.contains("notifications/") { String::new() } else { format!("{{\"echo\":{}}}", p.body) };
        let status = if p.body.contains("unknown-session") { Some(404) } else { None };
        Some(Reply { body, session, status })
    }

    // Why: end to end through the real server, handle() and the window seam: a good request is answered.
    #[test]
    fn answers_through_the_window_and_returns_the_session() {
        let (bridge, win, info) = setup(echo);
        let token = bridge.token().unwrap();
        let host = format!("127.0.0.1:{}", info.port);
        let auth = format!("Bearer {token}");
        let out = post(info.port, &host, Some(&auth), "", r#"{"method":"initialize"}"#);
        assert!(out.starts_with("HTTP/1.1 200"), "{out}");
        assert!(out.contains(r#"{"echo":{"method":"initialize"}}"#));
        assert!(out.contains("Mcp-Session-Id: s-1"));
        // The client's session reaches the window; a notification gets 202.
        let out = post(info.port, &host, Some(&auth), "Mcp-Session-Id: s-1\r\n", r#"{"method":"notifications/x"}"#);
        assert!(out.starts_with("HTTP/1.1 202"), "{out}");
        assert_eq!(win.seen.lock().unwrap()[1].session.as_deref(), Some("s-1"));
        bridge.stop();
    }

    // Why: the token, Host and window checks must hold on the real server, not only in check_request.
    #[test]
    fn real_server_refuses_bad_requests_and_a_closed_window() {
        let (bridge, win, info) = setup(echo);
        let auth = format!("Bearer {}", bridge.token().unwrap());
        let host = format!("127.0.0.1:{}", info.port);
        let out = post(info.port, &host, None, "", "{}");
        assert!(out.starts_with("HTTP/1.1 401"), "{out}");
        assert!(out.contains("WWW-Authenticate: Bearer"));
        assert!(post(info.port, "evil.com", Some(&auth), "", "{}").starts_with("HTTP/1.1 403"));
        assert!(win.seen.lock().unwrap().is_empty());
        // The owner window closes: fail fast with 503, don't wait for the timeout.
        win.alive.store(false, Ordering::SeqCst);
        let t = std::time::Instant::now();
        let out = post(info.port, &host, Some(&auth), "", "{}");
        assert!(out.starts_with("HTTP/1.1 503"), "{out}");
        assert!(t.elapsed() < Duration::from_millis(250));
        assert!(!bridge.status(win.as_ref()).owner_alive);
        bridge.stop();
    }

    // Why: the window can say "unknown session" (404) so clients re-initialize, per the MCP spec.
    #[test]
    fn passes_the_windows_status_through() {
        let (bridge, _win, info) = setup(echo);
        let auth = format!("Bearer {}", bridge.token().unwrap());
        let out = post(info.port, &format!("127.0.0.1:{}", info.port), Some(&auth), "", r#"{"unknown-session":1}"#);
        assert!(out.starts_with("HTTP/1.1 404"), "{out}");
        bridge.stop();
    }

    // Why: SLEAP may only open AI agents' own install links, never an arbitrary URL.
    #[test]
    fn only_install_deeplinks_can_be_opened() {
        assert!(allowed_install_link("cursor://anysphere.cursor-deeplink/mcp/install?name=sleap&config=e30="));
        assert!(allowed_install_link("vscode:mcp/install?%7B%7D"));
        assert!(!allowed_install_link("https://evil.example/"));
        assert!(!allowed_install_link("file:///etc/passwd"));
        assert!(!allowed_install_link("vscode:mcp/install?a b"));
        assert!(!allowed_install_link("cursor://anysphere.cursor-deeplink/other?x"));
    }

    // Why: end to end — the sleap-mcp helper's HTTP client talks to the real bridge.
    #[test]
    fn the_helper_reaches_the_real_bridge() {
        let (bridge, _win, info) = setup(echo);
        let ep = crate::mcp_shim::Endpoint { port: info.port, auth: format!("Bearer {}", bridge.token().unwrap()) };
        let r = crate::mcp_shim::post(&ep, None, r#"{"method":"initialize"}"#).unwrap();
        assert_eq!(r.status, 200);
        assert_eq!(r.session.as_deref(), Some("s-1"));
        assert!(r.body.contains("echo"));
        let bad = crate::mcp_shim::Endpoint { port: info.port, auth: "Bearer nope".into() };
        assert!(crate::mcp_shim::post(&bad, None, "{}").is_err(), "a SLEAP with another token isn't the one the files name");
        bridge.stop();
        std::thread::sleep(Duration::from_millis(50));
        assert!(crate::mcp_shim::post(&ep, None, "{}").is_err());
    }

    // Why: the proof needs no token, so it must not answer web pages, or anything but a helper's nonce.
    #[test]
    fn proves_itself_only_to_local_callers_with_a_nonce() {
        let (bridge, win, info) = setup(echo);
        let get = |host: &str, extra: &str| {
            let mut s = std::net::TcpStream::connect(("127.0.0.1", info.port)).unwrap();
            write!(s, "GET /mcp/proof HTTP/1.1\r\nHost: {host}\r\n{extra}Connection: close\r\n\r\n").unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).unwrap();
            out
        };
        let nonce = "a".repeat(64);
        let ask = format!("Sleap-Mcp-Nonce: {nonce}\r\n");
        let out = get("127.0.0.1", &ask);
        assert!(out.starts_with("HTTP/1.1 200"), "{out}");
        assert!(out.contains(&crate::mcp_shim::server_proof(&bridge.token().unwrap(), info.port, &nonce)));
        assert!(!out.contains(&bridge.token().unwrap()));
        assert!(get("evil.com", &ask).starts_with("HTTP/1.1 403"));
        assert!(get("127.0.0.1", &format!("{ask}Origin: https://evil.com\r\n")).starts_with("HTTP/1.1 403"));
        assert!(get("127.0.0.1", "").starts_with("HTTP/1.1 400"));
        assert!(get("127.0.0.1", "Sleap-Mcp-Nonce: short\r\n").starts_with("HTTP/1.1 400"));
        assert!(win.seen.lock().unwrap().is_empty(), "the window isn't bothered");
        bridge.stop();
    }

    // Why: a runaway AI agent must not pile up requests (one thread each) while the window is busy.
    #[test]
    fn turns_requests_away_when_too_many_are_waiting() {
        let (bridge, win, info) = setup(echo);
        let auth = format!("Bearer {}", bridge.token().unwrap());
        let host = format!("127.0.0.1:{}", info.port);
        let mut waiting = Vec::new();
        for i in 0..MAX_PENDING as u64 {
            let (tx, rx) = mpsc::channel();
            bridge.pending.lock().unwrap().insert(u64::MAX - i, tx);
            waiting.push(rx);
        }
        let out = post(info.port, &host, Some(&auth), "", "{}");
        assert!(out.starts_with("HTTP/1.1 429"), "{out}");
        assert!(win.seen.lock().unwrap().is_empty());
        bridge.pending.lock().unwrap().remove(&u64::MAX);
        assert!(post(info.port, &host, Some(&auth), "", "{}").starts_with("HTTP/1.1 200"));
        bridge.stop();
    }

    // Why: a window that never answers must not hang an AI agent forever.
    #[test]
    fn times_out_when_the_window_doesnt_answer() {
        let (bridge, _win, info) = setup(|_| None);
        let auth = format!("Bearer {}", bridge.token().unwrap());
        let out = post(info.port, &format!("127.0.0.1:{}", info.port), Some(&auth), "", "{}");
        assert!(out.starts_with("HTTP/1.1 504"), "{out}");
        bridge.stop();
    }

    // Why: a taken port must fail with a clear message, not move somewhere AI agents don't know.
    #[test]
    fn a_taken_port_fails_visibly() {
        let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = taken.local_addr().unwrap().port();
        let bridge = McpBridge::default();
        let win: Arc<dyn Deliver> = Arc::new(FakeWindow {
            bridge: Mutex::new(None),
            alive: AtomicBool::new(true),
            reply: |_| None,
            seen: Mutex::new(Vec::new()),
        });
        let err = bridge.start(win, "main", Some(port)).unwrap_err();
        assert!(err.starts_with("PORT_IN_USE"), "{err}");
        assert!(err.contains(&port.to_string()));
    }

    // Why: once stopped, the next call must fail to connect; starting again re-targets the owner.
    #[test]
    fn stop_closes_the_port_and_start_retargets() {
        let (bridge, win, info) = setup(echo);
        let again = bridge.start(win.clone(), "main-2", None).unwrap();
        assert_eq!(again, info);
        assert_eq!(bridge.status(win.as_ref()).owner.as_deref(), Some("main-2"));
        bridge.stop();
        std::thread::sleep(Duration::from_millis(50));
        assert!(std::net::TcpStream::connect(("127.0.0.1", info.port)).is_err());
        assert!(!bridge.status(win.as_ref()).running);
    }
}
