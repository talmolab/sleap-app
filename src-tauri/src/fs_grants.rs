//! Runtime `tauri-plugin-fs` scope grants for files and folders the USER opened.
//!
//! `capabilities/default.json` only allows the standard user folders
//! (`$DOCUMENT`, `$DESKTOP`, `$DOWNLOAD`, ...), removable-media mounts and the
//! app's own dirs, so a project anywhere else (`~/data/proj/`, `D:\data\`,
//! `\\server\share\lab\`, `/groups/...`) is only reachable through a runtime
//! grant. This module is the single place those grants are made.
//!
//! **Every grant is made on the Rust side from an event the WebView cannot
//! forge** — never from a path JavaScript hands us:
//!   - a native open / save dialog that THIS module shows ([`pick_open_paths`],
//!     [`pick_save_path`]): we grant what the user picked;
//!   - the native window drag-drop event ([`grant_dropped_paths`], wired to
//!     `Builder::on_webview_event` in `lib.rs`);
//!   - OS-initiated opens (CLI argument, macOS Finder `RunEvent::Opened`,
//!     Windows/Linux single-instance forwarding) — see `lib.rs`;
//!   - Recent Projects / autosave recovery ([`regrant_trusted_project`]): the
//!     only command that takes a JS-supplied path, and it grants ONLY paths this
//!     module itself recorded (in [`TrustedProjects`]) at the time of one of the
//!     trusted opens above. The record lives in `~/.sleap-app/`, which the fs
//!     scope denies and never allows, so WebView script cannot add to it.
//!
//! A command that grants an arbitrary JS-supplied path would be equivalent to
//! restoring the blanket `**` scope for anyone with script execution in the
//! WebView, which is exactly what this design avoids.
//!
//! The grant itself ([`grant_file`]) is the file plus its parent directory
//! (recursively), so the sibling `*.sleap-tmp-*` file of the atomic save,
//! `models/`, `predictions/` and videos next to the project stay reachable. The
//! parent is NOT granted when it is a filesystem root (`/`, `C:\`,
//! `\\server\share\`) or the user's home directory: there only the file itself
//! is granted. `deny` entries in the capability always take precedence over any
//! runtime grant (tauri-plugin-fs checks the forbidden patterns of both scopes
//! before the allowed ones), so secret dirs stay unreachable even when the user
//! opens a project next to them.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Deserialize;
use tauri::{Manager, Runtime};
use tauri_plugin_fs::FsExt;

/// How many trusted project paths to remember (MRU). Recent Projects shows 10;
/// the extra headroom covers autosave drafts of projects that fell off it.
const MAX_TRUSTED_PROJECTS: usize = 64;

/// Filename of the trusted-project record inside `~/.sleap-app/`.
const TRUSTED_FILE_NAME: &str = "trusted-projects.json";

// ---------------------------------------------------------------------------
// Pure grant planning
// ---------------------------------------------------------------------------

/// Whether two directory paths are the same, ignoring case on Windows (whose
/// filesystems are case-insensitive and whose APIs disagree on drive-letter case).
fn same_dir(a: &Path, b: &Path) -> bool {
    if cfg!(windows) {
        a.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase()
            == b.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase()
    } else {
        a == b
    }
}

/// A directory too broad to grant recursively: a filesystem root (`/`, `C:\`,
/// a UNC share root `\\server\share\`) or the user's home directory.
pub(crate) fn is_root_or_home(dir: &Path, home: Option<&Path>) -> bool {
    dir.parent().is_none() || home.is_some_and(|h| same_dir(dir, h))
}

/// The directory to grant (recursively) alongside a user-opened file: its
/// parent, unless that parent is a root or the home directory (or the path has
/// no parent at all, e.g. a bare relative name).
pub(crate) fn parent_dir_to_grant(file: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let parent = file.parent()?;
    if parent.as_os_str().is_empty() || is_root_or_home(parent, home) {
        return None;
    }
    Some(parent.to_path_buf())
}

/// Whether a path names a SLEAP project file (`.slp`, incl. `.pkg.slp`) — the
/// only kind of path recorded as a trusted project for later re-grants.
pub(crate) fn is_project_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("slp"))
}

/// Grant a user-opened FILE: the file itself, plus its parent directory
/// (recursively) unless that is a root or home. Returns the granted directory.
pub(crate) fn grant_file(
    scope: &tauri::fs::Scope,
    file: &Path,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let _ = scope.allow_file(file);
    let dir = parent_dir_to_grant(file, home)?;
    let _ = scope.allow_directory(&dir, true);
    Some(dir)
}

