//! `~/.sleap/app/preferences.json`: a copy of the app's preference stores that
//! outlives the WebView's localStorage.
//!
//! localStorage is keyed by origin, and on desktop the origin is
//! `http://localhost:<port>`. When the pinned port is taken at launch a new
//! one is picked and the new origin starts empty; this file is how the
//! preferences come back (see `src/lib/settings/preferencesFile.ts` for the
//! rules — localStorage stays the primary copy).
//!
//! - Writing: `preferences_file_update` replaces only the stores it's given
//!   (`null` removes one), under a lock, via a temp file renamed over the old
//!   one, so a crash never leaves half a file and two windows never drop each
//!   other's stores.
//! - Reading: `restore_init_script` reads the file when the main window is
//!   built and hands its text to the page before any page script runs.

use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The file's format number (`"format"`).
const FORMAT: u64 = 1;
/// Refuse to write (or inject) anything bigger: preferences are kilobytes.
const MAX_BYTES: usize = 16 * 1024 * 1024;

static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// `~/.sleap/app/preferences.json` (see `sleap_home.rs`).
pub fn preferences_file_path() -> Option<PathBuf> {
  crate::sleap_home::app_dir().map(|d| d.join("preferences.json"))
}

/// A store key the file may hold (the app's own localStorage keys).
fn valid_store_key(key: &str) -> bool {
  key.starts_with("sleap")
    && key.len() <= 128
    && key
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// The stores in the file at `path` (empty if it's missing or unreadable).
fn read_stores(path: &Path) -> Map<String, Value> {
  std::fs::read_to_string(path)
    .ok()
    .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    .and_then(|doc| match doc {
      Value::Object(mut obj) => match obj.remove("stores") {
        Some(Value::Object(stores)) => Some(stores),
        _ => None,
      },
      _ => None,
    })
    .unwrap_or_default()
}

/// Replace `updates`' stores in the file at `path` (`null` removes one) and
/// write it atomically.
pub fn update_file(path: &Path, updates: Map<String, Value>) -> Result<(), String> {
  for (key, value) in &updates {
    if !valid_store_key(key) {
      return Err(format!("not a preference store: {key}"));
    }
    if !(value.is_null() || value.is_object()) {
      return Err(format!("{key}: expected an object or null"));
    }
  }
  let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let mut stores = read_stores(path);
  for (key, value) in updates {
    if value.is_null() {
      stores.remove(&key);
    } else {
      stores.insert(key, value);
    }
  }
  let mut doc = Map::new();
  doc.insert("format".into(), Value::from(FORMAT));
  doc.insert(
    "about".into(),
    Value::from(
      "SLEAP's preferences, copied from the app after every change. Restored only when the app's \
       own storage is new (e.g. a new localhost port). Delete this file to start fresh.",
    ),
  );
  doc.insert("stores".into(), Value::Object(stores));
  let text = serde_json::to_string_pretty(&Value::Object(doc)).map_err(|e| e.to_string())?;
  if text.len() > MAX_BYTES {
    return Err(format!("preferences are too large to save ({} bytes)", text.len()));
  }
  write_atomically(path, text.as_bytes())
}

fn write_atomically(path: &Path, bytes: &[u8]) -> Result<(), String> {
  use std::io::Write;
  let dir = path.parent().ok_or("no parent folder")?;
  std::fs::create_dir_all(dir).map_err(|e| format!("couldn't create {}: {e}", dir.display()))?;
  let tmp = dir.join(format!(".preferences.json.{}.tmp", std::process::id()));
  let result = (|| {
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    // Replaces the old file in one step (also on Windows).
    std::fs::rename(&tmp, path)
  })();
  if let Err(e) = result {
    let _ = std::fs::remove_file(&tmp);
    return Err(format!("couldn't write {}: {e}", path.display()));
  }
  Ok(())
}

/// Replace some preference stores in `~/.sleap-app/preferences.json`.
#[tauri::command]
pub fn preferences_file_update(stores: Map<String, Value>) -> Result<(), String> {
  let path = preferences_file_path().ok_or("Could not determine home directory")?;
  update_file(&path, stores)
}

/// A WebView init script that hands the file's text to the page as
/// `window.__SLEAP_PREFERENCES_FILE__` (only on the app's own origins), or
/// `None` when there's no usable file.
pub fn restore_init_script() -> Option<String> {
  let text = std::fs::read_to_string(preferences_file_path()?).ok()?;
  init_script_for(&text)
}

fn init_script_for(text: &str) -> Option<String> {
  if text.len() > MAX_BYTES {
    return None;
  }
  // A JSON string literal is a valid JS string literal: the text can't break out.
  let literal = serde_json::to_string(text).ok()?;
  Some(format!(
    r#"(function () {{
  try {{
    var l = window.location, h = l.hostname;
    if (l.protocol !== "tauri:" && h !== "localhost" && h !== "127.0.0.1" && h !== "tauri.localhost") return;
    Object.defineProperty(window, "__SLEAP_PREFERENCES_FILE__", {{ value: {literal}, configurable: true }});
  }} catch (e) {{}}
}})();"#
  ))
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn tmp_path(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("sleap-prefs-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir.join("preferences.json")
  }

  fn stores_of(path: &Path) -> Value {
    Value::Object(read_stores(path))
  }

  #[test]
  fn updates_only_the_given_stores() {
    let path = tmp_path("update");
    let mut a = Map::new();
    a.insert("sleap-app-preferences".into(), json!({"state": {"markerSize": 4}, "version": 0}));
    a.insert("sleap-app-environment".into(), json!({"state": {"sleapNnChannel": "stable"}, "version": 1}));
    update_file(&path, a).unwrap();
    let mut b = Map::new();
    b.insert("sleap-app-preferences".into(), json!({"state": {"markerSize": 6}, "version": 0}));
    update_file(&path, b).unwrap();
    assert_eq!(
      stores_of(&path),
      json!({
        "sleap-app-preferences": {"state": {"markerSize": 6}, "version": 0},
        "sleap-app-environment": {"state": {"sleapNnChannel": "stable"}, "version": 1},
      })
    );
    let mut c = Map::new();
    c.insert("sleap-app-environment".into(), Value::Null);
    update_file(&path, c).unwrap();
    assert_eq!(
      stores_of(&path),
      json!({"sleap-app-preferences": {"state": {"markerSize": 6}, "version": 0}})
    );
    let doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(doc["format"], json!(FORMAT));
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
  }

  #[test]
  fn rejects_foreign_keys_and_bad_values() {
    let path = tmp_path("reject");
    let mut bad = Map::new();
    bad.insert("../evil".into(), json!({"state": {}}));
    assert!(update_file(&path, bad).is_err());
    let mut bad = Map::new();
    bad.insert("sleap-app-preferences".into(), json!("text"));
    assert!(update_file(&path, bad).is_err());
    assert!(!path.exists());
  }

  #[test]
  fn a_corrupt_file_is_replaced() {
    let path = tmp_path("corrupt");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "{ not json").unwrap();
    let mut a = Map::new();
    a.insert("sleap-app-preferences".into(), json!({"state": {}, "version": 0}));
    update_file(&path, a).unwrap();
    assert_eq!(stores_of(&path), json!({"sleap-app-preferences": {"state": {}, "version": 0}}));
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
  }

  #[test]
  fn init_script_embeds_the_text_as_a_string_literal() {
    let script = init_script_for(r#"{"a":"</script>\"); alert(1); //"}"#).unwrap();
    assert!(script.contains(r#""{\"a\":\"</script>\\\"); alert(1); //\"}""#));
    assert!(script.contains("__SLEAP_PREFERENCES_FILE__"));
  }
}
