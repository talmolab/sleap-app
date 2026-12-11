//! iroh QUIC transport for the desktop app's protocol v2 client.
//!
//! This is the dial-only counterpart to sleap-connect's worker-side iroh
//! endpoint (`sleap_connect/protocol_v1/iroh_transport.py`): it opens one
//! bidirectional QUIC control stream to a worker and forwards length-prefixed
//! UTF-8 JSON frames to/from the frontend's `WorkerClient` unchanged, plus a
//! separate bidirectional stream for range-reading result blobs and an
//! ephemeral reverse-bootstrap invite listener (for SLEAP-made `sleap-` codes).
//!
//! Security & relay configuration (Wave 1 hardening):
//! - Uses `presets::Minimal` + explicit custom `RelayMap` pointing at
//!   talmolab's Lightsail relays (`us.relay.sleap.ai`, `eu.relay.sleap.ai`)
//!   with shared `auth_token` (zero `presets::N0` / `dns.iroh.link`).
//! - Overridable via `SLEAP_CONNECT_RELAY_URL` / `SLEAP_CONNECT_RELAY_TOKEN`,
//!   and kill-switchable via `SLEAP_CONNECT_DISABLE_RELAY=1` or
//!   `/etc/sleap-connect/policy.toml`.
//! - Enforces strict frame-size caps BEFORE allocation, bounds concurrent
//!   invite handlers with a semaphore, caps blob range reads, validates custom
//!   `relay_url`s (HTTPS-only, non-private/loopback), binds `conn.remote_id()`
//!   onto `IrohPairInviteEvent::Offer`, and streams live QUIC path status
//!   (`"direct"` vs `"relayed"` + RTT) via `conn.paths_stream()`.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::StreamExt;
use iroh::{
    endpoint::{presets, Connection, ConnectionError, PathList, RecvStream, SendStream},
    Endpoint, EndpointAddr, PublicKey, RelayConfig, RelayMap, RelayMode, RelayUrl, TransportAddr,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use tauri::Emitter;
use tokio::sync::{oneshot, Mutex, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::{timeout, Duration};

/// Must match the worker's `sleap_connect/protocol_v1/iroh_transport.py::ALPN`
/// byte-for-byte (kept at `protocol-v1` so old/new peers negotiate `hello`
/// cleanly and display an upgrade prompt).
const ALPN: &[u8] = b"sleap-connect/protocol-v1";

/// Must match `sleap_connect/protocol_v1/pair_invite.py::PAIR_INVITE_ALPN`
/// byte-for-byte.
const PAIR_INVITE_ALPN: &[u8] = b"sleap-connect/pair-invite-v1";

/// Default talmolab Lightsail iroh relays (must match Wave 1 wire contract).
pub const DEFAULT_RELAY_URLS: &[&str] = &[
    "https://us.relay.sleap.ai/",
    "https://eu.relay.sleap.ai/",
];

/// Default shared access token for talmolab Lightsail relays (overridable via
/// `SLEAP_CONNECT_RELAY_TOKEN`).
pub const DEFAULT_RELAY_TOKEN: &str =
    "slp-relay-v1-a01c7dd95d5605c8e5e7c1e628e97337b106e824db61978b";

/// IT policy kill-switch path (matches `sleap-connect`).
const SYSTEM_POLICY_PATH: &str = "/etc/sleap-connect/policy.toml";

/// Max frame size on `PAIR_INVITE_ALPN` (64 KiB) — rejected BEFORE allocation.
const MAX_INVITE_FRAME_BYTES: usize = 64 * 1024;
/// Max frame size on control streams (64 MiB) — rejected BEFORE allocation.
const MAX_CONTROL_FRAME_BYTES: usize = 64 * 1024 * 1024;
/// Max JSON header frame size on blob streams (4 MiB).
const MAX_BLOB_HEADER_BYTES: usize = 4 * 1024 * 1024;
/// Max byte length for a single `iroh_blob_read_range` call (16 MiB).
const MAX_BLOB_RANGE_BYTES: u64 = 16 * 1024 * 1024;
/// Max concurrent incoming pairing invite tasks.
const MAX_CONCURRENT_INVITE_HANDLERS: usize = 4;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const PRIMARY_CONNECT_TIMEOUT_WITH_FALLBACK: Duration = Duration::from_secs(12);
const FALLBACK_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const INVITE_ONLINE_TIMEOUT: Duration = Duration::from_secs(6);
const INVITE_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const INVITE_OFFER_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// Wait up to 2 minutes for the user to click Approve/Decline on the pairing card.
const INVITE_REPLY_TIMEOUT: Duration = Duration::from_secs(120);
const INVITE_ACK_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrohDialTarget {
    node_id: String,
    relay_url: Option<String>,
    direct_addrs: Option<Vec<String>>,
}

/// Pushed to the frontend over the `on_message` IPC channel.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IrohClientEvent {
    Message {
        data: String,
    },
    PathChanged {
        path: String,
        rtt_ms: Option<u64>,
        relay_url: Option<String>,
    },
    /// The control stream ended. `code`/`reason` are the worker's QUIC
    /// `APPLICATION_CLOSE` (it closes with the same codes and reasons as over
    /// WebSocket, e.g. 1002 "proto.mismatch"); both are `None` when the
    /// connection ended any other way (our own close, a timeout, a reset).
    Closed {
        code: Option<u64>,
        reason: Option<String>,
    },
    Error {
        message: String,
    },
}

/// Global Tauri webview event payload for `"iroh-path-changed"`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IrohPathChangedPayload {
    pub conn_id: ConnId,
    pub path: String,
    pub rtt_ms: Option<u64>,
    pub relay_url: Option<String>,
}

pub type ConnId = u32;

struct IrohConn {
    owner: String,
    endpoint: Endpoint,
    connection: Connection,
    send: Arc<Mutex<SendStream>>,
    blob: Arc<Mutex<IrohBlobState>>,
    path_task: Option<JoinHandle<()>>,
}

impl IrohConn {
    async fn close(self) {
        if let Some(task) = self.path_task {
            task.abort();
        }
        self.connection.close(0u32.into(), b"client disconnect");
        self.endpoint.close().await;
    }
}

#[derive(Default)]
struct Registry {
    next_id: ConnId,
    conns: HashMap<ConnId, IrohConn>,
}

#[derive(Clone, Default)]
pub struct IrohClients(Arc<Mutex<Registry>>);

impl IrohClients {
    async fn add(
        &self,
        owner: String,
        endpoint: Endpoint,
        connection: Connection,
        send: SendStream,
        path_task: Option<JoinHandle<()>>,
    ) -> ConnId {
        let mut r = self.0.lock().await;
        r.next_id = r.next_id.wrapping_add(1).max(1);
        let id = r.next_id;
        r.conns.insert(
            id,
            IrohConn {
                owner,
                endpoint,
                connection,
                send: Arc::new(Mutex::new(send)),
                blob: Arc::new(Mutex::new(IrohBlobState::default())),
                path_task,
            },
        );
        id
    }

    async fn set_path_task(&self, id: ConnId, task: JoinHandle<()>) {
        let mut r = self.0.lock().await;
        if let Some(conn) = r.conns.get_mut(&id) {
            if let Some(old) = conn.path_task.replace(task) {
                old.abort();
            }
        } else {
            task.abort();
        }
    }

    async fn with_conn<T>(&self, id: ConnId, f: impl FnOnce(&IrohConn) -> T) -> Result<T, String> {
        let r = self.0.lock().await;
        r.conns
            .get(&id)
            .map(f)
            .ok_or_else(|| "Not connected to a worker over iroh".to_string())
    }

    async fn send(&self, id: ConnId, msg: &str) -> Result<(), String> {
        let send = self.with_conn(id, |c| c.send.clone()).await?;
        let mut send = send.lock().await;
        write_frame(&mut send, msg).await
    }

    async fn close(&self, id: ConnId) {
        let conn = self.0.lock().await.conns.remove(&id);
        if let Some(conn) = conn {
            conn.close().await;
        }
    }

    pub async fn close_owned_by(&self, owner: &str) {
        let owned: Vec<IrohConn> = {
            let mut r = self.0.lock().await;
            let ids: Vec<ConnId> = r
                .conns
                .iter()
                .filter(|(_, c)| c.owner == owner)
                .map(|(id, _)| *id)
                .collect();
            ids.iter().filter_map(|id| r.conns.remove(id)).collect()
        };
        for conn in owned {
            conn.close().await;
        }
    }
}

