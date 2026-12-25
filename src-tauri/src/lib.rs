mod analytics;
mod app_menu;
mod bundled_tools;
mod connect_identity;
mod credentials;
mod dev_branches;
mod environment;
mod file_browser;
mod fs_grants;
mod iroh_client;
mod managed_worker;
mod mcp_bridge;
mod preferences_file;
mod sleap_home;
mod sleap_share;
mod slp_preview;
mod tray;
pub mod mcp_shim;
mod update_channels;

use std::collections::HashMap;
use std::path::{Component, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri_plugin_shell::process::CommandChild;

pub struct RunningProcess(pub Mutex<Option<CommandChild>>);

/// ZMQ PUB relay for sending stop commands to sleap-nn during training.
/// Uses std::process::Child (not Tauri shell) for reliable pipe handling.
pub struct ZmqRelay(pub Mutex<Option<std::process::Child>>);

/// ZMQ SUB relay for receiving training progress (loss) from sleap-nn.
/// Uses std::process::Child (python3 sidecar) like ZmqRelay.
pub struct ProgressRelay(pub Mutex<Option<std::process::Child>>);

/// Warm sleap-nn overlay-serve sidecar(s) (model-output overlays). A Vec (not a
/// single slot) so a racing double-spawn — e.g. React StrictMode's dev double-mount
/// firing two spawns before either stores its child — never orphans a process:
/// every spawned child is tracked and killed on stop. Spawned when the overlay
/// toggle turns on, killed on toggle-off, project close, or app quit.
pub struct OverlayServe(pub Mutex<Vec<std::process::Child>>);

/// Holds a file path passed as a CLI argument, consumed once by the frontend.
struct InitialFile(Mutex<Option<String>>);

/// Returns (and consumes) the file path passed via CLI, if any.
#[tauri::command]
fn get_initial_file(state: tauri::State<InitialFile>) -> Option<String> {
    state.0.lock().unwrap().take()
}

/// An id for this run of the app process, the same for every window and every
/// page load in it. The diagnostics "running" sentinel records it, so a page that
/// loads again inside the same process (a reload, or the main window recreated
/// from the tray) recognizes its own sentinel instead of reporting a crash.
#[tauri::command]
fn process_instance_id() -> String {
    static ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ID.get_or_init(|| {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!("{}-{nanos}", std::process::id())
    })
    .clone()
}

/// File lists handed to a new window that are too long for its URL, by key.
#[derive(Default)]
struct OpenLists {
    next: u64,
    lists: HashMap<String, Vec<String>>,
}

impl OpenLists {
    fn stash(&mut self, paths: Vec<String>) -> String {
        self.next += 1;
        let key = self.next.to_string();
        self.lists.insert(key.clone(), paths);
        key
    }

    fn take(&mut self, key: &str) -> Vec<String> {
        self.lists.remove(key).unwrap_or_default()
    }
}

struct PendingOpenLists(Mutex<OpenLists>);

/// Keeps `paths` for a window about to open (`?openList=<key>`), and returns the key.
#[tauri::command]
fn stash_open_paths(state: tauri::State<PendingOpenLists>, paths: Vec<String>) -> String {
    state.0.lock().unwrap().stash(paths)
}

/// Returns (and forgets) the paths kept under `key`; none if it was taken already.
#[tauri::command]
fn take_open_paths(state: tauri::State<PendingOpenLists>, key: String) -> Vec<String> {
    state.0.lock().unwrap().take(&key)
}

/// Holds a `sleap://` deep-link URL passed on launch or while running, consumed once.
struct InitialUrl(Mutex<Option<String>>);

/// Returns (and consumes) the pending `sleap://` deep-link URL, if any.
#[tauri::command]
fn get_initial_url(state: tauri::State<InitialUrl>) -> Option<String> {
    state.0.lock().unwrap().take()
}

fn is_sleap_deep_link(arg: &str) -> bool {
    arg.len() >= 8 && arg[..8].eq_ignore_ascii_case("sleap://")
}

/// Grant runtime `tauri-plugin-fs` scope to a project file explicitly opened via
/// OS file association (macOS Finder `RunEvent::Opened`), CLI argument, or
/// Windows/Linux single-instance forwarding: the file plus its parent folder
/// unless that is a root or home, and record it for Recent Projects re-grants.
/// Same grant as dialog picks and drag-drop — see `fs_grants`. Any `deny` rules
/// in `capabilities/default.json` still take precedence.
fn allow_opened_file_in_fs_scope<R: tauri::Runtime>(app: &tauri::AppHandle<R>, path: &str) {
    fs_grants::grant_user_opened_path(app, std::path::Path::new(path));
}

/// Read a file's raw bytes natively (`std::fs::read`), bypassing the fs plugin's
/// per-call path scope-validation. On SMB/network mounts that validation adds
/// multi-second cold-read latency (measured ~4 s/frame vs ~32 ms native), which
/// is pathological for ImageVideo playback (one image read per displayed frame).
/// Returns raw bytes via the binary IPC channel (no JSON number-array encoding).
#[tauri::command]
fn read_image_file(path: String) -> Result<tauri::ipc::Response, String> {
    std::fs::read(&path)
        .map(tauri::ipc::Response::new)
        .map_err(|e| format!("read_image_file({path}): {e}"))
}

/// Fast native path existence check (`std::path::Path::exists`) off the UI
/// thread, bypassing `@tauri-apps/plugin-fs`'s per-call scope validation (which
/// adds multi-second latency per probe on SMB/network mounts during video
/// path resolution).
#[tauri::command]
async fn path_exists(path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || std::path::Path::new(&path).exists())
        .await
        .unwrap_or(false)
}

/// Persistent read-handle cache: `path -> open File`. `read_range` used to
/// `File::open` on EVERY range request; on an NFS/SMB mount each `open()` is a
/// network round-trip, and the video reader issues many range reads per seek, so
/// re-opening made random-seek/scrubbing pathologically laggy on network mounts
/// (the same video copied to a local disk scrubs fine). We keep the handle open
/// and use positioned reads instead. Cached ONLY for video files: they are
/// read-only for the whole session, so a cached fd can never serve stale bytes.
/// `.slp` and other files (which a save can rewrite in place) keep the
/// fresh-open path, so a cached handle never hands back pre-save bytes.
static READ_HANDLES: OnceLock<Mutex<HashMap<String, Arc<std::fs::File>>>> = OnceLock::new();

/// Bound on cached video handles — a labeling session has ~1-2 videos open; the
/// cap is a safety valve against unbounded fd growth, not an expected hot path.
const MAX_CACHED_READ_HANDLES: usize = 16;

fn read_handles() -> &'static Mutex<HashMap<String, Arc<std::fs::File>>> {
    READ_HANDLES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Whether a path is safe to keep an open read handle for: video files only
/// (never rewritten mid-session — see `READ_HANDLES`). TIFF stacks count: the
/// TIFF reader issues many small range reads (IFD walks, strips/tiles), which
/// is exactly the open-per-read cost the cache removes on network mounts.
fn is_cacheable_read_path(path: &str) -> bool {
    matches!(
        path.rsplit('.').next().map(|e| e.to_ascii_lowercase()).as_deref(),
        Some(
            "mp4" | "m4v" | "mov" | "avi" | "mkv" | "webm" | "mpeg" | "mpg" | "ts" | "wmv"
                | "tif" | "tiff"
        )
    )
}

/// Still-image extensions a folder opens as an image sequence (keep in sync with
/// `IMAGE_FRAME_EXTS` in `src/lib/mediaNames.ts`).
fn is_image_frame_name(name: &str) -> bool {
    matches!(
        name.rsplit('.').next().map(|e| e.to_ascii_lowercase()).as_deref(),
        Some("png" | "jpg" | "jpeg" | "bmp" | "tif" | "tiff")
    ) && name.contains('.')
}

/// What a folder holds for opening as an image sequence.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct FolderListing {
    /// The image files directly inside, as absolute paths (order: frontend).
    images: Vec<String>,
    /// How many visible non-image files there were (counted, not named).
    skipped_count: usize,
    /// Subfolders, which are never looked inside.
    subfolder_count: usize,
}

/// The image files directly inside `path` (non-recursive), plus what was left
/// out, or `None` when `path` is not a directory. Natively, off the UI thread,
/// in the one directory read adding the folder needs anyway, and without the fs
/// plugin's scope check: the same trust model as `read_image_file` (the user
/// dropped or picked this folder).
#[tauri::command]
async fn list_image_files(path: String) -> Result<Option<FolderListing>, String> {
    tauri::async_runtime::spawn_blocking(move || list_image_files_impl(&path))
        .await
        .map_err(|e| format!("list_image_files: {e}"))?
}

fn list_image_files_impl(path: &str) -> Result<Option<FolderListing>, String> {
    let dir = std::path::Path::new(path);
    if !dir.is_dir() {
        return Ok(None);
    }
    let entries = std::fs::read_dir(dir).map_err(|e| format!("list_image_files({path}): {e}"))?;
    let mut listing = FolderListing {
        images: Vec::new(),
        skipped_count: 0,
        subfolder_count: 0,
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        // Hidden files are never frames or worth naming: a macOS AppleDouble
        // stub (`._frame_001.png`) holds no image and would sort first.
        if name.starts_with('.') {
            continue;
        }
        let p = entry.path();
        if is_image_frame_name(&name) && p.is_file() {
            listing.images.push(p.to_string_lossy().into_owned());
            continue;
        }
        // `file_type` comes with the directory read on most systems: no extra
        // round trip per entry on a network drive.
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) || p.is_dir() {
            listing.subfolder_count += 1;
        } else {
            listing.skipped_count += 1;
        }
    }
    Ok(Some(listing))
}

/// Fill `buf` from `file` starting at `offset` using POSITIONED reads, which
/// don't touch a shared file cursor — so concurrent range requests on one cached
/// handle can't race. A short read at EOF stops early (not an error).
fn read_exact_at(file: &std::fs::File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    let mut filled = 0usize;
    while filled < buf.len() {
        #[cfg(unix)]
        let n = {
            use std::os::unix::fs::FileExt;
            file.read_at(&mut buf[filled..], offset + filled as u64)?
        };
        #[cfg(windows)]
        let n = {
            use std::os::windows::fs::FileExt;
            file.seek_read(&mut buf[filled..], offset + filled as u64)?
        };
        if n == 0 {
            break; // EOF
        }
        filled += n;
    }
    Ok(filled)
}

/// Get a cached read handle for `path`, opening it once on first use.
fn cached_read_handle(path: &str) -> Result<Arc<std::fs::File>, String> {
    if let Some(f) = read_handles().lock().unwrap().get(path) {
        return Ok(Arc::clone(f));
    }
    // Open OUTSIDE the lock — `open()` can be a slow network RPC and must not
    // block other reads. Re-check under the lock in case a racing call opened it.
    let file =
        Arc::new(std::fs::File::open(path).map_err(|e| format!("read_range open({path}): {e}"))?);
    let mut map = read_handles().lock().unwrap();
    if let Some(f) = map.get(path) {
        return Ok(Arc::clone(f));
    }
    if map.len() >= MAX_CACHED_READ_HANDLES {
        map.clear();
    }
    map.insert(path.to_string(), Arc::clone(&file));
    Ok(file)
}

