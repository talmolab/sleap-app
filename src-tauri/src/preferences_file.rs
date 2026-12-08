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
//!   other's stores. A step that fails because something holds the file for a
//!   moment (a virus scanner, an indexer) is tried again.
//! - Reading: `restore_init_script` reads the file when the main window is
//!   built and hands its text to the page before any page script runs.
//! - Never losing it: the first write of each launch keeps the file as it was
//!   in `preferences.json.bak`. A file that can't be parsed is copied to
//!   `preferences-unreadable-<n>.json` before it's replaced, and the backup
//!   stands in for it. A file that can't be read at all is not written over.

use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

/// The file's format number (`"format"`).
const FORMAT: u64 = 1;
/// Refuse to write (or inject) anything bigger: preferences are kilobytes.
const MAX_BYTES: usize = 16 * 1024 * 1024;

/// Held while writing. The files already backed up since launch.
static WRITE_LOCK: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

/// `preferences.json` in the app's folder, normally `~/.sleap/app` (see `sleap_home.rs`).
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

fn backup_path(path: &Path) -> PathBuf {
  path.with_file_name("preferences.json.bak")
}

/// Run `op` again, for a fraction of a second, while it fails the way a file
/// another program briefly holds open does.
fn retrying<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
  for wait_ms in [15, 30, 60] {
    match op() {
      Err(e) if is_transient(&e) => std::thread::sleep(Duration::from_millis(wait_ms)),
      done => return done,
    }
  }
  op()
}

fn is_transient(e: &io::Error) -> bool {
  use io::ErrorKind::{Interrupted, PermissionDenied, TimedOut, WouldBlock};
  matches!(e.kind(), Interrupted | PermissionDenied | TimedOut | WouldBlock)
    // Windows: in use by another process; another process has locked part of it.
    || (cfg!(windows) && matches!(e.raw_os_error(), Some(32 | 33)))
}

/// What's at the file's path.
enum Contents {
  Missing,
  /// A preferences file: its bytes, and the stores in it.
  Good(Vec<u8>, Map<String, Value>),
  /// Something that can't be parsed as one.
  Bad(Vec<u8>),
}

/// Read the file at `path`. An error means it's there but can't be read.
fn read_contents(path: &Path) -> io::Result<Contents> {
  let bytes = match retrying(|| std::fs::read(path)) {
    Ok(bytes) => bytes,
    Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Contents::Missing),
    Err(e) => return Err(e),
  };
  Ok(match parse_stores(&bytes) {
    Some(stores) => Contents::Good(bytes, stores),
    None => Contents::Bad(bytes),
  })
}

/// Without the byte order mark some editors add.
fn without_bom(bytes: &[u8]) -> &[u8] {
  bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}

fn parse_stores(bytes: &[u8]) -> Option<Map<String, Value>> {
  match serde_json::from_slice(without_bom(bytes)).ok()? {
    Value::Object(mut doc) => match doc.remove("stores") {
      Some(Value::Object(stores)) => Some(stores),
      _ => None,
    },
    _ => None,
  }
}

/// Keep a copy of an unparseable file's `bytes` next to `path`. Copies made
/// earlier are left alone (the same bytes reuse theirs).
fn set_aside(path: &Path, bytes: &[u8]) -> io::Result<PathBuf> {
  use std::io::Write;
  for n in 1..1000 {
    let copy = path.with_file_name(format!("preferences-unreadable-{n}.json"));
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&copy) {
      Ok(mut f) => {
        let written = f.write_all(bytes).and_then(|()| f.sync_all());
        drop(f);
        if let Err(e) = written {
          let _ = std::fs::remove_file(&copy);
          return Err(e);
        }
        return Ok(copy);
      }
      Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
        if std::fs::read(&copy).is_ok_and(|kept| kept == bytes) {
          return Ok(copy);
        }
      }
      Err(e) => return Err(e),
    }
  }
  Err(io::Error::other("too many unreadable copies"))
}

