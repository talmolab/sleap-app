//! The shared per-user SLEAP folder (`~/.sleap`) and this app's place in it.
//!
//! ```text
//! ~/.sleap/            root ($SLEAP_HOME moves it)
//!   <version>/         legacy SLEAP (<= 1.6): never touched
//!   models/            sleap-nn's model cache (not secret)
//!   connect/           sleap-connect's worker state      (sensitive)
//!   app/               this app's state                  (sensitive)
//! ```
//!
//! The layout is specified in sleap-io's docs (`docs/sleap-home.md`, Python
//! module `sleap_io.home`); sleap-connect keeps the Python copy in
//! `sleap_connect/home.py`. The constants below are this app's copy, checked
//! against the spec table by `tests::constants_match_the_spec`.
//!
//! `app/` holds the desktop client's signing key (`connect_identity.key`), the
//! preferences backup, the trusted-projects record, the AI-agent bridge files and
//! the `sleap-mcp` launcher. It used to be `~/.sleap-app`; [`migrate_app_dir`]
//! imports that once, at startup, with the same rules sleap-connect uses:
//!
//! - only without `$SLEAP_HOME`: while it is set, the folder is
//!   `$SLEAP_HOME/app` and the old one is neither imported, linked nor read;
//! - only a real folder is imported: an old folder that is itself a link is
//!   left alone and skipped, and the user is told how to keep using it;
//! - one rename on one file system, so an interruption leaves either the old or
//!   the new state, and of two launches at once only one can move it;
//! - an existing `~/.sleap/app` always wins (nothing is merged or overwritten);
//! - if the rename fails (another disk, a file held open on Windows -- e.g. an
//!   AI agent running the `sleap-mcp.exe` copy) the old folder stays in use
//!   ([`app_dir`] returns it) and the import is retried at the next launch;
//! - afterwards `~/.sleap-app` becomes a link to the new folder (a symlink on
//!   macOS/Linux, a directory junction on Windows), so AI-agent configs that name
//!   `~/.sleap-app/bin/sleap-mcp` and older app versions keep working;
//! - nothing is ever deleted, and legacy SLEAP's folders are never touched.
//!
//! On macOS and Linux `app/` is owner-only (0700, re-applied at every launch);
//! `~/.sleap` itself gets default permissions.
//!
//! The WebView never gets a path into `app/` or `connect/`: the fs scope denies
//! both (and [`forbid_sensitive_dirs`] covers `$SLEAP_HOME` at runtime).

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

// ---- the layout (copy of sleap-io's docs/sleap-home.md; keep in step) ----

/// Bump with every copy (sleap-io, sleap-connect) when a folder is added or renamed.
#[cfg_attr(not(test), allow(dead_code))]
pub const LAYOUT_VERSION: u32 = 1;
pub const ROOT_DIR_NAME: &str = ".sleap";
pub const ROOT_ENV: &str = "SLEAP_HOME";
pub const APP_DIR_NAME: &str = "app";
pub const CONNECT_DIR_NAME: &str = "connect";
pub const SENSITIVE_FOLDERS: &[&str] = &[CONNECT_DIR_NAME, APP_DIR_NAME];
/// Older per-user folders, newest first.
pub const APP_LEGACY_DIR_NAMES: &[&str] = &[".sleap-app"];
pub const CONNECT_LEGACY_DIR_NAMES: &[&str] = &[".sleap-connect", ".sleap-rtc"];
/// sleap-connect's own overrides (the connect folder itself), newest first.
pub const CONNECT_HOME_ENVS: &[&str] = &["SLEAP_CONNECT_HOME", "SLEAP_RTC_HOME"];

/// Written into the old folder just before it is moved (so it moves with it):
/// the old paths that should become links. Removed once done.
pub const IMPORT_MARKER: &str = ".imported-from.json";

/// Files re-tightened to 0600 at every launch.
const SECRET_FILES: &[&str] = &["connect_identity.key", "mcp-headers.json", "sleap-share.json"];

/// Where the user's home folder and the overrides come from. Tests build one
/// around a temporary folder; the app uses [`Env::current`].
#[derive(Clone, Debug)]
pub struct Env {
    pub home: PathBuf,
    pub root_override: Option<OsString>,
    pub connect_overrides: Vec<OsString>,
}

impl Env {
    /// The real home folder and environment (None without a home folder).
    pub fn current() -> Option<Self> {
        let home = dirs::home_dir()?;
        Some(Self {
            home,
            root_override: std::env::var_os(ROOT_ENV),
            connect_overrides: CONNECT_HOME_ENVS.iter().filter_map(std::env::var_os).collect(),
        })
    }