#[derive(Debug, Default)]
pub struct IrohBlobState {
    #[allow(dead_code)]
    sha256: Option<String>,
    send: Option<SendStream>,
    recv: Option<RecvStream>,
}

// ── Relay Validation & Lightsail Relay Configuration ─────────────

fn is_disallowed_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        // Shared address space / CGNAT (100.64.0.0/10)
        || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
        // Current network (0.0.0.0/8)
        || octets[0] == 0
}

fn is_disallowed_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_disallowed_ipv4(v4);
    }
    let segs = ip.segments();
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        // Unique local (fc00::/7)
        || (segs[0] & 0xfe00) == 0xfc00
        // Link-local unicast (fe80::/10)
        || (segs[0] & 0xffc0) == 0xfe80
        // Site-local deprecated (fec0::/10)
        || (segs[0] & 0xffc0) == 0xfec0
}

fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_disallowed_ipv4(v4),
        IpAddr::V6(v6) => is_disallowed_ipv6(v6),
    }
}

/// Validate a custom `relay_url` before dialing.
/// Unless `allow_insecure_for_tests` is true, requires `https://`, forbids
/// userinfo, and rejects localhost, loopback, private, link-local, and
/// non-global IP literals.
pub fn validate_relay_url(raw: &str, allow_insecure_for_tests: bool) -> Result<RelayUrl, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("relay_url cannot be empty".to_string());
    }
    let parsed =
        url::Url::parse(trimmed).map_err(|e| format!("Invalid relay_url '{trimmed}': {e}"))?;

    if !allow_insecure_for_tests {
        if parsed.scheme() != "https" {
            return Err(format!(
                "relay_url must use https:// scheme (got '{}')",
                parsed.scheme()
            ));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("relay_url must not contain credentials/userinfo".to_string());
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| "relay_url is missing host".to_string())?;
        let lower = host.trim_end_matches('.').to_ascii_lowercase();
        if lower == "localhost"
            || lower.ends_with(".localhost")
            || lower.ends_with(".local")
            || lower.ends_with(".internal")
        {
            return Err(format!(
                "relay_url host '{host}' is local/internal and not allowed"
            ));
        }
        match parsed.host() {
            Some(url::Host::Ipv4(v4)) if is_disallowed_ipv4(v4) => {
                return Err(format!(
                    "relay_url IP '{v4}' is loopback/private/link-local and not allowed"
                ));
            }
            Some(url::Host::Ipv6(v6)) if is_disallowed_ipv6(v6) => {
                return Err(format!(
                    "relay_url IP '{v6}' is loopback/private/link-local and not allowed"
                ));
            }
            Some(url::Host::Domain(d)) => {
                // Defensive check in case a bracketless IP literal slipped through.
                if let Ok(ip) = d.parse::<IpAddr>() {
                    if is_disallowed_ip(ip) {
                        return Err(format!(
                            "relay_url IP '{ip}' is loopback/private/link-local and not allowed"
                        ));
                    }
                }
            }
            None => return Err("relay_url is missing host".to_string()),
            _ => {}
        }
    }

    trimmed
        .parse::<RelayUrl>()
        .map_err(|e| format!("Invalid relay_url '{trimmed}': {e}"))
}

fn policy_disables_relay(policy_path: &Path) -> bool {
    let Ok(content) = std::fs::read_to_string(policy_path) else {
        return false;
    };
    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if let Some((k, v)) = line.split_once('=') {
            if k.trim() == "disable_relay" && v.trim().eq_ignore_ascii_case("true") {
                return true;
            }
        }
    }
    false
}

fn env_is_truthy(val: Option<&str>) -> bool {
    matches!(
        val.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

/// Pure relay resolver (testable without mutating process env).
fn resolve_relay_config_with(
    disable_relay_env: Option<&str>,
    relay_url_env: Option<&str>,
    relay_token_env: Option<&str>,
    allow_insecure_env: Option<&str>,
    policy_path: &Path,
) -> Result<(RelayMode, Vec<RelayUrl>), String> {
    if env_is_truthy(disable_relay_env) || policy_disables_relay(policy_path) {
        return Ok((RelayMode::Disabled, Vec::new()));
    }

    let allow_insecure = env_is_truthy(allow_insecure_env);

    let raw_urls: Vec<String> = match relay_url_env.map(str::trim).filter(|s| !s.is_empty()) {
        Some(list) => list
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect(),
        None => DEFAULT_RELAY_URLS.iter().map(|s| (*s).to_string()).collect(),
    };

    if raw_urls.is_empty() {
        return Ok((RelayMode::Disabled, Vec::new()));
    }

    let mut urls = Vec::with_capacity(raw_urls.len());
    for raw in &raw_urls {
        urls.push(validate_relay_url(raw, allow_insecure)?);
    }

    let token: Option<String> = match relay_token_env {
        Some(t) if t.trim().is_empty() => None,
        Some(t) => Some(t.trim().to_string()),
        None => Some(DEFAULT_RELAY_TOKEN.to_string()),
    };

    // Use `RelayConfig::from(url)` so QUIC Address Discovery (UDP 7842) stays
    // enabled for NAT traversal / direct UDP hole-punching with our Lightsail relays.
    let mut relay_map = RelayMap::from_iter(urls.iter().cloned().map(RelayConfig::from));
    if let Some(tok) = token {
        relay_map = relay_map.with_auth_token(tok);
    }

    Ok((RelayMode::Custom(relay_map), urls))
}

fn resolve_relay_config() -> Result<(RelayMode, Vec<RelayUrl>), String> {
    let disable = std::env::var("SLEAP_CONNECT_DISABLE_RELAY").ok();
    let urls = std::env::var("SLEAP_CONNECT_RELAY_URL").ok();
    let token = std::env::var("SLEAP_CONNECT_RELAY_TOKEN").ok();
    let allow_insecure = std::env::var("SLEAP_CONNECT_ALLOW_INSECURE_RELAY").ok();
    resolve_relay_config_with(
        disable.as_deref(),
        urls.as_deref(),
        token.as_deref(),
        allow_insecure.as_deref(),
        Path::new(SYSTEM_POLICY_PATH),
    )
}

fn decode_node_id(node_id: &str) -> Result<PublicKey, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(node_id)
        .map_err(|e| format!("Invalid node_id (not base64url): {e}"))?;
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|v: Vec<u8>| format!("node_id must decode to 32 bytes, got {}", v.len()))?;
    PublicKey::from_bytes(&arr).map_err(|e| format!("Invalid node_id (not an Ed25519 key): {e}"))
}

fn build_endpoint_addr_with_policy(
    target: &IrohDialTarget,
    allow_insecure_relay: bool,
) -> Result<EndpointAddr, String> {
    let id = decode_node_id(&target.node_id)?;
    let mut addr = EndpointAddr::new(id);
    if let Some(relay) = &target.relay_url {
        let relay_url = validate_relay_url(relay, allow_insecure_relay)?;
        addr = addr.with_relay_url(relay_url);
    }
    for a in target.direct_addrs.iter().flatten() {
        let sock: SocketAddr = a
            .parse()
            .map_err(|e| format!("Invalid direct address '{a}': {e}"))?;
        addr = addr.with_ip_addr(sock);
    }
    Ok(addr)
}

fn build_endpoint_addr(target: &IrohDialTarget) -> Result<EndpointAddr, String> {
    let allow_insecure = env_is_truthy(
        std::env::var("SLEAP_CONNECT_ALLOW_INSECURE_RELAY")
            .ok()
            .as_deref(),
    );
    build_endpoint_addr_with_policy(target, allow_insecure)
}

/// Builds the ordered list of `EndpointAddr` candidates to dial for a worker:
/// 1. Primary address (using `target.relay_url` + `direct_addrs`, or direct-only).
/// 2. Fallback addresses across configured Lightsail relays if the worker moved
///    between regions (e.g., US <-> EU) or if no relay URL was embedded yet.
fn build_dial_candidates(
    primary: EndpointAddr,
    configured_relays: &[RelayUrl],
) -> Vec<EndpointAddr> {
    let mut candidates = Vec::new();
    let primary_relay = primary.relay_urls().next().cloned();
    let direct_addrs: Vec<SocketAddr> = primary.ip_addrs().copied().collect();
    let id = primary.id;

    // If primary has at least a relay or direct addr, try it first.
    if primary_relay.is_some() || !direct_addrs.is_empty() {
        candidates.push(primary);
    }

    for relay in configured_relays {
        if primary_relay.as_ref() == Some(relay) {
            continue;
        }
        let mut alt = EndpointAddr::new(id).with_relay_url(relay.clone());
        for sock in &direct_addrs {
            alt = alt.with_ip_addr(*sock);
        }
        candidates.push(alt);
    }

    if candidates.is_empty() {
        candidates.push(EndpointAddr::new(id));
    }

    candidates
}