/// A read handle kept for a burst of range reads of a file that is NOT a video
/// (a `.slp`, a `.pkg.slp`, an `.h5`), and when it was last used.
struct BurstHandle {
    file: Arc<std::fs::File>,
    last_used: std::time::Instant,
}

/// Short-lived read handles for non-video files: `path -> handle`.
///
/// Opening a project is hundreds of small range reads of one `.slp`, and
/// reading its poses in the background is hundreds more. Each used to open the
/// file again, and on a network drive the open (and the close) is a round trip
/// of its own: about 10 ms a read on an SMB share, whatever its size. Reads
/// that follow each other closely now share one handle.
///
/// Unlike a video (see `READ_HANDLES`), these files are rewritten by a save,
/// so a handle is never kept for long:
/// - it is dropped after [`BURST_HANDLE_IDLE`] without a read (a sweeper thread
///   closes it, so an idle app holds no handle on the user's file);
/// - the app's own writes drop it first ([`forget_burst_handle`], called by
///   `write_open`, `write_open_append`, `rename_file`, `copy_file` and
///   `remove_file`), so a read after a save always opens the new file.
static BURST_HANDLES: OnceLock<Mutex<HashMap<String, BurstHandle>>> = OnceLock::new();

/// How long a burst handle outlives its last read.
const BURST_HANDLE_IDLE: std::time::Duration = std::time::Duration::from_secs(2);

/// Bound on burst handles (one per file being read; a safety valve).
const MAX_BURST_HANDLES: usize = 8;

fn burst_handles() -> &'static Mutex<HashMap<String, BurstHandle>> {
    BURST_HANDLES.get_or_init(|| {
        // The sweeper: closes handles nobody has read from lately.
        std::thread::Builder::new()
            .name("sleap-read-handle-sweeper".into())
            .spawn(|| loop {
                std::thread::sleep(std::time::Duration::from_millis(500));
                if let Some(map) = BURST_HANDLES.get() {
                    if let Ok(mut map) = map.lock() {
                        map.retain(|_, h| h.last_used.elapsed() < BURST_HANDLE_IDLE);
                    }
                }
            })
            .ok();
        Mutex::new(HashMap::new())
    })
}

/// A read handle for `path`, shared with the reads just before it.
fn burst_read_handle(path: &str) -> Result<Arc<std::fs::File>, String> {
    if let Some(h) = burst_handles().lock().unwrap().get_mut(path) {
        if h.last_used.elapsed() < BURST_HANDLE_IDLE {
            h.last_used = std::time::Instant::now();
            return Ok(Arc::clone(&h.file));
        }
    }
    // Open OUTSIDE the lock: it can be a slow network round trip.
    let file =
        Arc::new(std::fs::File::open(path).map_err(|e| format!("read_range open({path}): {e}"))?);
    let mut map = burst_handles().lock().unwrap();
    if map.len() >= MAX_BURST_HANDLES {
        map.clear();
    }
    map.insert(
        path.to_string(),
        BurstHandle { file: Arc::clone(&file), last_used: std::time::Instant::now() },
    );
    Ok(file)
}

/// Close the burst read handle of `path`, if any: the file is about to change.
fn forget_burst_handle(path: &str) {
    if let Some(map) = BURST_HANDLES.get() {
        if let Ok(mut map) = map.lock() {
            map.remove(path);
        }
    }
}

/// Whether a burst handle is open for `path` (tests).
#[cfg(test)]
fn burst_handle_cached(path: &str) -> bool {
    BURST_HANDLES
        .get()
        .and_then(|m| m.lock().ok().map(|m| m.contains_key(path)))
        .unwrap_or(false)
}

/// Core of `read_range`, extracted so it's testable without a Tauri runtime.
fn read_range_impl(path: &str, offset: u64, length: u32) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; length as usize];

    if is_cacheable_read_path(path) {
        let handle = cached_read_handle(path)?;
        match read_exact_at(&handle, &mut buf, offset) {
            Ok(filled) => {
                buf.truncate(filled);
                return Ok(buf);
            }
            // A cached handle can go stale if the file was replaced underneath us.
            // Drop it and fall through to a fresh open below.
            Err(_) => {
                let _ = read_handles().lock().map(|mut m| m.remove(path));
            }
        }
    } else if let Ok(handle) = burst_read_handle(path) {
        // Not a video: share a handle with the reads just before this one.
        match read_exact_at(&handle, &mut buf, offset) {
            Ok(filled) => {
                buf.truncate(filled);
                return Ok(buf);
            }
            // Replaced or gone underneath us: open it again below.
            Err(_) => forget_burst_handle(path),
        }
    }

    // Fresh-open path: a retry after a stale handle, or a file that didn't open.
    use std::io::{Read, Seek, SeekFrom};
    let mut f =
        std::fs::File::open(path).map_err(|e| format!("read_range open({path}): {e}"))?;
    f.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("read_range seek({offset}): {e}"))?;
    let mut filled = 0usize;
    while filled < buf.len() {
        match f.read(&mut buf[filled..]) {
            Ok(0) => break, // EOF
            Ok(n) => filled += n,
            Err(e) => return Err(format!("read_range read: {e}")),
        }
    }
    buf.truncate(filled);
    Ok(buf)
}

/// Read a byte range `[offset, offset+length)` from a file natively. The "dumb
/// byte pipe" for the B-seam range reader: returns raw bytes via the binary IPC
/// channel and does ZERO decoding. A short read at EOF returns fewer bytes (never
/// an error), so the last chunk of a file works. Video reads reuse a persistent
/// handle (see `READ_HANDLES`) instead of re-opening per range.
///
/// ASYNC + `spawn_blocking`: this is the video scrubbing hot path, and on macOS
/// WKWebView the custom-protocol IPC handler runs on the MAIN (UI) thread — so a
/// SYNC command here blocks the GUI for the whole read. A cold NFS GOP read can be
/// seconds (measured ~9 s freeze), which no amount of off-main JS decode can hide,
/// because the read itself was executing on the main thread. Making the command
/// async lets Tauri run it on the runtime (the blocking `std::fs` read goes to the
/// blocking pool), so the UI thread stays responsive while the read is in flight.
#[tauri::command]
async fn read_range(
    path: String,
    offset: u64,
    length: u32,
) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_range_impl(&path, offset, length)
    })
    .await
    .map_err(|e| format!("read_range task: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Total size (bytes) of a file — the range reader's declared file length.
#[tauri::command]
fn file_size(path: String) -> Result<u64, String> {
    std::fs::metadata(&path)
        .map(|m| m.len())
        .map_err(|e| format!("file_size({path}): {e}"))
}

/// SPIKE (spike/write-bseam): holds the single, persistent read-write file handle for the
/// "write B-seam" feasibility spike. Unlike `read_range` (which opens the file fresh on
/// every call), HDF5's seek-back-and-patch write pattern needs writes and reads to hit the
/// SAME open `std::fs::File` descriptor so reads observe prior writes reliably via the OS
/// page cache. Only one save is in flight at a time, hence a single slot (not a map).
struct WriteHandle(Mutex<Option<std::fs::File>>);

/// Open (or re-create) the file backing the write B-seam and stash it as the single
/// persistent read-write handle used by `write_at` / `read_at` / `truncate_file`.
/// `create(true).truncate(true)` mirrors starting a fresh save file.
#[tauri::command]
fn write_open(state: tauri::State<WriteHandle>, path: String) -> Result<(), String> {
    forget_burst_handle(&path);
    // Ensure the parent directory exists — the streaming writer may stage into a
    // freshly-resolved local dir (e.g. the app cache dir) that hasn't been
    // created yet. create_dir_all is a no-op when it already exists.
    if let Some(parent) = std::path::Path::new(&path).parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("write_open({path}): create parent dir: {e}"))?;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(true)
        .open(&path)
        .map_err(|e| format!("write_open({path}): {e}"))?;
    let mut guard = state.0.lock().map_err(|e| format!("write_open({path}): {e}"))?;
    *guard = Some(file);
    Ok(())
}

/// SPIKE (spike/write-bseam): open an EXISTING file for append (no truncate) and stash it
/// as the single persistent read-write handle, like `write_open` but WITHOUT
/// `.truncate(true)` — the file's existing bytes stay intact on disk. Used by the
/// streaming writer's dual-bridge dest-file open, where the destination already has
/// content (e.g. the small pose-table half already written on the main thread) that the
/// append phase must read AND extend, never clobber.
#[tauri::command]
fn write_open_append(state: tauri::State<WriteHandle>, path: String) -> Result<(), String> {
    forget_burst_handle(&path);
    if let Some(parent) = std::path::Path::new(&path).parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("write_open_append({path}): create parent dir: {e}"))?;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(&path)
        .map_err(|e| format!("write_open_append({path}): {e}"))?;
    let mut guard = state.0.lock().map_err(|e| format!("write_open_append({path}): {e}"))?;
    *guard = Some(file);
    Ok(())
}

/// Write bytes at an absolute offset into the held write-B-seam handle.
///
/// Bytes travel over the **raw binary IPC channel** (never a JSON number-array — that's
/// ~10x size blowup and would make the large-file stage of this spike unusable). To avoid
/// mixing a numeric `offset` arg with a raw body (Tauri commands take either all-JSON args
/// or a single raw `Request` body, not both), the JS caller prepends the offset as an
/// 8-byte little-endian `u64` to the front of the raw body: `[offset:8][payload bytes...]`.
#[tauri::command]
fn write_at(state: tauri::State<WriteHandle>, request: tauri::ipc::Request) -> Result<(), String> {
    use std::io::{Seek, SeekFrom, Write};
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes,
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("write_at: expected a raw binary body, got JSON".to_string());
        }
    };
    if bytes.len() < 8 {
        return Err(format!(
            "write_at: body too short for an 8-byte offset prefix ({} bytes)",
            bytes.len()
        ));
    }
    let offset = u64::from_le_bytes(bytes[0..8].try_into().unwrap());
    let payload = &bytes[8..];

    let mut guard = state.0.lock().map_err(|e| format!("write_at({offset}): {e}"))?;
    let file = guard
        .as_mut()
        .ok_or_else(|| format!("write_at({offset}): no open write handle (call write_open first)"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("write_at seek({offset}): {e}"))?;
    file.write_all(payload)
        .map_err(|e| format!("write_at write({offset}): {e}"))?;
    Ok(())
}