    /// A bare home folder with no overrides (tests).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn with_home(home: impl Into<PathBuf>) -> Self {
        Self { home: home.into(), root_override: None, connect_overrides: Vec::new() }
    }

    /// `$SLEAP_HOME`, if set (blank counts as unset).
    fn overridden_root(&self) -> Option<PathBuf> {
        self.root_override.as_ref().and_then(|v| override_path(&self.home, v))
    }

    /// The shared root: `$SLEAP_HOME`, else `<home>/.sleap`.
    pub fn root(&self) -> PathBuf {
        self.overridden_root().unwrap_or_else(|| self.home.join(ROOT_DIR_NAME))
    }

    /// Where this app's folder lives once imported: `<root>/app`.
    pub fn default_app_dir(&self) -> PathBuf {
        self.root().join(APP_DIR_NAME)
    }

    fn legacy_app_dirs(&self) -> Vec<PathBuf> {
        APP_LEGACY_DIR_NAMES.iter().map(|n| self.home.join(n)).collect()
    }

    /// This app's folder, after any import: `<root>/app`, or the old
    /// `~/.sleap-app` while it hasn't been imported yet (or something that
    /// isn't a folder blocks `<root>/app`). With `$SLEAP_HOME` set, always
    /// `$SLEAP_HOME/app`, whatever is or isn't there.
    pub fn app_dir(&self) -> PathBuf {
        let new = self.default_app_dir();
        if self.overridden_root().is_some() {
            return new;
        }
        let legacy = self.legacy_app_dirs();
        if in_the_way(&new).is_some() {
            return source(&legacy, &new).unwrap_or_else(|| legacy[0].clone());
        }
        if new.is_dir() && !is_empty_dir(&new) {
            return new;
        }
        source(&legacy, &new).unwrap_or(new)
    }

    /// sleap-connect's own overrides that are set, the one that wins first.
    fn connect_override_dirs(&self) -> Vec<PathBuf> {
        self.connect_overrides.iter().filter_map(|v| override_path(&self.home, v)).collect()
    }

    /// Where sleap-connect's folder may be, most likely first: `<root>/connect`,
    /// then the old names. An override (its own, else `$SLEAP_HOME`) names the
    /// one place; the old folders aren't used then.
    pub fn connect_dir_candidates(&self) -> Vec<PathBuf> {
        if let Some(dir) = self.connect_override_dirs().into_iter().next() {
            return vec![dir];
        }
        let mut out = vec![self.root().join(CONNECT_DIR_NAME)];
        if self.overridden_root().is_none() {
            out.extend(CONNECT_LEGACY_DIR_NAMES.iter().map(|n| self.home.join(n)));
        }
        out
    }

    /// Every folder holding SLEAP secrets, for exclusion lists: the sensitive
    /// folders under the configured root, under `~/.sleap`, sleap-connect's
    /// overrides, and every old name. `~/.sleap/models` and legacy SLEAP's
    /// preferences are deliberately not listed (nothing secret there).
    pub fn sensitive_dirs(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut push = |p: PathBuf| {
            if !out.contains(&p) {
                out.push(p);
            }
        };
        for name in SENSITIVE_FOLDERS {
            push(self.root().join(name));
            push(self.home.join(ROOT_DIR_NAME).join(name));
        }
        for p in self.connect_override_dirs() {
            push(p);
        }
        for name in CONNECT_LEGACY_DIR_NAMES {
            push(self.home.join(name));
        }
        for p in self.legacy_app_dirs() {
            push(p);
        }
        out
    }
}

/// The folder an override variable names: surrounding whitespace stripped, a
/// leading `~` expanded. None if it's blank (which counts as unset).
fn override_path(home: &Path, raw: &OsString) -> Option<PathBuf> {
    // A path that isn't valid Unicode is taken as it is.
    let Some(s) = raw.to_str() else {
        return Some(PathBuf::from(raw));
    };
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if s == "~" {
        return Some(home.to_path_buf());
    }
    if let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")) {
        return Some(home.join(rest));
    }
    Some(PathBuf::from(s))
}

/// This app's folder (see [`Env::app_dir`]); None without a home folder.
pub fn app_dir() -> Option<PathBuf> {
    Env::current().map(|e| e.app_dir())
}

/// A symlink, or (Windows) a directory junction: Rust reports both as
/// symlinks.
pub fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(false)
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

fn exists_no_follow(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn is_empty_dir(path: &Path) -> bool {
    path.is_dir() && fs::read_dir(path).map(|mut d| d.next().is_none()).unwrap_or(false)
}

/// Something that isn't a folder where the layout needs one, if any.
fn in_the_way(new: &Path) -> Option<PathBuf> {
    new.ancestors().find(|p| exists_no_follow(p) && !p.is_dir()).map(Path::to_path_buf)
}

/// The newest old folder that still holds the state. Never a link: neither the
/// one left by an import nor one the user made.
fn source(legacy: &[PathBuf], new: &Path) -> Option<PathBuf> {
    legacy.iter().find(|old| old.is_dir() && !is_link(old) && !same_dir(old, new)).cloned()
}

/// An old folder that is a link to somewhere other than `new`, which the import
/// skips, and what it points to (whether or not that is there right now).
fn skipped_link(legacy: &[PathBuf], new: &Path) -> Option<(PathBuf, PathBuf)> {
    legacy.iter().find_map(|old| {
        if !is_link(old) || same_dir(old, new) {
            return None;
        }
        let raw = fs::read_link(old).ok()?;
        let target = old.parent().map(|p| p.join(&raw)).unwrap_or(raw);
        // The link an import left, whose target has been removed since.
        let ours = shown(&target) == shown(new);
        (!ours && (target.is_dir() || !target.exists())).then(|| (old.clone(), target))
    })
}

/// A path as the user knows it: Windows' `\\?\` prefix dropped.
fn shown(path: &Path) -> String {
    let s = path.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC") => rest.to_string(),
        _ => s.into_owned(),
    }
}