// ── Live QUIC Path Classification ────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
struct PathClassification {
    path: &'static str,
    rtt_ms: Option<u64>,
    relay_url: Option<String>,
}

fn classify_paths(paths: &PathList<'_>) -> PathClassification {
    // Prefer the actively selected transmission path when present.
    if let Some(selected) = paths.iter().find(|p| p.is_selected()) {
        let rtt_ms = Some(selected.rtt().as_millis() as u64);
        if selected.is_ip() {
            return PathClassification {
                path: "direct",
                rtt_ms,
                relay_url: None,
            };
        }
        if selected.is_relay() {
            let relay_url = match selected.remote_addr() {
                TransportAddr::Relay(url) => Some(url.to_string()),
                _ => None,
            };
            return PathClassification {
                path: "relayed",
                rtt_ms,
                relay_url,
            };
        }
    }

    // Fallback: inspect any open path if no selected path is flagged yet.
    if let Some(direct) = paths.iter().find(|p| p.is_ip()) {
        return PathClassification {
            path: "direct",
            rtt_ms: Some(direct.rtt().as_millis() as u64),
            relay_url: None,
        };
    }
    if let Some(relayed) = paths.iter().find(|p| p.is_relay()) {
        let relay_url = match relayed.remote_addr() {
            TransportAddr::Relay(url) => Some(url.to_string()),
            _ => None,
        };
        return PathClassification {
            path: "relayed",
            rtt_ms: Some(relayed.rtt().as_millis() as u64),
            relay_url,
        };
    }

    PathClassification {
        path: "connecting",
        rtt_ms: None,
        relay_url: None,
    }
}

fn spawn_path_watcher<F>(connection: Connection, emit: F) -> JoinHandle<()>
where
    F: Fn(PathClassification) + Send + 'static,
{
    tokio::spawn(async move {
        let mut last_path: Option<&'static str> = None;
        let mut last_relay: Option<Option<String>> = None;
        let mut last_rtt: Option<Option<u64>> = None;

        let mut stream = connection.paths_stream();
        while let Some(paths) = stream.next().await {
            let next = classify_paths(&paths);
            let path_changed = last_path != Some(next.path)
                || last_relay.as_ref() != Some(&next.relay_url);
            let rtt_changed = match (last_rtt.flatten(), next.rtt_ms) {
                (None, Some(_)) | (Some(_), None) => true,
                (Some(prev), Some(curr)) => prev.abs_diff(curr) >= 10,
                (None, None) => false,
            };
            if path_changed || rtt_changed {
                last_path = Some(next.path);
                last_relay = Some(next.relay_url.clone());
                last_rtt = Some(next.rtt_ms);
                emit(next);
            }
        }
    })
}

// ── Connect Command ──────────────────────────────────────────────

async fn dial_with_mode(
    candidates: Vec<EndpointAddr>,
    relay_mode: RelayMode,
) -> Result<(Endpoint, Connection, SendStream, RecvStream), String> {
    let endpoint = Endpoint::builder(presets::Minimal)
        .relay_mode(relay_mode)
        .bind()
        .await
        .map_err(|e| format!("Failed to bind iroh endpoint: {e}"))?;

    let has_fallbacks = candidates.len() > 1;
    let mut last_err = "iroh connect failed: no dial candidates".to_string();
    let mut connected: Option<Connection> = None;

    for (idx, candidate) in candidates.into_iter().enumerate() {
        let attempt_timeout = if !has_fallbacks {
            CONNECT_TIMEOUT
        } else if idx == 0 {
            PRIMARY_CONNECT_TIMEOUT_WITH_FALLBACK
        } else {
            FALLBACK_CONNECT_TIMEOUT
        };

        match timeout(attempt_timeout, endpoint.connect(candidate, ALPN)).await {
            Ok(Ok(conn)) => {
                connected = Some(conn);
                break;
            }
            Ok(Err(e)) => {
                last_err = format!("iroh connect failed: {e}");
            }
            Err(_) => {
                last_err = format!("iroh connect timed out ({}s)", attempt_timeout.as_secs());
            }
        }
    }

    let Some(connection) = connected else {
        endpoint.close().await;
        return Err(last_err);
    };

    let (send, recv) = match connection.open_bi().await {
        Ok(streams) => streams,
        Err(e) => {
            endpoint.close().await;
            return Err(format!("Failed to open iroh stream: {e}"));
        }
    };

    Ok((endpoint, connection, send, recv))
}

#[tauri::command]
pub async fn iroh_connect<R: tauri::Runtime>(
    target: IrohDialTarget,
    on_message: tauri::ipc::Channel<IrohClientEvent>,
    webview: tauri::Webview<R>,
    clients: tauri::State<'_, IrohClients>,
) -> Result<ConnId, String> {
    let primary_addr = build_endpoint_addr(&target)?;
    let (relay_mode, configured_relays) = resolve_relay_config()?;
    let candidates = build_dial_candidates(primary_addr, &configured_relays);

    let (endpoint, connection, send, recv) = dial_with_mode(candidates, relay_mode).await?;

    let id = clients
        .add(
            webview.label().to_string(),
            endpoint,
            connection.clone(),
            send,
            None,
        )
        .await;

    let reader_connection = connection.clone();
    let path_channel = on_message.clone();
    let path_webview = webview.clone();
    let path_task = spawn_path_watcher(connection, move |info| {
        let _ = path_channel.send(IrohClientEvent::PathChanged {
            path: info.path.to_string(),
            rtt_ms: info.rtt_ms,
            relay_url: info.relay_url.clone(),
        });
        let _ = path_webview.emit(
            "iroh-path-changed",
            IrohPathChangedPayload {
                conn_id: id,
                path: info.path.to_string(),
                rtt_ms: info.rtt_ms,
                relay_url: info.relay_url,
            },
        );
    });
    clients.set_path_task(id, path_task).await;

    spawn_reader(
        recv,
        reader_connection,
        on_message,
        clients.inner().clone(),
        id,
    );
    Ok(id)
}

async fn write_frame(send: &mut SendStream, text: &str) -> Result<(), String> {
    let payload = text.as_bytes();
    let len: u32 = payload
        .len()
        .try_into()
        .map_err(|_| "Frame too large for 32-bit length prefix".to_string())?;
    send.write_all(&len.to_be_bytes())
        .await
        .map_err(|e| format!("iroh send (length prefix) failed: {e}"))?;
    send.write_all(payload)
        .await
        .map_err(|e| format!("iroh send failed: {e}"))
}

/// Reads one length-prefixed UTF-8 frame, enforcing `max_bytes` BEFORE
/// allocating the payload buffer so a hostile peer cannot trigger OOM with a
/// forged 4-byte length prefix.
async fn read_frame(recv: &mut RecvStream, max_bytes: usize) -> Result<Option<String>, String> {
    let mut header = [0u8; 4];
    if recv.read_exact(&mut header).await.is_err() {
        return Ok(None);
    }
    let len = u32::from_be_bytes(header) as usize;
    if len > max_bytes {
        return Err(format!(
            "Incoming iroh frame length ({len} bytes) exceeds maximum allowed ({max_bytes} bytes)"
        ));
    }
    let mut payload = vec![0u8; len];
    if recv.read_exact(&mut payload).await.is_err() {
        return Ok(None);
    }
    String::from_utf8(payload)
        .map(Some)
        .map_err(|e| format!("Received non-UTF-8 frame: {e}"))
}

/// How long the reader waits, after the control stream ends, for the
/// connection-level close that says why (the stream can end a moment before
/// the peer's `APPLICATION_CLOSE` is processed).
const PEER_CLOSE_GRACE: Duration = Duration::from_millis(250);

