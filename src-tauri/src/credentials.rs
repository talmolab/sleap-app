//! Sign-ins for the tools training and inference use on this computer:
//! Weights & Biases (run logging) and Hugging Face (model downloads).
//!
//! SLEAP keeps no copy of these keys. It reads and writes each tool's own
//! credential store, the same places the tools' own `login` commands use, so
//! a sign-in made here works for sleap-nn (and for the tools' own CLIs), and
//! one made with the CLIs shows up here:
//!
//! - W&B: the `api.wandb.ai` entry in `~/.netrc` (`~/_netrc` on Windows, or
//!   `$NETRC`), as `wandb login` writes it. `WANDB_API_KEY` wins if set.
//! - Hugging Face: the token file `huggingface_hub` reads (`$HF_TOKEN_PATH`,
//!   else `$HF_HOME/token`, else `~/.cache/huggingface/token`). `HF_TOKEN`
//!   (or the older `HUGGING_FACE_HUB_TOKEN`) wins if set.
//!
//! Handing credentials to a remote SLEAP Connect worker is a separate
//! question and not handled here.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

const VERIFY_TIMEOUT: Duration = Duration::from_secs(15);
const WANDB_HOST: &str = "api.wandb.ai";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Service {
    Wandb,
    HuggingFace,
}

impl Service {
    fn parse(s: &str) -> Result<Self, String> {
        match s {
            "wandb" => Ok(Service::Wandb),
            "huggingface" => Ok(Service::HuggingFace),
            other => Err(format!("Unknown account service: {other}")),
        }
    }

    fn env_vars(self) -> &'static [&'static str] {
        match self {
            Service::Wandb => &["WANDB_API_KEY"],
            Service::HuggingFace => &["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"],
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStatus {
    pub service: String,
    pub signed_in: bool,
    /// `env` (an environment variable, which the app can't change) or `file`.
    pub source: Option<String>,
    /// The variable name or the file path, for display.
    pub location: Option<String>,
    /// Where a sign-in made here would be written.
    pub store_path: Option<String>,
    /// Account name, when known (after a sign-in or a check with the service).
    pub username: Option<String>,
}

// ── Credential store locations ───────────────────────────────────────────

fn home() -> Option<PathBuf> {
    dirs::home_dir()
}

/// The netrc file W&B reads and `wandb login` writes.
fn netrc_path() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("NETRC") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    let home = home()?;
    let dot = home.join(".netrc");
    let under = home.join("_netrc");
    if dot.exists() {
        return Some(dot);
    }
    if under.exists() {
        return Some(under);
    }
    Some(if cfg!(windows) { under } else { dot })
}

/// The token file `huggingface_hub` reads and `huggingface-cli login` writes.
fn hf_token_path() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("HF_TOKEN_PATH") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    if let Ok(p) = std::env::var("HF_HOME") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p).join("token"));
        }
    }
    let cache = match std::env::var("XDG_CACHE_HOME") {
        Ok(p) if !p.trim().is_empty() => PathBuf::from(p),
        _ => home()?.join(".cache"),
    };
    Some(cache.join("huggingface").join("token"))
}

fn store_path(service: Service) -> Option<PathBuf> {
    match service {
        Service::Wandb => netrc_path(),
        Service::HuggingFace => hf_token_path(),
    }
}

fn env_credential(service: Service) -> Option<(&'static str, String)> {
    service.env_vars().iter().find_map(|name| {
        std::env::var(name)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| (*name, v.trim().to_string()))
    })
}

// ── netrc editing ────────────────────────────────────────────────────────

/// Whitespace-separated tokens with their byte spans.
fn tokens(text: &str) -> Vec<(usize, usize, &str)> {
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    for (i, c) in text.char_indices() {
        if c.is_whitespace() {
            if let Some(s) = start.take() {
                out.push((s, i, &text[s..i]));
            }
        } else if start.is_none() {
            start = Some(i);
        }
    }
    if let Some(s) = start {
        out.push((s, text.len(), &text[s..]));
    }
    out
}