/// What to tell someone whose old folder is a link: it wasn't imported, and how
/// to keep using what it points to. (A folder has to be moved aside first: `ln`
/// would put the link inside it, and `mklink` refuses.)
fn skipped_link_message(old: &Path, target: &Path, new: &Path) -> String {
    let (old, target, new) = (shown(old), shown(target), shown(new));
    let (where_, command) = if cfg!(windows) {
        // A junction can't point to another computer.
        let kind = if target.starts_with(r"\\") { "/D" } else { "/J" };
        ("Command Prompt", format!("mklink {kind} \"{new}\" \"{target}\""))
    } else {
        ("a terminal", format!("ln -s \"{target}\" \"{new}\""))
    };
    format!(
        "{old} is a link to {target}. SLEAP now keeps its settings in {new} and doesn't import a \
         folder that is a link, so it has started with new settings: workers paired with this \
         computer won't recognize it, and you're signed out of SLEAP Share.\n\n\
         To keep using the old settings:\n\
         1. Quit SLEAP.\n\
         2. If {new} exists, rename it, for example to app-new.\n\
         3. In {where_}, run: {command}\n\
         4. Start SLEAP again."
    )
}

/// Create `dir` if needed, owner-only on Unix (folders above it get default
/// permissions). The error names whatever is in the way.
pub fn make_private_dir(dir: &Path) -> Result<(), String> {
    if let Some(blocker) = in_the_way(dir) {
        return Err(format!("{} is not a folder, so {} can't be used", blocker.display(), dir.display()));
    }
    let failed = |e: std::io::Error| format!("Couldn't create {}: {e}", dir.display());
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent).map_err(failed)?;
    }
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    match builder.create(dir) {
        Err(e) if !dir.is_dir() => return Err(failed(e)),
        _ => {}
    }
    chmod(dir, 0o700);
    Ok(())
}

/// Make the app's folder and its secret files owner-only (Unix), creating the
/// folder if needed.
fn secure_app_dir(dir: &Path) -> Result<(), String> {
    make_private_dir(dir)?;
    for name in SECRET_FILES {
        let file = dir.join(name);
        if file.is_file() {
            chmod(&file, 0o600);
        }
    }
    Ok(())
}

/// Make `link` point at the folder `target`: a symlink on Unix, a directory
/// junction on Windows (which, unlike a symlink, needs no special rights).
pub fn make_dir_link(link: &Path, target: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // `mklink` is built into cmd, whose quoting isn't what `arg` produces: a
        // path with `&` but no space would go in unquoted and end the command
        // there, and `%` is special even inside quotes. Quoted variables carry
        // any path as it is (cmd doesn't expand twice, and no path has a `"`).
        let out = std::process::Command::new("cmd")
            .raw_arg(r#"/d /v:off /s /c "mklink /J "%SLEAP_LINK%" "%SLEAP_LINK_TARGET%"""#)
            .env("SLEAP_LINK", link)
            .env("SLEAP_LINK_TARGET", target)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() && is_link(link) {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }
}

fn chmod(path: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
}

/// What [`migrate_app_dir`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Migration {
    /// Nothing to import (or already imported).
    Nothing,
    /// Moved from `from` to `to`.
    Moved { from: PathBuf, to: PathBuf },
    /// Imported (now, or by a launch that was interrupted), but the link at the
    /// old name couldn't be made. The text says so.
    Unlinked(String),
    /// Couldn't import now; the old folder stays in use. The text says why.
    Deferred(String),
    /// Not imported, because the old folder is a link: the app starts with a new
    /// folder. The text says how to keep using the old one. Only until the new
    /// folder holds something, so the user is told once.
    Skipped(String),
    /// `$SLEAP_HOME/app` can't be used, and nothing else is used instead. The
    /// text says why.
    Blocked(String),
}

/// The steps after the move. Safe to repeat: an interrupted import finishes at
/// the next launch. The error is for the user: an old path that couldn't be
/// linked (the import itself is done either way).
fn finish_import(new: &Path) -> Result<(), String> {
    let marker = new.join(IMPORT_MARKER);
    let Ok(text) = fs::read_to_string(&marker) else {
        return Ok(());
    };
    let old_paths: Vec<PathBuf> = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.get("link").and_then(|l| l.as_array()).cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v.as_str().map(PathBuf::from))
        .collect();

    let _ = secure_app_dir(new);
    let mut result = Ok(());
    for old in old_paths {
        if !exists_no_follow(&old) {
            if let Err(e) = make_dir_link(&old, new) {
                // Another launch may have made it first.
                if !same_dir(&old, new) {
                    result = Err(format!(
                        "SLEAP's settings are now in {}, but a link to them couldn't be left at {} ({e}). \
                         AI agents you connected before need to be connected again.",
                        new.display(),
                        old.display()
                    ));
                }
            }
        }
    }
    let _ = fs::remove_file(&marker);
    result
}