/// The worker's close code and reason, if `err` is its `APPLICATION_CLOSE`.
/// The reason is decoded lossily and is untrusted text (the frontend
/// sanitises and length-caps it before showing it).
fn peer_close_info(err: Option<&ConnectionError>) -> (Option<u64>, Option<String>) {
    match err {
        Some(ConnectionError::ApplicationClosed(close)) => (
            Some(close.error_code.into_inner()),
            Some(String::from_utf8_lossy(&close.reason).into_owned()),
        ),
        _ => (None, None),
    }
}

/// Why `connection` closed, waiting briefly if it hasn't yet. Must run
/// before the registry closes the connection locally, which would otherwise
/// record `LocallyClosed` instead of the peer's reason.
async fn peer_close_reason(connection: &Connection) -> Option<ConnectionError> {
    match connection.close_reason() {
        Some(err) => Some(err),
        None => timeout(PEER_CLOSE_GRACE, connection.closed()).await.ok(),
    }
}

fn spawn_reader(
    mut recv: RecvStream,
    connection: Connection,
    on_message: tauri::ipc::Channel<IrohClientEvent>,
    clients: IrohClients,
    id: ConnId,
) {
    tokio::spawn(async move {
        loop {
            match read_frame(&mut recv, MAX_CONTROL_FRAME_BYTES).await {
                Ok(Some(text)) => {
                    if on_message
                        .send(IrohClientEvent::Message { data: text })
                        .is_err()
                    {
                        break;
                    }
                }
                Ok(None) => break,
                Err(message) => {
                    let _ = on_message.send(IrohClientEvent::Error { message });
                    break;
                }
            }
        }
        let (code, reason) = peer_close_info(peer_close_reason(&connection).await.as_ref());
        clients.close(id).await;
        let _ = on_message.send(IrohClientEvent::Closed { code, reason });
    });
}

// ── Send & Disconnect Commands ───────────────────────────────────

#[tauri::command]
pub async fn iroh_send(
    conn_id: ConnId,
    msg: String,
    clients: tauri::State<'_, IrohClients>,
) -> Result<(), String> {
    clients.send(conn_id, &msg).await
}

#[tauri::command]
pub async fn iroh_disconnect(
    conn_id: ConnId,
    clients: tauri::State<'_, IrohClients>,
) -> Result<(), String> {
    clients.close(conn_id).await;
    Ok(())
}

// ── Blob Commands (item 2.4) ─────────────────────────────────────