/// Grant a user-picked FOLDER: recursively, unless it is a root or home (then
/// only its direct children, which is what the dialog plugin granted before).
/// Returns whether the grant was recursive.
pub(crate) fn grant_dir(scope: &tauri::fs::Scope, dir: &Path, home: Option<&Path>) -> bool {
    let recursive = !is_root_or_home(dir, home);
    let _ = scope.allow_directory(dir, recursive);
    recursive
}

// ---------------------------------------------------------------------------
// Trusted-project record (Recent Projects / autosave re-grants)
// ---------------------------------------------------------------------------

/// Comparison key for a trusted path: logically normalized (`.`/`..` removed),
/// and on Windows case-folded with `/` → `\` (the frontend's Recent Projects
/// dedup treats Windows paths the same way).
pub(crate) fn trusted_key(path: &str) -> String {
    let normalized = crate::normalize_path(PathBuf::from(path.trim()))
        .to_string_lossy()
        .into_owned();
    if cfg!(windows) {
        normalized.replace('/', "\\").to_lowercase()
    } else {
        normalized
    }
}

/// Move `path` to the front of `list` (deduplicated by [`trusted_key`]), capped
/// at [`MAX_TRUSTED_PROJECTS`]. Returns whether the list changed.
pub(crate) fn record_in_list(list: &mut Vec<String>, path: &str) -> bool {
    let key = trusted_key(path);
    if list.first().is_some_and(|p| trusted_key(p) == key) {
        return false;
    }
    list.retain(|p| trusted_key(p) != key);
    list.insert(0, path.to_string());
    list.truncate(MAX_TRUSTED_PROJECTS);
    true
}

/// Whether `path` was recorded by a trusted open.
pub(crate) fn is_in_list(list: &[String], path: &str) -> bool {
    let key = trusted_key(path);
    list.iter().any(|p| trusted_key(p) == key)
}

/// Parse a persisted record, tolerating a missing/garbled file (→ empty) and
/// dropping anything that isn't an absolute `.slp` path.
pub(crate) fn parse_trusted(raw: &str) -> Vec<String> {
    let parsed: Vec<String> = serde_json::from_str(raw).unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    for p in parsed {
        let path = Path::new(&p);
        if path.is_absolute() && is_project_file(path) && !is_in_list(&out, &p) {
            out.push(p);
        }
        if out.len() >= MAX_TRUSTED_PROJECTS {
            break;
        }
    }
    out
}

/// `~/.sleap-app/trusted-projects.json`. `~/.sleap-app/**` is in the fs scope's
/// `deny` list and under no `allow` entry, so WebView script can neither read
/// nor write it (unlike `$APPDATA/**`, which the scope allows).
fn trusted_store_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".sleap-app").join(TRUSTED_FILE_NAME))
}

/// Paths of `.slp` projects the user opened or saved through a trusted channel,
/// persisted so Recent Projects and autosave recovery can re-grant them after a
/// restart (runtime fs-scope grants live only in memory).
pub struct TrustedProjects {
    store: Option<PathBuf>,
    list: Mutex<Option<Vec<String>>>,
}

impl Default for TrustedProjects {
    fn default() -> Self {
        Self::with_store(trusted_store_path())
    }
}

impl TrustedProjects {
    pub(crate) fn with_store(store: Option<PathBuf>) -> Self {
        Self { store, list: Mutex::new(None) }
    }

    fn with_list<T>(&self, f: impl FnOnce(&mut Vec<String>) -> T) -> T {
        let mut guard = self.list.lock().unwrap_or_else(|e| e.into_inner());
        let list = guard.get_or_insert_with(|| {
            self.store
                .as_ref()
                .and_then(|p| std::fs::read_to_string(p).ok())
                .map(|raw| parse_trusted(&raw))
                .unwrap_or_default()
        });
        f(list)
    }

    /// Record a trusted open of `path` (no-op unless it is an absolute `.slp`).
    pub(crate) fn record(&self, path: &Path) {
        if !path.is_absolute() || !is_project_file(path) {
            return;
        }
        let path = path.to_string_lossy().into_owned();
        let snapshot = self.with_list(|list| record_in_list(list, &path).then(|| list.clone()));
        if let (Some(list), Some(store)) = (snapshot, self.store.as_ref()) {
            if let Err(e) = write_trusted(store, &list) {
                eprintln!("[fs-grants] could not persist trusted projects: {e}");
            }
        }
    }

