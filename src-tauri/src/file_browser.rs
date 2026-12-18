//! Native directory listing and file-name search for the app's own file
//! browser (the "Locate video" window).
//!
//! The system file dialog can't say which file it is looking for, where the
//! project last saw it, or which files nearby look like it. The app's browser
//! can, but it has to list folders itself. These commands do that natively,
//! off the UI thread, with one directory read per folder (no per-entry round
//! trip on a network drive where the platform allows it).
//!
//! Trust model: the same as `path_exists`, `read_range` and `list_image_files`
//! in `lib.rs`, which already let the WebView read any file the user can.
//! Listing reveals names, sizes and times only, and grants no fs-plugin scope.
//!
//! Paths arrive with either separator. A bare drive (`V:`) means its root, not
//! the drive's current directory.

use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

/// One entry of a folder.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryInfo {
    pub name: String,
    pub is_dir: bool,
    /// Bytes; `None` for a folder or when it can't be read.
    pub size: Option<u64>,
    /// Last-modified time, Unix seconds.
    pub modified: Option<u64>,
}

/// Entries returned for one folder at most (a safety valve, not a page size).
const MAX_LIST_ENTRIES: usize = 50_000;

/// The path to hand the OS for `path` as the browser spells it.
fn native_dir(path: &str) -> PathBuf {
    let trimmed = path.trim();
    let bytes = trimmed.as_bytes();
    // "V:" names the drive's current directory; the browser means its root.
    if bytes.len() == 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return PathBuf::from(format!("{trimmed}\\"));
    }
    PathBuf::from(trimmed)
}

/// Whether the browser leaves an entry out: dot-files everywhere, and on
/// Windows what Explorer hides by default (hidden or system entries, such as
/// `$RECYCLE.BIN` and `System Volume Information`).
fn is_hidden(name: &str, metadata: Option<&std::fs::Metadata>) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const HIDDEN: u32 = 0x2;
        const SYSTEM: u32 = 0x4;
        if let Some(m) = metadata {
            return m.file_attributes() & (HIDDEN | SYSTEM) != 0;
        }
    }
    #[cfg(not(windows))]
    let _ = metadata;
    false
}

/// The visible entries of the folder at `path`: folders first, then by name
/// without regard to case.
pub fn list_dir_impl(path: &str) -> Result<Vec<DirEntryInfo>, String> {
    let dir = native_dir(path);
    let read = std::fs::read_dir(&dir).map_err(|e| format!("Couldn't open {path}: {e}"))?;
    let mut entries: Vec<DirEntryInfo> = Vec::new();
    for entry in read.flatten() {
        if entries.len() >= MAX_LIST_ENTRIES {
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        // On Windows this comes with the directory read; elsewhere it is a
        // stat of the entry itself (a link is not followed).
        let own = entry.metadata().ok();
        if is_hidden(&name, own.as_ref()) {
            continue;
        }
        // Follow a link, so a linked folder opens as a folder.
        let is_link = entry.file_type().map(|t| t.is_symlink()).unwrap_or(false);
        let metadata = if is_link { std::fs::metadata(entry.path()).ok() } else { own };
        let is_dir = metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        let size = metadata.as_ref().filter(|_| !is_dir).map(|m| m.len());
        let modified = metadata.as_ref().and_then(modified_secs);
        entries.push(DirEntryInfo { name, is_dir, size, modified });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

/// The visible entries of a folder (see [`list_dir_impl`]).
#[tauri::command]
pub async fn list_dir(path: String) -> Result<Vec<DirEntryInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || list_dir_impl(&path))
        .await
        .map_err(|e| format!("list_dir: {e}"))?
}

/// The places browsing starts from: the drives on Windows (`C:`, `V:`), `/`
/// elsewhere. Listed without touching the drives, so a disconnected network
/// drive doesn't hold the window up.
pub fn list_roots_impl() -> Vec<String> {
    #[cfg(windows)]
    {
        // SAFETY: no arguments; returns a bitmask of the drive letters in use.
        let mask = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
        (0..26u8)
            .filter(|i| mask & (1 << i) != 0)
            .map(|i| format!("{}:", (b'A' + i) as char))
            .collect()
    }
    #[cfg(not(windows))]
    {
        vec!["/".to_string()]
    }
}

/// The browsable roots (see [`list_roots_impl`]) and the user's home folder.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRoots {
    roots: Vec<String>,
    home: Option<String>,
}

