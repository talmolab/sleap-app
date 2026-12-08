//! Desktop Ed25519 client identity for sleap-connect protocol v2.
//!
//! Stores the 32-byte Ed25519 signing seed in `~/.sleap/app/connect_identity.key`
//! (`~/.sleap-app` before the shared `~/.sleap` layout; see `sleap_home.rs`)
//! (mode `0600` on Unix, created atomically with `O_CREAT | O_EXCL` inside a
//! `0700` directory). The private key never crosses the Tauri IPC boundary into
//! JavaScript: the frontend can only read the public key (`node_id`) or ask
//! Rust to sign payloads under the explicit protocol v2 client domain allowlist.
//!
//! Also provides a narrow read-only `read_legacy_path_mappings` command that
//! extracts only `[[path_mappings]]` entries from sleap-connect's `config.toml`
//! (`~/.sleap/connect`, or the old `~/.sleap-connect` / `~/.sleap-rtc`) so the
//! WebView `fs:scope` never needs access to any of those folders.

use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use ed25519_dalek::{Signer, SigningKey};
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Allowed protocol v2 client signing domains (must match the Wave 1 v2 wire contract).
const DOMAIN_CLIENT_AUTH: &str = "sleap-connect:v2:client-auth";
const DOMAIN_PAIR_CLAIM: &str = "sleap-connect:v2:pair-claim";
const DOMAIN_INVITE_ACCEPT: &str = "sleap-connect:v2:invite-accept";

/// Max bytes read when parsing legacy `config.toml` for path mappings.
const MAX_LEGACY_CONFIG_BYTES: usize = 256 * 1024;

/// Standard RFC 8410 Ed25519 PKCS#8 OID + inner private-key OCTET STRING header:
/// `06 03 2b 65 70` (OID 1.3.101.112) + `04 22 04 20` (OCTET STRING wrapping 32-byte key).
const ED25519_PKCS8_SEED_MARKER: &[u8] = &[0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

/// Tauri-managed state holding the desktop connect identity key.
pub struct ConnectIdentity {
    key_path: PathBuf,
    cached: Mutex<Option<SigningKey>>,
}

impl Default for ConnectIdentity {
    fn default() -> Self {
        let key_path = crate::sleap_home::app_dir()
            .unwrap_or_else(|| PathBuf::from(".sleap-app"))
            .join("connect_identity.key");
        Self::new(key_path)
    }
}

impl ConnectIdentity {
    pub fn new(key_path: PathBuf) -> Self {
        Self {
            key_path,
            cached: Mutex::new(None),
        }
    }

    fn ensure_signing_key(&self) -> Result<SigningKey, String> {
        let mut guard = self
            .cached
            .lock()
            .map_err(|_| "Identity lock poisoned".to_string())?;
        if let Some(ref key) = *guard {
            return Ok(key.clone());
        }

        let key = load_or_create_key_at(&self.key_path)?;
        *guard = Some(key.clone());
        Ok(key)
    }

    pub fn pubkey_b64(&self) -> Result<String, String> {
        let key = self.ensure_signing_key()?;
        Ok(URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes()))
    }

    /// One-time migration from legacy IndexedDB PKCS#8 private key bytes.
    /// Strictly write-once (`create_new(true)`): if a key file already exists on
    /// disk, the existing key is preserved unchanged and its pubkey is returned.
    pub fn migrate_from_pkcs8(&self, pkcs8_b64: &str) -> Result<String, String> {
        let seed = extract_ed25519_seed_from_pkcs8_b64(pkcs8_b64)?;
        let mut guard = self
            .cached
            .lock()
            .map_err(|_| "Identity lock poisoned".to_string())?;

        if let Some(ref existing) = *guard {
            return Ok(URL_SAFE_NO_PAD.encode(existing.verifying_key().as_bytes()));
        }

        if self.key_path.exists() {
            let existing = read_key_file(&self.key_path)?;
            let pubkey = URL_SAFE_NO_PAD.encode(existing.verifying_key().as_bytes());
            *guard = Some(existing);
            return Ok(pubkey);
        }

        match write_new_key_file(&self.key_path, &seed) {
            Ok(()) => {
                let key = SigningKey::from_bytes(&seed);
                let pubkey = URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes());
                *guard = Some(key);
                Ok(pubkey)
            }
            Err(WriteKeyError::AlreadyExists) => {
                let existing = read_key_file(&self.key_path)?;
                let pubkey = URL_SAFE_NO_PAD.encode(existing.verifying_key().as_bytes());
                *guard = Some(existing);
                Ok(pubkey)
            }
            Err(WriteKeyError::Io(e)) => Err(e),
        }
    }

    pub fn sign_domain(&self, domain: &str, payload: &str) -> Result<String, String> {
        let key = self.ensure_signing_key()?;
        let self_node_id = URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes());
        validate_domain_and_payload(domain, payload, &self_node_id)?;

        let message = format!("{domain}:{payload}");
        let sig = key.sign(message.as_bytes());
        Ok(URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    }
}