/// Read back `[offset, offset+length)` from the SAME open write-B-seam handle (not a fresh
/// `std::fs::File::open` like `read_range`), so reads see writes made via `write_at` on this
/// handle. Mirrors `read_range`'s seek + looped read + short-read-at-EOF behavior exactly.
#[tauri::command]
fn read_at(state: tauri::State<WriteHandle>, offset: u64, length: u32) -> Result<tauri::ipc::Response, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut guard = state.0.lock().map_err(|e| format!("read_at({offset}): {e}"))?;
    let file = guard
        .as_mut()
        .ok_or_else(|| format!("read_at({offset}): no open write handle (call write_open first)"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("read_at seek({offset}): {e}"))?;
    let mut buf = vec![0u8; length as usize];
    let mut filled = 0usize;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break, // EOF
            Ok(n) => filled += n,
            Err(e) => return Err(format!("read_at read: {e}")),
        }
    }
    buf.truncate(filled);
    Ok(tauri::ipc::Response::new(buf))
}

/// Truncate (or extend) the held write-B-seam handle to exactly `length` bytes.
#[tauri::command]
fn truncate_file(state: tauri::State<WriteHandle>, length: u64) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|e| format!("truncate_file({length}): {e}"))?;
    let file = guard
        .as_mut()
        .ok_or_else(|| format!("truncate_file({length}): no open write handle (call write_open first)"))?;
    file.set_len(length)
        .map_err(|e| format!("truncate_file({length}): {e}"))
}

/// Flush and close the held write-B-seam handle, freeing the slot for the next save.
#[tauri::command]
fn write_close(state: tauri::State<WriteHandle>) -> Result<(), String> {
    use std::io::Write;
    let mut guard = state.0.lock().map_err(|e| format!("write_close: {e}"))?;
    if let Some(mut file) = guard.take() {
        file.flush().map_err(|e| format!("write_close: {e}"))?;
        // `file` drops here, closing the OS descriptor.
    }
    Ok(())
}

/// Atomically replace `to` with `from` on the same filesystem (`std::fs::rename`). Used by
/// the streaming pkg.slp writer (Phase 3) to swap a verified-complete temp file over the
/// real destination as the LAST step of a save — the original `to` is only ever destroyed
/// by this rename, and only after the temp has been fully written and independently
/// verified, so a failure anywhere before this call leaves the original untouched.
#[tauri::command]
fn rename_file(from: String, to: String) -> Result<(), String> {
    // Neither file may still be open for reading here: Windows refuses to
    // replace an open file on some shares.
    forget_burst_handle(&from);
    forget_burst_handle(&to);
    std::fs::rename(&from, &to).map_err(|e| format!("rename_file({from} -> {to}): {e}"))
}

/// Bulk sequential copy `from` -> `to` (`std::fs::copy`, one streamed pass). Used by the
/// streaming pkg.slp writer's local-temp-staging path: the file is built AND verified on
/// LOCAL disk (many small, latency-cheap ops), then copied to the possibly-network
/// destination in ONE sequential pass. `std::fs::rename` can't cross filesystems, so a
/// local→network publish needs a copy; doing it as a single sequential transfer is
/// throughput-bound (fast even over SMB) instead of paying per-op network latency for the
/// writer's many scattered reads/writes. Overwrites `to` if it exists.
#[tauri::command]
fn copy_file(from: String, to: String) -> Result<(), String> {
    forget_burst_handle(&to);
    std::fs::copy(&from, &to)
        .map(|_| ())
        .map_err(|e| format!("copy_file({from} -> {to}): {e}"))
}

/// Delete a file (`std::fs::remove_file`). Used by the streaming pkg.slp writer's cleanup
/// path to FULLY remove temp/stage files on failure (and the local stage file on success),
/// instead of leaving 0-byte `*.sleap-tmp-*` stubs behind. A missing file is treated as
/// success so cleanup is idempotent and never masks the real error.
#[tauri::command]
fn remove_file(path: String) -> Result<(), String> {
    forget_burst_handle(&path);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("remove_file({path}): {e}")),
    }
}

/// This computer's name, as people know it ("Liezl's MacBook Pro"), for
/// naming this device to a sleap-connect worker. macOS: the Sharing
/// "Computer Name"; Windows: COMPUTERNAME; Linux: the systemd "pretty"
/// hostname, else the kernel hostname (read from files — minimal distros
/// ship no `hostname` binary). None if it can't be read (the app falls
/// back to a generic name, as it does in the browser).
#[tauri::command]
fn computer_name() -> Option<String> {
    fn clean(s: &str) -> Option<String> {
        let s = s.trim().trim_matches('"').trim();
        (!s.is_empty() && s != "localhost").then(|| s.to_string())
    }
    #[cfg(target_os = "macos")]
    let name = {
        let run = |cmd: &str, args: &[&str]| {
            let out = std::process::Command::new(cmd).args(args).output().ok()?;
            if !out.status.success() {
                return None;
            }
            clean(&String::from_utf8(out.stdout).ok()?)
        };
        run("scutil", &["--get", "ComputerName"]).or_else(|| run("hostname", &[]))
    };
    #[cfg(target_os = "windows")]
    let name = std::env::var("COMPUTERNAME").ok().and_then(|n| clean(&n));
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let name = {
        let read = |p: &str| std::fs::read_to_string(p).ok();
        read("/etc/machine-info")
            .and_then(|s| {
                s.lines()
                    .find_map(|l| l.strip_prefix("PRETTY_HOSTNAME=").and_then(clean))
            })
            .or_else(|| read("/proc/sys/kernel/hostname").and_then(|s| clean(&s)))
            .or_else(|| read("/etc/hostname").and_then(|s| clean(&s)))
            .or_else(|| std::env::var("HOSTNAME").ok().and_then(|s| clean(&s)))
    };
    name
}

/// Reveal a file in the OS file manager (Finder / Explorer / xdg-open).
#[tauri::command]
fn reveal_in_file_manager(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(format!("Path does not exist: {}", path));
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .args(["/select,", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        let parent = p.parent().unwrap_or(p);
        std::process::Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Open a file with the OS's default app for its type (e.g. play an exported
/// clip), as PyQt SLEAP's `open_file`.
#[tauri::command]
fn open_in_default_app(path: String) -> Result<(), String> {
    if !std::path::Path::new(&path).exists() {
        return Err(format!("Path does not exist: {}", path));
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        // `start` is a cmd builtin; the empty "" is its window title argument.
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Open the preferences directory (~/.sleap/app) in the OS file manager.
#[tauri::command]
fn open_preferences_directory() -> Result<(), String> {
    let prefs_dir = sleap_home::app_dir().ok_or("Could not determine home directory")?;
    sleap_home::make_private_dir(&prefs_dir)?;

    let dir_str = prefs_dir.to_string_lossy().to_string();

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir_str)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir_str)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir_str)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Normalize a path by resolving `.` and `..` components without touching the
/// filesystem. Unlike `canonicalize()`, this works even if the file doesn't
/// exist yet, and doesn't resolve symlinks.
fn normalize_path(path: PathBuf) -> PathBuf {
    let mut parts: Vec<Component> = Vec::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                // Pop the last normal component, but keep prefix/root
                if matches!(parts.last(), Some(Component::Normal(_))) {
                    parts.pop();
                }
            }
            Component::CurDir => {} // skip "."
            other => parts.push(other),
        }
    }
    parts.iter().collect()
}

/// Cross-window "open file" registry: window label -> the canonical `.slp` path
/// that window currently has open (`None` = empty / Welcome screen). Each
/// WebviewWindow is an isolated JS heap, so this shared Rust map is the ONLY
/// place that can answer "is this file already open, and in which window?". Kept
/// in sync by the frontend (`window_set_file`) and self-healed on window close
/// (`on_window_event` -> `Destroyed`).
struct WindowFiles(Mutex<HashMap<String, Option<String>>>);

/// Canonical dedup key for a path: resolve symlinks + `.`/`..` and make it
/// absolute so `./a.slp`, an absolute path, and a symlink to it all collapse to
/// one key. Falls back to logical `normalize_path` when the file can't be
/// canonicalized (e.g. it no longer exists), so a key is always produced.
fn canonical_key(path: &str) -> String {
    if path.starts_with("http://") || path.starts_with("https://") {
        return path.to_string();
    }
    let p = PathBuf::from(path);
    match std::fs::canonicalize(&p) {
        Ok(c) => c.to_string_lossy().into_owned(),
        Err(_) => {
            let abs = if p.is_relative() {
                std::env::current_dir().map(|cwd| cwd.join(&p)).unwrap_or(p)
            } else {
                p
            };
            normalize_path(abs).to_string_lossy().into_owned()
        }
    }
}

/// What the frontend should do with an "open this path" request (see
/// `resolve_open`). `action` is `"focus"` (already open — jump to `label`),
/// `"reuse"` (load into the empty window `label`), or `"new"` (spawn a window).
#[derive(serde::Serialize)]
struct Resolution {
    action: String,
    label: Option<String>,
}

/// Pure routing decision over the label->file map. Split out from the command so
/// it can be unit-tested without Tauri state or the filesystem. `key` is already
/// canonicalized; map values are canonical paths (or `None` for empty windows).
fn resolve_open_impl(
    map: &HashMap<String, Option<String>>,
    key: &str,
    prefer_label: Option<&str>,
) -> Resolution {
    // 1. Already open in some window -> focus it (dedup). Pick deterministically
    //    (smallest label) if two windows somehow hold the same path.
    let mut open_here: Vec<&String> = map
        .iter()
        .filter(|(_, p)| p.as_deref() == Some(key))
        .map(|(l, _)| l)
        .collect();
    open_here.sort();
    if let Some(label) = open_here.first() {
        return Resolution { action: "focus".into(), label: Some((*label).clone()) };
    }
    // 2. The calling window is empty -> load in place there.
    if let Some(pl) = prefer_label {
        if matches!(map.get(pl), Some(None)) {
            return Resolution { action: "reuse".into(), label: Some(pl.to_string()) };
        }
    }
    // 3. Some other window is empty -> reuse it (deterministic: smallest label).
    let mut empties: Vec<&String> =
        map.iter().filter(|(_, p)| p.is_none()).map(|(l, _)| l).collect();
    empties.sort();
    if let Some(label) = empties.first() {
        return Resolution { action: "reuse".into(), label: Some((*label).clone()) };
    }
    // 4. Nothing open, nothing empty -> spawn a new window.
    Resolution { action: "new".into(), label: None }
}

/// Decide where an "open this path" request should go, given the current
/// window->file registry. `prefer_label` is the calling window's label (so an
/// empty caller loads in place rather than spawning a window).
#[tauri::command]
fn resolve_open(
    state: tauri::State<WindowFiles>,
    path: String,
    prefer_label: Option<String>,
) -> Resolution {
    let key = canonical_key(&path);
    let map = state.0.lock().unwrap();
    resolve_open_impl(&map, &key, prefer_label.as_deref())
}