#[tauri::command]
pub fn list_roots() -> BrowserRoots {
    BrowserRoots {
        roots: list_roots_impl(),
        home: dirs::home_dir().map(|p| p.to_string_lossy().into_owned()),
    }
}

/// A file found by [`find_files_named_impl`].
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FoundFile {
    /// Full path, in the OS's spelling.
    pub path: String,
    /// The wanted name it matches, as given.
    pub wanted: String,
    /// `true` when the whole name matches; `false` when only the name without
    /// its extension does (the same recording in another container).
    pub exact: bool,
    pub size: Option<u64>,
    pub modified: Option<u64>,
}

/// What a search found, and whether it stopped early.
#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct FindResult {
    pub matches: Vec<FoundFile>,
    /// The search ran out of time, entries or depth before it had looked
    /// everywhere under the roots.
    pub truncated: bool,
    /// Folders read.
    pub folders: usize,
}

/// Whole-name matches kept per search ("Locate All Missing" looks for many
/// names at once).
const MAX_EXACT_MATCHES: usize = 2_000;
/// Same-name-other-format matches kept per search. Counted apart, so they
/// can never crowd out a whole-name match.
const MAX_OTHER_MATCHES: usize = 200;
/// Entries read between checks of the clock inside one folder: a folder of
/// 100,000 entries on a slow share must not run far past the time limit.
const CLOCK_EVERY: usize = 256;

fn extension_of(name: &str) -> &str {
    match name.rfind('.') {
        Some(i) if i > 0 => &name[i + 1..],
        _ => "",
    }
}

fn modified_secs(m: &std::fs::Metadata) -> Option<u64> {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
}

fn stem_of(name: &str) -> &str {
    match name.rfind('.') {
        Some(i) if i > 0 => &name[..i],
        _ => name,
    }
}

/// Search under `roots` (each to `max_depth` folders down, breadth first, so
/// nearby files are found first) for files named like one of `names`: the same
/// name, or the same name with another extension. Case-insensitive. A
/// same-name file of another extension counts only if its extension is one of
/// `extensions` (without dots; empty means any), so `clip.slp` or `clip.csv`
/// beside `clip.mp4` is not offered as the video. Stops at `max_entries`
/// entries read or after `timeout`, and says so.
pub fn find_files_named_impl(
    roots: &[String],
    names: &[String],
    extensions: &[String],
    max_depth: usize,
    max_entries: usize,
    timeout: Duration,
) -> FindResult {
    let started = Instant::now();
    let wanted: Vec<(String, String, &String)> = names
        .iter()
        .filter(|n| !n.is_empty())
        .map(|n| {
            let lower = n.to_lowercase();
            let stem = stem_of(&lower).to_string();
            (lower, stem, n)
        })
        .collect();
    let extensions: Vec<String> = extensions
        .iter()
        .map(|e| e.trim_start_matches('.').to_lowercase())
        .filter(|e| !e.is_empty())
        .collect();
    let mut result = FindResult::default();
    if wanted.is_empty() {
        return result;
    }
    let mut other_matches = 0usize;
    let mut queue: VecDeque<(PathBuf, usize)> =
        roots.iter().map(|r| (native_dir(r), 0usize)).collect();
    let mut seen: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    let mut entries_read = 0usize;

    while let Some((dir, depth)) = queue.pop_front() {
        // The first folder is always read: a limit is about going on, not starting.
        if result.folders > 0 && (started.elapsed() > timeout || entries_read >= max_entries) {
            result.truncated = true;
            break;
        }
        // A root given twice, or a root inside another, is read once.
        if !seen.insert(dir.clone()) {
            continue;
        }
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        result.folders += 1;
        for entry in read.flatten() {
            entries_read += 1;
            if entries_read >= max_entries
                || (entries_read % CLOCK_EVERY == 0 && started.elapsed() > timeout)
            {
                result.truncated = true;
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            // On Windows the attributes come with the directory read, and the
            // hidden test needs them. Elsewhere metadata is a stat per entry
            // (a round trip each on a network mount), so it is only fetched
            // for a match.
            let own = if cfg!(windows) { entry.metadata().ok() } else { None };
            if is_hidden(&name, own.as_ref()) {
                continue;
            }
            let file_type = entry.file_type().ok();
            let is_dir = file_type.map(|t| t.is_dir()).unwrap_or(false);
            if is_dir {
                if depth < max_depth {
                    queue.push_back((entry.path(), depth + 1));
                } else {
                    result.truncated = true;
                }
                continue;
            }
            // Links are not followed: a link loop must not keep the search going.
            if file_type.map(|t| t.is_symlink()).unwrap_or(false) {
                continue;
            }
            let lower = name.to_lowercase();
            let stem = stem_of(&lower);
            for (want_name, want_stem, original) in &wanted {
                let exact = &lower == want_name;
                if !exact
                    && (stem != want_stem
                        || (!extensions.is_empty()
                            && !extensions.iter().any(|e| e == extension_of(&lower))))
                {
                    continue;
                }
                let room = if exact {
                    result.matches.len() - other_matches < MAX_EXACT_MATCHES
                } else {
                    other_matches < MAX_OTHER_MATCHES
                };
                if room {
                    let meta = own.clone().or_else(|| entry.metadata().ok());
                    result.matches.push(FoundFile {
                        path: entry.path().to_string_lossy().into_owned(),
                        wanted: (*original).clone(),
                        exact,
                        size: meta.as_ref().map(|m| m.len()),
                        modified: meta.as_ref().and_then(modified_secs),
                    });
                    if !exact {
                        other_matches += 1;
                    }
                }
                break;
            }
        }
    }
    // Whole-name matches first; the search order (nearest first) within each.
    result.matches.sort_by_key(|m| !m.exact);
    result
}

/// Search for files by name (see [`find_files_named_impl`]). Bounded however
/// it is called: at most 12 folders deep, 400,000 entries and 20 s.
#[tauri::command]
pub async fn find_files_named(
    roots: Vec<String>,
    names: Vec<String>,
    extensions: Option<Vec<String>>,
    max_depth: Option<usize>,
    max_entries: Option<usize>,
    timeout_ms: Option<u64>,
) -> Result<FindResult, String> {
    let depth = max_depth.unwrap_or(4).min(12);
    let entries = max_entries.unwrap_or(50_000).min(400_000);
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(3_000).min(20_000));
    tauri::async_runtime::spawn_blocking(move || {
        find_files_named_impl(&roots, &names, &extensions.unwrap_or_default(), depth, entries, timeout)
    })
    .await
    .map_err(|e| format!("find_files_named: {e}"))
}