fn is_valid_nonce(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| (0x20..=0x7e).contains(&b))
}

fn validate_domain_and_payload(
    domain: &str,
    payload: &str,
    self_node_id: &str,
) -> Result<(), String> {
    match domain {
        DOMAIN_CLIENT_AUTH => {
            if !is_valid_nonce(payload) {
                return Err(
                    "Invalid client-auth nonce (must be non-empty ASCII <= 128 chars)".to_string(),
                );
            }
            Ok(())
        }
        DOMAIN_PAIR_CLAIM => {
            if payload.len() > 300 {
                return Err("pair-claim payload exceeds maximum length".to_string());
            }
            let Some((nonce, secret)) = payload.split_once(':') else {
                return Err("pair-claim payload must be '<nonce>:<secret>'".to_string());
            };
            if !is_valid_nonce(nonce) || !is_valid_nonce(secret) {
                return Err(
                    "Invalid pair-claim nonce or secret (must be non-empty ASCII <= 128 chars)"
                        .to_string(),
                );
            }
            Ok(())
        }
        DOMAIN_INVITE_ACCEPT => {
            if payload.len() > 1024 {
                return Err("invite-accept payload exceeds maximum length".to_string());
            }
            let parsed: serde_json::Value = serde_json::from_str(payload)
                .map_err(|_| "invite-accept payload must be a JSON array".to_string())?;
            let Some(arr) = parsed.as_array() else {
                return Err("invite-accept payload must be a JSON array".to_string());
            };
            if arr.len() != 4 {
                return Err(
                    "invite-accept payload must be [secret, worker_nonce, worker_node_id, client_node_id]"
                        .to_string(),
                );
            }
            let (Some(secret), Some(worker_nonce), Some(worker_node_id), Some(client_node_id)) = (
                arr[0].as_str(),
                arr[1].as_str(),
                arr[2].as_str(),
                arr[3].as_str(),
            ) else {
                return Err("invite-accept array items must be strings".to_string());
            };
            if !is_valid_nonce(secret) || !is_valid_nonce(worker_nonce) || worker_node_id.is_empty()
            {
                return Err("Invalid invite-accept fields".to_string());
            }
            if client_node_id != self_node_id {
                return Err("invite-accept client_node_id does not match this device".to_string());
            }
            Ok(())
        }
        other => Err(format!(
            "Unsupported signing domain '{other}' (not in protocol v2 client allowlist)"
        )),
    }
}

enum WriteKeyError {
    AlreadyExists,
    Io(String),
}

fn ensure_parent_dir_0700(path: &Path) -> Result<(), String> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    if parent.as_os_str().is_empty() {
        return Ok(());
    }
    crate::sleap_home::make_private_dir(parent)
        .map_err(|e| format!("Failed to create identity directory: {e}"))
}