/// Replace `updates`' stores in the file at `path` (`null` removes one) and
/// write it atomically. If the file couldn't be parsed, returns where it was
/// kept.
pub fn update_file(path: &Path, updates: Map<String, Value>) -> Result<Option<PathBuf>, String> {
  for (key, value) in &updates {
    if !valid_store_key(key) {
      return Err(format!("not a preference store: {key}"));
    }
    if !(value.is_null() || value.is_object()) {
      return Err(format!("{key}: expected an object or null"));
    }
  }
  let mut backed_up = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  let contents = read_contents(path).map_err(|e| format!("couldn't read {}: {e}", path.display()))?;
  let mut kept = None;
  let mut old = None;
  let mut stores = match contents {
    Contents::Missing => Map::new(),
    Contents::Good(bytes, stores) => {
      old = Some(bytes);
      stores
    }
    Contents::Bad(bytes) => {
      let copy = set_aside(path, &bytes)
        .map_err(|e| format!("{} can't be read, and couldn't be copied to keep it: {e}", path.display()))?;
      kept = Some(copy);
      match read_contents(&backup_path(path)) {
        Ok(Contents::Good(_, stores)) => stores,
        _ => Map::new(),
      }
    }
  };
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
  // Once per launch, so a bad session's later saves can't push out the last good copy.
  if let (Some(bytes), false) = (&old, backed_up.contains(path)) {
    if let Err(e) = write_atomically(&backup_path(path), bytes) {
      eprintln!("[preferences] no backup: {e}");
    }
  }
  write_atomically(path, text.as_bytes())?;
  backed_up.insert(path.to_path_buf());
  Ok(kept)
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
    retrying(|| std::fs::rename(&tmp, path))
  })();
  if let Err(e) = result {
    let _ = std::fs::remove_file(&tmp);
    return Err(format!("couldn't write {}: {e}", path.display()));
  }
  Ok(())
}

/// Replace some preference stores in the preferences file. If the file there
/// couldn't be parsed, returns where it was kept.
#[tauri::command]
pub fn preferences_file_update(stores: Map<String, Value>) -> Result<Option<String>, String> {
  let path = preferences_file_path().ok_or("Could not determine home directory")?;
  Ok(update_file(&path, stores)?.map(|kept| kept.display().to_string()))
}

/// A WebView init script that hands the page (only on the app's own origins)
/// the file's path as `window.__SLEAP_PREFERENCES_PATH__` and, if there is a
/// file, its text as `window.__SLEAP_PREFERENCES_FILE__`. `None` without a home folder.
pub fn restore_init_script() -> Option<String> {
  let path = preferences_file_path()?;
  init_script_for(&path.display().to_string(), text_to_restore(&path).as_deref())
}

/// The text to restore preferences from: the file's, or the backup's when the
/// file is damaged. Empty when there's a file but neither can be used (so the
/// page knows it isn't a fresh start); `None` when there's no file.
fn text_to_restore(path: &Path) -> Option<String> {
  let usable = |contents: io::Result<Contents>| match contents {
    Ok(Contents::Good(bytes, _)) if bytes.len() <= MAX_BYTES => {
      std::str::from_utf8(without_bom(&bytes)).ok().map(str::to_owned)
    }
    _ => None,
  };
  match read_contents(path) {
    Ok(Contents::Missing) => None,
    file => Some(usable(file).or_else(|| usable(read_contents(&backup_path(path)))).unwrap_or_default()),
  }
}