/// Whether `path` is an existing folder. For the browser's "go to folder" and
/// starting folder, which must not open on a path that is a file or is gone.
#[tauri::command]
pub async fn is_dir(path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || Path::new(&native_dir(&path)).is_dir())
        .await
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder under the system temp dir, removed on drop.
    struct TempTree(PathBuf);
    impl TempTree {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "sleap_fb_{tag}_{}_{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempTree(dir)
        }
        fn file(&self, rel: &str, bytes: &[u8]) -> PathBuf {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, bytes).unwrap();
            p
        }
        fn root(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }
    }
    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn list_dir_gives_folders_first_then_names_without_hidden_files() {
        let t = TempTree::new("list");
        t.file("b.mp4", b"12345");
        t.file("A.slp", b"1");
        t.file(".hidden", b"x");
        t.file("zeta/inner.txt", b"x");
        t.file("Alpha/inner.txt", b"x");
        let entries = list_dir_impl(&t.root()).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["Alpha", "zeta", "A.slp", "b.mp4"]);
        assert!(entries[0].is_dir && entries[1].is_dir);
        assert_eq!(entries[0].size, None);
        assert_eq!(entries[3].size, Some(5));
        assert!(entries[3].modified.unwrap() > 1_600_000_000);
    }

    #[test]
    fn list_dir_takes_either_separator_and_reports_a_missing_folder() {
        let t = TempTree::new("sep");
        t.file("sub/a.mp4", b"x");
        let forward = format!("{}/sub", t.root().replace('\\', "/"));
        assert_eq!(list_dir_impl(&forward).unwrap().len(), 1);
        let err = list_dir_impl(&format!("{}/nope", t.root())).unwrap_err();
        assert!(err.contains("Couldn't open"), "{err}");
    }

    #[test]
    fn a_bare_drive_means_its_root() {
        assert_eq!(native_dir("V:"), PathBuf::from("V:\\"));
        assert_eq!(native_dir("V:/data"), PathBuf::from("V:/data"));
        assert_eq!(native_dir("/"), PathBuf::from("/"));
    }

    #[test]
    fn roots_are_listed() {
        let roots = list_roots_impl();
        assert!(!roots.is_empty());
        #[cfg(windows)]
        assert!(roots.iter().all(|r| r.len() == 2 && r.ends_with(':')));
        #[cfg(not(windows))]
        assert_eq!(roots, ["/"]);
    }

    #[test]
    fn find_matches_the_name_or_the_name_with_another_extension() {
        let t = TempTree::new("find");
        let exact = t.file("data/run1/Cam01.MP4", b"abc");
        let other_ext = t.file("data/run1/proxy/cam01.avi", b"abcd");
        t.file("data/run1/cam010.mp4", b"x"); // a different recording
        t.file("data/.cache/cam01.mp4", b"x"); // hidden folder: not searched
        let found = find_files_named_impl(
            &[t.root()],
            &["cam01.mp4".to_string()],
            &[],
            6,
            10_000,
            Duration::from_secs(10),
        );
        assert!(!found.truncated);
        // Compared as paths: the fixture's own spelling mixes separators on Windows.
        let paths: Vec<PathBuf> = found.matches.iter().map(|m| PathBuf::from(&m.path)).collect();
        assert_eq!(paths, [exact, other_ext]);
        assert!(found.matches[0].exact && !found.matches[1].exact);
        assert_eq!(found.matches[0].size, Some(3));
        assert_eq!(found.matches[0].wanted, "cam01.mp4");
    }

    #[test]
    fn find_stops_at_its_depth_and_entry_limits_and_says_so() {
        let t = TempTree::new("limits");
        t.file("a/b/c/d/deep.mp4", b"x");
        for i in 0..40 {
            t.file(&format!("many/f{i}.txt"), b"x");
        }
        let names = ["deep.mp4".to_string()];
        let shallow =
            find_files_named_impl(&[t.root()], &names, &[], 2, 10_000, Duration::from_secs(10));
        assert!(shallow.matches.is_empty());
        assert!(shallow.truncated);
        let deep = find_files_named_impl(&[t.root()], &names, &[], 6, 10_000, Duration::from_secs(10));
        assert_eq!(deep.matches.len(), 1);
        let few = find_files_named_impl(&[t.root()], &names, &[], 6, 10, Duration::from_secs(10));
        assert!(few.truncated);
        // Nothing to look for: nothing read.
        let none = find_files_named_impl(&[t.root()], &[], &[], 6, 10_000, Duration::from_secs(10));
        assert_eq!(none.folders, 0);
    }

    #[test]
    fn find_reads_a_root_given_twice_once() {
        let t = TempTree::new("twice");
        t.file("v.mp4", b"x");
        let found = find_files_named_impl(
            &[t.root(), t.root()],
            &["v.mp4".to_string()],
            &[],
            2,
            1_000,
            Duration::from_secs(10),
        );
        assert_eq!(found.matches.len(), 1);
    }

    #[test]
    fn another_format_counts_only_with_a_video_extension() {
        let t = TempTree::new("exts");
        let avi = t.file("run/clip.avi", b"x");
        t.file("run/clip.slp", b"x"); // the predictions, not the video
        t.file("run/clip.csv", b"x");
        let found = find_files_named_impl(
            &[t.root()],
            &["clip.mp4".to_string()],
            &[".avi".to_string(), "MP4".to_string()],
            4,
            10_000,
            Duration::from_secs(10),
        );
        let paths: Vec<PathBuf> = found.matches.iter().map(|m| PathBuf::from(&m.path)).collect();
        assert_eq!(paths, [avi]);
        assert!(found.matches[0].size.is_some());
    }

    #[test]
    fn other_formats_never_crowd_out_a_whole_name_match() {
        let t = TempTree::new("crowd");
        for i in 0..(MAX_OTHER_MATCHES + 20) {
            t.file(&format!("a/{i:04}/clip.avi"), b"x");
        }
        let exact = t.file("b/c/clip.mp4", b"x");
        let found = find_files_named_impl(
            &[t.root()],
            &["clip.mp4".to_string()],
            &[],
            4,
            100_000,
            Duration::from_secs(30),
        );
        assert_eq!(PathBuf::from(&found.matches[0].path), exact);
        assert!(found.matches[0].exact);
        assert_eq!(found.matches.len(), 1 + MAX_OTHER_MATCHES);
    }

    #[test]
    fn find_gives_up_inside_a_big_folder_once_out_of_time() {
        let t = TempTree::new("clock");
        for i in 0..(CLOCK_EVERY * 3) {
            t.file(&format!("f{i}.txt"), b"x");
        }
        let found = find_files_named_impl(
            &[t.root()],
            &["clip.mp4".to_string()],
            &[],
            2,
            100_000,
            Duration::ZERO,
        );
        assert!(found.truncated);
        assert_eq!(found.folders, 1);
    }
}