/// The byte span of `machine <host>`'s entry (up to the next entry), and its
/// `login` and `password` values.
fn find_netrc_entry<'a>(text: &'a str, host: &str) -> Option<(usize, usize, Option<&'a str>, Option<&'a str>)> {
    let toks = tokens(text);
    let mut i = 0;
    while i < toks.len() {
        if toks[i].2 == "machine" && i + 1 < toks.len() && toks[i + 1].2 == host {
            let start = toks[i].0;
            let mut j = i + 2;
            let (mut login, mut password) = (None, None);
            while j < toks.len() && !matches!(toks[j].2, "machine" | "default" | "macdef") {
                match toks[j].2 {
                    "login" if j + 1 < toks.len() => {
                        login = Some(toks[j + 1].2);
                        j += 2;
                    }
                    "password" if j + 1 < toks.len() => {
                        password = Some(toks[j + 1].2);
                        j += 2;
                    }
                    "account" if j + 1 < toks.len() => j += 2,
                    _ => j += 1,
                }
            }
            let end = if j < toks.len() { toks[j].0 } else { text.len() };
            return Some((start, end, login, password));
        }
        i += 1;
    }
    None
}

/// `text` without `host`'s entry, keeping every other entry as it was.
fn netrc_without(text: &str, host: &str) -> String {
    match find_netrc_entry(text, host) {
        Some((start, end, _, _)) => {
            let mut out = String::with_capacity(text.len());
            out.push_str(&text[..start]);
            out.push_str(&text[end..]);
            out
        }
        None => text.to_string(),
    }
}

/// `text` with `host`'s entry replaced by one holding `password`, in the
/// layout `wandb login` writes.
fn netrc_with(text: &str, host: &str, password: &str) -> String {
    let mut out = netrc_without(text, host);
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(&format!("machine {host}\n  login user\n  password {password}\n"));
    out
}

/// Write a credential file readable only by this user.
fn write_private(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Couldn't create {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension("sleap-tmp");
    std::fs::write(&tmp, contents).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Couldn't write {}: {e}", path.display())
    })
}

// ── Reading the stored credential ────────────────────────────────────────

/// The stored key and where it came from: (source, location, key, login).
fn stored(service: Service) -> Option<(&'static str, String, String, Option<String>)> {
    if let Some((name, value)) = env_credential(service) {
        return Some(("env", name.to_string(), value, None));
    }
    let path = store_path(service)?;
    let text = std::fs::read_to_string(&path).ok()?;
    match service {
        Service::Wandb => {
            let (_, _, login, password) = find_netrc_entry(&text, WANDB_HOST)?;
            let key = password?.to_string();
            let login = login.filter(|l| *l != "user").map(str::to_string);
            Some(("file", path.display().to_string(), key, login))
        }
        Service::HuggingFace => {
            let key = text.trim().to_string();
            if key.is_empty() {
                return None;
            }
            Some(("file", path.display().to_string(), key, None))
        }
    }
}

fn status_of(service: Service, service_id: &str, username: Option<String>) -> CredentialStatus {
    let store = store_path(service).map(|p| p.display().to_string());
    match stored(service) {
        Some((source, location, _, login)) => CredentialStatus {
            service: service_id.to_string(),
            signed_in: true,
            source: Some(source.to_string()),
            location: Some(location),
            store_path: store,
            username: username.or(login),
        },
        None => CredentialStatus {
            service: service_id.to_string(),
            signed_in: false,
            source: None,
            location: None,
            store_path: store,
            username: None,
        },
    }
}

// ── Checking a key with the service ──────────────────────────────────────

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("sleap-app")
        .timeout(VERIFY_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}

/// The account a key belongs to, or why the service refused it.
async fn whoami(service: Service, key: &str) -> Result<Option<String>, String> {
    let client = client()?;
    match service {
        Service::Wandb => {
            let resp = client
                .post(format!("https://{WANDB_HOST}/graphql"))
                .basic_auth("api", Some(key))
                .json(&serde_json::json!({ "query": "query { viewer { username entity } }" }))
                .send()
                .await
                .map_err(|e| format!("Couldn't reach Weights & Biases: {e}"))?;
            if resp.status() == reqwest::StatusCode::UNAUTHORIZED || resp.status() == reqwest::StatusCode::FORBIDDEN {
                return Err("Weights & Biases didn't accept this API key.".into());
            }
            if !resp.status().is_success() {
                return Err(format!("Weights & Biases answered {}.", resp.status()));
            }
            let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
            let viewer = &body["data"]["viewer"];
            if viewer.is_null() {
                return Err("Weights & Biases didn't accept this API key.".into());
            }
            Ok(viewer["username"].as_str().or(viewer["entity"].as_str()).map(str::to_string))
        }
        Service::HuggingFace => {
            let resp = client
                .get("https://huggingface.co/api/whoami-v2")
                .bearer_auth(key)
                .send()
                .await
                .map_err(|e| format!("Couldn't reach Hugging Face: {e}"))?;
            if resp.status() == reqwest::StatusCode::UNAUTHORIZED || resp.status() == reqwest::StatusCode::FORBIDDEN {
                return Err("Hugging Face didn't accept this token.".into());
            }
            if !resp.status().is_success() {
                return Err(format!("Hugging Face answered {}.", resp.status()));
            }
            let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
            Ok(body["name"].as_str().map(str::to_string))
        }
    }
}