/// Record the file a window currently has open (`None` = empty / Welcome). One
/// call covers initial load, Save-As (path change) and close-to-Welcome (clear).
/// Paths are canonicalized so the key matches `resolve_open`'s lookups.
#[tauri::command]
fn window_set_file(state: tauri::State<WindowFiles>, label: String, path: Option<String>) {
    let key = path.map(|p| canonical_key(&p));
    state.0.lock().unwrap().insert(label, key);
}

/// Closes the iroh connections and pair-invite listeners webview `label` opened, in the background.
fn close_iroh_connections(
    clients: &iroh_client::IrohClients,
    invites: &iroh_client::IrohPairInvites,
    label: &str,
) {
    let clients = clients.clone();
    let invites = invites.clone();
    let label = label.to_string();
    tauri::async_runtime::spawn(async move {
        clients.close_owned_by(&label).await;
        invites.close_owned_by(&label).await;
    });
}

/// Tear down all managed sidecar processes (OverlayServe, ZmqRelay, ProgressRelay,
/// RunningProcess) and clear the diagnostics `session.running` sentinel. Safe to
/// call multiple times (idempotent).
pub(crate) fn cleanup_all_sidecars_sync<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    if let Some(overlay) = app.try_state::<OverlayServe>() {
        if let Ok(mut guard) = overlay.0.lock() {
            for mut child in guard.drain(..) {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    if let Some(zmq) = app.try_state::<ZmqRelay>() {
        if let Ok(mut guard) = zmq.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    if let Some(progress) = app.try_state::<ProgressRelay>() {
        if let Ok(mut guard) = progress.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    if let Some(running) = app.try_state::<RunningProcess>() {
        if let Ok(mut guard) = running.0.lock() {
            if let Some(child) = guard.take() {
                let _ = child.kill();
            }
        }
    }
    if let Ok(dir) = app.path().app_local_data_dir() {
        let _ = std::fs::remove_file(dir.join("sleap-logs").join("session.running"));
    }
}

/// Cleanly stop the managed worker, remove the tray icon, tear down all sidecars,
/// remove `session.running`, and exit the app process. Callers decide
/// `cancel_worker_jobs` AFTER asking the user (frontend `quitApp`); this never
/// prompts.
pub(crate) async fn quit_app_clean_internal<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    cancel_worker_jobs: bool,
) {
    let _ = managed_worker::stop_managed_worker_internal(app, cancel_worker_jobs).await;
    tray::remove_tray(app);
    cleanup_all_sidecars_sync(app);
    app.exit(0);
}

#[tauri::command]
async fn app_quit_clean<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    cancel_worker_jobs: Option<bool>,
) -> Result<(), String> {
    quit_app_clean_internal(&app, cancel_worker_jobs.unwrap_or(false)).await;
    Ok(())
}

/// SPIKE (spike/tauri-localhost-origin): the inlined "sleap" plugin bundling the range
/// reader's byte-pipe commands (`read_range`, `file_size`) so they resolve as
/// `plugin:sleap|...` and stay reachable from the http://localhost (remote) origin. The
/// runtime `R` is inferred from the return type, so no `Wry` hardcoding.
fn sleap_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("sleap")
        .invoke_handler(tauri::generate_handler![
            app_menu::set_app_menu,
            bundled_tools::linux_tools_dir,
            read_range,
            file_size,
            write_open,
            write_open_append,
            write_at,
            read_at,
            truncate_file,
            write_close,
            rename_file,
            copy_file,
            remove_file,
            get_initial_file,
            process_instance_id,
            get_initial_url,
            resolve_open,
            window_set_file,
            stash_open_paths,
            take_open_paths,
            read_image_file,
            list_image_files,
            path_exists,
            file_browser::list_dir,
            file_browser::list_roots,
            file_browser::find_files_named,
            file_browser::is_dir,
            slp_preview::slp_preview,
            slp_preview::slp_preview_frame,
            reveal_in_file_manager,
            open_in_default_app,
            open_preferences_directory,
            preferences_file::preferences_file_update,
            computer_name,
            fs_grants::pick_open_paths,
            fs_grants::pick_save_path,
            fs_grants::regrant_trusted_project,
            fs_grants::forget_trusted_projects,
            environment::detect_uv,
            environment::detect_gpu,
            environment::detect_accelerator,
            environment::detect_sleap_nn_extras,
            environment::check_sleap_nn_versions,
            environment::gpu_stats,
            environment::check_wandb_auth,
            credentials::credential_status,
            credentials::credential_verify,
            credentials::credential_sign_in,
            credentials::credential_sign_out,
            environment::list_uv_tools,
            environment::list_python_interpreters,
            environment::list_downloadable_pythons,
            environment::check_python,
            environment::install_python,
            environment::install_uv_tool,
            environment::upgrade_uv_tool,
            environment::uninstall_uv_tool,
            environment::update_uv,
            environment::install_uv,
            environment::run_python_command,
            environment::cancel_command,
            environment::export_nwb,
            environment::start_zmq_relay,
            environment::send_training_stop,
            environment::stop_zmq_relay,
            environment::start_overlay_serve,
            environment::stop_overlay_serve,
            environment::start_progress_relay,
            environment::stop_progress_relay,
            iroh_client::iroh_connect,
            iroh_client::iroh_send,
            iroh_client::iroh_disconnect,
            iroh_client::iroh_blob_open,
            iroh_client::iroh_blob_read_range,
            iroh_client::iroh_blob_close,
            iroh_client::iroh_pair_invite_start,
            iroh_client::iroh_pair_invite_reply,
            iroh_client::iroh_pair_invite_cancel,
            connect_identity::connect_identity_pubkey,
            connect_identity::connect_identity_sign,
            connect_identity::connect_identity_migrate,
            connect_identity::read_legacy_path_mappings,
            update_channels::check_update,
            update_channels::download_update,
            update_channels::downloaded_update,
            update_channels::install_downloaded_update,
            dev_branches::list_dev_branches,
            mcp_bridge::mcp_start,
            mcp_bridge::mcp_stop,
            mcp_bridge::mcp_status,
            mcp_bridge::mcp_response,
            analytics::analytics_post,
            analytics::system_info,
            sleap_share::sleap_share_load_credentials,
            sleap_share::sleap_share_save_credentials,
            sleap_share::sleap_share_clear_credentials,
            sleap_share::sleap_share_temp_path,
            sleap_share::sleap_share_upload_file,
            sleap_share::sleap_share_cancel_upload,
            managed_worker::managed_worker_status,
            managed_worker::managed_worker_start,
            managed_worker::managed_worker_stop,
            managed_worker::managed_worker_pair_code,
            managed_worker::managed_worker_revoke_client,
            managed_worker::managed_worker_stop_external,
            managed_worker::managed_worker_set_close_to_tray,
            managed_worker::managed_worker_gpu_hold_begin,
            managed_worker::managed_worker_gpu_hold_end,
            tray::managed_worker_take_tray_action,
            app_quit_clean,
            mcp_bridge::mcp_open_install_link,
            mcp_bridge::mcp_install_claude_extension,
            mcp_bridge::mcp_write_tool_cache,
            mcp_bridge::mcp_read_app_config,
            mcp_bridge::mcp_write_app_config,
        ])
        .build()
}

/// Auto-pick a free TCP port for the `http://localhost` origin. Picking a free port
/// (instead of a fixed 1430) means a port already in use — a second app instance, a
/// dev server, some other process — can't brick startup. Nothing is pinned: the
/// runtime capability (`localhost_capability`) is built for whatever port we get, and
/// the window URL uses the same value. Falls back to 1430 if the probe fails.
fn pick_localhost_port() -> u16 {
  std::net::TcpListener::bind("127.0.0.1:0")
    .and_then(|listener| listener.local_addr())
    .map(|addr| addr.port())
    .unwrap_or(1430)
}

/// Path of the file that remembers the localhost port between launches
/// (`~/.sleap/app/localhost-port`; resolved after `sleap_home::migrate_at_startup`).
fn localhost_port_file() -> Option<PathBuf> {
  sleap_home::app_dir().map(|d| d.join("localhost-port"))
}

/// Can we currently bind `127.0.0.1:<port>` (i.e. is the port free)? There's an
/// inherent TOCTOU gap before the localhost plugin rebinds it — the same gap
/// `pick_localhost_port` already has — but the window is tiny for a desktop-local port.
fn port_is_free(port: u16) -> bool {
  port != 0 && std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// Resolve the localhost origin port, PREFERRING a previously persisted port so the
/// app's origin (`http://localhost:<port>`) stays STABLE across launches. WKWebView,
/// WebKitGTK, and WebView2 all key `localStorage` + `IndexedDB` by origin *including the
/// port*, so a fresh random port every launch would silently reset persisted UI prefs,
/// the selected Python env, connect settings, and auth tokens. We remember the chosen
/// port in `~/.sleap/app/localhost-port` and reuse it while it's still free; only if it's
/// taken (a second instance, some other process) do we pick a new free port and rewrite
/// the file. File I/O is best-effort — any failure just falls through to a fresh pick.
fn resolve_localhost_port() -> u16 {
  let port_file = localhost_port_file();

  // Reuse the saved port when it parses and is still bindable.
  if let Some(saved) = port_file
    .as_ref()
    .and_then(|p| std::fs::read_to_string(p).ok())
    .and_then(|s| s.trim().parse::<u16>().ok())
    .filter(|&p| port_is_free(p))
  {
    return saved;
  }

  // No usable saved port: pick a fresh free one and persist it (best-effort).
  let port = pick_localhost_port();
  if let Some(path) = port_file {
    if let Some(parent) = path.parent() {
      let _ = sleap_home::make_private_dir(parent);
    }
    let _ = std::fs::write(&path, port.to_string());
  }
  port
}

/// The `http://localhost` origin's port (0 when the app isn't served over it),
/// chosen once at startup by `build_then`'s `prepare` in `run`.
struct LocalhostPort(u16);

/// Build the app, then run `prepare`: the startup steps that change state shared
/// between launches (the settings folder, the saved port).
///
/// A second launch never gets to them. The single-instance plugin, registered
/// first, hands off to the running app and exits while plugins are being set up,
/// which happens inside `build`. The builder's own `setup` hook (the windows) runs
/// later still, in `App::run`, so it can rely on what `prepare` did.
fn build_then<R: tauri::Runtime>(
  builder: tauri::Builder<R>,
  context: tauri::Context<R>,
  prepare: impl FnOnce(&tauri::App<R>) -> tauri::Result<()>,
) -> tauri::Result<tauri::App<R>> {
  let app = builder.build(context)?;
  prepare(&app)?;
  Ok(app)
}

/// Something about the settings folder the user has to know, if anything (see
/// `sleap_home::migrate_at_startup`). Shown once the main window exists.
struct StartupNotice(Option<String>);

/// Runtime replacement for the old static `capabilities/localhost.json`: grants the
/// main window's permission set to the `http://localhost:<port>` REMOTE origin for the
/// auto-picked port. A window served over http://localhost is remote context, so the
/// build-time (local) capabilities do NOT apply and every `invoke` / `plugin:sleap|…`
/// call would be blocked without this. Mirrors the static file exactly (minus the
/// editor-only `$schema`), with the dynamic port substituted. Added in `setup()`.
fn localhost_capability(port: u16) -> String {
  format!(
    r#"{{
  "identifier": "localhost-dynamic",
  "description": "Runtime grant for the http://localhost origin with an auto-picked port (tauri-plugin-localhost).",
  "local": false,
  "remote": {{ "urls": ["http://localhost:{port}"] }},
  "windows": ["main*"],
  "permissions": [
    "core:default",
    "pilot:default",
    "fs:default",
    "fs:allow-read-file",
    "fs:allow-read-text-file",
    "fs:allow-read-dir",
    "fs:allow-write-file",
    "fs:allow-write-text-file",
    "fs:allow-mkdir",
    "fs:allow-remove",
    "fs:allow-exists",
    "fs:allow-stat",
    "fs:allow-rename",
    {{
      "identifier": "fs:scope",
      "allow": [
        {{ "path": "$APPLOCALDATA/**" }},
        {{ "path": "$APPCACHE/**" }},
        {{ "path": "$APPDATA/**" }},
        {{ "path": "$APPCONFIG/**" }},
        {{ "path": "$APPLOG/**" }},
        {{ "path": "$TEMP/**" }},
        {{ "path": "$DESKTOP/**" }},
        {{ "path": "$DOCUMENT/**" }},
        {{ "path": "$DOWNLOAD/**" }},
        {{ "path": "$VIDEO/**" }},
        {{ "path": "$PICTURE/**" }},
        {{ "path": "/Volumes/**" }},
        {{ "path": "/mnt/**" }},
        {{ "path": "/media/**" }}
      ],
      "deny": [
        {{ "path": "$HOME/.sleap/app/**" }},
        {{ "path": "$HOME/.sleap/connect/**" }},
        {{ "path": "$HOME/.sleap-app/**" }},
        {{ "path": "$HOME/.sleap-connect/**" }},
        {{ "path": "$HOME/.sleap-rtc/**" }},
        {{ "path": "$HOME/.ssh/**" }},
        {{ "path": "$HOME/.aws/**" }},
        {{ "path": "$HOME/.gnupg/**" }},
        {{ "path": "$HOME/.kube/**" }},
        {{ "path": "$HOME/.config/gh/**" }},
        {{ "path": "$HOME/.config/gcloud/**" }},
        {{ "path": "$HOME/.docker/**" }},
        {{ "path": "$HOME/.netrc" }},
        {{ "path": "$HOME/.npmrc" }},
        {{ "path": "$HOME/.pypirc" }},
        {{ "path": "$HOME/.git-credentials" }},
        {{ "path": "$HOME/.bash_history" }},
        {{ "path": "$HOME/.zsh_history" }},
        {{ "path": "/etc/**" }},
        {{ "path": "/private/etc/**" }},
        {{ "path": "/proc/**" }},
        {{ "path": "/sys/**" }}
      ]
    }},
    "dialog:default",
    "dialog:allow-open",
    "dialog:allow-save",
    "dialog:allow-message",
    "shell:allow-open",
    {{
      "identifier": "shell:allow-spawn",
      "allow": [
        {{ "name": "binaries/ffmpeg", "sidecar": true, "args": true }},
        {{ "name": "binaries/ffprobe", "sidecar": true, "args": true }},
        {{ "name": "bundled-ffmpeg", "cmd": "$RESOURCE/ffmpeg", "args": true }},
        {{ "name": "bundled-ffprobe", "cmd": "$RESOURCE/ffprobe", "args": true }}
      ]
    }},
    {{
      "identifier": "shell:allow-execute",
      "allow": [
        {{ "name": "binaries/ffmpeg", "sidecar": true, "args": true }},
        {{ "name": "binaries/ffprobe", "sidecar": true, "args": true }},
        {{ "name": "bundled-ffmpeg", "cmd": "$RESOURCE/ffmpeg", "args": true }},
        {{ "name": "bundled-ffprobe", "cmd": "$RESOURCE/ffprobe", "args": true }}
      ]
    }},
    "updater:default",
    "process:default",
    "core:window:allow-close",
    "core:window:allow-destroy",
    "core:window:allow-set-title",
    "core:window:allow-set-focus",
    "core:window:allow-show",
    "core:window:allow-hide",
    "core:window:allow-unminimize",
    "core:webview:allow-create-webview-window",
    "sleap:default"
  ]
}}"#
  )
}

