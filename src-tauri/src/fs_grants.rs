//! Runtime `tauri-plugin-fs` scope grants for files and folders the USER opened.
//!
//! `capabilities/default.json` only allows the standard user folders
//! (`$DOCUMENT`, `$DESKTOP`, `$DOWNLOAD`, ...), removable-media mounts and the
//! app's own dirs, so a project anywhere else (`~/data/proj/`, `D:\data\`,
//! `\\server\share\lab\`, `/groups/...`) is only reachable through a runtime
//! grant. This module is the single place those grants are made.
//!
//! Grants are made on the Rust side, from events that come from the OS rather
//! than from WebView script:
//!   - a native open / save dialog that THIS module shows ([`pick_open_paths`],
//!     [`pick_save_path`]): we grant what the user picked;
//!   - the native window drag-drop event ([`grant_on_window_drop`], called from
//!     `on_window_event` in `lib.rs`);
//!   - OS-initiated opens (CLI argument, macOS Finder `RunEvent::Opened`,
//!     Windows/Linux single-instance forwarding) — see `lib.rs`;
//!   - Recent Projects / autosave recovery ([`regrant_trusted_project`]): the
//!     only grant that takes a JS-supplied path, and it grants ONLY a project
//!     this module itself recorded (in [`TrustedProjects`]) at one of the opens
//!     above. The record lives in `~/.sleap-app/`, which the fs scope denies.
//!
//! Scope of the guarantee: this restores the functionality the narrowed fs
//! scope broke without handing WebView script a "grant any path" command. It is
//! NOT a boundary against script running in the WebView: the app's native file
//! commands in `lib.rs` (`read_range`, `write_open`, `rename_file`, ...) do no
//! path checks, so such script can already read and write arbitrary files,
//! including the trusted-project record.
//!
//! Every path is canonicalized ONCE ([`resolve_existing`] /
//! [`resolve_target`]) and that same canonical path is used for the record
//! check, the root/home check and the grant, so `..`, `.`, symlinks or a case
//! variant can't make a project's folder look like something narrower than the
//! directory the grant really covers (`allow_directory` canonicalizes the
//! pattern it adds, so a `~/x/../labels.slp` parent would otherwise become
//! `~/**`).
//!
//! The grant itself ([`grant_file`]) is the file plus its parent directory
//! (recursively), so the sibling `*.sleap-tmp-*` file of the atomic save,
//! `models/`, `predictions/` and videos next to the project stay reachable. The
//! parent is NOT granted when it is a filesystem root (`/`, `C:\`,
//! `\\server\share\`) or the user's home directory: there only the file itself
//! is granted. `deny` entries in the capability always take precedence over any
//! runtime grant (tauri-plugin-fs checks the forbidden patterns of both scopes
//! before the allowed ones).

use std::path::{Component, Path, PathBuf};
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
// Path resolution
// ---------------------------------------------------------------------------

/// Whether a path is absolute and spelled without `.` / `..` segments. Checked
/// on the string: `Path::components()` silently drops interior `.` segments.
pub(crate) fn is_clean_absolute(path: &Path) -> bool {
    path.is_absolute()
        && path
            .to_string_lossy()
            .split(['/', '\\'])
            .all(|seg| seg != "." && seg != "..")
}

/// Canonical form of an EXISTING path (symlinks, `.`/`..` and — on
/// case-insensitive filesystems — case resolved to what is on disk).
pub(crate) fn resolve_existing(path: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(path).ok()
}

/// Canonical form of a file that may not exist yet (a save target): the
/// canonical existing path, or the canonical parent joined with the file name.
/// `None` when neither the path nor its parent resolves, or the last component
/// is not a plain name.
pub(crate) fn resolve_target(path: &Path) -> Option<PathBuf> {
    if let Some(p) = resolve_existing(path) {
        return Some(p);
    }
    let name = match path.components().next_back()? {
        Component::Normal(n) => n.to_os_string(),
        _ => return None,
    };
    Some(resolve_existing(path.parent()?)?.join(name))
}

/// The user's home directory, canonicalized so it compares against canonical
/// paths (falls back to the raw value if it can't be resolved).
fn canonical_home(home: Option<&Path>) -> Option<PathBuf> {
    home.map(|h| resolve_existing(h).unwrap_or_else(|| h.to_path_buf()))
}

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
/// a UNC share root `\\server\share\`) or the user's home directory. Callers
/// pass CANONICAL paths (see the module docs).
pub(crate) fn is_root_or_home(dir: &Path, home: Option<&Path>) -> bool {
    dir.parent().is_none() || home.is_some_and(|h| same_dir(dir, h))
}

/// The directory to grant (recursively) alongside a user-opened file, given its
/// CANONICAL path: its parent, unless that parent is a root or the home
/// directory (or the path has no parent at all).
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