/// Import `~/.sleap-app` into `<root>/app`, once (see the module docs).
pub fn migrate_app_dir(env: &Env) -> Migration {
    let new = env.default_app_dir();
    if env.overridden_root().is_some() {
        return match in_the_way(&new) {
            Some(blocker) => Migration::Blocked(format!(
                "{} is not a folder, so SLEAP can't keep its settings in {} (set by {ROOT_ENV}). \
                 Move it aside, or set {ROOT_ENV} to another folder, and start SLEAP again.",
                blocker.display(),
                new.display()
            )),
            None => Migration::Nothing,
        };
    }
    if let Some(blocker) = in_the_way(&new) {
        return Migration::Deferred(format!(
            "{} is not a folder, so SLEAP keeps its settings in {}. Move it aside to use {}.",
            blocker.display(),
            env.app_dir().display(),
            new.display()
        ));
    }
    if new.is_dir() && !is_empty_dir(&new) {
        return match finish_import(&new) {
            Ok(()) => Migration::Nothing,
            Err(why) => Migration::Unlinked(why),
        };
    }
    let legacy = env.legacy_app_dirs();
    let Some(src) = source(&legacy, &new) else {
        return match skipped_link(&legacy, &new) {
            Some((old, target)) => Migration::Skipped(skipped_link_message(&old, &target, &new)),
            None => Migration::Nothing,
        };
    };

    let mut error = String::new();
    for attempt in 0..MOVE_ATTEMPTS {
        match move_once(&src, &new) {
            Ok(()) => {
                return match finish_import(&new) {
                    Ok(()) => Migration::Moved { from: src, to: new },
                    Err(why) => Migration::Unlinked(why),
                };
            }
            Err(e) => {
                if new.is_dir() && !is_empty_dir(&new) {
                    // Another launch imported it first.
                    return Migration::Nothing;
                }
                // Windows refuses a rename while another process touches the
                // folder (a second launch at the same moment, a virus scanner);
                // that clears up quickly. A file held open for longer (an AI agent
                // running the launcher copy) defers the import to next launch.
                error = e;
                std::thread::sleep(std::time::Duration::from_millis(50 * (attempt as u64 + 1)));
            }
        }
    }
    if !is_link(&src) {
        let _ = fs::remove_file(src.join(IMPORT_MARKER));
    }
    Migration::Deferred(format!(
        "Couldn't move SLEAP's settings from {} to {} ({error}). SLEAP keeps using the old folder and \
         tries again the next time it starts. If it keeps happening, quit any AI agents connected to \
         SLEAP before starting it.",
        src.display(),
        new.display()
    ))
}

const MOVE_ATTEMPTS: u32 = 3;

/// The one step that moves the state: a rename.
fn move_once(src: &Path, new: &Path) -> Result<(), String> {
    if let Some(parent) = new.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if new.is_dir() {
        // Empty: someone made it, nothing was put in it yet.
        fs::remove_dir(new).map_err(|e| e.to_string())?;
    }
    if is_link(src) {
        // Became one since it was picked: another launch imported it.
        return Err(format!("{} is a link", src.display()));
    }
    let marker = serde_json::json!({ "link": [src.to_string_lossy()] }).to_string();
    match fs::OpenOptions::new().write(true).create_new(true).open(src.join(IMPORT_MARKER)) {
        Ok(mut f) => {
            use std::io::Write;
            f.write_all(marker.as_bytes()).map_err(|e| e.to_string())?;
        }
        // Written by an earlier or concurrent attempt; same content.
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.to_string()),
    }
    fs::rename(src, new).map_err(|e| e.to_string())
}

/// What to tell the user about an import: anything but a success.
fn notice(outcome: &Migration) -> Option<&str> {
    match outcome {
        Migration::Unlinked(why)
        | Migration::Deferred(why)
        | Migration::Skipped(why)
        | Migration::Blocked(why) => Some(why),
        Migration::Nothing | Migration::Moved { .. } => None,
    }
}

/// Run the import for the real home folder, make the app's folder owner-only
/// and log the outcome. Called once, before anything reads the app's folder,
/// and only by the instance that keeps running (see lib.rs `run`). Returns a
/// message to show the user, if any.
pub fn migrate_at_startup() -> Option<String> {
    let env = Env::current()?;
    let outcome = migrate_app_dir(&env);
    if let Migration::Moved { from, to } = &outcome {
        println!("[sleap-home] moved {} to {}", from.display(), to.display());
    }
    if let Some(why) = notice(&outcome) {
        eprintln!("[sleap-home] {why}");
    }
    if !matches!(outcome, Migration::Blocked(_)) {
        if let Err(e) = secure_app_dir(&env.app_dir()) {
            eprintln!("[sleap-home] {e}");
        }
    }
    notice(&outcome).map(str::to_string)
}