/// Log targets of iroh and the crates under it. Each crate is listed by its
/// own target: a level for `iroh` doesn't cover `iroh_relay`. `tracing::span`
/// is where iroh's tracing spans land when they're bridged into `log`.
const NETWORKING_LOG_TARGETS: &[&str] = &[
  "iroh",
  "iroh_base",
  "iroh_dns",
  "iroh_metrics",
  "iroh_relay",
  "n0_dns_resolver",
  "n0_future",
  "n0_watcher",
  "netwatch",
  "noq",
  "noq_proto",
  "noq_udp",
  "portmapper",
  "tracing::span",
];

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  // reqwest's rustls backend needs a process-wide default `CryptoProvider`
  // installed before the first TLS handshake, or it panics with "No provider
  // set" -- taking the whole app down, not just that one request. Cargo
  // feature-unifies `reqwest` across the whole dependency graph, so our own
  // bare client in update_channels.rs's resolve_latest_endpoint() ends up
  // rustls-backed too even though it never asked for TLS features itself;
  // tauri-plugin-updater's own client installs this lazily on first use
  // (gated `if get_default().is_none()`), but that's a race between however
  // many reqwest clients fire their first request concurrently -- whichever
  // loses starts its TLS handshake before the winner's install_default()
  // call completes, and panics. Installing once here, before ANYTHING else
  // runs (no other thread exists yet to race), removes the race entirely.
  // install_default() returning Err just means a provider is already set
  // (impossible this early, but harmless either way) -- never a fatal state.
  let _ = rustls::crypto::ring::default_provider().install_default();

  // Extract the first non-flag argument as either a `sleap://` deep link or a
  // local file path to open on launch.
  let first_arg = std::env::args().skip(1).find(|a| !a.starts_with('-'));
  let (file_arg, url_arg) = match first_arg {
      Some(arg) if is_sleap_deep_link(&arg) => (None, Some(arg)),
      Some(p) => {
          let path = PathBuf::from(&p);
          let abs = if path.is_relative() {
              std::env::current_dir()
                  .map(|cwd| cwd.join(&path))
                  .unwrap_or(path)
          } else {
              path
          };
          // Normalize to remove .. segments (Tauri FS plugin rejects them).
          // We use logical normalization instead of canonicalize() because
          // canonicalize() fails if the file doesn't exist.
          (Some(normalize_path(abs).to_string_lossy().into_owned()), None)
      }
      None => (None, None),
  };
  println!("[sleap-label] file_arg: {:?}, url_arg: {:?}", file_arg, url_arg.as_deref().map(|_| "<sleap://...>"));

  // SPIKE (spike/tauri-localhost-origin): serve the frontend over http://localhost
  // for any BUNDLED build so WKWebView grants crossOriginIsolated (→ SharedArrayBuffer
  // for the B-seam range reader). `tauri::is_dev()` is false for both `tauri build`
  // and `tauri build --debug` (bundled assets, tauri:// scheme) and true only under
  // `tauri dev` (which already uses the Vite http origin) — it's the same signal Tauri
  // uses to pick devUrl vs bundled assets, so our window URL always matches the asset
  // mode. Escape hatch: SLEAP_ORIGIN=custom keeps the tauri:// scheme (A/B the flip).
  let use_localhost = !tauri::is_dev()
    && std::env::var("SLEAP_ORIGIN").map(|v| v != "custom").unwrap_or(true);
  // WebKitGTK gates SharedArrayBuffer behind a JavaScriptCore runtime option: even a
  // fully cross-origin-isolated page (COOP+COEP over the localhost origin;
  // `crossOriginIsolated === true`) gets NO SharedArrayBuffer constructor without it
  // (verified on WebKitGTK 2.52.3). Same mechanism GNOME Web uses to opt in. Must be
  // in our env before the first WebView spawns its WebKitWebProcess, which inherits it.
  #[cfg(target_os = "linux")]
  std::env::set_var("JSC_useSharedArrayBuffer", "1");

  let mut builder = tauri::Builder::default();

  // Windows & Linux deliver `sleap://` deep links and file opens by launching a
  // second process with the URL/path in argv. Forward them to the running
  // instance via single-instance so an existing session handles routing cleanly.
  // Keep it the FIRST plugin: the second process exits in its setup, before any
  // other plugin starts and before `build_then` touches anything shared.
  #[cfg(any(target_os = "windows", target_os = "linux"))]
  {
    use tauri::{Emitter, Manager};
    builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
      if let Some(arg) = argv.into_iter().skip(1).find(|a| !a.starts_with('-')) {
        if is_sleap_deep_link(&arg) {
          *app.state::<InitialUrl>().0.lock().unwrap() = Some(arg);
          let _ = app.emit("open-url", ());
          return;
        }
        let path = PathBuf::from(&arg);
        let abs = if path.is_relative() {
          PathBuf::from(cwd).join(&path)
        } else {
          path
        };
        let normalized = normalize_path(abs).to_string_lossy().into_owned();
        allow_opened_file_in_fs_scope(app, &normalized);
        *app.state::<InitialFile>().0.lock().unwrap() = Some(normalized);
        let _ = app.emit("open-file", ());
        return;
      }
      if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
      }
    }));
  }

  let initial_file_for_scope = file_arg.clone();
  builder = builder
    .manage(InitialFile(Mutex::new(file_arg)))
    .manage(InitialUrl(Mutex::new(url_arg)))
    .manage(sleap_share::SleapShareUploads::default())
    .manage(RunningProcess(Mutex::new(None)))
    .manage(ZmqRelay(Mutex::new(None)))
    .manage(ProgressRelay(Mutex::new(None)))
    .manage(OverlayServe(Mutex::new(Vec::new())))
    .manage(WriteHandle(Mutex::new(None)))
    .manage(WindowFiles(Mutex::new(HashMap::new())))
    .manage(PendingOpenLists(Mutex::default()))
    .manage(iroh_client::IrohClients::default())
    .manage(iroh_client::IrohPairInvites::default())
    .manage(managed_worker::ManagedWorker::default())
    .manage(managed_worker::GpuHolds::default())
    .manage(managed_worker::OverlayGpuHold::default())
    .manage(tray::PendingTrayActions::default())
    .manage(update_channels::DownloadedUpdate::default())
    // Self-heal the open-file registry: when a window is destroyed (closed or
    // crashed) drop its claim so a later open can't be mis-routed to a dead
    // window. The frontend keeps the map otherwise (window_set_file).
    // A reloaded page has a fresh JS heap that knows nothing of the iroh
    // connections its previous page opened, so close them (Destroyed, below,
    // covers a closed window).
    .on_page_load(|webview, payload| {
      if payload.event() == tauri::webview::PageLoadEvent::Started {
        use tauri::Manager;
        // A reload abandons the page's GPU holds (its finally{} never runs).
        managed_worker::release_gpu_holds_for(webview.app_handle(), webview.label());
        close_iroh_connections(
          webview.state::<iroh_client::IrohClients>().inner(),
          webview.state::<iroh_client::IrohPairInvites>().inner(),
          webview.label(),
        );
      }
    })
    // Native menu bar clicks (macOS) + tray menu clicks (`tray.*` ids).
    // Dispatched here once so recreating the tray icon across start/stop cycles
    // never accumulates duplicate global menu event listeners.
    .on_menu_event(|app, event| {
      let id = event.id().as_ref();
      if id.starts_with("tray.") {
        tray::handle_tray_menu_event(app, id);
      } else {
        app_menu::forward_menu_event(app, id);
      }
    })
    .on_window_event(|window, event| {
      // OS drag-and-drop onto a window: grant the dropped files/folders their fs
      // scope from the native event (see fs_grants::grant_on_window_drop for why
      // this is a WINDOW event and why the grant lands before the page's reads).
      fs_grants::grant_on_window_drop(window, event);
      use tauri::{Emitter, Manager};
      match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
          // Close-to-tray (opt-in): ONLY when closing the last window, the
          // managed worker is active, close_to_tray is explicitly enabled, AND a
          // tray icon actually exists to bring the window back. Without an icon
          // the close proceeds and the frontend's quit flow (with its running-
          // job prompt) decides; it never hides into nothing.
          let is_last = window.app_handle().webview_windows().len() <= 1;
          if is_last && tray::can_hide_to_tray(window.app_handle()) {
            api.prevent_close();
            let _ = window.hide();
            let _ = window.app_handle().emit("managed-worker-hidden-to-tray", ());
          }
        }
        tauri::WindowEvent::Destroyed => {
          managed_worker::release_gpu_holds_for(window.app_handle(), window.label());
          window.state::<WindowFiles>().0.lock().unwrap().remove(window.label());
          close_iroh_connections(
            window.state::<iroh_client::IrohClients>().inner(),
            window.state::<iroh_client::IrohPairInvites>().inner(),
            window.label(),
          );
          // The diagnostics "running" sentinel is intentionally NOT cleared here:
          // with multiple windows (File > New Project spawns a sibling) a per-window
          // Destroyed would clear the SHARED sentinel while other windows are still
          // alive. It means "the app is running" and is cleared once, on
          // RunEvent::Exit (see app.run below) — reliable even for the macOS Cmd+Q.
        }
        _ => {}
      }
    })
    // All native commands live in the inlined `sleap` plugin (see sleap_plugin()) so they
    // resolve as `plugin:sleap|…` and stay reachable when the app is served from the
    // http://localhost origin (bare custom commands are blocked there — see build.rs).
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_shell::init())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(tauri_plugin_process::init())
    .plugin(tauri_plugin_deep_link::init())
    // Reopen the main window at the size, position and maximized/fullscreen
    // state it was closed at (saved to the app config dir; 1280×800 below is
    // only the first-launch size). Only "main": the extra `main-<time>` windows
    // (⌘N, training visualizations; see newInstance.ts) have one-off labels
    // that would pile up in the file.
    // Visibility is not restored, so a window hidden to the tray still opens.
    .plugin(
      tauri_plugin_window_state::Builder::new()
        .with_state_flags(
          tauri_plugin_window_state::StateFlags::SIZE
            | tauri_plugin_window_state::StateFlags::POSITION
            | tauri_plugin_window_state::StateFlags::MAXIMIZED
            | tauri_plugin_window_state::StateFlags::FULLSCREEN,
        )
        .with_filter(|label| label == "main")
        .build(),
    )
    // SPIKE (spike/tauri-localhost-origin): expose read_range + file_size as an INLINED
    // plugin so they're reachable from the http://localhost (remote) origin — bare custom
    // commands are blocked there (see build.rs). Command names become
    // `plugin:sleap|read_range` / `plugin:sleap|file_size` (see nativeRange.ts).
    .plugin(sleap_plugin());

  let builder = builder.setup(move |app| {
    use tauri::Manager; // for add_capability (dynamic-acl)
    // Keep the WebView out of the sensitive ~/.sleap folders wherever
    // $SLEAP_HOME / $SLEAP_CONNECT_HOME put them (the static deny list only
    // names $HOME/.sleap/...).
    sleap_home::forbid_sensitive_dirs(app.handle());
    // Linux: where the bundled ffmpeg/ffprobe resources live (#507).
    bundled_tools::init(app.handle());
    // Point an existing ~/.sleap/app/bin/sleap-mcp at this app (after an update
    // or a move). Only if the user set up AI access before; off the main thread.
    std::thread::spawn(mcp_bridge::refresh_launcher_at_startup);
    if cfg!(debug_assertions) {
      // iroh and its networking stack log every packet path at Info (e.g.
      // `poll_send; network_path=...` spans), which buried the app's own
      // logs in the dev terminal. Keep the app at Info and those crates at
      // Warn; set SLEAP_IROH_LOG=info|debug|trace to bring them back.
      let iroh_level = std::env::var("SLEAP_IROH_LOG")
        .ok()
        .and_then(|v| v.parse::<log::LevelFilter>().ok())
        .unwrap_or(log::LevelFilter::Warn);
      let mut log_builder =
        tauri_plugin_log::Builder::default().level(log::LevelFilter::Info);
      for target in NETWORKING_LOG_TARGETS {
        log_builder = log_builder.level_for(*target, iroh_level);
      }
      app.handle().plugin(log_builder.build())?;
    }

    // macOS: the default app menu ships an Edit ▸ Undo/Redo bound to ⌘Z / ⌘⇧Z.
    // Those NATIVE accelerators intercept the keystroke before it reaches the
    // WebView, so the web app's own undo/redo handler never fired (⌘Z did nothing
    // in the bundled app). Install a custom menu WITHOUT Undo/Redo — keeping the
    // standard app/window items and cut/copy/paste/select-all for text fields — so
    // ⌘Z / ⌘⇧Z fall through to the app's own keyboard handler.
    #[cfg(target_os = "macos")]
    {
      use tauri::menu::{MenuBuilder, SubmenuBuilder};
      let app_menu = SubmenuBuilder::new(app, "SLEAP")
        .about(None)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
      let edit_menu = SubmenuBuilder::new(app, "Edit")
        // Intentionally NO .undo()/.redo() — see the comment above.
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
      let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .separator()
        .close_window()
        .build()?;
      let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&edit_menu)
        .item(&window_menu)
        .build()?;
      app.set_menu(menu)?;
    }

    if let Some(ref initial_path) = initial_file_for_scope {
      allow_opened_file_in_fs_scope(app.handle(), initial_path);
    }

    // Build the main window here (removed from tauri.conf.json) so its URL can be
    // http://localhost:PORT in release. Dev / flag-off use WebviewUrl::App, which
    // resolves to the Vite devUrl (debug) or the tauri:// scheme (release).
    // The window loads from the http://localhost:<port> REMOTE origin, so the
    // build-time (local) capabilities don't apply — grant the same permission set to
    // the auto-picked origin at runtime (replaces the old static localhost.json, which
    // could only pin a fixed port). Must be added before the window's webview loads.
    let localhost_port = app.state::<LocalhostPort>().0;
    if use_localhost {
      app.add_capability(localhost_capability(localhost_port))?;
    }

    let url = if use_localhost {
      tauri::WebviewUrl::External(
        format!("http://localhost:{localhost_port}")
          .parse()
          .expect("valid localhost url"),
      )
    } else {
      tauri::WebviewUrl::App("index.html".into())
    };
    app.manage(tray::MainWindowUrl(url.clone()));
    let mut main_window = tauri::WebviewWindowBuilder::new(app, "main", url)
      .title("SLEAP")
      .inner_size(1280.0, 800.0)
      .min_inner_size(800.0, 600.0)
      .resizable(true);
    // Hand ~/.sleap/app/preferences.json to the page before its scripts run, so
    // a fresh origin (new localhost port, cleared WebView) can restore the
    // preferences before any store reads localStorage (restorePreferences.ts).
    if let Some(script) = preferences_file::restore_init_script() {
      main_window = main_window.initialization_script(&script);
    }
    let main_window = main_window.build()?;

    if let Some(text) = &app.state::<StartupNotice>().0 {
      use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
      app
        .dialog()
        .message(text)
        .title("SLEAP settings folder")
        .kind(MessageDialogKind::Warning)
        .parent(&main_window)
        .show(|_| {});
    }

    Ok(())
  });

  // tauri-pilot: dev-only bridge that lets the `tauri-pilot` CLI drive the
  // WebView for UI inspection and automation. Registered here in the builder
  // chain (not inside `setup`) so its `js_init_script` bridge is injected
  // before the main window's webview loads. `tauri_plugin_pilot::init()` is a
  // no-op in release builds; this gate keeps it out of production entirely.
  // The conditional `let` shadows `builder` only in debug — using `let mut`
  // would warn about an unused `mut` in release, where this line is compiled out.
  // See CLAUDE.md → "Driving the desktop GUI (tauri-pilot)".
  #[cfg(debug_assertions)]
  let builder = builder.plugin(tauri_plugin_pilot::init());

  let app = build_then(builder, tauri::generate_context!(), |app| {
    use tauri::Manager;
    // Import the old ~/.sleap-app into ~/.sleap/app (once) before anything below
    // reads the app's folder (the connect key, the preferences backup, trusted
    // projects, the AI-agent bridge). See sleap_home.rs.
    app.manage(StartupNotice(sleap_home::migrate_at_startup()));
    // These two find the app's folder when they're made.
    app.manage(fs_grants::TrustedProjects::default());
    app.manage(connect_identity::ConnectIdentity::default());

    // Resolved once here (persisted port reused when free, else a fresh free pick), then
    // reused for the localhost server, the window URL, and the runtime capability so all
    // three always agree. A STABLE port keeps the origin stable across launches, which is
    // what preserves origin-scoped localStorage/IndexedDB (prefs, Python env, auth). 0
    // when unused (tauri:// / dev).
    let localhost_port = if use_localhost { resolve_localhost_port() } else { 0 };
    app.manage(LocalhostPort(localhost_port));
    // Register the localhost HTTP server only when we actually serve over it
    // (bundled build + flag on). Inject COOP/COEP on every response — the plugin does
    // NOT set them itself, and without them the http origin wouldn't be isolated either.
    if use_localhost {
      app.handle().plugin(
        tauri_plugin_localhost::Builder::new(localhost_port)
          .host("localhost")
          .on_request(|_req, resp| {
            resp.add_header("Cross-Origin-Opener-Policy", "same-origin");
            resp.add_header("Cross-Origin-Embedder-Policy", "require-corp");
          })
          .build(),
      )?;
    }
    Ok(())
  })
  .expect("error while building tauri application");

  app.run(|app_handle, event| {
    // Tear down ManagedWorker + all sidecars (OverlayServe, ZmqRelay, ProgressRelay,
    // RunningProcess) and clear the diagnostics "running" sentinel on EVERY exit path
    // — including macOS native Cmd+Q — so quitting never leaks child processes or
    // falsely re-triggers crash-recovery on next launch.
    //
    // Exits that reach here without our quit prompt (Dock ▸ Quit and logout on
    // macOS go straight to applicationWillTerminate, which can't be cancelled;
    // OS shutdown elsewhere) take the safe choice: stop serving, leave any
    // remote job running detached (teardown never cancels jobs). In-app quits
    // (menu, window close, tray, update-and-relaunch) ask first in the frontend.
    if let tauri::RunEvent::ExitRequested { code, .. } = &event {
      update_channels::note_exit_requested(app_handle, *code);
    }
    if matches!(&event, tauri::RunEvent::Exit) {
      managed_worker::teardown_sync(app_handle);
      cleanup_all_sidecars_sync(app_handle);
      // Last: a downloaded update goes in as SLEAP quits. On Windows the
      // installer kills a SLEAP that's still running, so teardown goes first.
      update_channels::install_on_exit(app_handle);
    }
    // macOS: clicking the Dock icon while hidden to tray (no visible windows) brings
    // the main window back to the foreground.
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Reopen { has_visible_windows, .. } = &event {
      if !*has_visible_windows {
        tray::show_or_recreate_main_window(app_handle);
      }
    }
    // macOS delivers files opened via Finder / a file association ("Open With",
    // double-click) as an Apple Event, surfaced here as RunEvent::Opened — NOT as
    // a CLI argument. Stash the first path into the same InitialFile slot the CLI
    // path uses (so a cold-start webview picks it up via get_initial_file) and
    // emit `open-file` (so an already-running window handles it immediately). The
    // frontend `open-file` listener drains the slot and routes the path through
    // `resolve_open` (openOrFocusPath): if the file is already open it focuses
    // that window; if a window is empty it loads there; otherwise it spawns a new
    // window — so a running project is never clobbered. Focus/foreground is now
    // handled by that routing (it set_focus()es the target window), so we no
    // longer force-focus the hardcoded `main` window here (#199 is preserved by
    // the target-window focus in openOrFocusPath). The launch poll and the
    // listener both funnel through get_initial_file, which take()s the slot, so
    // they can't double-load the same file.
    #[cfg(target_os = "macos")]
    {
      use tauri::{Emitter, Manager};
      if let tauri::RunEvent::Opened { urls } = event {
        if let Some(deep_link) = urls
          .iter()
          .find(|u| u.scheme().eq_ignore_ascii_case("sleap"))
          .map(|u| u.as_str().to_string())
        {
          println!("[sleap-label] opened deep link (sleap://...)");
          *app_handle.state::<InitialUrl>().0.lock().unwrap() = Some(deep_link);
          let _ = app_handle.emit("open-url", ());
        } else if let Some(path) = urls
          .iter()
          .filter_map(|u| u.to_file_path().ok())
          .next()
          .map(|p| p.to_string_lossy().into_owned())
        {
          println!("[sleap-label] opened file: {path}");
          allow_opened_file_in_fs_scope(app_handle, &path);
          *app_handle.state::<InitialFile>().0.lock().unwrap() = Some(path);
          let _ = app_handle.emit("open-file", ());
        }
      }
    }
  });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_lists_are_kept_apart_and_taken_once() {
        let mut lists = OpenLists::default();
        let a = lists.stash(vec!["/a.png".into(), "/b.png".into()]);
        let b = lists.stash(vec!["/c.png".into()]);
        assert_eq!(lists.take(&a), vec!["/a.png", "/b.png"]);
        assert!(lists.take(&a).is_empty());
        assert_eq!(lists.take(&b), vec!["/c.png"]);
    }

    #[test]
    fn tiff_stacks_get_cached_read_handles() {
        assert!(is_cacheable_read_path("/data/stack.tif"));
        assert!(is_cacheable_read_path("C:\\data\\Stack.TIFF"));
        assert!(is_cacheable_read_path("/data/clip.mp4"));
        assert!(!is_cacheable_read_path("/data/labels.slp"));
    }

    #[test]
    fn list_image_files_lists_only_visible_images_of_a_directory() {
        let dir = std::env::temp_dir().join(format!("sleap-list-images-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        for name in [
            "frame_10.png",
            "frame_2.PNG",
            "a.tif",
            "notes.txt",
            "noext",
            "._frame_2.PNG",
            ".hidden.tif",
            ".DS_Store",
        ] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        std::fs::write(dir.join("sub").join("deep.png"), b"x").unwrap();
        let listing = list_image_files_impl(dir.to_str().unwrap()).unwrap().unwrap();
        let mut got: Vec<String> = listing
            .images
            .iter()
            .map(|p| std::path::Path::new(p).file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        got.sort();
        assert_eq!(got, vec!["a.tif", "frame_10.png", "frame_2.PNG"]);
        // Visible non-images are counted; hidden files are not counted at all.
        assert_eq!(listing.skipped_count, 2);
        assert_eq!(listing.subfolder_count, 1);
        // A file (not a directory) is not a folder target.
        assert_eq!(list_image_files_impl(dir.join("a.tif").to_str().unwrap()).unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn map(entries: &[(&str, Option<&str>)]) -> HashMap<String, Option<String>> {
        entries
            .iter()
            .map(|(l, p)| (l.to_string(), p.map(|s| s.to_string())))
            .collect()
    }

    /// A second launch leaves while plugins are set up (the single-instance
    /// plugin exits the process; here, the plugin fails). It must not have
    /// touched the settings folder or the saved port by then.
    #[test]
    fn shared_state_is_untouched_until_every_plugin_is_set_up() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tauri::Manager;
        let start = |second_launch: bool| {
            let prepared = AtomicBool::new(false);
            let plugin = tauri::plugin::Builder::<tauri::test::MockRuntime>::new("first")
                .setup(move |app, _| {
                    // Not there yet: `prepare` comes after the plugins.
                    assert!(app.try_state::<LocalhostPort>().is_none());
                    if second_launch { Err("handed off".into()) } else { Ok(()) }
                })
                .build();
            let app = build_then(
                tauri::test::mock_builder().plugin(plugin),
                tauri::test::mock_context(tauri::test::noop_assets()),
                |app| {
                    prepared.store(true, Ordering::SeqCst);
                    app.manage(LocalhostPort(1430));
                    Ok(())
                },
            );
            assert_eq!(app.is_ok(), !second_launch);
            if let Ok(app) = app {
                assert_eq!(app.state::<LocalhostPort>().0, 1430);
            }
            prepared.load(Ordering::SeqCst)
        };
        assert!(start(false));
        assert!(!start(true));
    }

    /// `run` must do both shared steps in `build_then`'s `prepare`, nowhere else,
    /// and register the single-instance plugin first.
    #[test]
    fn run_changes_shared_state_only_after_the_single_instance_check() {
        let src = include_str!("lib.rs").replace("\r\n", "\n");
        let run = &src[src.find("\npub fn run() {").unwrap()..src.find("\n#[cfg(test)]\nmod tests").unwrap()];
        let prepare = run.find("build_then(").expect("run uses build_then");
        for step in ["sleap_home::migrate_at_startup()", "resolve_localhost_port()"] {
            assert_eq!(run.matches(step).count(), 1, "{step}");
            assert!(run.find(step).unwrap() > prepare, "{step} must run inside build_then");
        }
        let first_plugin = run.find(".plugin(").unwrap();
        assert!(run[first_plugin..].starts_with(".plugin(tauri_plugin_single_instance::init("));
    }

    #[test]
    fn focus_when_file_already_open() {
        let m = map(&[("w1", Some("/a.slp")), ("w2", None)]);
        // Even though the caller (w2) is empty, an existing open window wins.
        let r = resolve_open_impl(&m, "/a.slp", Some("w2"));
        assert_eq!(r.action, "focus");
        assert_eq!(r.label.as_deref(), Some("w1"));
    }

    #[test]
    fn reuse_caller_when_caller_is_empty() {
        let m = map(&[("w1", Some("/a.slp")), ("w2", None)]);
        let r = resolve_open_impl(&m, "/b.slp", Some("w2"));
        assert_eq!(r.action, "reuse");
        assert_eq!(r.label.as_deref(), Some("w2"));
    }

    #[test]
    fn reuse_other_empty_when_caller_busy() {
        // Caller w1 has a project; a different empty window (w2) should be reused
        // so the caller's project is never clobbered.
        let m = map(&[("w1", Some("/a.slp")), ("w2", None)]);
        let r = resolve_open_impl(&m, "/b.slp", Some("w1"));
        assert_eq!(r.action, "reuse");
        assert_eq!(r.label.as_deref(), Some("w2"));
    }

    #[test]
    fn new_window_when_none_open_and_none_empty() {
        let m = map(&[("w1", Some("/a.slp"))]);
        let r = resolve_open_impl(&m, "/b.slp", Some("w1"));
        assert_eq!(r.action, "new");
        assert_eq!(r.label, None);
    }

    #[test]
    fn empty_window_pick_is_deterministic() {
        // Two empty windows, caller not in the map → smallest label wins.
        let m = map(&[("w3", None), ("w2", None)]);
        let r = resolve_open_impl(&m, "/b.slp", Some("nope"));
        assert_eq!(r.action, "reuse");
        assert_eq!(r.label.as_deref(), Some("w2"));
    }

    #[test]
    fn empty_registry_opens_new() {
        let m: HashMap<String, Option<String>> = HashMap::new();
        let r = resolve_open_impl(&m, "/a.slp", Some("w1"));
        assert_eq!(r.action, "new");
    }

    // --- read_range persistent-handle cache (NFS/SMB scrubbing perf) ---

    fn read_handle_cached(path: &str) -> bool {
        read_handles().lock().unwrap().contains_key(path)
    }

    #[test]
    fn read_range_reads_correct_bytes_and_short_reads_at_eof() {
        let file = std::env::temp_dir().join("sleap_rr_bytes.mp4");
        let data: Vec<u8> = (0u8..250).collect();
        std::fs::write(&file, &data).unwrap();
        let p = file.to_string_lossy().into_owned();
        assert_eq!(read_range_impl(&p, 10, 20).unwrap(), data[10..30].to_vec());
        // Ask past EOF from offset 240 -> only 10 bytes remain (short read, no error).
        assert_eq!(read_range_impl(&p, 240, 100).unwrap(), data[240..250].to_vec());
        read_handles().lock().unwrap().remove(&p);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn read_range_caches_and_reuses_video_handle() {
        let file = std::env::temp_dir().join("sleap_rr_cache.mp4");
        std::fs::write(&file, b"abcdefghij").unwrap();
        let p = file.to_string_lossy().into_owned();
        assert!(!read_handle_cached(&p));
        assert_eq!(read_range_impl(&p, 0, 4).unwrap(), b"abcd".to_vec());
        assert!(read_handle_cached(&p)); // opened once, now cached
        // A second read at a different offset reuses the cached handle via a
        // positioned read (no shared cursor) and still returns the right bytes.
        assert_eq!(read_range_impl(&p, 4, 4).unwrap(), b"efgh".to_vec());
        assert!(read_handle_cached(&p));
        read_handles().lock().unwrap().remove(&p);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn read_range_does_not_cache_non_video() {
        let file = std::env::temp_dir().join("sleap_rr_nonvideo.slp");
        std::fs::write(&file, b"hello world").unwrap();
        let p = file.to_string_lossy().into_owned();
        assert_eq!(read_range_impl(&p, 0, 5).unwrap(), b"hello".to_vec());
        // .slp can be rewritten by a save -> must NOT keep a cached fd (stale bytes).
        assert!(!read_handle_cached(&p));
        forget_burst_handle(&p);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn read_range_shares_a_handle_between_close_reads_of_a_non_video() {
        let file = std::env::temp_dir().join("sleap_rr_burst.slp");
        std::fs::write(&file, b"abcdefghij").unwrap();
        let p = file.to_string_lossy().into_owned();
        assert!(!burst_handle_cached(&p));
        assert_eq!(read_range_impl(&p, 0, 4).unwrap(), b"abcd".to_vec());
        assert!(burst_handle_cached(&p)); // kept for the reads that follow
        assert_eq!(read_range_impl(&p, 6, 10).unwrap(), b"ghij".to_vec()); // short at EOF
        // Not for long: an idle file is closed again by the sweeper.
        std::thread::sleep(BURST_HANDLE_IDLE + std::time::Duration::from_millis(1200));
        assert!(!burst_handle_cached(&p));
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn read_range_reads_the_new_file_after_the_apps_own_replace() {
        let dir = std::env::temp_dir();
        let dest = dir.join("sleap_rr_replace.slp");
        let temp = dir.join("sleap_rr_replace.slp.sleap-tmp-1");
        std::fs::write(&dest, b"old bytes!").unwrap();
        let p = dest.to_string_lossy().into_owned();
        assert_eq!(read_range_impl(&p, 0, 3).unwrap(), b"old".to_vec());
        assert!(burst_handle_cached(&p));
        // An atomic save: write a sibling, then rename it over the open file.
        std::fs::write(&temp, b"new bytes!").unwrap();
        rename_file(temp.to_string_lossy().into_owned(), p.clone()).unwrap();
        assert!(!burst_handle_cached(&p)); // dropped before the rename
        assert_eq!(read_range_impl(&p, 0, 3).unwrap(), b"new".to_vec());
        forget_burst_handle(&p);
        let _ = std::fs::remove_file(&dest);
    }

    #[test]
    fn canonical_key_normalizes_dot_dot_for_missing_path() {
        // A non-existent path can't be canonicalized, so the logical-normalize
        // fallback collapses `..` (and keeps it absolute).
        let k = canonical_key("/tmp/sub/../does-not-exist-xyz.slp");
        // (On Windows "/tmp" is on the current drive: C:	mp...)
        let drive = if cfg!(windows) { &k[..2] } else { "" };
        assert_eq!(PathBuf::from(&k), PathBuf::from(format!("{drive}/tmp/does-not-exist-xyz.slp")));
    }

    #[test]
    fn canonical_key_dedups_two_spellings_of_same_file() {
        // Two spellings of the SAME existing file must produce one key so dedup
        // works. Use a real temp file so canonicalize() runs (not the fallback):
        // both the direct path and a `.`-laden spelling fully exist, so both
        // resolve to the same absolute, symlink-free path (e.g. macOS
        // /var/folders/... -> /private/var/folders/...). canonicalize() requires
        // EVERY component to exist, which is why we don't inject a fake `nested/`.
        let dir = std::env::temp_dir();
        let file = dir.join("sleap_canon_test.slp");
        std::fs::write(&file, b"x").unwrap();
        let direct = file.to_string_lossy().into_owned();
        let dotted = dir
            .join(".")
            .join("sleap_canon_test.slp")
            .to_string_lossy()
            .into_owned();
        assert_eq!(canonical_key(&direct), canonical_key(&dotted));
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn canonical_key_preserves_http_urls() {
        let u = "https://slp.sh/abc123/labels.slp";
        assert_eq!(canonical_key(u), u);
        let local = "http://127.0.0.1:8787/abc123/labels.slp";
        assert_eq!(canonical_key(local), local);
    }

    #[test]
    fn localhost_capability_narrows_fs_scope_and_denies_secrets() {
        let raw = localhost_capability(1430);
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("localhost_capability must be valid JSON");
        let perms = parsed["permissions"]
            .as_array()
            .expect("permissions must be an array");
        let fs_scope = perms
            .iter()
            .find(|p| p.get("identifier").and_then(|i| i.as_str()) == Some("fs:scope"))
            .expect("fs:scope permission must be present");

        let allow_paths: Vec<&str> = fs_scope["allow"]
            .as_array()
            .expect("allow array")
            .iter()
            .filter_map(|e| e.get("path").and_then(|p| p.as_str()))
            .collect();
        assert!(
            !allow_paths.contains(&"**"),
            "fs:scope must not grant blanket ** wildcard access"
        );
        assert!(
            !allow_paths.contains(&"$HOME/.sleap-connect/**"),
            "fs:scope must not grant WebView access to ~/.sleap-connect"
        );
        assert!(
            !allow_paths.contains(&"$HOME/.sleap-rtc/**"),
            "fs:scope must not grant WebView access to ~/.sleap-rtc"
        );

        let deny_paths: Vec<&str> = fs_scope["deny"]
            .as_array()
            .expect("deny array")
            .iter()
            .filter_map(|e| e.get("path").and_then(|p| p.as_str()))
            .collect();
        assert!(deny_paths.contains(&"$HOME/.sleap/app/**"));
        assert!(deny_paths.contains(&"$HOME/.sleap/connect/**"));
        assert!(!deny_paths.contains(&"$HOME/.sleap/**"), "the model cache isn't secret");
        assert!(deny_paths.contains(&"$HOME/.sleap-app/**"));
        assert!(deny_paths.contains(&"$HOME/.sleap-connect/**"));
        assert!(deny_paths.contains(&"$HOME/.sleap-rtc/**"));
        assert!(deny_paths.contains(&"$HOME/.ssh/**"));
        assert!(deny_paths.contains(&"$HOME/.aws/**"));
        assert!(deny_paths.contains(&"/etc/**"));

        // Also assert capabilities/default.json enforces the same fs:scope narrowing.
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("default.json must be valid JSON");
        let default_fs = default_cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p.get("identifier").and_then(|i| i.as_str()) == Some("fs:scope"))
            .expect("default.json fs:scope");
        let default_allow: Vec<&str> = default_fs["allow"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e.get("path").and_then(|p| p.as_str()))
            .collect();
        let default_deny: Vec<&str> = default_fs["deny"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e.get("path").and_then(|p| p.as_str()))
            .collect();
        assert!(!default_allow.contains(&"$HOME/.sleap-connect/**"));
        assert!(!default_allow.contains(&"$HOME/.sleap-rtc/**"));
        assert!(default_deny.contains(&"$HOME/.sleap/app/**"));
        assert!(default_deny.contains(&"$HOME/.sleap/connect/**"));
        assert!(!default_allow.iter().any(|p| p.contains(".sleap")));
        assert!(default_deny.contains(&"$HOME/.sleap-connect/**"));
        assert!(default_deny.contains(&"$HOME/.sleap-rtc/**"));
    }

    #[test]
    fn build_rs_and_lib_rs_commands_stay_in_sync() {
        use std::collections::BTreeSet;

        // Parse commands(&[ ... ]) from build.rs.
        let build_rs = include_str!("../build.rs");
        let start = build_rs
            .find(".commands(&[")
            .expect("build.rs must contain .commands(&[");
        let rest = &build_rs[start + ".commands(&[".len()..];
        let end = rest.find("])").expect("closing ]) in build.rs commands");
        let build_cmds: BTreeSet<String> = rest[..end]
            .lines()
            .filter_map(|line| {
                let trimmed = line.split("//").next().unwrap_or("").trim().trim_end_matches(',');
                if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
                    Some(trimmed[1..trimmed.len() - 1].to_string())
                } else {
                    None
                }
            })
            .collect();

        // Parse tauri::generate_handler![ ... ] inside sleap_plugin() in lib.rs.
        let lib_rs = include_str!("lib.rs");
        let fn_start = lib_rs
            .find("fn sleap_plugin<")
            .expect("lib.rs must contain fn sleap_plugin");
        let after_fn = &lib_rs[fn_start..];
        let h_start = after_fn
            .find("tauri::generate_handler![")
            .expect("sleap_plugin must contain tauri::generate_handler![");
        let h_rest = &after_fn[h_start + "tauri::generate_handler![".len()..];
        let h_end = h_rest.find("])").expect("closing ]) in generate_handler!");
        let lib_cmds: BTreeSet<String> = h_rest[..h_end]
            .lines()
            .filter_map(|line| {
                let trimmed = line.split("//").next().unwrap_or("").trim().trim_end_matches(',');
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.rsplit("::").next().unwrap().to_string())
                }
            })
            .collect();

        assert!(
            !build_cmds.is_empty(),
            "parsed zero commands from build.rs"
        );
        let missing_in_build: Vec<_> = lib_cmds.difference(&build_cmds).cloned().collect();
        let missing_in_lib: Vec<_> = build_cmds.difference(&lib_cmds).cloned().collect();
        assert_eq!(
            (missing_in_build, missing_in_lib),
            (Vec::<String>::new(), Vec::<String>::new()),
            "build.rs InlinedPlugin::commands and lib.rs sleap_plugin() generate_handler! must match"
        );
    }

    #[test]
    fn tauri_conf_csp_allows_localhost_ws_and_removes_signaling() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json"))
                .expect("tauri.conf.json must be valid JSON");
        let csp = conf["app"]["security"]["csp"].as_str().expect("csp string");
        let dev_csp = conf["app"]["security"]["devCsp"]
            .as_str()
            .expect("devCsp string");
        assert!(
            csp.contains("ws://127.0.0.1:*"),
            "production csp must allow ws://127.0.0.1:*"
        );
        assert!(
            csp.contains("ws://localhost:*"),
            "production csp must allow ws://localhost:*"
        );
        assert!(
            !csp.contains("signaling.sleap.ai"),
            "production csp must not reference legacy signaling.sleap.ai"
        );
        assert!(
            !dev_csp.contains("signaling.sleap.ai"),
            "devCsp must not reference legacy signaling.sleap.ai"
        );
    }
}