    pub(crate) fn contains(&self, path: &str) -> bool {
        self.with_list(|list| is_in_list(list, path))
    }
}

/// Write the record via a sibling temp file + rename so a crash never leaves a
/// truncated file (which would silently forget every trusted project).
fn write_trusted(store: &Path, list: &[String]) -> std::io::Result<()> {
    if let Some(dir) = store.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = store.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(list)?)?;
    std::fs::rename(&tmp, store)
}

// ---------------------------------------------------------------------------
// App-level grant entry points
// ---------------------------------------------------------------------------

/// Grant a path the user opened through a trusted channel (dialog pick or save
/// target, drag-drop, OS file association / CLI / single-instance forward) and,
/// for a `.slp` file, record it for later Recent Projects re-grants. A path
/// that is an existing directory gets a folder grant; anything else (including
/// a save target that does not exist yet) a file grant.
pub(crate) fn grant_user_opened_path<R: Runtime, M: Manager<R>>(app: &M, path: &Path) {
    let Some(scope) = app.try_fs_scope() else {
        return;
    };
    let home = dirs::home_dir();
    if path.is_dir() {
        grant_dir(&scope, path, home.as_deref());
        return;
    }
    grant_file(&scope, path, home.as_deref());
    if let Some(trusted) = app.try_state::<TrustedProjects>() {
        trusted.record(path);
    }
}

/// Grant every path of a native drag-drop. Called from the webview-event hook in
/// `lib.rs`, which runs synchronously on the event loop BEFORE the WebView can
/// handle the `tauri://drag-drop` event, so the grant is in place by the time
/// the frontend reads or saves the dropped file.
pub(crate) fn grant_dropped_paths<R: Runtime, M: Manager<R>>(app: &M, paths: &[PathBuf]) {
    for p in paths {
        grant_user_opened_path(app, p);
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct DialogFilter {
    name: String,
    extensions: Vec<String>,
}

/// Options for [`pick_open_paths`] (the subset of the dialog plugin's
/// `OpenDialogOptions` the app uses).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickOpenOptions {
    title: Option<String>,
    #[serde(default)]
    filters: Vec<DialogFilter>,
    #[serde(default)]
    multiple: bool,
    #[serde(default)]
    directory: bool,
    default_path: Option<PathBuf>,
}

/// Options for [`pick_save_path`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickSaveOptions {
    title: Option<String>,
    #[serde(default)]
    filters: Vec<DialogFilter>,
    default_path: Option<PathBuf>,
}

/// Same as the dialog plugin's desktop `set_default_path`: a file (or missing)
/// path opens in its parent with the name pre-filled, a folder opens in itself.
fn apply_default_path<R: Runtime>(
    mut b: tauri_plugin_dialog::FileDialogBuilder<R>,
    default_path: PathBuf,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    // Normalize separators on Windows: https://github.com/tauri-apps/tauri/issues/8074
    let default_path: PathBuf = default_path.components().collect();
    if default_path.is_file() || !default_path.exists() {
        if let (Some(parent), Some(name)) = (default_path.parent(), default_path.file_name()) {
            if parent.components().count() > 0 {
                b = b.set_directory(parent);
            }
            b.set_file_name(name.to_string_lossy())
        } else {
            b.set_directory(default_path)
        }
    } else {
        b.set_directory(default_path)
    }
}

fn add_filters<R: Runtime>(
    mut b: tauri_plugin_dialog::FileDialogBuilder<R>,
    filters: Vec<DialogFilter>,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    for f in filters {
        let exts: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
        b = b.add_filter(f.name, &exts);
    }
    b
}

fn to_path(fp: tauri_plugin_dialog::FilePath) -> Option<PathBuf> {
    fp.simplified().into_path().ok()
}