#[derive(Deserialize)]
struct BlobHeader {
    ok: bool,
    size: Option<u64>,
    error: Option<String>,
    #[serde(rename = "chunkSize")]
    chunk_size: Option<u64>,
    #[serde(rename = "chunkHashes")]
    chunk_hashes: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
pub struct IrohBlobOpenResult {
    size: u64,
    #[serde(rename = "chunkSize")]
    chunk_size: u64,
    #[serde(rename = "chunkHashes")]
    chunk_hashes: Vec<String>,
}

async fn open_blob_stream(
    connection: Connection,
    sha256: String,
) -> Result<(IrohBlobOpenResult, IrohBlobState), String> {
    let (mut send, mut recv) = connection
        .open_bi()
        .await
        .map_err(|e| format!("Failed to open blob stream: {e}"))?;

    write_frame(&mut send, &serde_json::json!({ "sha256": sha256 }).to_string()).await?;
    let header_text = read_frame(&mut recv, MAX_BLOB_HEADER_BYTES)
        .await?
        .ok_or("Worker closed the blob stream before replying")?;
    let header: BlobHeader = serde_json::from_str(&header_text)
        .map_err(|e| format!("Malformed blob response header: {e}"))?;
    if !header.ok {
        return Err(header.error.unwrap_or_else(|| "blob open failed".into()));
    }
    let size = header.size.ok_or("Response missing size")?;
    let chunk_size = header.chunk_size.ok_or("Response missing chunkSize")?;
    if chunk_size == 0 {
        return Err("Worker returned invalid chunkSize 0".to_string());
    }
    let chunk_hashes = header.chunk_hashes.ok_or("Response missing chunkHashes")?;

    let result = IrohBlobOpenResult {
        size,
        chunk_size,
        chunk_hashes,
    };
    let state = IrohBlobState {
        sha256: Some(sha256),
        send: Some(send),
        recv: Some(recv),
    };
    Ok((result, state))
}

#[tauri::command]
pub async fn iroh_blob_open(
    conn_id: ConnId,
    sha256: String,
    clients: tauri::State<'_, IrohClients>,
) -> Result<IrohBlobOpenResult, String> {
    let (connection, blob) = clients
        .with_conn(conn_id, |c| (c.connection.clone(), c.blob.clone()))
        .await?;
    let (result, state) = open_blob_stream(connection, sha256).await?;
    *blob.lock().await = state;
    Ok(result)
}

async fn read_blob_range(
    state: &mut IrohBlobState,
    offset: u64,
    length: u64,
) -> Result<Vec<u8>, String> {
    if length == 0 {
        return Ok(Vec::new());
    }
    if length > MAX_BLOB_RANGE_BYTES {
        return Err(format!(
            "Requested blob range length ({length} bytes) exceeds maximum allowed ({MAX_BLOB_RANGE_BYTES} bytes)"
        ));
    }

    let IrohBlobState { send, recv, .. } = state;
    let send = send
        .as_mut()
        .ok_or("No blob stream open — call iroh_blob_open first")?;
    let recv = recv
        .as_mut()
        .ok_or("No blob stream open — call iroh_blob_open first")?;

    write_frame(
        send,
        &serde_json::json!({ "offset": offset, "length": length }).to_string(),
    )
    .await?;
    let header_text = read_frame(recv, MAX_BLOB_HEADER_BYTES)
        .await?
        .ok_or("Worker closed the blob stream mid-read")?;
    let header: BlobHeader = serde_json::from_str(&header_text)
        .map_err(|e| format!("Malformed blob response header: {e}"))?;
    if !header.ok {
        return Err(header.error.unwrap_or_else(|| "blob read failed".into()));
    }
    let resp_size = header.size.ok_or("Response missing size")?;
    if resp_size > length {
        return Err(format!(
            "Worker returned blob chunk size ({resp_size} bytes) exceeding requested length ({length} bytes)"
        ));
    }
    let mut buf = vec![0u8; resp_size as usize];
    recv.read_exact(&mut buf)
        .await
        .map_err(|e| format!("Failed to read blob body: {e}"))?;
    Ok(buf)
}

#[tauri::command]
pub async fn iroh_blob_read_range(
    conn_id: ConnId,
    offset: u64,
    length: u64,
    clients: tauri::State<'_, IrohClients>,
) -> Result<Vec<u8>, String> {
    let blob = clients.with_conn(conn_id, |c| c.blob.clone()).await?;
    let mut b = blob.lock().await;
    read_blob_range(&mut b, offset, length).await
}

#[tauri::command]
pub async fn iroh_blob_close(
    conn_id: ConnId,
    clients: tauri::State<'_, IrohClients>,
) -> Result<(), String> {
    let Ok(blob) = clients.with_conn(conn_id, |c| c.blob.clone()).await else {
        return Ok(());
    };
    let mut b = blob.lock().await;
    if let Some(mut send) = b.send.take() {
        let _ = send.finish();
    }
    b.recv = None;
    b.sha256 = None;
    Ok(())
}

// ── Reverse-Bootstrap Pairing Invite Listener (SLEAP-made codes) ───────────

pub type InviteSessionId = u32;
pub type InviteOfferId = u32;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IrohPairInviteStartResult {
    pub session_id: InviteSessionId,
    pub app_iroh_id: String,
    pub relay_url: Option<String>,
    pub direct_addrs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IrohPairInviteEvent {
    Offer {
        offer_id: InviteOfferId,
        /// Authenticated QUIC peer identity (`conn.remote_id()`, base64url 32-byte Ed25519 key).
        /// Frontend MUST assert `remote_node_id === offer.worker_node_id`.
        remote_node_id: String,
        payload: String,
    },
    Ack {
        offer_id: InviteOfferId,
        payload: String,
    },
    Closed {
        offer_id: InviteOfferId,
    },
    Error {
        message: String,
    },
}

struct InviteSession {
    owner: String,
    endpoint: Endpoint,
    accept_task: JoinHandle<()>,
    pending_offers: Arc<Mutex<HashMap<InviteOfferId, oneshot::Sender<String>>>>,
}

impl InviteSession {
    async fn close(self) {
        self.accept_task.abort();
        self.pending_offers.lock().await.clear();
        self.endpoint.close().await;
    }
}

#[derive(Default)]
struct InviteRegistry {
    next_session_id: InviteSessionId,
    sessions: HashMap<InviteSessionId, InviteSession>,
}

#[derive(Clone, Default)]
pub struct IrohPairInvites(Arc<Mutex<InviteRegistry>>);

impl IrohPairInvites {
    async fn add(
        &self,
        owner: String,
        endpoint: Endpoint,
        accept_task: JoinHandle<()>,
        pending_offers: Arc<Mutex<HashMap<InviteOfferId, oneshot::Sender<String>>>>,
    ) -> InviteSessionId {
        let mut r = self.0.lock().await;
        r.next_session_id = r.next_session_id.wrapping_add(1).max(1);
        let id = r.next_session_id;
        r.sessions.insert(
            id,
            InviteSession {
                owner,
                endpoint,
                accept_task,
                pending_offers,
            },
        );
        id
    }

    pub async fn reply(
        &self,
        session_id: InviteSessionId,
        offer_id: InviteOfferId,
        reply_json: String,
    ) -> Result<(), String> {
        let pending = {
            let r = self.0.lock().await;
            r.sessions
                .get(&session_id)
                .map(|s| s.pending_offers.clone())
                .ok_or_else(|| "Pairing invite session is no longer active".to_string())?
        };
        let tx = pending
            .lock()
            .await
            .remove(&offer_id)
            .ok_or_else(|| "Pairing offer already completed or timed out".to_string())?;
        tx.send(reply_json)
            .map_err(|_| "Pairing connection closed before reply could be sent".to_string())
    }

    pub async fn cancel(&self, session_id: InviteSessionId) {
        let session = self.0.lock().await.sessions.remove(&session_id);
        if let Some(session) = session {
            session.close().await;
        }
    }

    pub async fn close_owned_by(&self, owner: &str) {
        let owned: Vec<InviteSession> = {
            let mut r = self.0.lock().await;
            let ids: Vec<InviteSessionId> = r
                .sessions
                .iter()
                .filter(|(_, s)| s.owner == owner)
                .map(|(id, _)| *id)
                .collect();
            ids.iter().filter_map(|id| r.sessions.remove(id)).collect()
        };
        for session in owned {
            session.close().await;
        }
    }
}

async fn start_invite_listener<F>(
    invites: &IrohPairInvites,
    owner: String,
    relay_mode: RelayMode,
    wait_online: bool,
    emit: F,
) -> Result<IrohPairInviteStartResult, String>
where
    F: Fn(IrohPairInviteEvent) + Send + Sync + 'static,
{
    let endpoint = Endpoint::builder(presets::Minimal)
        .relay_mode(relay_mode)
        .alpns(vec![PAIR_INVITE_ALPN.to_vec()])
        .bind()
        .await
        .map_err(|e| format!("Failed to bind iroh invite endpoint: {e}"))?;

    if wait_online {
        let _ = timeout(INVITE_ONLINE_TIMEOUT, endpoint.online()).await;
    }

    let addr = endpoint.addr();
    let app_iroh_id = URL_SAFE_NO_PAD.encode(endpoint.id().as_bytes());
    let relay_url = addr.relay_urls().next().map(|u| u.to_string());
    let direct_addrs: Vec<String> = addr.ip_addrs().map(|a| a.to_string()).collect();

    let pending_offers: Arc<Mutex<HashMap<InviteOfferId, oneshot::Sender<String>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let emit = Arc::new(emit);
    let ep_clone = endpoint.clone();
    let pending_clone = pending_offers.clone();
    let concurrency_limit = Arc::new(Semaphore::new(MAX_CONCURRENT_INVITE_HANDLERS));

    let accept_task = tokio::spawn(async move {
        let mut next_offer_id: InviteOfferId = 0;
        while let Some(incoming) = ep_clone.accept().await {
            let Ok(permit) = concurrency_limit.clone().try_acquire_owned() else {
                // Bounded concurrent invite tasks (max 4): drop excess connections
                // immediately so slowloris or flood peers cannot exhaust resources.
                drop(incoming);
                continue;
            };

            next_offer_id = next_offer_id.wrapping_add(1).max(1);
            let offer_id = next_offer_id;
            let pending = pending_clone.clone();
            let emit = emit.clone();

            tokio::spawn(async move {
                let _permit = permit;
                let connecting = match incoming.accept() {
                    Ok(c) => c,
                    Err(e) => {
                        emit(IrohPairInviteEvent::Error {
                            message: format!("Invite incoming accept failed: {e}"),
                        });
                        return;
                    }
                };
                let conn = match timeout(INVITE_HANDSHAKE_TIMEOUT, connecting).await {
                    Ok(Ok(c)) => c,
                    Ok(Err(e)) => {
                        emit(IrohPairInviteEvent::Error {
                            message: format!("Invite QUIC handshake failed: {e}"),
                        });
                        return;
                    }
                    Err(_) => {
                        emit(IrohPairInviteEvent::Closed { offer_id });
                        return;
                    }
                };
                let remote_node_id = URL_SAFE_NO_PAD.encode(conn.remote_id().as_bytes());

                let (mut send, mut recv) = match timeout(INVITE_HANDSHAKE_TIMEOUT, conn.accept_bi())
                    .await
                {
                    Ok(Ok(s)) => s,
                    Ok(Err(e)) => {
                        emit(IrohPairInviteEvent::Error {
                            message: format!("Invite stream accept failed: {e}"),
                        });
                        return;
                    }
                    Err(_) => {
                        emit(IrohPairInviteEvent::Closed { offer_id });
                        return;
                    }
                };

                let offer_payload = match timeout(
                    INVITE_OFFER_READ_TIMEOUT,
                    read_frame(&mut recv, MAX_INVITE_FRAME_BYTES),
                )
                .await
                {
                    Ok(Ok(Some(text))) => text,
                    Ok(Ok(None)) => {
                        emit(IrohPairInviteEvent::Closed { offer_id });
                        return;
                    }
                    Ok(Err(message)) => {
                        emit(IrohPairInviteEvent::Error { message });
                        return;
                    }
                    Err(_) => {
                        emit(IrohPairInviteEvent::Closed { offer_id });
                        return;
                    }
                };

                let (tx, rx) = oneshot::channel::<String>();
                pending.lock().await.insert(offer_id, tx);
                emit(IrohPairInviteEvent::Offer {
                    offer_id,
                    remote_node_id,
                    payload: offer_payload,
                });

                let reply_json = match timeout(INVITE_REPLY_TIMEOUT, rx).await {
                    Ok(Ok(r)) => r,
                    _ => {
                        pending.lock().await.remove(&offer_id);
                        emit(IrohPairInviteEvent::Closed { offer_id });
                        return;
                    }
                };

                if let Err(message) = write_frame(&mut send, &reply_json).await {
                    emit(IrohPairInviteEvent::Error { message });
                    return;
                }

                let is_accept = serde_json::from_str::<serde_json::Value>(&reply_json)
                    .ok()
                    .and_then(|v| {
                        v.get("type")
                            .and_then(|t| t.as_str())
                            .map(|s| s == "invite.accept")
                    })
                    .unwrap_or(false);

                if is_accept {
                    match timeout(
                        INVITE_ACK_TIMEOUT,
                        read_frame(&mut recv, MAX_INVITE_FRAME_BYTES),
                    )
                    .await
                    {
                        Ok(Ok(Some(payload))) => {
                            emit(IrohPairInviteEvent::Ack { offer_id, payload });
                        }
                        Ok(Ok(None)) | Err(_) => {
                            emit(IrohPairInviteEvent::Closed { offer_id });
                        }
                        Ok(Err(message)) => {
                            emit(IrohPairInviteEvent::Error { message });
                        }
                    }
                    let _ = send.finish();
                } else {
                    let _ = send.finish();
                    let _ = timeout(
                        Duration::from_secs(2),
                        read_frame(&mut recv, MAX_INVITE_FRAME_BYTES),
                    )
                    .await;
                    emit(IrohPairInviteEvent::Closed { offer_id });
                }
            });
        }
    });

    let session_id = invites
        .add(owner, endpoint, accept_task, pending_offers)
        .await;

    Ok(IrohPairInviteStartResult {
        session_id,
        app_iroh_id,
        relay_url,
        direct_addrs,
    })
}

#[tauri::command]
pub async fn iroh_pair_invite_start<R: tauri::Runtime>(
    on_event: tauri::ipc::Channel<IrohPairInviteEvent>,
    webview: tauri::Webview<R>,
    invites: tauri::State<'_, IrohPairInvites>,
) -> Result<IrohPairInviteStartResult, String> {
    let (relay_mode, _) = resolve_relay_config()?;
    let wait_online = !matches!(relay_mode, RelayMode::Disabled);
    start_invite_listener(
        invites.inner(),
        webview.label().to_string(),
        relay_mode,
        wait_online,
        move |event| {
            let _ = on_event.send(event);
        },
    )
    .await
}

#[tauri::command]
pub async fn iroh_pair_invite_reply(
    session_id: InviteSessionId,
    offer_id: InviteOfferId,
    reply_json: String,
    invites: tauri::State<'_, IrohPairInvites>,
) -> Result<(), String> {
    invites.reply(session_id, offer_id, reply_json).await
}

#[tauri::command]
pub async fn iroh_pair_invite_cancel(
    session_id: InviteSessionId,
    invites: tauri::State<'_, IrohPairInvites>,
) -> Result<(), String> {
    invites.cancel(session_id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::endpoint::presets::Minimal;
    use tokio::time::sleep;

    async fn wait_for_direct_address(endpoint: &Endpoint) -> EndpointAddr {
        loop {
            let addr = endpoint.addr();
            if addr.ip_addrs().next().is_some() {
                return addr;
            }
            sleep(Duration::from_millis(20)).await;
        }
    }

    async fn spawn_fake_worker() -> EndpointAddr {
        let endpoint = Endpoint::builder(Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .expect("fake worker endpoint bind");
        let addr = timeout(Duration::from_secs(5), wait_for_direct_address(&endpoint))
            .await
            .expect("fake worker never reported a direct address");

        tokio::spawn(async move {
            let incoming = endpoint.accept().await.expect("no incoming connection");
            let connecting = incoming.accept().expect("incoming.accept()");
            let conn = connecting.await.expect("connection handshake");
            let (mut send, mut recv) = conn.accept_bi().await.expect("accept_bi");

            let text = read_frame(&mut recv, MAX_CONTROL_FRAME_BYTES)
                .await
                .expect("read_frame")
                .expect("stream closed before a frame arrived");
            write_frame(&mut send, &format!("echo:{text}"))
                .await
                .expect("write_frame");

            sleep(Duration::from_millis(500)).await;
            endpoint.close().await;
        });

        addr
    }

    #[tokio::test]
    async fn dials_a_real_worker_and_exchanges_one_framed_message() {
        let worker_addr = spawn_fake_worker().await;

        let (client_endpoint, _connection, mut send, mut recv) =
            dial_with_mode(vec![worker_addr], RelayMode::Disabled)
                .await
                .expect("dial");

        write_frame(&mut send, "hello").await.expect("write_frame");
        let reply = read_frame(&mut recv, MAX_CONTROL_FRAME_BYTES)
            .await
            .expect("read_frame")
            .expect("worker closed without replying");

        assert_eq!(reply, "echo:hello");
        client_endpoint.close().await;
    }

    #[tokio::test]
    async fn path_watcher_reports_direct_path_on_local_quic_connection() {
        let worker_addr = spawn_fake_worker().await;
        let (client_endpoint, connection, _send, _recv) =
            dial_with_mode(vec![worker_addr], RelayMode::Disabled)
                .await
                .expect("dial");

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let watcher = spawn_path_watcher(connection, move |info| {
            let _ = tx.send(info);
        });

        let first = timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("path watcher timed out")
            .expect("path channel closed");
        assert_eq!(first.path, "direct");
        assert!(first.rtt_ms.is_some());
        assert_eq!(first.relay_url, None);

        watcher.abort();
        client_endpoint.close().await;
    }

    /// A fake worker that reads the client's first frame (QUIC opens the
    /// stream lazily), then closes the connection the way a refusing
    /// sleap-connect worker does (`IrohStreamTransport.close`).
    async fn spawn_refusing_worker(code: u32, reason: &'static [u8]) -> EndpointAddr {
        let endpoint = Endpoint::builder(Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .expect("refusing worker bind");
        let addr = timeout(Duration::from_secs(5), wait_for_direct_address(&endpoint))
            .await
            .expect("refusing worker addr");
        tokio::spawn(async move {
            let incoming = endpoint.accept().await.expect("no incoming connection");
            let conn = incoming.accept().unwrap().await.expect("handshake");
            let (_send, mut recv) = conn.accept_bi().await.expect("accept_bi");
            let _ = read_frame(&mut recv, MAX_CONTROL_FRAME_BYTES).await;
            conn.close(iroh::endpoint::VarInt::from_u32(code), reason);
            sleep(Duration::from_millis(500)).await;
            endpoint.close().await;
        });
        addr
    }

    #[tokio::test]
    async fn reader_sees_the_workers_close_code_and_reason() {
        let worker_addr = spawn_refusing_worker(1002, b"proto.mismatch").await;
        let (client_endpoint, connection, mut send, mut recv) =
            dial_with_mode(vec![worker_addr], RelayMode::Disabled)
                .await
                .expect("dial");
        write_frame(&mut send, "hello").await.expect("write_frame");

        let frame = read_frame(&mut recv, MAX_CONTROL_FRAME_BYTES)
            .await
            .expect("read_frame");
        assert_eq!(frame, None, "the worker closes without replying");

        let reason = timeout(Duration::from_secs(3), peer_close_reason(&connection))
            .await
            .expect("peer_close_reason timed out");
        assert_eq!(
            peer_close_info(reason.as_ref()),
            (Some(1002), Some("proto.mismatch".to_string()))
        );
        client_endpoint.close().await;
    }

    #[tokio::test]
    async fn a_local_close_reports_no_peer_reason() {
        let worker_addr = spawn_fake_worker().await;
        let (client_endpoint, connection, _send, _recv) =
            dial_with_mode(vec![worker_addr], RelayMode::Disabled)
                .await
                .expect("dial");
        connection.close(0u32.into(), b"client going away");
        let reason = peer_close_reason(&connection).await;
        assert_eq!(peer_close_info(reason.as_ref()), (None, None));
        client_endpoint.close().await;
    }

    #[test]
    fn closed_event_serializes_code_and_reason_for_the_frontend() {
        let json = serde_json::to_value(IrohClientEvent::Closed {
            code: Some(4001),
            reason: Some("auth.untrusted".into()),
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({"kind": "closed", "code": 4001, "reason": "auth.untrusted"})
        );
        let json = serde_json::to_value(IrohClientEvent::Closed {
            code: None,
            reason: None,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({"kind": "closed", "code": null, "reason": null})
        );
    }

    #[tokio::test]
    async fn read_frame_rejects_oversized_length_before_allocating() {
        let endpoint = Endpoint::builder(Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .expect("worker bind");
        let addr = timeout(Duration::from_secs(5), wait_for_direct_address(&endpoint))
            .await
            .expect("worker addr");

        let server = tokio::spawn(async move {
            let incoming = endpoint.accept().await.unwrap();
            let conn = incoming.accept().unwrap().await.unwrap();
            let (mut send, mut recv) = conn.accept_bi().await.unwrap();
            // Consume client's trigger frame (QUIC open_bi is lazy until first write).
            let _ = read_frame(&mut recv, MAX_INVITE_FRAME_BYTES).await;
            // Advertise a forged 1 GiB frame without ever sending payload bytes.
            let huge: u32 = 1024 * 1024 * 1024;
            send.write_all(&huge.to_be_bytes()).await.unwrap();
            let _ = send.finish();
            sleep(Duration::from_millis(200)).await;
            endpoint.close().await;
        });

        let (client_ep, _conn, mut send, mut recv) =
            dial_with_mode(vec![addr], RelayMode::Disabled)
                .await
                .expect("dial");
        write_frame(&mut send, "ping").await.expect("trigger stream");

        let err = read_frame(&mut recv, MAX_INVITE_FRAME_BYTES)
            .await
            .expect_err("must reject forged huge length prefix");
        assert!(err.contains("exceeds maximum allowed"), "unexpected err: {err}");

        client_ep.close().await;
        let _ = server.await;
    }

    #[tokio::test]
    async fn connections_from_two_owners_stay_independent() {
        let clients = IrohClients::default();
        let (ep_a, conn_a, send_a, mut recv_a) =
            dial_with_mode(vec![spawn_fake_worker().await], RelayMode::Disabled)
                .await
                .expect("dial a");
        let (ep_b, conn_b, send_b, mut recv_b) =
            dial_with_mode(vec![spawn_fake_worker().await], RelayMode::Disabled)
                .await
                .expect("dial b");
        let id_a = clients.add("main".into(), ep_a, conn_a, send_a, None).await;
        let id_b = clients
            .add("window-2".into(), ep_b, conn_b, send_b, None)
            .await;
        assert_ne!(id_a, id_b);

        clients.send(id_b, "from-b").await.expect("send b");
        clients.send(id_a, "from-a").await.expect("send a");
        assert_eq!(
            read_frame(&mut recv_a, MAX_CONTROL_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap(),
            "echo:from-a"
        );
        assert_eq!(
            read_frame(&mut recv_b, MAX_CONTROL_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap(),
            "echo:from-b"
        );

        clients.close_owned_by("main").await;
        assert!(clients.send(id_a, "x").await.is_err());
        assert!(clients.with_conn(id_b, |_| ()).await.is_ok());

        clients.close(id_b).await;
        assert!(clients.with_conn(id_b, |_| ()).await.is_err());
    }

    #[tokio::test]
    async fn decode_node_id_round_trips_a_real_endpoint_id() {
        let endpoint = Endpoint::builder(Minimal)
            .bind()
            .await
            .expect("endpoint bind");
        let id = endpoint.id();
        let encoded = URL_SAFE_NO_PAD.encode(id.as_bytes());
        assert_eq!(decode_node_id(&encoded).expect("decode_node_id"), id);
        endpoint.close().await;
    }

    #[test]
    fn decode_node_id_rejects_the_wrong_byte_length() {
        let short = URL_SAFE_NO_PAD.encode([0u8; 16]);
        let err = decode_node_id(&short).unwrap_err();
        assert!(err.contains("32 bytes"), "unexpected error: {err}");
    }

    #[test]
    fn validate_relay_url_enforces_https_and_rejects_private_hosts() {
        assert!(validate_relay_url("https://us.relay.sleap.ai/", false).is_ok());
        assert!(validate_relay_url("https://eu.relay.sleap.ai/", false).is_ok());

        // Plain HTTP, userinfo, localhost, private/loopback/link-local IPs all rejected.
        for bad in [
            "http://us.relay.sleap.ai/",
            "https://user:pass@us.relay.sleap.ai/",
            "https://localhost/",
            "https://foo.localhost/",
            "https://127.0.0.1/",
            "https://10.0.0.1/",
            "https://192.168.1.10/",
            "https://172.16.0.1/",
            "https://169.254.169.254/",
            "https://100.64.0.1/",
            "https://[::1]/",
            "https://[fe80::1]/",
            "https://[fc00::1]/",
            "https://[::ffff:127.0.0.1]/",
        ] {
            assert!(
                validate_relay_url(bad, false).is_err(),
                "expected validate_relay_url to reject '{bad}'"
            );
        }

        // In explicit test mode, loopback HTTP is permitted.
        assert!(validate_relay_url("http://127.0.0.1:3340/", true).is_ok());
    }

    #[test]
    fn resolve_relay_config_defaults_to_lightsail_relays_and_honors_overrides_and_kill_switch() {
        let missing = Path::new("/nonexistent/sleap-connect-policy.toml");
        let (mode, urls) = resolve_relay_config_with(None, None, None, None, missing).unwrap();
        assert!(matches!(mode, RelayMode::Custom(_)));
        let url_strs: Vec<String> = urls.iter().map(|u| u.to_string()).collect();
        assert_eq!(
            url_strs,
            vec!["https://us.relay.sleap.ai/", "https://eu.relay.sleap.ai/"]
        );

        // Custom relay URL override.
        let (custom_mode, custom_urls) = resolve_relay_config_with(
            None,
            Some("https://eu.relay.sleap.ai/, https://relay.example.org/"),
            Some("custom-tok"),
            None,
            missing,
        )
        .unwrap();
        assert!(matches!(custom_mode, RelayMode::Custom(_)));
        assert_eq!(custom_urls.len(), 2);

        // Kill-switch env var disables relay completely.
        let (disabled_mode, disabled_urls) =
            resolve_relay_config_with(Some("1"), None, None, None, missing).unwrap();
        assert!(matches!(disabled_mode, RelayMode::Disabled));
        assert!(disabled_urls.is_empty());
    }

    #[test]
    fn build_dial_candidates_adds_fallback_relays_in_order() {
        let node_id = URL_SAFE_NO_PAD.encode(iroh::SecretKey::generate().public().as_bytes());
        let target = IrohDialTarget {
            node_id,
            relay_url: Some("https://us.relay.sleap.ai/".to_string()),
            direct_addrs: Some(vec!["127.0.0.1:4000".to_string()]),
        };
        let primary = build_endpoint_addr_with_policy(&target, false).unwrap();
        let configured: Vec<RelayUrl> = DEFAULT_RELAY_URLS
            .iter()
            .map(|u| u.parse().unwrap())
            .collect();
        let candidates = build_dial_candidates(primary, &configured);
        assert_eq!(candidates.len(), 2);
        assert_eq!(
            candidates[0].relay_urls().next().unwrap().to_string(),
            "https://us.relay.sleap.ai/"
        );
        assert_eq!(
            candidates[1].relay_urls().next().unwrap().to_string(),
            "https://eu.relay.sleap.ai/"
        );
    }

    #[test]
    fn build_endpoint_addr_parses_relay_and_direct_addrs() {
        let node_id = URL_SAFE_NO_PAD.encode(iroh::SecretKey::generate().public().as_bytes());
        let target = IrohDialTarget {
            node_id,
            relay_url: Some("https://relay.example.com".to_string()),
            direct_addrs: Some(vec!["127.0.0.1:4000".to_string()]),
        };

        let addr = build_endpoint_addr_with_policy(&target, false).expect("build_endpoint_addr");
        assert_eq!(addr.ip_addrs().count(), 1);
        assert_eq!(addr.relay_urls().count(), 1);
    }

    // ── Blob commands (item 2.4 + hardening) ─────────────────────────

    const TEST_CHUNK_SIZE: u64 = 4;

    fn test_chunk_hashes(bytes: &[u8]) -> Vec<String> {
        bytes
            .chunks(TEST_CHUNK_SIZE as usize)
            .map(|c| c.iter().map(|b| format!("{b:02x}")).collect())
            .collect()
    }

    async fn spawn_fake_blob_worker(bytes: &'static [u8], forged_size: Option<u64>) -> EndpointAddr {
        let endpoint = Endpoint::builder(Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .expect("fake worker endpoint bind");
        let addr = timeout(Duration::from_secs(5), wait_for_direct_address(&endpoint))
            .await
            .expect("fake worker never reported a direct address");

        tokio::spawn(async move {
            let incoming = endpoint.accept().await.expect("no incoming connection");
            let connecting = incoming.accept().expect("incoming.accept()");
            let conn = connecting.await.expect("connection handshake");

            loop {
                let (mut send, mut recv) = match conn.accept_bi().await {
                    Ok(streams) => streams,
                    Err(_) => break,
                };
                let bytes = bytes;
                tokio::spawn(async move {
                    let open_req = match read_frame(&mut recv, MAX_BLOB_HEADER_BYTES).await {
                        Ok(Some(t)) => t,
                        _ => return,
                    };
                    let sha256 = serde_json::from_str::<serde_json::Value>(&open_req)
                        .ok()
                        .and_then(|v| v.get("sha256").and_then(|s| s.as_str().map(String::from)))
                        .unwrap_or_default();
                    if sha256 != "knownblob" {
                        let _ = write_frame(
                            &mut send,
                            &serde_json::json!({"ok": false, "error": "not_found"}).to_string(),
                        )
                        .await;
                        let _ = send.finish();
                        return;
                    }
                    let _ = write_frame(
                        &mut send,
                        &serde_json::json!({
                            "ok": true,
                            "size": bytes.len(),
                            "chunkSize": TEST_CHUNK_SIZE,
                            "chunkHashes": test_chunk_hashes(bytes),
                        })
                        .to_string(),
                    )
                    .await;

                    loop {
                        let req = match read_frame(&mut recv, MAX_BLOB_HEADER_BYTES).await {
                            Ok(Some(t)) => t,
                            _ => break,
                        };
                        let r: serde_json::Value =
                            serde_json::from_str(&req).expect("valid request json");
                        let offset = r["offset"].as_u64().unwrap() as usize;
                        let length = r["length"].as_u64().unwrap() as usize;
                        let end = (offset + length).min(bytes.len());
                        let slice = &bytes[offset..end];
                        let announced_size = forged_size.unwrap_or(slice.len() as u64);
                        let _ = write_frame(
                            &mut send,
                            &serde_json::json!({"ok": true, "size": announced_size}).to_string(),
                        )
                        .await;
                        let _ = send.write_all(slice).await;
                    }
                    let _ = send.finish();
                });
            }
            sleep(Duration::from_millis(500)).await;
            endpoint.close().await;
        });

        addr
    }

    const TEST_BLOB_BYTES: &[u8] = b"0123456789abcdefghij";

    #[tokio::test]
    async fn iroh_blob_open_and_multiple_range_reads_on_the_same_stream() {
        let worker_addr = spawn_fake_blob_worker(TEST_BLOB_BYTES, None).await;
        let (client_endpoint, connection, _send, _recv) =
            dial_with_mode(vec![worker_addr], RelayMode::Disabled)
                .await
                .expect("dial");

        let (opened, mut state) = open_blob_stream(connection, "knownblob".to_string())
            .await
            .expect("open_blob_stream");
        assert_eq!(opened.size, TEST_BLOB_BYTES.len() as u64);
        assert_eq!(opened.chunk_size, TEST_CHUNK_SIZE);
        assert_eq!(opened.chunk_hashes, test_chunk_hashes(TEST_BLOB_BYTES));

        let a = read_blob_range(&mut state, 0, 4).await.expect("read a");
        assert_eq!(a, TEST_BLOB_BYTES[0..4]);

        let b = read_blob_range(&mut state, 6, 8).await.expect("read b");
        assert_eq!(b, TEST_BLOB_BYTES[6..14]);

        let c = read_blob_range(&mut state, 18, 10).await.expect("read c");
        assert_eq!(c, TEST_BLOB_BYTES[18..20]);

        // Reject requests over the 16 MiB range cap before sending.
        let cap_err = read_blob_range(&mut state, 0, MAX_BLOB_RANGE_BYTES + 1)
            .await
            .expect_err("must reject length > 16 MiB");
        assert!(cap_err.contains("exceeds maximum allowed"));

        client_endpoint.close().await;
    }

    #[tokio::test]
    async fn read_blob_range_rejects_response_size_exceeding_requested_length() {
        let worker_addr = spawn_fake_blob_worker(TEST_BLOB_BYTES, Some(999_999)).await;
        let (client_endpoint, connection, _send, _recv) =
            dial_with_mode(vec![worker_addr], RelayMode::Disabled)
                .await
                .expect("dial");

        let (_opened, mut state) = open_blob_stream(connection, "knownblob".to_string())
            .await
            .expect("open_blob_stream");

        let err = read_blob_range(&mut state, 0, 4)
            .await
            .expect_err("must reject forged header.size > requested length");
        assert!(err.contains("exceeding requested length"), "err: {err}");

        client_endpoint.close().await;
    }

    #[tokio::test]
    async fn iroh_blob_open_reports_not_found_for_an_unknown_sha256() {
        let worker_addr = spawn_fake_blob_worker(TEST_BLOB_BYTES, None).await;
        let (client_endpoint, connection, _send, _recv) =
            dial_with_mode(vec![worker_addr], RelayMode::Disabled)
                .await
                .expect("dial");

        let err = open_blob_stream(connection, "nope".to_string())
            .await
            .expect_err("should fail for unknown sha256");
        assert!(err.contains("not_found"), "unexpected error: {err}");

        client_endpoint.close().await;
    }

    #[tokio::test]
    async fn iroh_blob_open_replaces_a_previously_open_stream() {
        let worker_addr = spawn_fake_blob_worker(TEST_BLOB_BYTES, None).await;
        let (client_endpoint, connection, _send, _recv) =
            dial_with_mode(vec![worker_addr], RelayMode::Disabled)
                .await
                .expect("dial");

        let (_opened1, state1) = open_blob_stream(connection.clone(), "knownblob".to_string())
            .await
            .expect("first open_blob_stream");
        let (_opened2, mut state) = open_blob_stream(connection, "knownblob".to_string())
            .await
            .expect("second open_blob_stream");
        drop(state1);

        let bytes = read_blob_range(&mut state, 0, 5)
            .await
            .expect("read after replace");
        assert_eq!(bytes, TEST_BLOB_BYTES[0..5]);

        client_endpoint.close().await;
    }

    #[tokio::test]
    async fn pair_invite_listener_binds_remote_node_id_and_completes_roundtrip() {
        let invites = IrohPairInvites::default();
        let (event_tx, mut event_rx) =
            tokio::sync::mpsc::unbounded_channel::<IrohPairInviteEvent>();

        let started = start_invite_listener(
            &invites,
            "main".into(),
            RelayMode::Disabled,
            false,
            move |ev| {
                let _ = event_tx.send(ev);
            },
        )
        .await
        .expect("start_invite_listener");

        let app_addr = {
            let r = invites.0.lock().await;
            let ep = r.sessions.get(&started.session_id).unwrap().endpoint.clone();
            drop(r);
            timeout(Duration::from_secs(5), wait_for_direct_address(&ep))
                .await
                .expect("invite listener never reported direct address")
        };

        let worker_ep = Endpoint::bind(Minimal).await.expect("worker bind");
        let expected_remote_id = URL_SAFE_NO_PAD.encode(worker_ep.id().as_bytes());
        let expected_for_worker = expected_remote_id.clone();

        let worker_task = tokio::spawn(async move {
            let conn = worker_ep
                .connect(app_addr, PAIR_INVITE_ALPN)
                .await
                .expect("worker connect");
            let (mut send, mut recv) = conn.open_bi().await.expect("open_bi");

            write_frame(
                &mut send,
                &serde_json::json!({
                    "v": 2,
                    "type": "invite.offer",
                    "secret": "test-secret",
                    "worker_node_id": expected_for_worker,
                })
                .to_string(),
            )
            .await
            .expect("send offer");

            let reply = read_frame(&mut recv, MAX_INVITE_FRAME_BYTES)
                .await
                .expect("read accept")
                .expect("stream closed before accept");
            let parsed: serde_json::Value = serde_json::from_str(&reply).unwrap();
            assert_eq!(parsed["type"], "invite.accept");
            assert_eq!(parsed["client_node_id"], "client-1");

            write_frame(
                &mut send,
                &serde_json::json!({ "v": 2, "type": "invite.ok" }).to_string(),
            )
            .await
            .expect("send ok");
            let _ = send.finish();
            let _ = timeout(
                Duration::from_secs(2),
                read_frame(&mut recv, MAX_INVITE_FRAME_BYTES),
            )
            .await;
            worker_ep.close().await;
        });

        let offer_id = match timeout(Duration::from_secs(5), event_rx.recv())
            .await
            .expect("offer timeout")
            .expect("channel closed")
        {
            IrohPairInviteEvent::Offer {
                offer_id,
                remote_node_id,
                payload,
            } => {
                assert_eq!(
                    remote_node_id, expected_remote_id,
                    "Offer event must bind authenticated QUIC conn.remote_id()"
                );
                let parsed: serde_json::Value = serde_json::from_str(&payload).unwrap();
                assert_eq!(parsed["secret"], "test-secret");
                offer_id
            }
            other => panic!("expected Offer event, got {other:?}"),
        };

        invites
            .reply(
                started.session_id,
                offer_id,
                serde_json::json!({
                    "v": 2,
                    "type": "invite.accept",
                    "client_node_id": "client-1",
                    "client_sig": "sig",
                })
                .to_string(),
            )
            .await
            .expect("reply");

        match timeout(Duration::from_secs(5), event_rx.recv())
            .await
            .expect("ack timeout")
            .expect("channel closed")
        {
            IrohPairInviteEvent::Ack {
                offer_id: ack_id,
                payload,
            } => {
                assert_eq!(ack_id, offer_id);
                let parsed: serde_json::Value = serde_json::from_str(&payload).unwrap();
                assert_eq!(parsed["type"], "invite.ok");
            }
            other => panic!("expected Ack event, got {other:?}"),
        }

        worker_task.await.expect("worker task");
        invites.cancel(started.session_id).await;
    }
}