fn init_script_for(path: &str, text: Option<&str>) -> Option<String> {
  // JSON string literals are valid JS string literals: the text can't break out.
  let path = serde_json::to_string(path).ok()?;
  let set_text = match text {
    Some(text) => format!(
      r#"Object.defineProperty(window, "__SLEAP_PREFERENCES_FILE__", {{ value: {}, configurable: true }});"#,
      serde_json::to_string(text).ok()?
    ),
    None => String::new(),
  };
  Some(format!(
    r#"(function () {{
  try {{
    var l = window.location, h = l.hostname;
    if (l.protocol !== "tauri:" && h !== "localhost" && h !== "127.0.0.1" && h !== "tauri.localhost") return;
    Object.defineProperty(window, "__SLEAP_PREFERENCES_PATH__", {{ value: {path}, configurable: true }});
    {set_text}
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
    match read_contents(path).unwrap() {
      Contents::Good(_, stores) => Value::Object(stores),
      _ => panic!("no preferences at {}", path.display()),
    }
  }

  fn marker_size(n: u32) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("sleap-app-preferences".into(), json!({"state": {"markerSize": n}, "version": 0}));
    m
  }

  /// As if the app had been closed and started again.
  fn relaunch(path: &Path) {
    WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner()).remove(path);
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
  fn a_corrupt_file_is_kept_aside_before_it_is_replaced() {
    let path = tmp_path("corrupt");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    // Not JSON, not even text, and JSON that isn't preferences.
    for (n, junk) in [&b"{ not json"[..], &b"\xff\xfe\x00"[..], &b"[1, 2]"[..]].into_iter().enumerate() {
      std::fs::write(&path, junk).unwrap();
      let kept = update_file(&path, marker_size(4)).unwrap().expect("kept");
      assert_eq!(std::fs::read(&kept).unwrap(), junk);
      assert!(kept.ends_with(format!("preferences-unreadable-{}.json", n + 1)));
      assert_eq!(stores_of(&path), Value::Object(marker_size(4)));
    }
    // The same bytes again don't make another copy, and a good file makes none.
    std::fs::write(&path, "{ not json").unwrap();
    let kept = update_file(&path, marker_size(5)).unwrap().unwrap();
    assert!(kept.ends_with("preferences-unreadable-1.json"));
    assert_eq!(update_file(&path, marker_size(6)).unwrap(), None);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
  }

  #[test]
  fn a_file_that_cannot_be_read_is_not_written_over() {
    let path = tmp_path("unreadable");
    // A folder in the file's place: reading it fails, but not because it's missing.
    std::fs::create_dir_all(&path).unwrap();
    let err = update_file(&path, marker_size(4)).unwrap_err();
    assert!(err.contains("couldn't read"), "{err}");
    assert!(path.is_dir());
    assert_eq!(text_to_restore(&path).as_deref(), Some(""));
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
  }

  #[test]
  fn the_backup_is_the_file_as_it_was_at_launch() {
    let path = tmp_path("backup");
    let backup = backup_path(&path);
    update_file(&path, marker_size(1)).unwrap();
    assert!(!backup.exists());
    relaunch(&path);
    update_file(&path, marker_size(2)).unwrap();
    update_file(&path, marker_size(3)).unwrap();
    assert_eq!(stores_of(&backup), Value::Object(marker_size(1)));

    // The file is damaged: the backup stands in for it, and isn't replaced.
    std::fs::write(&path, "").unwrap();
    relaunch(&path);
    assert!(text_to_restore(&path).unwrap().contains("\"markerSize\": 1"));
    let mut other = Map::new();
    other.insert("sleap-app-environment".into(), json!({"state": {}}));
    update_file(&path, other).unwrap();
    assert_eq!(
      stores_of(&path),
      json!({
        "sleap-app-preferences": {"state": {"markerSize": 1}, "version": 0},
        "sleap-app-environment": {"state": {}},
      })
    );
    update_file(&path, marker_size(9)).unwrap();
    assert_eq!(stores_of(&backup), Value::Object(marker_size(1)));

    // Deleting the file starts fresh: the backup isn't brought back.
    std::fs::remove_file(&path).unwrap();
    assert_eq!(text_to_restore(&path), None);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
  }

  #[test]
  fn a_byte_order_mark_is_not_damage() {
    let path = tmp_path("bom");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let text = r#"{"stores": {"sleap-app-environment": {"state": {}}}}"#;
    std::fs::write(&path, format!("\u{feff}{text}")).unwrap();
    assert_eq!(text_to_restore(&path).as_deref(), Some(text));
    assert_eq!(update_file(&path, marker_size(4)).unwrap(), None);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
  }

  #[test]
  fn retries_only_failures_that_pass() {
    use io::ErrorKind::{NotFound, PermissionDenied};
    let mut calls = 0;
    let ok = retrying(|| {
      calls += 1;
      if calls < 3 { Err(io::Error::from(PermissionDenied)) } else { Ok(calls) }
    });
    assert_eq!(ok.unwrap(), 3);
    let mut calls = 0;
    let gone: io::Result<()> = retrying(|| {
      calls += 1;
      Err(io::Error::from(NotFound))
    });
    assert_eq!((gone.unwrap_err().kind(), calls), (NotFound, 1));
  }

  #[test]
  fn init_script_names_the_file_even_without_one() {
    let script = init_script_for(r"C:\sleap\app\preferences.json", None).unwrap();
    assert!(script.contains(r#""__SLEAP_PREFERENCES_PATH__", { value: "C:\\sleap\\app\\preferences.json""#));
    assert!(!script.contains("__SLEAP_PREFERENCES_FILE__"));
  }

  #[test]
  fn init_script_embeds_the_text_as_a_string_literal() {
    let script = init_script_for("p", Some(r#"{"a":"</script>\"); alert(1); //"}"#)).unwrap();
    assert!(script.contains(r#""{\"a\":\"</script>\\\"); alert(1); //\"}""#));
    assert!(script.contains("__SLEAP_PREFERENCES_FILE__"));
  }
}