/// Also allow `raw` (the spelling the frontend will use, e.g. `/tmp/...` for
/// `/private/tmp/...`) when it is clean and resolves to exactly `canonical`:
/// the fs plugin only canonicalizes paths that EXIST, so a not-yet-written
/// sibling temp file is matched by spelling.
fn also_allow_spelling(
    scope: &tauri::fs::Scope,
    raw: &Path,
    canonical: &Path,
    allow: impl Fn(&tauri::fs::Scope, &Path),
) {
    if raw != canonical
        && is_clean_absolute(raw)
        && resolve_existing(raw).is_some_and(|r| r == canonical)
    {
        allow(scope, raw);
    }
}

/// Grant a user-opened FILE (an existing file or a save target): the file, plus
/// its parent directory recursively unless that is a root or home. Everything is
/// decided on the canonical path. Returns the canonical file and the granted
/// directory, or `None` (nothing granted) if the path can't be resolved.
pub(crate) fn grant_file(
    scope: &tauri::fs::Scope,
    file: &Path,
    home: Option<&Path>,
) -> Option<(PathBuf, Option<PathBuf>)> {
    let target = resolve_target(file)?;
    let _ = scope.allow_file(&target);
    if file != target && is_clean_absolute(file) && resolve_target(file).as_ref() == Some(&target) {
        let _ = scope.allow_file(file);
    }
    let home = canonical_home(home);
    let dir = parent_dir_to_grant(&target, home.as_deref());
    if let Some(d) = &dir {
        let _ = scope.allow_directory(d, true);
        if let Some(raw_parent) = file.parent() {
            also_allow_spelling(scope, raw_parent, d, |s, p| {
                let _ = s.allow_directory(p, true);
            });
        }
    }
    Some((target, dir))
}

/// Grant a user-picked FOLDER: recursively, unless (canonically) it is a root or
/// home — then only its direct children, which is what the dialog plugin granted
/// before. Returns whether the grant was recursive, or `None` if unresolvable.
pub(crate) fn grant_dir(scope: &tauri::fs::Scope, dir: &Path, home: Option<&Path>) -> Option<bool> {
    let canonical = resolve_existing(dir)?;
    let home = canonical_home(home);
    let recursive = !is_root_or_home(&canonical, home.as_deref());
    let _ = scope.allow_directory(&canonical, recursive);
    also_allow_spelling(scope, dir, &canonical, |s, p| {
        let _ = s.allow_directory(p, recursive);
    });
    Some(recursive)
}

// ---------------------------------------------------------------------------
// Trusted-project record (Recent Projects / autosave re-grants)
// ---------------------------------------------------------------------------

/// Comparison key for a trusted path: logically normalized (`.`/`..` removed),
/// and on Windows case-folded with `/` → `\`.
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

/// Remove `path` from `list`. Returns whether the list changed.
pub(crate) fn remove_from_list(list: &mut Vec<String>, path: &str) -> bool {
    let key = trusted_key(path);
    let before = list.len();
    list.retain(|p| trusted_key(p) != key);
    list.len() != before
}

/// Whether `path` was recorded by a trusted open.
pub(crate) fn is_in_list(list: &[String], path: &str) -> bool {
    let key = trusted_key(path);
    list.iter().any(|p| trusted_key(p) == key)
}

/// Parse a persisted record, dropping anything that isn't an absolute `.slp`
/// path. `None` when the text isn't a JSON array of strings at all (garbled).
pub(crate) fn parse_trusted(raw: &str) -> Option<Vec<String>> {
    let parsed: Vec<String> = serde_json::from_str(raw).ok()?;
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
    Some(out)
}

/// `~/.sleap-app/trusted-projects.json`. `~/.sleap-app/**` is in the fs scope's
/// `deny` list and under no `allow` entry, so the fs plugin can't read or write
/// it (unlike `$APPDATA/**`, which the scope allows).
fn trusted_store_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".sleap-app").join(TRUSTED_FILE_NAME))
}

/// Canonical paths of `.slp` projects the user opened or saved through a
/// trusted channel, persisted so Recent Projects and autosave recovery can
/// re-grant them after a restart (runtime fs-scope grants live only in memory).
///
/// No in-memory cache: every operation re-reads the file under `lock`, so
/// several windows (one process) never lose each other's entries, and a second
/// process (a dev build next to the release app) loses at most a racing write
/// rather than everything it recorded since it started.
pub struct TrustedProjects {
    store: Option<PathBuf>,
    lock: Mutex<()>,
}

impl Default for TrustedProjects {
    fn default() -> Self {
        Self::with_store(trusted_store_path())
    }
}

/// Unique sibling temp name for an atomic write of `store`.
fn temp_name_for(store: &Path) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut name = store.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.{nanos}.tmp", std::process::id()));
    store.with_file_name(name)
}

impl TrustedProjects {
    pub(crate) fn with_store(store: Option<PathBuf>) -> Self {
        Self { store, lock: Mutex::new(()) }
    }