fn write_new_key_file(path: &Path, seed: &[u8; 32]) -> Result<(), WriteKeyError> {
    ensure_parent_dir_0700(path).map_err(WriteKeyError::Io)?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = match opts.open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err(WriteKeyError::AlreadyExists);
        }
        Err(e) => {
            return Err(WriteKeyError::Io(format!(
                "Failed to create identity key file: {e}"
            )));
        }
    };
    file.write_all(seed)
        .and_then(|_| file.sync_all())
        .map_err(|e| WriteKeyError::Io(format!("Failed to write identity key file: {e}")))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn read_key_file(path: &Path) -> Result<SigningKey, String> {
    let bytes = fs::read(path).map_err(|e| {
        format!(
            "Couldn't read this device's saved pairing key ({}): {e}",
            path.display()
        )
    })?;
    let arr: [u8; 32] = bytes.try_into().map_err(|v: Vec<u8>| {
        format!(
            "Saved pairing key at {} is corrupt (expected 32 bytes, got {})",
            path.display(),
            v.len()
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(SigningKey::from_bytes(&arr))
}

fn load_or_create_key_at(path: &Path) -> Result<SigningKey, String> {
    if path.exists() {
        return read_key_file(path);
    }
    let mut seed = [0u8; 32];
    getrandom::getrandom(&mut seed)
        .map_err(|e| format!("Failed to generate random Ed25519 key: {e}"))?;
    match write_new_key_file(path, &seed) {
        Ok(()) => Ok(SigningKey::from_bytes(&seed)),
        Err(WriteKeyError::AlreadyExists) => read_key_file(path),
        Err(WriteKeyError::Io(e)) => Err(e),
    }
}

fn extract_ed25519_seed_from_pkcs8_b64(pkcs8_b64: &str) -> Result<[u8; 32], String> {
    let trimmed = pkcs8_b64.trim();
    let der = STANDARD
        .decode(trimmed)
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
        .map_err(|e| format!("Invalid PKCS#8 base64: {e}"))?;

    if der.first() != Some(&0x30) {
        return Err("Invalid PKCS#8 DER header".to_string());
    }
    let Some(pos) = der
        .windows(ED25519_PKCS8_SEED_MARKER.len())
        .position(|w| w == ED25519_PKCS8_SEED_MARKER)
    else {
        return Err("Not an Ed25519 PKCS#8 private key".to_string());
    };
    let seed_start = pos + ED25519_PKCS8_SEED_MARKER.len();
    let seed_end = seed_start + 32;
    if der.len() < seed_end {
        return Err("Truncated Ed25519 PKCS#8 private key".to_string());
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&der[seed_start..seed_end]);
    Ok(seed)
}

#[tauri::command]
pub fn connect_identity_pubkey(
    identity: tauri::State<'_, ConnectIdentity>,
) -> Result<String, String> {
    identity.pubkey_b64()
}

#[tauri::command]
pub fn connect_identity_sign(
    domain: String,
    payload: String,
    identity: tauri::State<'_, ConnectIdentity>,
) -> Result<String, String> {
    identity.sign_domain(&domain, &payload)
}

#[tauri::command]
pub fn connect_identity_migrate(
    pkcs8_b64: String,
    identity: tauri::State<'_, ConnectIdentity>,
) -> Result<String, String> {
    identity.migrate_from_pkcs8(&pkcs8_b64)
}

// ── Narrow read-only legacy path_mappings migration ───────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LegacyPathMapping {
    pub local: String,
    pub worker: String,
}

fn parse_path_mappings_from_toml(content: &str) -> Vec<LegacyPathMapping> {
    let mut mappings = Vec::new();
    let mut in_section = false;
    let mut current_local: Option<String> = None;
    let mut current_worker: Option<String> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line == "[[path_mappings]]" {
            if let (Some(local), Some(worker)) = (current_local.take(), current_worker.take()) {
                mappings.push(LegacyPathMapping { local, worker });
            }
            in_section = true;
            continue;
        }
        if line.starts_with('[') {
            if in_section {
                if let (Some(local), Some(worker)) = (current_local.take(), current_worker.take()) {
                    mappings.push(LegacyPathMapping { local, worker });
                }
            }
            in_section = false;
            continue;
        }
        if !in_section {
            continue;
        }
        if let Some((key, val)) = line.split_once('=') {
            let key = key.trim();
            let val = val.trim();
            if val.len() >= 2 && val.starts_with('"') && val.ends_with('"') {
                let unquoted = val[1..val.len() - 1].to_string();
                match key {
                    "local" => current_local = Some(unquoted),
                    "worker" => current_worker = Some(unquoted),
                    _ => {}
                }
            }
        }
    }

    if in_section {
        if let (Some(local), Some(worker)) = (current_local, current_worker) {
            mappings.push(LegacyPathMapping { local, worker });
        }
    }

    mappings
}

fn read_legacy_path_mappings_in(env: &crate::sleap_home::Env) -> Vec<LegacyPathMapping> {
    for dir in env.connect_dir_candidates() {
        let candidate = dir.join("config.toml");
        if let Ok(meta) = fs::metadata(&candidate) {
            if meta.is_file() && meta.len() <= MAX_LEGACY_CONFIG_BYTES as u64 {
                if let Ok(content) = fs::read_to_string(&candidate) {
                    return parse_path_mappings_from_toml(&content);
                }
            }
        }
    }
    Vec::new()
}

#[tauri::command]
pub fn read_legacy_path_mappings() -> Vec<LegacyPathMapping> {
    let Some(env) = crate::sleap_home::Env::current() else {
        return Vec::new();
    };
    read_legacy_path_mappings_in(&env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    fn unique_temp_dir(name: &str) -> PathBuf {
        let mut suffix = [0u8; 8];
        getrandom::getrandom(&mut suffix).unwrap();
        let hex: String = suffix.iter().map(|b| format!("{b:02x}")).collect();
        std::env::temp_dir().join(format!("sleap_app_{name}_{hex}"))
    }

    fn decode_verifying_key(node_id: &str) -> VerifyingKey {
        let bytes = URL_SAFE_NO_PAD.decode(node_id).unwrap();
        let arr: [u8; 32] = bytes.try_into().unwrap();
        VerifyingKey::from_bytes(&arr).unwrap()
    }

    fn decode_sig(sig_b64: &str) -> Signature {
        let bytes = URL_SAFE_NO_PAD.decode(sig_b64).unwrap();
        let arr: [u8; 64] = bytes.try_into().unwrap();
        Signature::from_bytes(&arr)
    }

    #[test]
    fn creates_persists_and_verifies_domain_separated_signatures() {
        let dir = unique_temp_dir("identity");
        let key_path = dir.join("connect_identity.key");
        let id = ConnectIdentity::new(key_path.clone());

        let pubkey = id.pubkey_b64().expect("pubkey");
        assert!(key_path.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "identity key file must be 0600");
        }

        // Reloading from a fresh ConnectIdentity instance yields the exact same key.
        let id2 = ConnectIdentity::new(key_path.clone());
        assert_eq!(id2.pubkey_b64().unwrap(), pubkey);

        let vk = decode_verifying_key(&pubkey);

        // 1. client-auth
        let auth_sig = id
            .sign_domain(DOMAIN_CLIENT_AUTH, "worker-nonce-123")
            .expect("sign client-auth");
        vk.verify(
            b"sleap-connect:v2:client-auth:worker-nonce-123",
            &decode_sig(&auth_sig),
        )
        .expect("verify client-auth");

        // 2. pair-claim
        let claim_sig = id
            .sign_domain(DOMAIN_PAIR_CLAIM, "worker-nonce-123:secret-xyz")
            .expect("sign pair-claim");
        vk.verify(
            b"sleap-connect:v2:pair-claim:worker-nonce-123:secret-xyz",
            &decode_sig(&claim_sig),
        )
        .expect("verify pair-claim");

        // 3. invite-accept
        let accept_payload = serde_json::json!(["sec", "wnonce", "worker-pub", pubkey]).to_string();
        let accept_sig = id
            .sign_domain(DOMAIN_INVITE_ACCEPT, &accept_payload)
            .expect("sign invite-accept");
        vk.verify(
            format!("sleap-connect:v2:invite-accept:{accept_payload}").as_bytes(),
            &decode_sig(&accept_sig),
        )
        .expect("verify invite-accept");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_disallowed_domains_and_invalid_payloads() {
        let dir = unique_temp_dir("identity_reject");
        let id = ConnectIdentity::new(dir.join("connect_identity.key"));
        let _ = id.pubkey_b64().unwrap();

        // Worker-only domains and arbitrary domains must be rejected.
        assert!(id.sign_domain("sleap-connect:v2:worker-hello", "abc").is_err());
        assert!(id.sign_domain("sleap-connect:v2:invite-offer", "[]").is_err());
        assert!(id.sign_domain("arbitrary", "abc").is_err());

        // Empty / oversized / control-char nonces must be rejected.
        assert!(id.sign_domain(DOMAIN_CLIENT_AUTH, "").is_err());
        assert!(id.sign_domain(DOMAIN_CLIENT_AUTH, &"a".repeat(129)).is_err());
        assert!(id.sign_domain(DOMAIN_CLIENT_AUTH, "bad\nnonce").is_err());

        // Malformed pair-claim payload.
        assert!(id.sign_domain(DOMAIN_PAIR_CLAIM, "no-colon").is_err());
        assert!(id.sign_domain(DOMAIN_PAIR_CLAIM, ":secret").is_err());

        // invite-accept with mismatched client_node_id must be rejected.
        let wrong_client = serde_json::json!(["sec", "wnonce", "worker-pub", "other-client"]).to_string();
        assert!(id.sign_domain(DOMAIN_INVITE_ACCEPT, &wrong_client).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_from_pkcs8_is_write_once_and_preserves_key() {
        let dir = unique_temp_dir("identity_migrate");
        let key_path = dir.join("connect_identity.key");

        let mut seed = [7u8; 32];
        seed[0] = 42;
        let expected_key = SigningKey::from_bytes(&seed);
        let expected_pub = URL_SAFE_NO_PAD.encode(expected_key.verifying_key().as_bytes());

        // Construct standard RFC 8410 Ed25519 PKCS#8 DER (48 bytes).
        let mut der = vec![
            0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22,
            0x04, 0x20,
        ];
        der.extend_from_slice(&seed);
        let pkcs8_b64 = STANDARD.encode(&der);

        let id = ConnectIdentity::new(key_path.clone());
        let migrated_pub = id.migrate_from_pkcs8(&pkcs8_b64).expect("migrate");
        assert_eq!(migrated_pub, expected_pub);
        assert_eq!(id.pubkey_b64().unwrap(), expected_pub);

        // A second migrate call with a DIFFERENT key MUST NOT overwrite the existing key.
        let mut other_der = vec![
            0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22,
            0x04, 0x20,
        ];
        other_der.extend_from_slice(&[99u8; 32]);
        let id2 = ConnectIdentity::new(key_path);
        let still_original = id2
            .migrate_from_pkcs8(&STANDARD.encode(&other_der))
            .expect("second migrate returns existing");
        assert_eq!(still_original, expected_pub);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_to_overwrite_corrupt_key_file() {
        let dir = unique_temp_dir("identity_corrupt");
        fs::create_dir_all(&dir).unwrap();
        let key_path = dir.join("connect_identity.key");
        fs::write(&key_path, b"not-32-bytes").unwrap();

        let id = ConnectIdentity::new(key_path.clone());
        assert!(id.pubkey_b64().is_err());
        assert_eq!(fs::read(&key_path).unwrap(), b"not-32-bytes");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn blocked_folder_is_named_in_the_error() {
        let dir = unique_temp_dir("identity_blocked");
        fs::create_dir_all(&dir).unwrap();
        let app = dir.join("app");
        fs::write(&app, "not a folder").unwrap();
        let identity = ConnectIdentity::new(app.join("connect_identity.key"));
        let err = identity.pubkey_b64().unwrap_err();
        assert!(err.contains(&format!("{} is not a folder", app.display())), "{err}");
        assert_eq!(fs::read_to_string(&app).unwrap(), "not a folder");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sleap_home_hides_the_old_connect_folder() {
        let dir = unique_temp_dir("override_mappings");
        let old = dir.join(".sleap-connect");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("config.toml"), "[[path_mappings]]\nlocal = \"/a\"\nworker = \"/old\"\n").unwrap();
        let mut env = crate::sleap_home::Env::with_home(&dir);
        assert_eq!(read_legacy_path_mappings_in(&env).len(), 1);
        env.root_override = Some(dir.join("root").into_os_string());
        assert!(read_legacy_path_mappings_in(&env).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_only_path_mappings_from_legacy_config_toml() {
        let dir = unique_temp_dir("legacy_mappings");
        let cfg_dir = dir.join(".sleap-connect");
        fs::create_dir_all(&cfg_dir).unwrap();
        fs::write(
            cfg_dir.join("config.toml"),
            r#"
[secrets]
token = "should-never-be-returned"

[[path_mappings]]
local = "/Users/alice/data"
worker = "/mnt/gpu/data"

[[path_mappings]]
local = "/Users/alice/proj"
worker = "/mnt/gpu/proj"
"#,
        )
        .unwrap();

        let parsed = read_legacy_path_mappings_in(&crate::sleap_home::Env::with_home(&dir));
        assert_eq!(
            parsed,
            vec![
                LegacyPathMapping {
                    local: "/Users/alice/data".to_string(),
                    worker: "/mnt/gpu/data".to_string(),
                },
                LegacyPathMapping {
                    local: "/Users/alice/proj".to_string(),
                    worker: "/mnt/gpu/proj".to_string(),
                },
            ]
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn prefers_the_shared_sleap_folder_for_path_mappings() {
        let dir = unique_temp_dir("shared_mappings");
        let write = |sub: &Path, worker: &str| {
            fs::create_dir_all(sub).unwrap();
            fs::write(
                sub.join("config.toml"),
                format!("[[path_mappings]]\nlocal = \"/a\"\nworker = \"{worker}\"\n"),
            )
            .unwrap();
        };
        write(&dir.join(".sleap-connect"), "/old");
        write(&dir.join(".sleap").join("connect"), "/new");
        let env = crate::sleap_home::Env::with_home(&dir);
        assert_eq!(read_legacy_path_mappings_in(&env)[0].worker, "/new");

        let mut env = env;
        env.connect_overrides = vec![dir.join("override").into_os_string()];
        write(&dir.join("override"), "/override");
        assert_eq!(read_legacy_path_mappings_in(&env)[0].worker, "/override");

        let _ = fs::remove_dir_all(&dir);
    }
}