// ── Commands ─────────────────────────────────────────────────────────────

/// Whether this computer is signed in to `service`, without contacting it.
#[tauri::command]
pub fn credential_status(service: String) -> Result<CredentialStatus, String> {
    let s = Service::parse(&service)?;
    Ok(status_of(s, &service, None))
}

/// Ask the service whose account the stored credential belongs to. Fails if
/// the service refuses it (an expired or revoked key) or can't be reached.
#[tauri::command]
pub async fn credential_verify(service: String) -> Result<CredentialStatus, String> {
    let s = Service::parse(&service)?;
    let Some((_, _, key, _)) = stored(s) else {
        return Ok(status_of(s, &service, None));
    };
    let name = whoami(s, &key).await?;
    Ok(status_of(s, &service, name))
}

/// Check `key` with the service, then save it where the tool reads it.
#[tauri::command]
pub async fn credential_sign_in(service: String, key: String) -> Result<CredentialStatus, String> {
    let s = Service::parse(&service)?;
    let key = key.trim().to_string();
    if key.is_empty() || key.chars().any(char::is_whitespace) {
        return Err("Paste the key on its own, without spaces.".into());
    }
    let name = whoami(s, &key).await?;
    let path = store_path(s).ok_or("Couldn't find your home folder.")?;
    match s {
        Service::Wandb => {
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            write_private(&path, &netrc_with(&text, WANDB_HOST, &key))?;
        }
        Service::HuggingFace => write_private(&path, &format!("{key}\n"))?,
    }
    Ok(status_of(s, &service, name))
}

/// Remove the saved credential from the tool's store. One set by an
/// environment variable can't be removed here.
#[tauri::command]
pub fn credential_sign_out(service: String) -> Result<CredentialStatus, String> {
    let s = Service::parse(&service)?;
    if let Some((name, _)) = env_credential(s) {
        return Err(format!(
            "This sign-in comes from the {name} environment variable. Remove it from your environment to sign out."
        ));
    }
    if let Some(path) = store_path(s) {
        match s {
            Service::Wandb => {
                if let Ok(text) = std::fs::read_to_string(&path) {
                    if find_netrc_entry(&text, WANDB_HOST).is_some() {
                        write_private(&path, &netrc_without(&text, WANDB_HOST))?;
                    }
                }
            }
            Service::HuggingFace => {
                if path.exists() {
                    std::fs::remove_file(&path).map_err(|e| format!("Couldn't remove {}: {e}", path.display()))?;
                }
            }
        }
    }
    Ok(status_of(s, &service, None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_wandb_entry_in_either_layout() {
        let multi = "machine github.com\n  login me\n  password gh\nmachine api.wandb.ai\n  login user\n  password abc123\n";
        let (_, _, login, pw) = find_netrc_entry(multi, WANDB_HOST).unwrap();
        assert_eq!((login, pw), (Some("user"), Some("abc123")));
        let one_line = "machine api.wandb.ai login user password k1 machine x login y password z";
        let (_, _, _, pw) = find_netrc_entry(one_line, WANDB_HOST).unwrap();
        assert_eq!(pw, Some("k1"));
        assert!(find_netrc_entry("machine github.com login a password b", WANDB_HOST).is_none());
    }

    #[test]
    fn removing_the_wandb_entry_keeps_the_others() {
        let text = "machine github.com\n  login me\n  password gh\nmachine api.wandb.ai\n  login user\n  password abc\nmachine example.org login a password b\n";
        let out = netrc_without(text, WANDB_HOST);
        assert!(!out.contains("api.wandb.ai"));
        assert!(out.contains("machine github.com"));
        assert!(out.contains("machine example.org login a password b"));
    }

    #[test]
    fn signing_in_replaces_an_old_key() {
        let text = "machine api.wandb.ai\n  login user\n  password old\nmachine github.com login me password gh";
        let out = netrc_with(text, WANDB_HOST, "new");
        assert_eq!(out.matches("api.wandb.ai").count(), 1);
        assert!(out.contains("password new"));
        assert!(!out.contains("password old"));
        assert!(out.contains("machine github.com login me password gh\n"));
        assert_eq!(netrc_with("", WANDB_HOST, "k"), "machine api.wandb.ai\n  login user\n  password k\n");
    }
}