    /// Read the record. A missing file is an empty record; a garbled one is
    /// moved aside (`*.corrupt`) so it is kept for inspection, then treated as
    /// empty.
    fn read(&self, store: &Path) -> Vec<String> {
        let Ok(raw) = std::fs::read_to_string(store) else {
            return Vec::new();
        };
        match parse_trusted(&raw) {
            Some(list) => list,
            None => {
                eprintln!("[fs-grants] trusted-projects record is garbled; moving it aside");
                let _ = std::fs::rename(store, store.with_extension("json.corrupt"));
                Vec::new()
            }
        }
    }

    /// Atomically replace the record with `list`: unique temp file, verified to
    /// parse back to the same list, then renamed over the record. On any failure
    /// the previous record is left untouched.
    fn write(store: &Path, list: &[String]) -> std::io::Result<()> {
        if let Some(dir) = store.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let bytes = serde_json::to_vec_pretty(list)?;
        let round_trip = std::str::from_utf8(&bytes).ok().and_then(parse_trusted);
        if round_trip.as_deref() != Some(list) {
            return Err(std::io::Error::other("trusted-projects record failed to round-trip"));
        }
        let tmp = temp_name_for(store);
        if let Err(e) = std::fs::write(&tmp, &bytes).and_then(|_| std::fs::rename(&tmp, store)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        Ok(())
    }

    /// Read-modify-write under the lock. `f` returns whether it changed the list.
    fn update(&self, f: impl FnOnce(&mut Vec<String>) -> bool) {
        let Some(store) = self.store.as_deref() else {
            return;
        };
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut list = self.read(store);
        if f(&mut list) {
            if let Err(e) = Self::write(store, &list) {
                eprintln!("[fs-grants] could not persist trusted projects: {e}");
            }
        }
    }

    /// Record a trusted open of the CANONICAL `path` (no-op unless it is an
    /// absolute `.slp`).
    pub(crate) fn record(&self, path: &Path) {
        if !path.is_absolute() || !is_project_file(path) {
            return;
        }
        let path = path.to_string_lossy().into_owned();
        self.update(|list| record_in_list(list, &path));
    }

    /// Forget `paths` (each matched as given and, if it or its folder resolves,
    /// canonically),
    /// or every entry when `paths` is `None`.
    pub(crate) fn forget(&self, paths: Option<&[String]>) {
        self.update(|list| match paths {
            None => {
                let changed = !list.is_empty();
                list.clear();
                changed
            }
            Some(paths) => {
                let mut changed = false;
                for p in paths {
                    changed |= remove_from_list(list, p);
                    // Canonical spelling too (via the parent if the file is gone).
                    if let Some(c) = resolve_target(Path::new(p.trim())) {
                        changed |= remove_from_list(list, &c.to_string_lossy());
                    }
                }
                changed
            }
        });
    }

    pub(crate) fn contains(&self, path: &str) -> bool {
        let Some(store) = self.store.as_deref() else {
            return false;
        };
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        is_in_list(&self.read(store), path)
    }
}

// ---------------------------------------------------------------------------
// App-level grant entry points
// ---------------------------------------------------------------------------

/// Grant a path the user opened through a trusted channel (dialog pick or save
/// target, drag-drop, OS file association / CLI / single-instance forward) and,
/// for a `.slp` file, record its canonical path for later re-grants. An existing
/// directory gets a folder grant; anything else (including a save target that
/// doesn't exist yet) a file grant.
pub(crate) fn grant_user_opened_path<R: Runtime, M: Manager<R>>(app: &M, path: &Path) {
    let Some(scope) = app.try_fs_scope() else {
        return;
    };
    let home = dirs::home_dir();
    if path.is_dir() {
        grant_dir(&scope, path, home.as_deref());
        return;
    }
    let Some((target, _)) = grant_file(&scope, path, home.as_deref()) else {
        return;
    };
    if let Some(trusted) = app.try_state::<TrustedProjects>() {
        trusted.record(&target);
    }
}

/// Grant every path of a native drag-drop.
pub(crate) fn grant_dropped_paths<R: Runtime, M: Manager<R>>(app: &M, paths: &[PathBuf]) {
    for p in paths {
        grant_user_opened_path(app, p);
    }
}

/// `on_window_event` hook for OS drag-and-drop. Every window in this app is a
/// `WebviewWindow`, whose (single, `WindowContent`) webview reports drops as a
/// WINDOW event (`tauri-runtime-wry` sends `SynthesizedWindowEvent::DragDrop`,
/// surfaced as `WindowEvent::DragDrop`) — `WebviewEvent::DragDrop` is only sent
/// for child webviews, which this app doesn't create.
///
/// Ordering: tauri runs its own handler (which queues the `tauri://drag-drop`
/// emit to the page) and then the global `on_window_event` handlers
/// synchronously on the event loop. The page's drop callback may start running
/// in the web process, but every IPC call it makes (the `readFile` of the
/// project, a save) is served by this same event loop, so it is handled only
/// after this grant has been made.
pub(crate) fn grant_on_window_drop<R: Runtime>(window: &tauri::Window<R>, event: &tauri::WindowEvent) {
    if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
        grant_dropped_paths(window, paths);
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

/// The blocking body of [`regrant_trusted_project`]. Refuses (grants nothing)
/// unless `path` is a clean absolute `.slp` spelling (no `.`/`..`) of an
/// existing regular file whose CANONICAL path is in the record. A recorded
/// entry whose file is gone is dropped from the record.
pub(crate) fn regrant_trusted_project_blocking<R: Runtime, M: Manager<R>>(app: &M, path: &str) -> bool {
    let Some(trusted) = app.try_state::<TrustedProjects>() else {
        return false;
    };
    let raw = PathBuf::from(path.trim());
    if !is_clean_absolute(&raw) || !is_project_file(&raw) {
        return false;
    }
    let Some(canonical) = resolve_existing(&raw) else {
        // Missing file: forget it if it was recorded under this spelling.
        trusted.forget(Some(&[path.trim().to_string()]));
        return false;
    };
    if !canonical.is_file() || !is_project_file(&canonical) {
        return false;
    }
    if !trusted.contains(&canonical.to_string_lossy()) {
        return false;
    }
    let Some(scope) = app.try_fs_scope() else {
        return false;
    };
    let home = dirs::home_dir();
    // Grant from the SAME canonical path the record check used; the clean raw
    // spelling is added only if it resolves to it (see `grant_file`).
    if grant_file(&scope, &raw, home.as_deref()).map(|(t, _)| t) != Some(canonical.clone()) {
        return false;
    }
    trusted.record(&canonical);
    true
}

/// Re-grant a project the user opened before (Recent Projects, autosave
/// recovery): runtime grants don't survive a restart. See
/// [`regrant_trusted_project_blocking`] for what is refused. Async, with the
/// file-system work on a blocking thread, so an entry on a slow or dead network
/// mount can't freeze the UI (sync commands run on the main thread).
#[tauri::command]
pub async fn regrant_trusted_project<R: Runtime>(app: tauri::AppHandle<R>, path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || regrant_trusted_project_blocking(&app, &path))
        .await
        .unwrap_or(false)
}

/// Forget projects from the trusted record (Recent Projects ▸ Remove / Clear):
/// `paths` = those entries, `None` = everything. Only ever narrows what can be
/// re-granted, so taking paths from the WebView is fine.
#[tauri::command]
pub async fn forget_trusted_projects<R: Runtime>(
    app: tauri::AppHandle<R>,
    paths: Option<Vec<String>>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(trusted) = app.try_state::<TrustedProjects>() {
            trusted.forget(paths.as_deref());
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::utils::config::FsScope;

    /// A unique, real directory tree under the OS temp dir, removed on drop.
    /// Grants resolve paths on disk, so the tests need real files. (The temp
    /// dir is in the capability's static allow list, so grant coverage is
    /// checked against the RUNTIME scope alone, never the combined one.)
    struct Tree(PathBuf);
    impl Tree {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("sleap-fs-grants-{tag}-{}-{nanos}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Tree(dir)
        }
        fn file(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, b"x").unwrap();
            p
        }
        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            std::fs::create_dir_all(&p).unwrap();
            p
        }
        /// Canonical form of the tree root (e.g. /private/var/... on macOS).
        fn canon(&self) -> PathBuf {
            std::fs::canonicalize(&self.0).unwrap()
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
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

    fn runtime_scope<M: Manager<tauri::test::MockRuntime>>(app: &M) -> tauri::fs::Scope {
        tauri::fs::Scope::new(app, &FsScope::default()).unwrap()
    }

    /// The `fs:scope` allow/deny of `capabilities/default.json`, built the way
    /// tauri-plugin-fs builds its per-command capability scope.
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

    /// A RE-IMPLEMENTATION (not a call) of the decision in tauri-plugin-fs
    /// 2.5.1 `commands::resolve_path`: usable when neither the runtime scope nor
    /// the capability scope forbids the path and either allows it — forbidden
    /// always wins. The plugin's function needs a live webview, so it isn't
    /// called; if the plugin changes its order of checks this must follow.
    fn plugin_allows(runtime: &tauri::fs::Scope, cap: &tauri::fs::Scope, path: &Path) -> bool {
        if runtime.is_forbidden(path) || cap.is_forbidden(path) {
            return false;
        }
        runtime.is_allowed(path) || cap.is_allowed(path)
    }

    // --- pure planning -----------------------------------------------------

    #[test]
    fn parent_is_granted_for_a_project_in_a_non_standard_folder() {
        let file = PathBuf::from(if cfg!(windows) { r"C:\lab\proj\labels.slp" } else { "/lab/proj/labels.slp" });
        assert_eq!(parent_dir_to_grant(&file, Some(&home())), file.parent().map(Path::to_path_buf));
    }

    #[test]
    fn parent_is_not_granted_at_a_root_or_home() {
        let root = if cfg!(windows) { PathBuf::from("C:\\labels.slp") } else { PathBuf::from("/labels.slp") };
        assert_eq!(parent_dir_to_grant(&root, Some(&home())), None);
        assert_eq!(parent_dir_to_grant(&home().join("labels.slp"), Some(&home())), None);
        assert_eq!(parent_dir_to_grant(&root, None), None);
        assert_eq!(parent_dir_to_grant(Path::new("labels.slp"), None), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_drive_and_share_roots_are_not_granted() {
        let h = home();
        assert_eq!(parent_dir_to_grant(Path::new(r"D:\labels.slp"), Some(&h)), None);
        assert_eq!(parent_dir_to_grant(Path::new(r"\\server\share\labels.slp"), Some(&h)), None);
        assert_eq!(parent_dir_to_grant(Path::new(r"\\?\UNC\server\share\labels.slp"), Some(&h)), None);
        assert_eq!(
            parent_dir_to_grant(Path::new(r"\\server\share\lab\labels.slp"), Some(&h)),
            Some(PathBuf::from(r"\\server\share\lab"))
        );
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
    fn clean_absolute_rejects_dot_components() {
        let base = if cfg!(windows) { r"C:\a" } else { "/a" };
        assert!(is_clean_absolute(&Path::new(base).join("b").join("c.slp")));
        assert!(!is_clean_absolute(&Path::new(base).join("..").join("c.slp")));
        assert!(!is_clean_absolute(&Path::new(base).join(".").join("c.slp")));
        assert!(!is_clean_absolute(Path::new("rel/c.slp")));
    }

    // --- grant_file / grant_dir on real paths ------------------------------

    #[test]
    fn grant_file_covers_sibling_temp_models_and_predictions() {
        let t = Tree::new("cover");
        let file = t.file("lab/proj/labels.slp");
        let app = mock_app();
        let rt = runtime_scope(&app);

        let (target, dir) = grant_file(&rt, &file, Some(&home())).unwrap();
        assert_eq!(target, t.canon().join("lab/proj/labels.slp"));
        assert_eq!(dir, Some(t.canon().join("lab/proj")));
        // Spelled the way the frontend spells them (raw, e.g. /var/... on macOS
        // where the canonical form is /private/var/...), existing or not.
        for reachable in [
            file.clone(),
            t.0.join("lab/proj/labels.slp.sleap-tmp-1234-abcd"),
            t.0.join("lab/proj/models/run1/training_config.yaml"),
            t.0.join("lab/proj/predictions/labels.predictions.slp"),
            t.0.join("lab/proj/video.mp4"),
        ] {
            assert!(rt.is_allowed(&reachable), "{} should be granted", reachable.display());
        }
        for unreachable in [
            t.0.join("lab"),
            t.0.join("lab/other-proj/labels.slp"),
            t.0.join("lab/secret.txt"),
        ] {
            assert!(!rt.is_allowed(&unreachable), "{} must not be granted", unreachable.display());
        }
    }

    #[test]
    fn save_target_that_does_not_exist_yet_gets_file_and_folder() {
        let t = Tree::new("savetarget");
        t.dir("out");
        let target = t.0.join("out/new.slp");
        let app = mock_app();
        let rt = runtime_scope(&app);
        let (canonical, dir) = grant_file(&rt, &target, Some(&home())).unwrap();
        assert_eq!(canonical, t.canon().join("out/new.slp"));
        assert_eq!(dir, Some(t.canon().join("out")));
        assert!(rt.is_allowed(&target));
        assert!(rt.is_allowed(t.0.join("out/new.slp.sleap-tmp-1")));
        // A target whose folder doesn't exist grants nothing.
        assert!(grant_file(&rt, &t.0.join("missing-dir/new.slp"), Some(&home())).is_none());
    }

    #[test]
    fn project_directly_in_home_grants_only_the_file() {
        let h = Tree::new("home"); // stands in for $HOME
        let file = h.file("labels.slp");
        let app = mock_app();
        let rt = runtime_scope(&app);
        assert_eq!(grant_file(&rt, &file, Some(&h.0)).unwrap().1, None);
        assert!(rt.is_allowed(&file));
        assert!(!rt.is_allowed(h.0.join("other.txt")));
        assert!(!rt.is_allowed(h.0.join("models/x.yaml")));
        assert!(!rt.is_allowed(h.0.join("labels.slp.sleap-tmp-1")));
    }

    /// Review finding: a `..` spelling of a home-level project used to make the
    /// parent look like `~/Documents/..` (≠ home), and `allow_directory`'s
    /// canonicalized pattern then granted all of `~/**`.
    #[test]
    fn dot_dot_and_dot_spellings_cannot_widen_a_home_level_grant() {
        let h = Tree::new("dotdot");
        h.file("labels.slp");
        h.dir("Documents");
        for spelling in [
            h.0.join("Documents").join("..").join("labels.slp"),
            h.0.join(".").join("labels.slp"),
        ] {
            let app = mock_app();
            let rt = runtime_scope(&app);
            let (target, dir) = grant_file(&rt, &spelling, Some(&h.0)).unwrap();
            assert_eq!(target, h.canon().join("labels.slp"));
            assert_eq!(dir, None, "{} must grant the file only", spelling.display());
            assert!(!rt.is_allowed(h.0.join("secret.txt")));
            assert!(!rt.is_allowed(h.canon().join("secret.txt")));
            assert!(!rt.is_allowed(h.0.join("Documents/x.txt")));
        }
        // Same for a folder pick spelled through `..`.
        let app = mock_app();
        let rt = runtime_scope(&app);
        assert_eq!(grant_dir(&rt, &h.0.join("Documents").join(".."), Some(&h.0)), Some(false));
        assert!(!rt.is_allowed(h.0.join("Documents/nested/x.txt")));
    }

    /// A symlinked project whose REAL parent is home gets the file only, and the
    /// link's own folder isn't granted either (it isn't where the file lives).
    #[cfg(unix)]
    #[test]
    fn symlink_to_a_home_level_file_grants_only_the_file() {
        let h = Tree::new("symhome");
        let real = h.file("labels.slp");
        let other = Tree::new("symlinkdir");
        let link = other.dir("proj").join("link.slp");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let app = mock_app();
        let rt = runtime_scope(&app);
        let (target, dir) = grant_file(&rt, &link, Some(&h.0)).unwrap();
        assert_eq!(target, h.canon().join("labels.slp"));
        assert_eq!(dir, None);
        assert!(rt.is_allowed(&real));
        assert!(!rt.is_allowed(h.0.join("secret.txt")));
        assert!(!rt.is_allowed(other.0.join("proj/other.slp")));
    }

    /// On a case-insensitive filesystem (macOS default) a case variant of home
    /// must still be recognised as home.
    #[test]
    fn case_variant_of_home_is_still_home() {
        let h = Tree::new("CaseHome");
        h.file("labels.slp");
        let variant = PathBuf::from(h.0.to_string_lossy().to_lowercase());
        if variant == h.0 || !variant.exists() {
            eprintln!("skipping: case-sensitive filesystem or no case to vary");
            return;
        }
        let app = mock_app();
        let rt = runtime_scope(&app);
        let (_, dir) = grant_file(&rt, &variant.join("labels.slp"), Some(&h.0)).unwrap();
        assert_eq!(dir, None);
        assert!(!rt.is_allowed(h.0.join("secret.txt")));
        assert!(!rt.is_allowed(h.canon().join("secret.txt")));
    }

    #[test]
    fn folder_picks_are_recursive_except_root_or_home() {
        let t = Tree::new("folders");
        let models = t.dir("models/run1");
        let app = mock_app();
        let rt = runtime_scope(&app);
        assert_eq!(grant_dir(&rt, &models, Some(&home())), Some(true));
        assert!(rt.is_allowed(models.join("viz/a.png")));

        let h = Tree::new("folderhome");
        assert_eq!(grant_dir(&rt, &h.0, Some(&h.0)), Some(false));
        assert!(rt.is_allowed(h.0.join("direct-child.txt")));
        assert!(!rt.is_allowed(h.0.join("dir/nested.txt")));
        assert_eq!(grant_dir(&rt, &t.0.join("does-not-exist"), Some(&home())), None);
    }

    // --- properties of the capability (hold with or without this module) ----

    #[test]
    fn capability_deny_entries_win_over_runtime_grants() {
        let app = mock_app();
        let rt = runtime_scope(&app);
        let cap = capability_scope(&app);
        let h = home();
        // Granted directly (these folders may not exist on the test machine).
        for (dir, secret) in [
            (h.join(".ssh"), h.join(".ssh").join("id_ed25519")),
            (h.join(".aws"), h.join(".aws").join("credentials")),
            (h.join(".config"), h.join(".config").join("gh").join("hosts.yml")),
            (h.join(".sleap-app"), h.join(".sleap-app").join(TRUSTED_FILE_NAME)),
        ] {
            let _ = rt.allow_directory(&dir, true);
            assert!(rt.is_allowed(&secret), "runtime grant covers {}", secret.display());
            assert!(!plugin_allows(&rt, &cap, &secret), "deny must win for {}", secret.display());
        }
    }

    #[test]
    fn trusted_store_is_denied_to_the_fs_plugin() {
        let app = mock_app();
        let rt = runtime_scope(&app);
        let cap = capability_scope(&app);
        let store = trusted_store_path().unwrap();
        assert!(!plugin_allows(&rt, &cap, &store));
        assert!(cap.is_forbidden(&store));
    }

    // --- trusted record ------------------------------------------------------

    #[test]
    fn trusted_list_is_mru_deduplicated_and_capped() {
        let mut list = Vec::new();
        assert!(record_in_list(&mut list, "/a/one.slp"));
        assert!(record_in_list(&mut list, "/a/two.slp"));
        assert!(!record_in_list(&mut list, "/a/two.slp"), "already first: unchanged");
        assert!(record_in_list(&mut list, "/a/one.slp"));
        assert_eq!(list, vec!["/a/one.slp".to_string(), "/a/two.slp".to_string()]);
        assert!(is_in_list(&list, "/a/one.slp"));
        assert!(!is_in_list(&list, "/a/three.slp"));
        assert!(remove_from_list(&mut list, "/a/one.slp"));
        assert!(!remove_from_list(&mut list, "/a/one.slp"));

        for i in 0..(MAX_TRUSTED_PROJECTS + 10) {
            record_in_list(&mut list, &format!("/p/{i}.slp"));
        }
        assert_eq!(list.len(), MAX_TRUSTED_PROJECTS);
        assert!(is_in_list(&list, &format!("/p/{}.slp", MAX_TRUSTED_PROJECTS + 9)));
    }

    #[test]
    fn parse_trusted_flags_garbage_and_drops_bad_entries() {
        assert!(parse_trusted("").is_none());
        assert!(parse_trusted("{not json").is_none());
        assert!(parse_trusted(r#"{"paths": []}"#).is_none());
        assert_eq!(parse_trusted("[]"), Some(vec![]));
        let abs = if cfg!(windows) { r"C:\lab\a.slp" } else { "/lab/a.slp" }.to_string();
        let raw = serde_json::to_string(&vec![
            abs.clone(),
            "relative/b.slp".to_string(),
            "/lab/video.mp4".to_string(),
            abs.clone(),
        ])
        .unwrap();
        assert_eq!(parse_trusted(&raw), Some(vec![abs]));
    }

    #[test]
    fn trusted_projects_persist_and_can_be_forgotten() {
        let t = Tree::new("persist");
        let store = t.0.join("store").join(TRUSTED_FILE_NAME);
        let a = t.canon().join("a.slp");
        let b = t.canon().join("b.slp");
        {
            let tp = TrustedProjects::with_store(Some(store.clone()));
            tp.record(&a);
            tp.record(&b);
            tp.record(&t.canon().join("video.mp4")); // not a project: ignored
            tp.record(Path::new("relative.slp")); // not absolute: ignored
        }
        let tp = TrustedProjects::with_store(Some(store.clone()));
        assert!(tp.contains(&a.to_string_lossy()));
        assert!(tp.contains(&b.to_string_lossy()));
        assert!(!tp.contains(&t.canon().join("video.mp4").to_string_lossy()));
        tp.forget(Some(&[a.to_string_lossy().into_owned()]));
        assert!(!tp.contains(&a.to_string_lossy()));
        assert!(tp.contains(&b.to_string_lossy()));
        tp.forget(None);
        assert!(!tp.contains(&b.to_string_lossy()));
    }

    /// Review finding: concurrent records (several windows) must not lose each
    /// other's entries or leave temp files behind; a garbled record is moved
    /// aside rather than silently overwritten.
    #[test]
    fn concurrent_records_are_all_kept_and_garbage_is_moved_aside() {
        let t = Tree::new("race");
        let store = t.0.join(TRUSTED_FILE_NAME);
        let tp = std::sync::Arc::new(TrustedProjects::with_store(Some(store.clone())));
        let root = t.canon();
        let threads: Vec<_> = (0..4)
            .map(|w| {
                let tp = tp.clone();
                let root = root.clone();
                std::thread::spawn(move || {
                    for i in 0..10 {
                        tp.record(&root.join(format!("w{w}-{i}.slp")));
                    }
                })
            })
            .collect();
        for th in threads {
            th.join().unwrap();
        }
        for w in 0..4 {
            for i in 0..10 {
                assert!(tp.contains(&root.join(format!("w{w}-{i}.slp")).to_string_lossy()));
            }
        }
        let leftovers: Vec<_> = std::fs::read_dir(&t.0)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left behind");

        std::fs::write(&store, b"{garbled").unwrap();
        tp.record(&root.join("after.slp"));
        assert!(tp.contains(&root.join("after.slp").to_string_lossy()));
        assert_eq!(
            std::fs::read_to_string(store.with_extension("json.corrupt")).unwrap(),
            "{garbled"
        );
    }

    // --- app-level flows -----------------------------------------------------

    /// An untrusted (JS-supplied) path is refused; a path recorded by a trusted
    /// open is re-granted with its folder after a "restart"; `.`/`..` spellings
    /// are refused outright; a recorded file that disappeared is forgotten.
    #[test]
    fn regrant_only_honours_clean_spellings_of_recorded_projects() {
        let t = Tree::new("regrant");
        let store = t.0.join("store").join(TRUSTED_FILE_NAME);
        let trusted_file = t.file("proj/labels.slp");
        let untrusted_file = t.file("proj/other.slp");
        t.dir("proj/sub");

        {
            let app = mock_app();
            app.manage(TrustedProjects::with_store(Some(store.clone())));
            grant_user_opened_path(app.handle(), &trusted_file);
            assert!(app.fs_scope().is_allowed(&trusted_file));
            assert!(app.fs_scope().is_allowed(t.0.join("proj/models/x.yaml")));
        }

        let app = mock_app();
        app.manage(TrustedProjects::with_store(Some(store.clone())));
        let scope = app.fs_scope();
        assert!(!scope.is_allowed(&untrusted_file));

        let s = |p: &Path| p.to_string_lossy().into_owned();
        assert!(!regrant_trusted_project_blocking(app.handle(), &s(&untrusted_file)));
        for bad in [
            s(&t.0.join("proj/sub/../labels.slp")),
            s(&t.0.join("proj/./labels.slp")),
            s(&t.0.join("proj")),
            "labels.slp".to_string(),
        ] {
            assert!(!regrant_trusted_project_blocking(app.handle(), &bad), "{bad}");
        }
        assert!(!scope.is_allowed(&untrusted_file), "refusals grant nothing");

        assert!(regrant_trusted_project_blocking(app.handle(), &s(&trusted_file)));
        assert!(scope.is_allowed(&trusted_file));
        assert!(scope.is_allowed(&untrusted_file), "folder grant covers siblings");

        // The recorded file disappears: refused and dropped from the record.
        std::fs::remove_file(&trusted_file).unwrap();
        assert!(!regrant_trusted_project_blocking(app.handle(), &s(&trusted_file)));
        assert!(!app
            .state::<TrustedProjects>()
            .contains(&t.canon().join("proj/labels.slp").to_string_lossy()));
    }

    #[cfg(unix)]
    #[test]
    fn regrant_through_a_symlink_grants_the_real_folder_not_the_links() {
        let t = Tree::new("regrantlink");
        let store = t.0.join("store").join(TRUSTED_FILE_NAME);
        let real = t.file("real/labels.slp");
        let link = t.dir("links").join("labels.slp");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let app = mock_app();
        app.manage(TrustedProjects::with_store(Some(store)));
        grant_user_opened_path(app.handle(), &real);

        let app2 = mock_app();
        app2.manage(TrustedProjects::with_store(Some(t.0.join("store").join(TRUSTED_FILE_NAME))));
        assert!(regrant_trusted_project_blocking(app2.handle(), &link.to_string_lossy()));
        // The real folder is granted (by its canonical spelling; the link's
        // folder resolves elsewhere so its spelling isn't added).
        assert!(app2.fs_scope().is_allowed(t.canon().join("real/models/x.yaml")));
        assert!(!app2.fs_scope().is_allowed(t.0.join("links/other.txt")));
    }

    #[test]
    fn a_dropped_or_picked_directory_gets_a_folder_grant_not_a_file_grant() {
        let t = Tree::new("dropdir");
        let dir = t.dir("images/sub");
        let app = mock_app();
        app.manage(TrustedProjects::with_store(Some(t.0.join(TRUSTED_FILE_NAME))));
        grant_dropped_paths(app.handle(), &[t.0.join("images")]);
        assert!(app.fs_scope().is_allowed(dir.join("frame0.png")));
        assert!(!app.state::<TrustedProjects>().contains(&t.canon().join("images").to_string_lossy()));
    }

    /// Review finding (blocker): drops on a `WebviewWindow` arrive as a WINDOW
    /// event. The hook must grant on `WindowEvent::DragDrop(Drop)` (and only on
    /// Drop), and lib.rs must call it from `on_window_event`.
    #[test]
    fn window_drag_drop_event_grants_the_dropped_project() {
        let t = Tree::new("windowdrop");
        let file = t.file("proj/labels.slp");
        let app = mock_app();
        app.manage(TrustedProjects::with_store(Some(t.0.join(TRUSTED_FILE_NAME))));
        let ww = tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
            .build()
            .unwrap();
        let window = ww.as_ref().window();

        let enter = tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Enter {
            paths: vec![file.clone()],
            position: tauri::PhysicalPosition::new(0.0, 0.0),
        });
        grant_on_window_drop(&window, &enter);
        assert!(!app.fs_scope().is_allowed(&file), "hovering must not grant");

        let drop = tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop {
            paths: vec![file.clone()],
            position: tauri::PhysicalPosition::new(0.0, 0.0),
        });
        grant_on_window_drop(&window, &drop);
        assert!(app.fs_scope().is_allowed(&file));
        assert!(app.fs_scope().is_allowed(t.0.join("proj/labels.slp.sleap-tmp-1")));
        assert!(app.state::<TrustedProjects>().contains(&t.canon().join("proj/labels.slp").to_string_lossy()));
    }

    #[test]
    fn lib_rs_wires_the_drop_grant_into_on_window_event() {
        let lib_rs = include_str!("lib.rs");
        let start = lib_rs.find(".on_window_event(|window, event| {").expect("on_window_event hook");
        let body = &lib_rs[start..start + 600];
        assert!(
            body.contains("fs_grants::grant_on_window_drop(window, event);"),
            "on_window_event must call fs_grants::grant_on_window_drop"
        );
    }
}