/// Show a native OPEN dialog and grant what the user picked (see
/// [`grant_user_opened_path`]). Replaces `@tauri-apps/plugin-dialog`'s `open`,
/// which grants only the picked file — not the project folder around it.
/// Returns the picked paths, or `None` if cancelled.
#[tauri::command]
pub async fn pick_open_paths<R: Runtime>(
    app: tauri::AppHandle<R>,
    window: tauri::Window<R>,
    options: Option<PickOpenOptions>,
) -> Result<Option<Vec<String>>, String> {
    use tauri_plugin_dialog::DialogExt;
    let options = options.unwrap_or_default();
    let mut b = app.dialog().file();
    #[cfg(any(windows, target_os = "macos"))]
    {
        b = b.set_parent(&window);
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = &window;
    if let Some(title) = options.title {
        b = b.set_title(title);
    }
    if let Some(p) = options.default_path {
        b = apply_default_path(b, p);
    }
    // Filters don't apply to a folder picker.
    if !options.directory {
        b = add_filters(b, options.filters);
    }

    let picked: Option<Vec<PathBuf>> = match (options.directory, options.multiple) {
        (true, true) => b
            .blocking_pick_folders()
            .map(|v| v.into_iter().filter_map(to_path).collect()),
        (true, false) => b.blocking_pick_folder().and_then(to_path).map(|p| vec![p]),
        (false, true) => b
            .blocking_pick_files()
            .map(|v| v.into_iter().filter_map(to_path).collect()),
        (false, false) => b.blocking_pick_file().and_then(to_path).map(|p| vec![p]),
    };
    let Some(paths) = picked.filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    for p in &paths {
        grant_user_opened_path(&app, p);
    }
    Ok(Some(paths.iter().map(|p| p.to_string_lossy().into_owned()).collect()))
}

/// Show a native SAVE dialog and grant the chosen target plus its folder (the
/// atomic save writes a sibling temp file there). Returns the path, or `None`
/// if cancelled.
#[tauri::command]
pub async fn pick_save_path<R: Runtime>(
    app: tauri::AppHandle<R>,
    window: tauri::Window<R>,
    options: Option<PickSaveOptions>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let options = options.unwrap_or_default();
    let mut b = app.dialog().file().set_parent(&window);
    if let Some(title) = options.title {
        b = b.set_title(title);
    }
    if let Some(p) = options.default_path {
        b = apply_default_path(b, p);
    }
    b = add_filters(b, options.filters);
    let Some(path) = b.blocking_save_file().and_then(to_path) else {
        return Ok(None);
    };
    grant_user_opened_path(&app, &path);
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Re-grant a project the user opened before (Recent Projects, autosave
/// recovery): runtime grants do not survive a restart. Grants ONLY a path this
/// module recorded at a trusted open (see the module docs) that still is a
/// regular file; anything else is refused with `false` and nothing granted.
#[tauri::command]
pub fn regrant_trusted_project<R: Runtime>(app: tauri::AppHandle<R>, path: String) -> bool {
    let Some(trusted) = app.try_state::<TrustedProjects>() else {
        return false;
    };
    let p = PathBuf::from(path.trim());
    if !p.is_absolute() || !is_project_file(&p) || !p.is_file() || !trusted.contains(&path) {
        return false;
    }
    let Some(scope) = app.try_fs_scope() else {
        return false;
    };
    let home = dirs::home_dir();
    grant_file(&scope, &p, home.as_deref());
    trusted.record(&p);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::utils::config::FsScope;

    /// An absolute path under a filesystem root that is in NONE of the
    /// capability's allow entries (so only a runtime grant can reach it).
    fn nonstd(parts: &[&str]) -> PathBuf {
        let mut p = if cfg!(windows) { PathBuf::from("C:\\") } else { PathBuf::from("/") };
        p.push("sleap-fs-grant-test-groups");
        for part in parts {
            p.push(part);
        }
        p
    }

    fn home() -> PathBuf {
        dirs::home_dir().expect("tests need a home directory")
    }

    fn mock_app() -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .plugin(tauri_plugin_fs::init())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app")
    }

    /// The `fs:scope` allow/deny of `capabilities/default.json`, as the
    /// capability scope tauri-plugin-fs builds per command.
    fn capability_scope<M: Manager<tauri::test::MockRuntime>>(app: &M) -> tauri::fs::Scope {
        let cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let fs = cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p.get("identifier").and_then(|i| i.as_str()) == Some("fs:scope"))
            .expect("default.json fs:scope")
            .clone();
        let paths = |key: &str| -> Vec<PathBuf> {
            fs[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| PathBuf::from(e["path"].as_str().unwrap()))
                .collect()
        };
        tauri::fs::Scope::new(
            app,
            &FsScope::Scope {
                allow: paths("allow"),
                deny: paths("deny"),
                require_literal_leading_dot: None,
            },
        )
        .unwrap()
    }

    /// Mirrors tauri-plugin-fs 2.x `commands::resolve_path`: a path is usable
    /// when neither the runtime scope nor the capability scope forbids it, and
    /// either of them allows it. Forbidden ALWAYS wins.
    fn plugin_allows(runtime: &tauri::fs::Scope, cap: &tauri::fs::Scope, path: &Path) -> bool {
        if runtime.is_forbidden(path) || cap.is_forbidden(path) {
            return false;
        }
        runtime.is_allowed(path) || cap.is_allowed(path)
    }

    #[test]
    fn parent_is_granted_for_a_project_in_a_non_standard_folder() {
        let file = nonstd(&["lab", "proj", "labels.slp"]);
        assert_eq!(
            parent_dir_to_grant(&file, Some(&home())),
            Some(nonstd(&["lab", "proj"]))
        );
    }

    #[test]
    fn parent_is_not_granted_at_a_root_or_home() {
        let root = if cfg!(windows) { PathBuf::from("C:\\labels.slp") } else { PathBuf::from("/labels.slp") };
        assert_eq!(parent_dir_to_grant(&root, Some(&home())), None);
        assert_eq!(parent_dir_to_grant(&home().join("labels.slp"), Some(&home())), None);
        // No home known: only roots are refused.
        assert_eq!(parent_dir_to_grant(&root, None), None);
        // A relative bare name has no parent to grant.
        assert_eq!(parent_dir_to_grant(Path::new("labels.slp"), None), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_drive_and_share_roots_are_not_granted() {
        let h = home();
        assert_eq!(parent_dir_to_grant(Path::new(r"D:\labels.slp"), Some(&h)), None);
        assert_eq!(parent_dir_to_grant(Path::new(r"\\server\share\labels.slp"), Some(&h)), None);
        assert_eq!(
            parent_dir_to_grant(Path::new(r"\\server\share\lab\labels.slp"), Some(&h)),
            Some(PathBuf::from(r"\\server\share\lab"))
        );
        // Home matched case-insensitively.
        let upper = PathBuf::from(h.to_string_lossy().to_uppercase()).join("labels.slp");
        assert_eq!(parent_dir_to_grant(&upper, Some(&h)), None);
    }

    #[test]
    fn project_file_extension_is_case_insensitive() {
        assert!(is_project_file(Path::new("/a/b/labels.slp")));
        assert!(is_project_file(Path::new("/a/b/labels.pkg.SLP")));
        assert!(!is_project_file(Path::new("/a/b/video.mp4")));
        assert!(!is_project_file(Path::new("/a/b/slp")));
    }

    #[test]
    fn grant_file_covers_sibling_temp_models_and_predictions() {
        let app = mock_app();
        let runtime = tauri::fs::Scope::new(&app, &FsScope::default()).unwrap();
        let cap = capability_scope(&app);
        let file = nonstd(&["lab", "proj", "labels.slp"]);

        // Before: a project outside the standard folders is unreachable.
        assert!(!plugin_allows(&runtime, &cap, &file));

        let dir = grant_file(&runtime, &file, Some(&home()));
        assert_eq!(dir, Some(nonstd(&["lab", "proj"])));
        for reachable in [
            file.clone(),
            nonstd(&["lab", "proj", "labels.slp.sleap-tmp-1234-abcd"]),
            nonstd(&["lab", "proj", "models"]),
            nonstd(&["lab", "proj", "models", "run1", "training_config.yaml"]),
            nonstd(&["lab", "proj", "predictions", "labels.predictions.slp"]),
            nonstd(&["lab", "proj", "video.mp4"]),
        ] {
            assert!(plugin_allows(&runtime, &cap, &reachable), "{} should be reachable", reachable.display());
        }
        for unreachable in [
            nonstd(&["lab"]),
            nonstd(&["lab", "other-proj", "labels.slp"]),
            nonstd(&["lab", "secret.txt"]),
        ] {
            assert!(!plugin_allows(&runtime, &cap, &unreachable), "{} must stay unreachable", unreachable.display());
        }
    }

    #[test]
    fn project_directly_in_home_grants_only_the_file() {
        let app = mock_app();
        let runtime = tauri::fs::Scope::new(&app, &FsScope::default()).unwrap();
        let cap = capability_scope(&app);
        let h = home();
        let file = h.join("sleap-fs-grant-test-labels.slp");

        assert_eq!(grant_file(&runtime, &file, Some(&h)), None);
        assert!(plugin_allows(&runtime, &cap, &file));
        assert!(!plugin_allows(&runtime, &cap, &h.join("sleap-fs-grant-test-other.txt")));
        assert!(!plugin_allows(&runtime, &cap, &h.join("sleap-fs-grant-test-models").join("x.yaml")));
        assert!(!plugin_allows(
            &runtime,
            &cap,
            &PathBuf::from(format!("{}.sleap-tmp-1", file.display()))
        ));
    }

    #[test]
    fn capability_deny_entries_win_over_runtime_grants() {
        let app = mock_app();
        let runtime = tauri::fs::Scope::new(&app, &FsScope::default()).unwrap();
        let cap = capability_scope(&app);
        let h = home();

        // A project opened right next to secrets: the folder grant must not
        // expose anything the capability denies.
        for (project, secret) in [
            (h.join(".ssh").join("labels.slp"), h.join(".ssh").join("id_ed25519")),
            (h.join(".aws").join("labels.slp"), h.join(".aws").join("credentials")),
            (h.join(".config").join("labels.slp"), h.join(".config").join("gh").join("hosts.yml")),
            (
                h.join(".sleap-app").join("labels.slp"),
                h.join(".sleap-app").join(TRUSTED_FILE_NAME),
            ),
        ] {
            grant_file(&runtime, &project, Some(&h));
            assert!(runtime.is_allowed(&secret), "runtime grant covers {}", secret.display());
            assert!(
                !plugin_allows(&runtime, &cap, &secret),
                "deny must win for {}",
                secret.display()
            );
        }

        // A directory pick of a denied folder is also overridden.
        grant_dir(&runtime, &h.join(".gnupg"), Some(&h));
        assert!(!plugin_allows(&runtime, &cap, &h.join(".gnupg").join("private-keys-v1.d").join("k")));
    }

    #[test]
    fn trusted_store_is_not_reachable_from_the_webview() {
        let app = mock_app();
        let runtime = tauri::fs::Scope::new(&app, &FsScope::default()).unwrap();
        let cap = capability_scope(&app);
        let store = trusted_store_path().unwrap();
        assert!(!plugin_allows(&runtime, &cap, &store));
        assert!(cap.is_forbidden(&store));
    }

    #[test]
    fn folder_picks_are_recursive_except_root_or_home() {
        let app = mock_app();
        let runtime = tauri::fs::Scope::new(&app, &FsScope::default()).unwrap();
        let cap = capability_scope(&app);
        let h = home();

        assert!(grant_dir(&runtime, &nonstd(&["models", "run1"]), Some(&h)));
        assert!(plugin_allows(&runtime, &cap, &nonstd(&["models", "run1", "viz", "a.png"])));

        assert!(!grant_dir(&runtime, &h, Some(&h)));
        assert!(plugin_allows(&runtime, &cap, &h.join("sleap-fs-grant-test-direct-child.txt")));
        assert!(!plugin_allows(
            &runtime,
            &cap,
            &h.join("sleap-fs-grant-test-dir").join("nested.txt")
        ));
    }

    #[test]
    fn trusted_list_is_mru_deduplicated_and_capped() {
        let mut list = Vec::new();
        assert!(record_in_list(&mut list, "/a/one.slp"));
        assert!(record_in_list(&mut list, "/a/two.slp"));
        assert!(!record_in_list(&mut list, "/a/two.slp"), "already first: unchanged");
        assert!(record_in_list(&mut list, "/a/sub/../one.slp"));
        assert_eq!(list, vec!["/a/sub/../one.slp".to_string(), "/a/two.slp".to_string()]);
        assert!(is_in_list(&list, "/a/one.slp"));
        assert!(is_in_list(&list, "/a/./two.slp"));
        assert!(!is_in_list(&list, "/a/three.slp"));

        for i in 0..(MAX_TRUSTED_PROJECTS + 10) {
            record_in_list(&mut list, &format!("/p/{i}.slp"));
        }
        assert_eq!(list.len(), MAX_TRUSTED_PROJECTS);
        assert!(is_in_list(&list, &format!("/p/{}.slp", MAX_TRUSTED_PROJECTS + 9)));
        assert!(!is_in_list(&list, "/a/one.slp"));
    }

    #[test]
    fn parse_trusted_tolerates_garbage_and_drops_bad_entries() {
        assert!(parse_trusted("").is_empty());
        assert!(parse_trusted("{not json").is_empty());
        assert!(parse_trusted(r#"{"paths": []}"#).is_empty());
        let abs = nonstd(&["lab", "a.slp"]).to_string_lossy().into_owned();
        let raw = serde_json::to_string(&vec![
            abs.clone(),
            "relative/b.slp".to_string(),
            nonstd(&["lab", "video.mp4"]).to_string_lossy().into_owned(),
            abs.clone(),
        ])
        .unwrap();
        assert_eq!(parse_trusted(&raw), vec![abs]);
    }

    fn temp_store(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sleap-fs-grants-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        dir.join(TRUSTED_FILE_NAME)
    }

    #[test]
    fn trusted_projects_persist_across_instances() {
        let store = temp_store("persist");
        let project = nonstd(&["lab", "proj", "labels.slp"]);
        {
            let t = TrustedProjects::with_store(Some(store.clone()));
            t.record(&project);
            t.record(&nonstd(&["lab", "proj", "video.mp4"])); // not a project: ignored
            t.record(Path::new("relative.slp")); // not absolute: ignored
        }
        let t2 = TrustedProjects::with_store(Some(store.clone()));
        assert!(t2.contains(&project.to_string_lossy()));
        assert!(!t2.contains(&nonstd(&["lab", "proj", "video.mp4"]).to_string_lossy()));
        assert!(!t2.contains("relative.slp"));
        let _ = std::fs::remove_dir_all(store.parent().unwrap());
    }

    /// End to end through the app state: an untrusted (JS-supplied) path is
    /// refused; a path recorded by a trusted open is re-granted with its folder.
    #[test]
    fn regrant_only_honours_paths_recorded_by_a_trusted_open() {
        let store = temp_store("regrant");
        let dir = store.parent().unwrap().join("proj");
        std::fs::create_dir_all(&dir).unwrap();
        let trusted_file = dir.join("labels.slp");
        let untrusted_file = dir.join("other.slp");
        std::fs::write(&trusted_file, b"x").unwrap();
        std::fs::write(&untrusted_file, b"x").unwrap();

        // First "session": a trusted open records the project.
        {
            let app = mock_app();
            app.manage(TrustedProjects::with_store(Some(store.clone())));
            grant_user_opened_path(app.handle(), &trusted_file);
            assert!(app.fs_scope().is_allowed(&trusted_file));
            assert!(app.fs_scope().is_allowed(dir.join("models").join("x.yaml")));
        }

        // After a "restart" the runtime scope is empty again.
        let app = mock_app();
        app.manage(TrustedProjects::with_store(Some(store.clone())));
        let scope = app.fs_scope();
        assert!(!scope.is_allowed(&untrusted_file));

        // A path JS made up is refused and nothing is granted.
        assert!(!regrant_trusted_project(
            app.handle().clone(),
            untrusted_file.to_string_lossy().into_owned()
        ));
        assert!(!scope.is_allowed(&untrusted_file));
        // Non-project / missing / relative paths are refused too.
        for bad in [
            dir.to_string_lossy().into_owned(),
            dir.join("missing.slp").to_string_lossy().into_owned(),
            "labels.slp".to_string(),
        ] {
            assert!(!regrant_trusted_project(app.handle().clone(), bad));
        }

        // The recorded one is re-granted with its folder.
        assert!(regrant_trusted_project(
            app.handle().clone(),
            trusted_file.to_string_lossy().into_owned()
        ));
        assert!(scope.is_allowed(&trusted_file));
        assert!(scope.is_allowed(&untrusted_file), "folder grant covers siblings");

        let _ = std::fs::remove_dir_all(store.parent().unwrap());
    }

    #[test]
    fn a_dropped_or_picked_directory_gets_a_folder_grant_not_a_file_grant() {
        let store = temp_store("dropdir");
        let dir = store.parent().unwrap().join("images");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let app = mock_app();
        app.manage(TrustedProjects::with_store(Some(store.clone())));
        grant_dropped_paths(app.handle(), &[dir.clone()]);
        assert!(app.fs_scope().is_allowed(dir.join("sub").join("frame0.png")));
        // Folders are never recorded as trusted projects.
        assert!(!app.state::<TrustedProjects>().contains(&dir.to_string_lossy()));
        let _ = std::fs::remove_dir_all(store.parent().unwrap());
    }
}