/// Forbid the WebView every sensitive folder that the static `fs:scope` deny
/// list can't name (it only knows `$HOME/.sleap/...`): wherever `$SLEAP_HOME`
/// or sleap-connect's overrides put them.
pub fn forbid_sensitive_dirs<R: tauri::Runtime, M: tauri::Manager<R>>(app: &M) {
    use tauri_plugin_fs::FsExt;
    let (Some(env), Some(scope)) = (Env::current(), app.try_fs_scope()) else {
        return;
    };
    for dir in env.sensitive_dirs() {
        let _ = scope.forbid_directory(&dir, true);
        if let Ok(resolved) = fs::canonicalize(&dir) {
            let _ = scope.forbid_directory(resolved, true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A temporary home folder, removed on drop. Never the real one.
    struct Home(PathBuf);

    impl Home {
        fn new(name: &str) -> Self {
            let mut suffix = [0u8; 8];
            getrandom::getrandom(&mut suffix).unwrap();
            let hex: String = suffix.iter().map(|b| format!("{b:02x}")).collect();
            let dir = std::env::temp_dir().join(format!("sleap-home-{name}-{hex}"));
            fs::create_dir_all(&dir).unwrap();
            Self(fs::canonicalize(&dir).unwrap())
        }
        fn env(&self) -> Env {
            Env::with_home(&self.0)
        }
        fn new_dir(&self) -> PathBuf {
            self.0.join(".sleap").join("app")
        }
        fn old_dir(&self) -> PathBuf {
            self.0.join(".sleap-app")
        }
        /// An old `~/.sleap-app` with a key and the preferences backup.
        fn with_old(self) -> Self {
            let old = self.old_dir();
            fs::create_dir_all(old.join("bin")).unwrap();
            fs::write(old.join("connect_identity.key"), [7u8; 32]).unwrap();
            fs::write(old.join("preferences.json"), "{\"a\":1}").unwrap();
            fs::write(old.join("bin").join("sleap-mcp"), "launcher").unwrap();
            self
        }
        /// What legacy SLEAP (<= 1.6) leaves in ~/.sleap.
        fn with_legacy_sleap(&self) -> Vec<(PathBuf, String)> {
            let root = self.0.join(".sleap");
            fs::create_dir_all(root.join("1.6.3")).unwrap();
            let files = vec![
                (root.join("1.6.3").join("preferences.yaml"), "palette: standard\n".to_string()),
                (root.join("preferences.yaml"), "old: true\n".to_string()),
            ];
            for (p, t) in &files {
                fs::write(p, t).unwrap();
            }
            files
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            // Remove links first so nothing is followed out of the temp folder.
            for name in [".sleap-app", ".sleap-connect"] {
                let p = self.0.join(name);
                if is_link(&p) {
                    let _ = fs::remove_dir(&p).or_else(|_| fs::remove_file(&p));
                }
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    // A verbatim copy of the layout table in sleap-io's `docs/sleap-home.md`
    // (layout version 1).
    #[test]
    fn constants_match_the_spec() {
        assert_eq!(LAYOUT_VERSION, 1);
        assert_eq!(ROOT_DIR_NAME, ".sleap");
        assert_eq!(ROOT_ENV, "SLEAP_HOME");
        assert_eq!(SENSITIVE_FOLDERS, &["connect", "app"]);
        assert_eq!(APP_DIR_NAME, "app");
        assert_eq!(CONNECT_DIR_NAME, "connect");
        assert_eq!(APP_LEGACY_DIR_NAMES, &[".sleap-app"]);
        assert_eq!(CONNECT_LEGACY_DIR_NAMES, &[".sleap-connect", ".sleap-rtc"]);
        assert_eq!(CONNECT_HOME_ENVS, &["SLEAP_CONNECT_HOME", "SLEAP_RTC_HOME"]);
    }

    #[test]
    fn resolves_under_dot_sleap() {
        let h = Home::new("resolve");
        let env = h.env();
        assert_eq!(env.root(), h.0.join(".sleap"));
        assert_eq!(env.app_dir(), h.new_dir());
        // Resolving creates nothing.
        assert_eq!(fs::read_dir(&h.0).unwrap().count(), 0);
    }

    #[test]
    fn sleap_home_moves_the_root() {
        let h = Home::new("root-env");
        let mut env = h.env();
        env.root_override = Some(h.0.join("elsewhere").into_os_string());
        assert_eq!(env.app_dir(), h.0.join("elsewhere").join("app"));
        env.root_override = Some("~/x".into());
        assert_eq!(env.root(), h.0.join("x"));
    }

    #[test]
    fn overrides_are_trimmed_and_blank_means_unset() {
        let h = Home::new("trim").with_old();
        let mut env = h.env();
        for blank in ["", "  ", "\t\n"] {
            env.root_override = Some(blank.into());
            env.connect_overrides = vec![blank.into()];
            assert_eq!(env.root(), h.0.join(".sleap"), "{blank:?}");
            assert_eq!(env.app_dir(), h.old_dir(), "{blank:?}");
            assert_eq!(env.connect_dir_candidates()[0], h.0.join(".sleap").join("connect"), "{blank:?}");
        }
        let padded = |p: PathBuf| OsString::from(format!(" {} \n", p.display()));
        env.root_override = Some(padded(h.0.join("else where")));
        env.connect_overrides = vec![padded(h.0.join("worker"))];
        assert_eq!(env.root(), h.0.join("else where"));
        assert_eq!(env.connect_dir_candidates(), vec![h.0.join("worker")]);
        env.root_override = Some(" ~/x ".into());
        assert_eq!(env.root(), h.0.join("x"));
    }

    /// Every path under `dir` (links not followed), to check nothing changed.
    fn listing(dir: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for e in fs::read_dir(dir).unwrap().map(|e| e.unwrap()) {
            out.push(e.path());
            if e.file_type().unwrap().is_dir() {
                out.extend(listing(&e.path()));
            }
        }
        out.sort();
        out
    }

    #[test]
    fn sleap_home_turns_the_import_off() {
        let h = Home::new("override").with_old();
        let mut env = h.env();
        let app = h.0.join("root").join("app");
        env.root_override = Some(h.0.join("root").into_os_string());

        // Missing, then empty: neither imported nor replaced by the old folder.
        for _ in 0..2 {
            let before = listing(&h.0);
            assert_eq!(env.app_dir(), app);
            assert_eq!(migrate_app_dir(&env), Migration::Nothing);
            assert_eq!(listing(&h.0), before);
            assert!(!is_link(&h.old_dir()));
            fs::create_dir_all(&app).unwrap();
        }

        // An import that was interrupted isn't finished either (no link left).
        let gone = h.0.join("gone");
        fs::write(app.join(IMPORT_MARKER), serde_json::json!({ "link": [gone.to_string_lossy()] }).to_string()).unwrap();
        let before = listing(&h.0);
        assert_eq!(migrate_app_dir(&env), Migration::Nothing);
        assert_eq!(listing(&h.0), before);
        assert!(!exists_no_follow(&gone));
    }

    #[test]
    fn sleap_home_that_is_blocked_is_an_error() {
        let h = Home::new("override-blocked").with_old();
        let file = h.0.join("file");
        fs::write(&file, "not a folder").unwrap();
        fs::create_dir_all(h.0.join("root")).unwrap();
        fs::write(h.0.join("root").join("app"), "not a folder").unwrap();
        // The app's folder, the root, and a folder above the root.
        for (root, blocker) in [
            (h.0.join("root"), h.0.join("root").join("app")),
            (file.clone(), file.clone()),
            (file.join("deeper"), file.clone()),
        ] {
            let mut env = h.env();
            env.root_override = Some(root.clone().into_os_string());
            let before = listing(&h.0);
            assert_eq!(env.app_dir(), root.join("app"));
            let outcome = migrate_app_dir(&env);
            let Migration::Blocked(why) = &outcome else { panic!("{outcome:?}") };
            assert!(why.starts_with(&format!("{} is not a folder", blocker.display())), "{why}");
            assert!(why.contains("SLEAP_HOME"), "{why}");
            assert_eq!(notice(&outcome), Some(why.as_str()));
            // Anything that tries to use the folder says the same.
            let err = make_private_dir(&env.app_dir()).unwrap_err();
            assert!(err.starts_with(&format!("{} is not a folder", blocker.display())), "{err}");
            assert_eq!(listing(&h.0), before);
        }
    }

    #[test]
    fn old_folder_is_used_until_imported() {
        let h = Home::new("pending").with_old();
        assert_eq!(h.env().app_dir(), h.old_dir());
        fs::create_dir_all(h.new_dir()).unwrap(); // empty: doesn't hide the old one
        assert_eq!(h.env().app_dir(), h.old_dir());
    }

    #[test]
    fn moves_once_and_leaves_a_link() {
        let h = Home::new("move").with_old();
        let env = h.env();
        assert_eq!(migrate_app_dir(&env), Migration::Moved { from: h.old_dir(), to: h.new_dir() });
        assert_eq!(fs::read(h.new_dir().join("connect_identity.key")).unwrap(), vec![7u8; 32]);
        assert!(!h.new_dir().join(IMPORT_MARKER).exists());
        assert_eq!(env.app_dir(), h.new_dir());
        // Old absolute paths (AI-agent configs naming the launcher) still work.
        assert!(is_link(&h.old_dir()));
        assert_eq!(fs::read_to_string(h.old_dir().join("bin").join("sleap-mcp")).unwrap(), "launcher");
        // Already imported: nothing more happens.
        assert_eq!(migrate_app_dir(&env), Migration::Nothing);
        assert_eq!(migrate_app_dir(&env), Migration::Nothing);
    }

    #[test]
    fn nothing_to_import_on_a_fresh_install() {
        let h = Home::new("fresh");
        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
        assert_eq!(fs::read_dir(&h.0).unwrap().count(), 0);
    }

    #[test]
    fn existing_destination_wins() {
        let h = Home::new("dest-wins").with_old();
        fs::create_dir_all(h.new_dir()).unwrap();
        fs::write(h.new_dir().join("preferences.json"), "newer").unwrap();
        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
        assert_eq!(fs::read_to_string(h.new_dir().join("preferences.json")).unwrap(), "newer");
        assert!(!h.new_dir().join("connect_identity.key").exists());
        assert!(!is_link(&h.old_dir()));
        assert_eq!(fs::read_to_string(h.old_dir().join("preferences.json")).unwrap(), "{\"a\":1}");
    }

    #[test]
    fn empty_destination_counts_as_absent() {
        let h = Home::new("empty-dest").with_old();
        fs::create_dir_all(h.new_dir()).unwrap();
        assert!(matches!(migrate_app_dir(&h.env()), Migration::Moved { .. }));
        assert!(h.new_dir().join("connect_identity.key").exists());
    }

    #[test]
    fn file_in_the_way_is_left_alone() {
        let h = Home::new("in-the-way").with_old();
        fs::create_dir_all(h.0.join(".sleap")).unwrap();
        fs::write(h.new_dir(), "not a folder").unwrap();
        let outcome = migrate_app_dir(&h.env());
        assert!(notice(&outcome).expect("shown to the user").contains("is not a folder"));
        assert!(matches!(outcome, Migration::Deferred(_)));
        assert_eq!(fs::read_to_string(h.new_dir()).unwrap(), "not a folder");
        assert_eq!(h.env().app_dir(), h.old_dir());
    }

    #[test]
    fn sleap_root_that_is_a_file_is_left_alone() {
        let h = Home::new("root-file");
        fs::write(h.0.join(".sleap"), "something else").unwrap();
        assert!(matches!(migrate_app_dir(&h.env()), Migration::Deferred(_)));
        assert_eq!(fs::read_to_string(h.0.join(".sleap")).unwrap(), "something else");
        assert_eq!(h.env().app_dir(), h.old_dir()); // fresh install: the old name
    }

    #[test]
    fn interrupted_before_the_rename_starts_over() {
        let h = Home::new("before").with_old();
        let marker = serde_json::json!({ "link": [h.old_dir().to_string_lossy()] }).to_string();
        fs::write(h.old_dir().join(IMPORT_MARKER), marker).unwrap();
        assert!(matches!(migrate_app_dir(&h.env()), Migration::Moved { .. }));
        assert!(is_link(&h.old_dir()));
        assert!(!h.new_dir().join(IMPORT_MARKER).exists());
    }

    #[test]
    fn interrupted_after_the_rename_finishes_next_launch() {
        let h = Home::new("after").with_old();
        let marker = serde_json::json!({ "link": [h.old_dir().to_string_lossy()] }).to_string();
        fs::write(h.old_dir().join(IMPORT_MARKER), marker).unwrap();
        fs::create_dir_all(h.0.join(".sleap")).unwrap();
        fs::rename(h.old_dir(), h.new_dir()).unwrap();

        assert_eq!(h.env().app_dir(), h.new_dir());
        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
        assert!(is_link(&h.old_dir()));
        assert!(h.old_dir().join("connect_identity.key").exists());
        assert!(!h.new_dir().join(IMPORT_MARKER).exists());
    }

    #[test]
    fn concurrent_launches_import_once() {
        let h = Home::new("race").with_old();
        for i in 0..50 {
            fs::write(h.old_dir().join(format!("f{i}")), i.to_string()).unwrap();
        }
        let env = h.env();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let results: Vec<Migration> = (0..8)
            .map(|_| {
                let (env, barrier) = (env.clone(), barrier.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    migrate_app_dir(&env)
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| t.join().unwrap())
            .collect();
        // One rename moves the folder. (On Windows, renames of the same folder to
        // the same name already in flight also report success: they act on the
        // folder already moved, so more than one launch may say "moved".)
        assert!(results.iter().any(|r| matches!(r, Migration::Moved { .. })));
        assert!(results.iter().all(|r| !matches!(r, Migration::Deferred(_))), "{results:?}");
        assert_eq!(fs::read_dir(h.new_dir()).unwrap().count(), 50 + 3); // + key, prefs, bin
        assert!(is_link(&h.old_dir()));
    }

    #[test]
    fn old_folder_that_is_a_link_is_never_imported() {
        let h = Home::new("user-link");
        let elsewhere = h.0.join("bigdisk").join("app");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::write(elsewhere.join("preferences.json"), "x").unwrap();
        make_dir_link(&h.old_dir(), &elsewhere).unwrap();

        let before = listing(&h.0);
        assert_eq!(h.env().app_dir(), h.new_dir());
        let outcome = migrate_app_dir(&h.env());
        assert!(matches!(outcome, Migration::Skipped(_)), "{outcome:?}");
        assert_eq!(listing(&h.0), before);
        assert!(is_link(&h.old_dir()) && same_dir(&h.old_dir(), &elsewhere));
        // The user is told what was skipped and where it points.
        let why = notice(&outcome).expect("shown to the user");
        for path in [h.old_dir(), elsewhere.clone(), h.new_dir()] {
            assert!(why.contains(&shown(&path)), "{why}");
        }
        // An empty folder made meanwhile changes nothing; once it's in use, that's it.
        fs::create_dir_all(h.new_dir()).unwrap();
        assert_eq!(migrate_app_dir(&h.env()), outcome);
        fs::write(h.new_dir().join("localhost-port"), "1").unwrap();
        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
    }

    /// The steps the message gives lead back to the old settings.
    #[test]
    fn linking_the_new_folder_keeps_a_linked_old_one_in_use() {
        let h = Home::new("relink");
        let elsewhere = h.0.join("bigdisk").join("app");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::write(elsewhere.join("connect_identity.key"), [7u8; 32]).unwrap();
        make_dir_link(&h.old_dir(), &elsewhere).unwrap();
        assert!(matches!(migrate_app_dir(&h.env()), Migration::Skipped(_)));
        // That launch makes and fills the new folder, as startup does.
        secure_app_dir(&h.new_dir()).unwrap();
        fs::write(h.new_dir().join("localhost-port"), "1").unwrap();

        fs::rename(h.new_dir(), h.0.join(".sleap").join("app-new")).unwrap();
        make_dir_link(&h.new_dir(), &elsewhere).unwrap();

        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
        assert_eq!(h.env().app_dir(), h.new_dir());
        secure_app_dir(&h.new_dir()).unwrap();
        assert!(is_link(&h.new_dir()));
        assert_eq!(fs::read(h.new_dir().join("connect_identity.key")).unwrap(), vec![7u8; 32]);
        let _ = fs::remove_dir(h.new_dir()).or_else(|_| fs::remove_file(h.new_dir()));
    }

    #[test]
    fn missing_link_target_is_reported_unless_an_import_left_it() {
        let h = Home::new("dangling");
        let disk = h.0.join("unplugged");
        fs::create_dir_all(&disk).unwrap();
        make_dir_link(&h.old_dir(), &disk).unwrap();
        fs::remove_dir(&disk).unwrap();
        assert!(matches!(migrate_app_dir(&h.env()), Migration::Skipped(m) if m.contains("unplugged")));

        // Someone removes ~/.sleap/app to start over: nothing to say.
        let h = Home::new("start-over").with_old();
        assert!(matches!(migrate_app_dir(&h.env()), Migration::Moved { .. }));
        fs::remove_dir_all(h.new_dir()).unwrap();
        assert!(is_link(&h.old_dir()));
        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
    }

    #[test]
    fn failed_link_is_reported_and_the_import_is_done() {
        let h = Home::new("no-link");
        fs::create_dir_all(h.new_dir()).unwrap();
        fs::write(h.new_dir().join("preferences.json"), "x").unwrap();
        // A link can't be made in a folder that doesn't exist.
        let old = h.0.join("gone").join(".sleap-app");
        let marker = serde_json::json!({ "link": [old.to_string_lossy()] }).to_string();
        fs::write(h.new_dir().join(IMPORT_MARKER), marker).unwrap();

        let outcome = migrate_app_dir(&h.env());
        let why = notice(&outcome).expect("shown to the user");
        assert!(why.contains(&old.display().to_string()), "{why}");
        assert!(matches!(outcome, Migration::Unlinked(_)));
        // Told once: the import itself is done.
        assert_eq!(h.env().app_dir(), h.new_dir());
        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
    }

    #[test]
    fn links_to_paths_the_shell_could_misread() {
        let h = Home::new("odd-names");
        for name in ["plain", "with space", "R&D", "R&D (two)", "100%TEMP%", "a^b!c!"] {
            let target = h.0.join("to").join(name);
            fs::create_dir_all(&target).unwrap();
            fs::create_dir_all(h.0.join("from")).unwrap();
            let link = h.0.join("from").join(name);
            make_dir_link(&link, &target).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert!(is_link(&link) && same_dir(&link, &target), "{name}");
            let _ = fs::remove_dir(&link).or_else(|_| fs::remove_file(&link));
        }
    }

    #[cfg(windows)]
    #[test]
    fn held_open_file_defers_the_import() {
        use std::os::windows::fs::OpenOptionsExt;
        let h = Home::new("held").with_old();
        // An AI agent running the launcher copy holds it open without FILE_SHARE_DELETE.
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1 /* FILE_SHARE_READ */)
            .open(h.old_dir().join("bin").join("sleap-mcp"))
            .unwrap();
        let outcome = migrate_app_dir(&h.env());
        assert!(notice(&outcome).expect("shown to the user").starts_with("Couldn't move"));
        assert!(matches!(outcome, Migration::Deferred(_)));
        assert_eq!(h.env().app_dir(), h.old_dir());
        assert!(!h.old_dir().join(IMPORT_MARKER).exists());
        drop(held);
        assert!(matches!(migrate_app_dir(&h.env()), Migration::Moved { .. }));
    }

    #[cfg(unix)]
    #[test]
    fn secrets_stay_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let h = Home::new("modes").with_old();
        fs::set_permissions(h.old_dir(), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(h.old_dir().join("connect_identity.key"), fs::Permissions::from_mode(0o644)).unwrap();
        migrate_app_dir(&h.env());
        let mode = |p: PathBuf| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(h.new_dir()), 0o700);
        assert_eq!(mode(h.new_dir().join("connect_identity.key")), 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn only_the_app_folder_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let h = Home::new("app-mode");
        let default = h.0.join("default");
        fs::create_dir(&default).unwrap();

        // Created: the root with default permissions, the app's folder private.
        secure_app_dir(&h.new_dir()).unwrap();
        assert_eq!(mode(&h.0.join(".sleap")), mode(&default));
        assert_eq!(mode(&h.new_dir()), 0o700);

        // Already there, too open: tightened, with the secrets in it.
        let key = h.new_dir().join("connect_identity.key");
        fs::write(&key, [7u8; 32]).unwrap();
        fs::set_permissions(&key, fs::Permissions::from_mode(0o644)).unwrap();
        fs::set_permissions(h.new_dir(), fs::Permissions::from_mode(0o755)).unwrap();
        secure_app_dir(&h.new_dir()).unwrap();
        assert_eq!(mode(&h.new_dir()), 0o700);
        assert_eq!(mode(&key), 0o600);
    }

    #[test]
    fn legacy_sleap_files_are_never_touched() {
        let h = Home::new("legacy").with_old();
        let files = h.with_legacy_sleap();
        let mtimes: Vec<_> = files.iter().map(|(p, _)| fs::metadata(p).unwrap().modified().unwrap()).collect();

        assert!(matches!(migrate_app_dir(&h.env()), Migration::Moved { .. }));
        // Legacy SLEAP writing a new version folder alongside changes nothing.
        fs::create_dir_all(h.0.join(".sleap").join("1.7.0")).unwrap();
        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
        assert_eq!(h.env().app_dir(), h.new_dir());

        for ((p, text), mtime) in files.iter().zip(mtimes) {
            assert_eq!(&fs::read_to_string(p).unwrap(), text);
            assert_eq!(fs::metadata(p).unwrap().modified().unwrap(), mtime);
        }
        let mut names: Vec<String> =
            fs::read_dir(h.0.join(".sleap")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into()).collect();
        names.sort();
        assert_eq!(names, ["1.6.3", "1.7.0", "app", "preferences.yaml"]);
    }

    #[test]
    fn fresh_install_next_to_legacy_sleap() {
        let h = Home::new("legacy-fresh");
        h.with_legacy_sleap();
        assert_eq!(migrate_app_dir(&h.env()), Migration::Nothing);
        assert_eq!(h.env().app_dir(), h.new_dir());
    }

    #[test]
    fn connect_candidates_and_sensitive_dirs() {
        let h = Home::new("sensitive");
        let mut env = h.env();
        assert_eq!(
            env.connect_dir_candidates(),
            vec![h.0.join(".sleap").join("connect"), h.0.join(".sleap-connect"), h.0.join(".sleap-rtc")]
        );
        env.root_override = Some(h.0.join("root").into_os_string());
        assert_eq!(env.connect_dir_candidates(), vec![h.0.join("root").join("connect")]);
        env.connect_overrides = vec![h.0.join("worker").into_os_string()];
        assert_eq!(env.connect_dir_candidates(), vec![h.0.join("worker")]);
        // Still off limits, wherever an override points.
        let dirs = env.sensitive_dirs();
        for p in [
            h.0.join("root").join("connect"),
            h.0.join("root").join("app"),
            h.0.join(".sleap").join("connect"),
            h.0.join(".sleap").join("app"),
            h.0.join("worker"),
            h.0.join(".sleap-connect"),
            h.0.join(".sleap-rtc"),
            h.0.join(".sleap-app"),
        ] {
            assert!(dirs.contains(&p), "{} missing", p.display());
        }
        assert!(!dirs.contains(&h.0.join(".sleap")));
        assert!(!dirs.contains(&h.0.join(".sleap").join("models")));
    }
}
