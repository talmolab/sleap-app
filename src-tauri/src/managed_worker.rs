//! Desktop-managed `sleap-connect` worker supervisor ("Share This Computer").
//!
//! Runs a dedicated `sleap-connect serve --foreground --managed --no-auto-share-cwd
//! --parent-pid <app pid>` child bound to the `sleap-app` lifecycle — completely
//! separate from `RunningProcess` (local training/inference), `OverlayServe`,
//! `ZmqRelay`, and `ProgressRelay`.
//!
//! ## Lifecycle
//!
//! `stopped | error` → `starting` → `running` → `stopping` → `stopped`.
//!
//! - **Starting is claimed atomically** before anything slow runs (the
//!   `status --json` probe), so two concurrent starts can't both get past the
//!   "already running" check.
//! - **The child handle lives in the shared state from the instant it is
//!   spawned** (the spawn happens under the state lock). Stop, quit and the
//!   `RunEvent::Exit` teardown therefore always find it, including while it is
//!   still `starting`; the startup wait only polls it.
//! - **The app's death stops the worker.** `--parent-pid` makes the worker stop
//!   serving and exit within ~5 s of this process disappearing (crash, force
//!   quit, `kill -9`), leaving any running job detached. That is the only
//!   mechanism for it: there is no Windows Job Object (see "Windows" below).
//! - **No untargeted `stop`.** Every `sleap-connect stop` this module issues
//!   names an explicit `--data-dir`. With no known data dir it refuses rather
//!   than fall back to the default dir (which is this app's own worker).
//!
//! ## Safety checks before spawning
//!
//! - Never shares CWD (`--no-auto-share-cwd`); under `--managed` only `--share`
//!   folders are shared and each value is a literal path, so the canonical
//!   path validated here is exactly what the worker shares. Refuses filesystem
//!   roots, the home folder and its ancestors, and sensitive home dot-dirs.
//! - The worker must speak the managed API (`status --json` → `managed_api >= 1`).
//!   A missing field or a failing `status --json` means "too old" — and, since
//!   the probe is also how other workers are found, start fails closed.
//! - Refuses while any other local `sleap-connect` worker runs, and reports a
//!   managed worker that is not this app's child as left over ("orphaned").
//!
//! ## GPU busy lock
//!
//! The ready file names `gpu_lock_path`. While any local training/inference job
//! of this app runs, the app holds that file (`{"pid", "kind", "started_at"}`)
//! so the worker keeps remote jobs queued; a lock whose pid is dead is stale and
//! ignored by the worker. Conversely a local job is refused while the managed
//! worker reports a running job ([`begin_local_gpu_job`]).
//!
//! ## Windows
//!
//! An earlier draft bound the worker to a Job Object with `KILL_ON_JOB_CLOSE`.
//! That killed the worker's detached GPU jobs whenever the handle closed (so
//! "let the job finish" did the opposite) and was assigned after spawn, so a
//! launcher's child could escape it anyway. It is gone: `--parent-pid` covers
//! crashes on every platform, stops go through `sleap-connect stop --data-dir`,
//! and on Windows the UI does not offer "let the job finish"
//! ([`LET_JOBS_FINISH_SUPPORTED`]) because detached jobs surviving a worker stop
//! has not been verified there.

use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// Tauri event emitted whenever the managed worker's status changes.
pub const STATUS_EVENT: &str = "managed-worker-status";

/// Maximum stdout/stderr log lines kept in memory.
pub const MAX_LOG_LINES: usize = 200;

/// Oldest `managed_api` (from `status --json`) this app can drive.
pub const MANAGED_API_REQUIRED: u32 = 1;

/// Whether the quit/stop prompt may offer "stop serving and let the job finish".
/// Off on Windows: that a worker stop leaves its detached jobs running has not
/// been verified there, so the prompt offers only "cancel the job" or "keep
/// serving" rather than a choice that might silently do the opposite.
pub const LET_JOBS_FINISH_SUPPORTED: bool = !cfg!(windows);

/// Startup timeout waiting for `--ready-file`.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
const STARTUP_POLL_INTERVAL: Duration = Duration::from_millis(100);

/// Graceful stop timeout before escalating to SIGKILL / hard kill.
const STOP_GRACE_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Exit-path teardown: SIGTERM, then this long before SIGKILL. Runs on the
/// main thread while the app quits, so it is short and never calls the CLI.
const EXIT_GRACE: Duration = Duration::from_millis(1500);

/// The lock file name the managed worker announces under its data dir.
pub const GPU_LOCK_FILENAME: &str = "gpu_hold.json";

/// Timeout for short CLI probe commands (`status --json`, `pair --json`, etc.).
const CLI_CMD_TIMEOUT: Duration = Duration::from_secs(8);

/// Timeout for `sleap-connect stop [--cancel-jobs] --data-dir … --json`.
const CLI_STOP_TIMEOUT: Duration = Duration::from_secs(12);

/// Executable filename for `sleap-connect` on this OS.
#[cfg(windows)]
const SLEAP_CONNECT_EXE: &str = "sleap-connect.exe";
#[cfg(not(windows))]
const SLEAP_CONNECT_EXE: &str = "sleap-connect";

/// Sensitive subdirectories inside `$HOME` that must never be shared directly.
///
/// Only the sensitive folders of the shared `~/.sleap` (sleap-connect's and this
/// app's), not all of it: `~/.sleap/models` holds no secrets and jobs fill it.
/// Wherever `$SLEAP_HOME`/`$SLEAP_CONNECT_HOME` put them is checked too
/// (`sleap_home::Env::sensitive_dirs`).
const BLOCKED_HOME_SUBDIRS: &[&str] = &[
    ".sleap/connect",
    ".sleap/app",
    ".sleap-connect",
    ".sleap-rtc",
    ".sleap-app",
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".config/gcloud",
];

pub const STATE_STOPPED: &str = "stopped";
pub const STATE_STARTING: &str = "starting";
pub const STATE_RUNNING: &str = "running";
pub const STATE_STOPPING: &str = "stopping";
pub const STATE_ERROR: &str = "error";

const NOT_INSTALLED: &str =
    "sleap-connect is not installed. Install sleap-connect first to share this computer.";
const START_CANCELLED: &str = "Sharing was stopped before the worker finished starting.";

// ---------------------------------------------------------------------------
// Public IPC / JSON types
// ---------------------------------------------------------------------------

/// Deserialize either a missing field OR an explicit JSON `null` as `T::default()`.
/// Needed because `sleap-connect`'s `PairedDevice.to_dict()` and `ServeProcess`
/// emit explicit `null` for unset optional fields (`name`, `hostname`, etc.).
fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PairedDeviceInfo {
    pub node_id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub name: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub platform: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub app_version: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub paired_at: f64,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub last_seen_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExternalWorkerInfo {
    pub data_dir: String,
    pub pid: u32,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub different_host: bool,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub background: bool,
    #[serde(default)]
    pub worker_name: Option<String>,
    #[serde(default)]
    pub node_id: Option<String>,
    #[serde(default)]
    pub network_scope: Option<String>,
    #[serde(default)]
    pub relay_host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub running_jobs: u32,
    #[serde(default)]
    pub queued_jobs: u32,
    /// `--parent-pid` of a managed worker (absent on older workers).
    #[serde(default)]
    pub parent_pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ManagedWorkerStatus {
    /// `"stopped" | "starting" | "running" | "stopping" | "error"`
    pub state: String,
    pub pid: Option<u32>,
    pub worker_name: Option<String>,
    pub node_id: Option<String>,
    pub network_scope: Option<String>,
    pub relay_host: Option<String>,
    pub port: Option<u16>,
    pub shared_folders: Vec<String>,
    pub paired_devices: Vec<PairedDeviceInfo>,
    pub running_jobs: u32,
    pub queued_jobs: u32,
    pub logs: Vec<String>,
    /// Other `sleap-connect` workers (CLI foreground/background/ephemeral, or on
    /// another host sharing this data dir over NFS).
    pub external_workers: Vec<ExternalWorkerInfo>,
    /// Local `--managed` workers that are not this app's child and whose parent
    /// is gone (or unknown, on workers without `parent_pid`): left over.
    pub orphaned_workers: Vec<ExternalWorkerInfo>,
    /// Local `--managed` workers whose parent is another LIVE process: another
    /// running copy of SLEAP is sharing this computer.
    pub other_app_workers: Vec<ExternalWorkerInfo>,
    pub error: Option<String>,
    /// Last `status --json` failure, surfaced instead of swallowed.
    pub status_error: Option<String>,
    /// What kind of failure `status_error` is: [`STATUS_ERROR_CLI_TOO_OLD`] or
    /// [`STATUS_ERROR_FAILED`]. None when there is no error.
    #[serde(default)]
    pub status_error_kind: Option<String>,
    pub installed: bool,
    pub sleap_connect_bin: Option<String>,
    /// `managed_api` reported by `status --json` (None = absent or the command failed).
    pub managed_api: Option<u32>,
    /// sleap-connect is installed but too old to be managed by this app.
    pub needs_update: bool,
    /// The managed worker's data dir (learned from `status --json` by pid).
    pub data_dir: Option<String>,
    pub close_to_tray: bool,
    /// A tray icon actually exists right now (hide-to-tray requires it).
    pub tray_available: bool,
    /// A local training/inference job of this app holds the GPU.
    pub local_gpu_busy: bool,
    /// See [`LET_JOBS_FINISH_SUPPORTED`].
    pub let_jobs_finish_supported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PairCodeResult {
    pub code: String,
    pub expires_at: Option<f64>,
    #[serde(default)]
    pub node_id: Option<String>,
}

// ---------------------------------------------------------------------------
// CLI wire schemas (matching the Wave 2 shared contract)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct ReadyFilePayload {
    pub pid: u32,
    #[serde(default)]
    pub node_id: Option<String>,
    #[serde(default)]
    pub worker_name: Option<String>,
    #[serde(default)]
    pub address: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub blob_port: Option<u16>,
    #[serde(default)]
    pub network_scope: Option<String>,
    #[serde(default)]
    pub relay_host: Option<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub shared_folders: Vec<String>,
    /// Absolute path of the GPU busy lock file the worker honours.
    #[serde(default)]
    pub gpu_lock_path: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub struct CliJobsCounts {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub running: u32,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub queued: u32,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct CliWorkerEntry {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub data_dir: String,
    pub pid: u32,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub hostname: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub different_host: bool,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub mode: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub background: bool,
    #[serde(default)]
    pub worker_name: Option<String>,
    #[serde(default)]
    pub node_id: Option<String>,
    #[serde(default)]
    pub network_scope: Option<String>,
    #[serde(default)]
    pub relay_host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub shared_folders: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub paired_devices: Vec<PairedDeviceInfo>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub jobs: CliJobsCounts,
    /// The worker is holding remote jobs back because of the GPU lock.
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub gpu_hold: bool,
    /// The managed worker's `--parent-pid` (contract addition; absent on
    /// older workers).
    #[serde(default)]
    pub parent_pid: Option<u32>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub struct CliStatusOutput {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub workers: Vec<CliWorkerEntry>,
    /// Absent on workers that predate the managed API.
    #[serde(default)]
    pub managed_api: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
struct CliPairOutput {
    code: Option<String>,
    expires_at: Option<f64>,
    node_id: Option<String>,
}

// ---------------------------------------------------------------------------
// Bounded log buffer
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct LogRing {
    lines: VecDeque<String>,
}

impl LogRing {
    pub fn push(&mut self, line: String) {
        if self.lines.len() >= MAX_LOG_LINES {
            self.lines.pop_front();
        }
        self.lines.push_back(line);
    }

    pub fn clear(&mut self) {
        self.lines.clear();
    }

    pub fn snapshot(&self) -> Vec<String> {
        self.lines.iter().cloned().collect()
    }

    fn tail(&self, n: usize) -> String {
        let take = self.lines.len().saturating_sub(n);
        self.lines.iter().skip(take).cloned().collect::<Vec<_>>().join(" | ")
    }
}

// ---------------------------------------------------------------------------
// Environment the supervisor runs in (injectable for tests)
// ---------------------------------------------------------------------------

/// Where the CLI lives and who we are. [`WorkerEnv::detect`] in the app; tests
/// point `bin` at a fake worker script and shorten the timeouts.
#[derive(Debug, Clone)]
pub struct WorkerEnv {
    pub bin: Option<PathBuf>,
    /// This app's pid: passed as `--parent-pid` and written into the GPU lock.
    pub app_pid: u32,
    pub home: Option<PathBuf>,
    /// Sensitive folders never to share, wherever `$SLEAP_HOME` /
    /// `$SLEAP_CONNECT_HOME` put them (`sleap_home::Env::sensitive_dirs`).
    pub sensitive_dirs: Vec<PathBuf>,
    /// Private (0700, ours) directory for `--ready-file` handoff files; never
    /// the shared temp dir. Checked by [`ensure_private_dir`] before use.
    pub ready_dir: PathBuf,
    pub startup_timeout: Duration,
    pub stop_grace: Duration,
}

impl WorkerEnv {
    pub fn detect() -> Self {
        Self {
            bin: resolve_sleap_connect_bin(),
            app_pid: std::process::id(),
            home: dirs::home_dir(),
            sensitive_dirs: crate::sleap_home::Env::current()
                .map(|e| e.sensitive_dirs())
                .unwrap_or_default(),
            ready_dir: default_ready_dir(),
            startup_timeout: STARTUP_TIMEOUT,
            stop_grace: STOP_GRACE_TIMEOUT,
        }
    }

    /// How long the exit-path teardown waits after SIGTERM before SIGKILL.
    /// Short: it runs on the main thread while the app quits.
    fn exit_grace(&self) -> Duration {
        self.stop_grace.min(EXIT_GRACE)
    }

    fn bin_string(&self) -> Option<String> {
        self.bin.as_ref().map(|p| p.to_string_lossy().into_owned())
    }
}

/// Status sink: emits to the frontend and syncs the tray in the app; a no-op or
/// a recorder in tests.
pub type Notify<'a> = &'a (dyn Fn(&ManagedWorkerStatus) + Sync);

// ---------------------------------------------------------------------------
// Supervisor state
// ---------------------------------------------------------------------------

struct ManagedChild {
    child: Child,
    /// pid of the process we spawned (= its process group id on Unix).
    spawn_pid: u32,
}

#[derive(Debug, Clone)]
struct LocalGpuJob {
    id: u64,
    kind: String,
}

pub struct ManagedWorkerInner {
    state: String,
    generation: u64,
    child: Option<ManagedChild>,
    /// The worker's own pid (from the ready file; differs from the spawned pid
    /// when a launcher shim sits in between, as on Windows).
    pid: Option<u32>,
    data_dir: Option<String>,
    worker_name: Option<String>,
    node_id: Option<String>,
    network_scope: Option<String>,
    relay_host: Option<String>,
    port: Option<u16>,
    shared_folders: Vec<String>,
    paired_devices: Vec<PairedDeviceInfo>,
    running_jobs: u32,
    queued_jobs: u32,
    logs: Arc<Mutex<LogRing>>,
    external_workers: Vec<ExternalWorkerInfo>,
    orphaned_workers: Vec<ExternalWorkerInfo>,
    other_app_workers: Vec<ExternalWorkerInfo>,
    error: Option<String>,
    status_error: Option<String>,
    /// Whether a `status --json` probe has completed (so `managed_api` means something).
    api_checked: bool,
    managed_api: Option<u32>,
    close_to_tray: bool,
    /// GPU lock path the running worker announced in its ready file.
    gpu_lock_path: Option<PathBuf>,
    /// GPU lock file this app currently holds (written by us, removed by us).
    gpu_lock_held: Option<PathBuf>,
    local_gpu_jobs: Vec<LocalGpuJob>,
    next_gpu_job_id: u64,
    /// Worker pid of a stop in flight, so a status probe meanwhile doesn't
    /// report our own dying worker as a left-over one.
    stopping_pid: Option<u32>,
}

impl Default for ManagedWorkerInner {
    fn default() -> Self {
        Self {
            state: STATE_STOPPED.to_string(),
            generation: 0,
            child: None,
            pid: None,
            data_dir: None,
            worker_name: None,
            node_id: None,
            network_scope: None,
            relay_host: None,
            port: None,
            shared_folders: Vec::new(),
            paired_devices: Vec::new(),
            running_jobs: 0,
            queued_jobs: 0,
            logs: Arc::new(Mutex::new(LogRing::default())),
            external_workers: Vec::new(),
            orphaned_workers: Vec::new(),
            other_app_workers: Vec::new(),
            error: None,
            status_error: None,
            api_checked: false,
            managed_api: None,
            close_to_tray: false,
            gpu_lock_path: None,
            gpu_lock_held: None,
            local_gpu_jobs: Vec::new(),
            next_gpu_job_id: 1,
            stopping_pid: None,
        }
    }
}

impl ManagedWorkerInner {
    fn clear_runtime_fields(&mut self) {
        self.pid = None;
        self.data_dir = None;
        self.worker_name = None;
        self.node_id = None;
        self.network_scope = None;
        self.relay_host = None;
        self.port = None;
        self.shared_folders.clear();
        self.paired_devices.clear();
        self.running_jobs = 0;
        self.queued_jobs = 0;
        self.gpu_lock_path = None;
    }

    fn is_active(&self) -> bool {
        matches!(self.state.as_str(), STATE_STARTING | STATE_RUNNING)
    }

    fn snapshot(&self, env: &WorkerEnv) -> ManagedWorkerStatus {
        let logs = self.logs.lock().map(|r| r.snapshot()).unwrap_or_default();
        let installed = env.bin.is_some();
        ManagedWorkerStatus {
            state: self.state.clone(),
            pid: self.pid,
            worker_name: self.worker_name.clone(),
            node_id: self.node_id.clone(),
            network_scope: self.network_scope.clone(),
            relay_host: self.relay_host.clone(),
            port: self.port,
            shared_folders: self.shared_folders.clone(),
            paired_devices: self.paired_devices.clone(),
            running_jobs: self.running_jobs,
            queued_jobs: self.queued_jobs,
            logs,
            external_workers: self.external_workers.clone(),
            orphaned_workers: self.orphaned_workers.clone(),
            other_app_workers: self.other_app_workers.clone(),
            error: self.error.clone(),
            status_error: self.status_error.clone(),
            status_error_kind: self
                .status_error
                .as_deref()
                .map(|e| classify_status_error(e).to_string()),
            installed,
            sleap_connect_bin: env.bin_string(),
            managed_api: self.managed_api,
            needs_update: installed
                && self.api_checked
                && self.managed_api.unwrap_or(0) < MANAGED_API_REQUIRED,
            data_dir: self.data_dir.clone(),
            close_to_tray: self.close_to_tray,
            tray_available: false,
            local_gpu_busy: !self.local_gpu_jobs.is_empty(),
            let_jobs_finish_supported: LET_JOBS_FINISH_SUPPORTED,
        }
    }

    /// Bring the GPU lock file in line with "a local GPU job runs and we know
    /// where the lock goes". Keeps holding the last path after the worker stops
    /// while a local job still runs, so a worker restarted on the same data dir
    /// still sees it. Runs under the state lock: tiny local-file writes only.
    ///
    /// Returns an error when a lock is wanted but neither ours nor another live
    /// process's lock is in place, i.e. the worker would NOT hold its remote
    /// jobs back; callers starting a local job fail closed on it.
    fn sync_gpu_lock(&mut self, app_pid: u32) -> Result<(), String> {
        let desired = match self.local_gpu_jobs.last() {
            Some(_) => self.gpu_lock_path.clone().or_else(|| self.gpu_lock_held.clone()),
            None => None,
        };
        if self.gpu_lock_held == desired {
            return Ok(());
        }
        if let Some(old) = self.gpu_lock_held.take() {
            if !remove_gpu_lock_if_ours(&old, app_pid) && desired.is_none() {
                // Keep tracking it so the next sync retries the removal.
                self.gpu_lock_held = Some(old);
                return Ok(());
            }
        }
        if let (Some(path), Some(job)) = (desired, self.local_gpu_jobs.last()) {
            match write_gpu_lock(&path, app_pid, &job.kind, unix_now()) {
                Ok(true) => self.gpu_lock_held = Some(path),
                Ok(false) => {
                    // Another live process already holds the GPU: the worker
                    // keeps its jobs queued either way.
                    log::info!(
                        "[managed-worker] GPU lock {} is held by another live process; leaving it",
                        path.display()
                    );
                }
                Err(e) => {
                    return Err(format!("couldn't write the GPU lock {}: {e}", path.display()));
                }
            }
        }
        Ok(())
    }

    /// `sync_gpu_lock` where a failure can only be logged.
    fn sync_gpu_lock_logged(&mut self, app_pid: u32) {
        if let Err(e) = self.sync_gpu_lock(app_pid) {
            log::warn!("[managed-worker] {e}");
        }
    }
}

/// Dedicated Tauri managed state for the Desktop-managed `sleap-connect` worker.
/// Never shares `RunningProcess`.
#[derive(Clone, Default)]
pub struct ManagedWorker(pub Arc<Mutex<ManagedWorkerInner>>);

impl ManagedWorker {
    fn lock(&self) -> MutexGuard<'_, ManagedWorkerInner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// True ONLY when the managed worker is active (`starting` or `running`)
    /// AND the user explicitly enabled opt-in close-to-tray. Callers must also
    /// check that a tray icon actually exists (see `tray::can_hide_to_tray`).
    pub fn should_hide_to_tray(&self) -> bool {
        let guard = self.lock();
        should_hide_to_tray_state(&guard.state, guard.close_to_tray)
    }

    pub fn snapshot(&self, env: &WorkerEnv) -> ManagedWorkerStatus {
        self.lock().snapshot(env)
    }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

pub fn should_hide_to_tray_state(state: &str, close_to_tray: bool) -> bool {
    close_to_tray && matches!(state, STATE_STARTING | STATE_RUNNING)
}

/// Validate `network_scope` and map it to its CLI flag.
pub fn validate_network_scope(scope: &str) -> Result<&'static str, String> {
    match scope.trim() {
        "local" => Ok("--local-only"),
        "lan" => Ok("--lan"),
        "remote" => Ok("--remote"),
        other => Err(format!(
            "Invalid network_scope \"{other}\" (expected \"local\", \"lan\", or \"remote\")"
        )),
    }
}

/// `\\?\C:\x` → `C:\x` and `\\?\UNC\srv\share` → `\\srv\share`, so the path we
/// hand the worker (and show the user) is the ordinary spelling. Identity
/// elsewhere.
fn plain_path(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            let b = rest.as_bytes();
            if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
                return PathBuf::from(rest);
            }
        }
    }
    p
}

/// Path equality / prefix tests that ignore case on Windows (and trailing
/// separators everywhere).
fn path_key(p: &Path) -> String {
    let s = p.to_string_lossy();
    let s = s.trim_end_matches(['/', '\\']);
    if cfg!(windows) {
        s.replace('/', "\\").to_lowercase()
    } else {
        s.to_string()
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    path_key(a) == path_key(b)
}

/// `inner` equals `outer` or lies under it.
fn is_within(inner: &Path, outer: &Path) -> bool {
    let (i, o) = (path_key(inner), path_key(outer));
    if i == o {
        return true;
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    // `o` is a root like "/" or "c:" once trailing separators are trimmed.
    if o.is_empty() || o.ends_with(':') {
        return i.starts_with(&o);
    }
    i.starts_with(&format!("{o}{sep}"))
}

/// Defense-in-depth validation of folders passed to `--share`.
///
/// Each folder is canonicalized (it must exist and be a directory) and the
/// canonical path — the exact literal the worker will share under `--managed`
/// — is what gets checked and returned. Refuses filesystem roots (`/`, `C:\`,
/// a UNC share root), the home folder, any ancestor of it (`/Users`,
/// `C:\Users`), sensitive home dot-dirs (`.ssh`, `.sleap/connect`, ...) and
/// `extra_blocked` (the sensitive SLEAP folders wherever overrides put them).
/// An empty list is allowed (`--no-auto-share-cwd` allows zero folders).
pub fn validate_shared_folders(
    folders: &[String],
    home_dir: Option<&Path>,
    extra_blocked: &[PathBuf],
) -> Result<Vec<String>, String> {
    // Compare against both the home folder as spelled and as resolved.
    let homes: Vec<PathBuf> = match home_dir {
        Some(h) => {
            let mut v = vec![h.to_path_buf()];
            if let Ok(c) = std::fs::canonicalize(h) {
                v.push(plain_path(c));
            }
            v
        }
        None => Vec::new(),
    };
    let mut seen = HashSet::new();
    let mut validated = Vec::with_capacity(folders.len());

    for raw in folders {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("Shared folder path cannot be empty".to_string());
        }
        let canon = match std::fs::canonicalize(trimmed) {
            Ok(c) => plain_path(c),
            Err(_) => return Err(format!("Shared folder does not exist: {trimmed}")),
        };
        if !canon.is_dir() {
            return Err(format!("Shared path is not a directory: {trimmed}"));
        }
        if canon.parent().is_none() {
            return Err(format!(
                "Refusing to share a filesystem root ({}). Choose a specific project or data folder instead.",
                canon.display()
            ));
        }
        for home in &homes {
            if same_path(&canon, home) {
                return Err(format!(
                    "Refusing to share your entire home folder ({}). Choose a specific project or data folder instead.",
                    canon.display()
                ));
            }
            if is_within(home, &canon) {
                return Err(format!(
                    "Refusing to share {}: it contains your home folder. Choose a specific project or data folder instead.",
                    canon.display()
                ));
            }
            for sub in BLOCKED_HOME_SUBDIRS {
                let blocked = home.join(sub);
                // Inside a sensitive dir, or containing one (`~/.config`
                // contains `~/.config/gcloud`).
                if is_within(&canon, &blocked) || is_within(&blocked, &canon) {
                    return Err(format!(
                        "Refusing to share sensitive directory ({}).",
                        canon.display()
                    ));
                }
            }
        }
        for blocked in extra_blocked {
            let resolved = std::fs::canonicalize(blocked).map(plain_path).ok();
            for b in std::iter::once(blocked).chain(resolved.as_ref()) {
                if is_within(&canon, b) || is_within(b, &canon) {
                    return Err(format!(
                        "Refusing to share sensitive directory ({}).",
                        canon.display()
                    ));
                }
            }
        }
        let canon_str = canon.to_string_lossy().into_owned();
        if seen.insert(path_key(&canon)) {
            validated.push(canon_str);
        }
    }

    Ok(validated)
}

/// Build the exact `sleap-connect serve` argv for a desktop-managed worker.
pub fn build_serve_args(
    ready_file: &Path,
    scope_flag: &str,
    shared_folders: &[String],
    worker_name: Option<&str>,
    parent_pid: u32,
) -> Vec<String> {
    let mut args = vec![
        "serve".to_string(),
        "--foreground".to_string(),
        "--managed".to_string(),
        "--no-auto-share-cwd".to_string(),
        "--ready-file".to_string(),
        ready_file.to_string_lossy().into_owned(),
        "--parent-pid".to_string(),
        parent_pid.to_string(),
        scope_flag.to_string(),
    ];
    if let Some(name) = worker_name.map(str::trim).filter(|n| !n.is_empty()) {
        args.push("--worker-name".to_string());
        args.push(name.to_string());
    }
    for folder in shared_folders {
        args.push("--share".to_string());
        args.push(folder.clone());
    }
    args
}

/// Pure resolver for `sleap-connect` executable path.
///
/// Order:
/// 1. `SLEAP_CONNECT_BIN` env override (vital for dev/E2E tests)
/// 2. User `PATH` directories (honors active dev/venv PATH)
/// 3. Well-known tool bin dirs (`~/.local/bin`, `~/.cargo/bin`, Homebrew, `/usr/local/bin`)
pub fn resolve_sleap_connect_bin_with(
    env_override: Option<&str>,
    path_dirs: &[PathBuf],
    tool_dirs: &[PathBuf],
    exe_name: &str,
) -> Option<PathBuf> {
    if let Some(raw) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(raw);
        if p.is_file() {
            return Some(p);
        }
    }
    for dir in path_dirs.iter().chain(tool_dirs) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn resolve_sleap_connect_bin() -> Option<PathBuf> {
    let env_override = std::env::var("SLEAP_CONNECT_BIN").ok();
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    let tool_dirs = crate::environment::tool_bin_dirs();
    resolve_sleap_connect_bin_with(
        env_override.as_deref(),
        &path_dirs,
        &tool_dirs,
        SLEAP_CONNECT_EXE,
    )
}

pub fn parse_ready_file_json(raw: &str) -> Result<ReadyFilePayload, String> {
    let parsed: ReadyFilePayload =
        serde_json::from_str(raw.trim()).map_err(|e| format!("Invalid ready-file JSON: {e}"))?;
    if parsed.pid == 0 {
        return Err("Ready-file JSON reported invalid pid 0".to_string());
    }
    Ok(parsed)
}

/// `status_error_kind`: the installed CLI doesn't know `status --json` yet.
pub const STATUS_ERROR_CLI_TOO_OLD: &str = "cli_too_old";
/// `status_error_kind`: any other failure (timeout, crash, bad output).
pub const STATUS_ERROR_FAILED: &str = "failed";

/// Sort a `status --json` failure into "the CLI is too old for this command"
/// (Click/argparse rejecting `status` or `--json`) or any other failure.
pub fn classify_status_error(detail: &str) -> &'static str {
    let lower = detail.to_lowercase();
    const TOO_OLD: [&str; 5] = [
        "no such option",
        "no such command",
        "unrecognized arguments",
        "got unexpected extra argument",
        "invalid choice",
    ];
    if TOO_OLD.iter().any(|p| lower.contains(p)) {
        STATUS_ERROR_CLI_TOO_OLD
    } else {
        STATUS_ERROR_FAILED
    }
}

/// Parse `status --json`. Unlike the first draft, empty or unparseable output is
/// an error: a caller that can't see the running workers must not assume none.
pub fn parse_cli_status_json(raw: &str) -> Result<CliStatusOutput, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("sleap-connect status --json printed nothing".to_string());
    }
    serde_json::from_str(trimmed).map_err(|e| format!("Invalid status JSON: {e}"))
}

pub fn parse_pair_code_json(raw: &str) -> Result<PairCodeResult, String> {
    let parsed: CliPairOutput =
        serde_json::from_str(raw.trim()).map_err(|e| format!("Invalid pair JSON: {e}"))?;
    let code = parsed
        .code
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .ok_or_else(|| "Pair JSON missing \"code\" field".to_string())?;
    Ok(PairCodeResult {
        code,
        expires_at: parsed.expires_at,
        node_id: parsed.node_id,
    })
}

fn to_external(entry: CliWorkerEntry) -> ExternalWorkerInfo {
    ExternalWorkerInfo {
        data_dir: entry.data_dir,
        pid: entry.pid,
        hostname: entry.hostname,
        different_host: entry.different_host,
        mode: entry.mode,
        background: entry.background,
        worker_name: entry.worker_name,
        node_id: entry.node_id,
        network_scope: entry.network_scope,
        relay_host: entry.relay_host,
        port: entry.port,
        running_jobs: entry.jobs.running,
        queued_jobs: entry.jobs.queued,
        parent_pid: entry.parent_pid,
    }
}

/// `sleap-connect status --json` entries, sorted by whose they are.
#[derive(Debug, Default)]
pub struct PartitionedWorkers {
    /// Our own supervised child (same worker pid, this host).
    pub ours: Option<CliWorkerEntry>,
    /// Every other worker: CLI foreground/background/ephemeral, or another host.
    pub external: Vec<ExternalWorkerInfo>,
    /// Local `--managed` workers that are not our child and whose parent is
    /// gone or unknown.
    pub orphaned: Vec<ExternalWorkerInfo>,
    /// Local `--managed` workers whose parent is another live process
    /// (another running SLEAP).
    pub other_app: Vec<ExternalWorkerInfo>,
}

/// Sort `status --json` workers. `app_pid` is this app; `alive` says whether a
/// pid is a live process (injected for tests).
pub fn partition_cli_workers_with(
    workers: Vec<CliWorkerEntry>,
    managed_pid: Option<u32>,
    app_pid: u32,
    alive: &dyn Fn(u32) -> bool,
) -> PartitionedWorkers {
    let mut out = PartitionedWorkers::default();
    for entry in workers {
        let is_ours = managed_pid.is_some_and(|pid| pid == entry.pid)
            && !entry.different_host
            && (entry.mode == "managed" || entry.mode.is_empty());
        if is_ours && out.ours.is_none() {
            out.ours = Some(entry);
        } else if !entry.different_host && entry.mode == "managed" {
            let live_other_parent = entry
                .parent_pid
                .is_some_and(|p| p != app_pid && alive(p));
            if live_other_parent {
                out.other_app.push(to_external(entry));
            } else {
                out.orphaned.push(to_external(entry));
            }
        } else {
            out.external.push(to_external(entry));
        }
    }
    out
}

pub fn partition_cli_workers(
    workers: Vec<CliWorkerEntry>,
    managed_pid: Option<u32>,
) -> PartitionedWorkers {
    partition_cli_workers_with(workers, managed_pid, std::process::id(), &pid_alive)
}

fn has_local_worker(workers: &[ExternalWorkerInfo]) -> bool {
    workers.iter().any(|w| !w.different_host)
}

/// Build the argv for `sleap-connect clients remove`, always inserting `--`
/// before `node_id` so base64url keys starting with `-` (~1/64 Ed25519 keys)
/// are never misparsed by Click as CLI options.
pub fn build_revoke_client_args(node_id: &str, data_dir: Option<&str>) -> Vec<String> {
    let mut args = vec!["clients".to_string()];
    if let Some(dir) = data_dir.map(str::trim).filter(|d| !d.is_empty()) {
        args.push("--data-dir".to_string());
        args.push(dir.to_string());
    }
    args.extend([
        "remove".to_string(),
        "--yes".to_string(),
        "--".to_string(),
        node_id.trim().to_string(),
    ]);
    args
}

/// `sleap-connect stop` for exactly one data dir. There is deliberately no
/// variant without `--data-dir`: a bare `stop` targets the default data dir,
/// which is this app's own managed worker.
pub fn build_stop_args(data_dir: &str, cancel_jobs: bool) -> Vec<String> {
    let mut args = vec![
        "stop".to_string(),
        "--data-dir".to_string(),
        data_dir.to_string(),
    ];
    if cancel_jobs {
        args.push("--cancel-jobs".to_string());
    }
    args.push("--json".to_string());
    args
}

/// One targeted `stop` per unique local (`!different_host`) worker data dir.
/// Workers whose data dir is unknown are skipped — never stopped untargeted.
pub fn build_stop_external_invocations(
    externals: &[ExternalWorkerInfo],
    cancel_jobs: bool,
) -> Vec<Vec<String>> {
    let mut seen = HashSet::new();
    let mut invocations = Vec::new();
    for ext in externals {
        if ext.different_host {
            continue;
        }
        let dir = ext.data_dir.trim();
        if dir.is_empty() || !seen.insert(dir.to_string()) {
            continue;
        }
        invocations.push(build_stop_args(dir, cancel_jobs));
    }
    invocations
}

/// Map a local `run_python_command` to the GPU-lock kind it needs, if any.
/// An explicit `gpu_job` from the caller wins; otherwise `sleap-nn train` is
/// training and `sleap-nn track|predict` is inference, so a caller that forgets
/// to say still can't start a local GPU job past the lock.
pub fn classify_gpu_job(
    explicit: Option<&str>,
    program: &str,
    args: &[String],
) -> Result<Option<&'static str>, String> {
    if let Some(kind) = explicit.map(str::trim).filter(|k| !k.is_empty()) {
        return match kind {
            "training" => Ok(Some("training")),
            "inference" => Ok(Some("inference")),
            other => Err(format!("Unknown GPU job kind \"{other}\"")),
        };
    }
    let stem = Path::new(program)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if !stem.eq_ignore_ascii_case("sleap-nn") {
        return Ok(None);
    }
    Ok(match args.first().map(String::as_str) {
        Some("train") => Some("training"),
        // TensorRT/ONNX export builds and runs the model on the GPU too; the
        // contract's kinds are only training|inference.
        Some("track") | Some("predict") | Some("export") => Some("inference"),
        _ => None,
    })
}

/// Message for a local GPU job refused because the managed worker is busy.
pub fn remote_jobs_busy_message(kind: &str, running: u32) -> String {
    let what = if kind == "training" { "training" } else { "inference" };
    format!(
        "This computer is running {running} job{s} for SLEAP Connect, so local {what} can't start \
         now (both would compete for the GPU). Wait for {it} to finish, or stop sharing this \
         computer in Connect \u{2192} This Computer.",
        s = if running == 1 { "" } else { "s" },
        it = if running == 1 { "it" } else { "them" },
    )
}

// ---------------------------------------------------------------------------
// GPU busy lock file
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GpuLockInfo {
    pub pid: u32,
    pub kind: String,
    pub started_at: u64,
}

pub fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Whether `pid` names a live process: `kill(pid, 0)` on Unix (EPERM = alive),
/// `OpenProcess` + `GetExitCodeProcess` on Windows (access denied = alive), the
/// same rule the worker applies to the lock. A reused pid is an accepted risk.
pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        if pid > i32::MAX as u32 {
            return false;
        }
        // SAFETY: signal 0 performs only the existence/permission check.
        let rc = unsafe { libc::kill(pid as i32, 0) };
        rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        win_pid::alive(pid)
    }
    #[cfg(not(any(unix, windows)))]
    {
        true
    }
}

#[cfg(windows)]
mod win_pid {
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const ERROR_ACCESS_DENIED: i32 = 5;
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn GetExitCodeProcess(process: *mut c_void, code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    pub fn alive(pid: u32) -> bool {
        // SAFETY: plain Win32 calls; the handle is closed before returning.
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ACCESS_DENIED);
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(h, &mut code);
            CloseHandle(h);
            ok == 0 || code == STILL_ACTIVE
        }
    }
}

/// Read the lock only if it is a regular file (a symlink or FIFO is ignored,
/// like the worker does).
pub fn read_gpu_lock(path: &Path) -> Option<GpuLockInfo> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(raw.trim()).ok())
}

/// A lock whose holder is gone is stale and doesn't hold anything.
pub fn gpu_lock_is_stale(info: &GpuLockInfo) -> bool {
    !pid_alive(info.pid)
}

/// Atomically (temp file + rename in the same directory) write the GPU lock.
/// Returns `Ok(false)` without touching it when another live process holds it.
/// `started_at` should be the current time: the worker treats a lock whose
/// holder process started AFTER `started_at` as stale (a reused pid).
pub fn write_gpu_lock(path: &Path, pid: u32, kind: &str, started_at: u64) -> Result<bool, String> {
    // Never write through or over something that isn't a plain file.
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.file_type().is_file() {
            return Err(format!("{} exists and is not a regular file", path.display()));
        }
    }
    if let Some(existing) = read_gpu_lock(path) {
        if existing.pid != pid && !gpu_lock_is_stale(&existing) {
            return Ok(false);
        }
    }
    let body = serde_json::to_string(&GpuLockInfo {
        pid,
        kind: kind.to_string(),
        started_at,
    })
    .map_err(|e| e.to_string())?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let tmp = path.with_extension(format!("{}.{nanos}.tmp", std::process::id()));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600); // owner-only, set at creation (no window)
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let mut f = opts.open(&tmp).map_err(|e| format!("write {}: {e}", tmp.display()))?;
        if let Err(e) = f.write_all(body.as_bytes()) {
            drop(f);
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("write {}: {e}", tmp.display()));
        }
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("rename to {}: {e}", path.display()));
    }
    Ok(true)
}

/// Remove a lock whose holder is gone (a crashed earlier SLEAP's). A live
/// holder's lock is never touched.
pub fn remove_stale_gpu_lock(path: &Path) {
    if read_gpu_lock(path).is_some_and(|l| gpu_lock_is_stale(&l)) {
        let _ = std::fs::remove_file(path);
    }
}

/// Remove the lock only if it is still ours (never another process's lock).
/// Returns false if our lock is still there (the removal failed).
pub fn remove_gpu_lock_if_ours(path: &Path, pid: u32) -> bool {
    if read_gpu_lock(path).is_some_and(|l| l.pid == pid) {
        if let Err(e) = std::fs::remove_file(path) {
            if path.exists() {
                log::warn!("[managed-worker] couldn't remove GPU lock {}: {e}", path.display());
                return false;
            }
        }
    }
    true
}

// ---------------------------------------------------------------------------
// Subprocess helpers
// ---------------------------------------------------------------------------

fn configure_command_env(cmd: &mut Command) {
    cmd.env_clear()
        .envs(crate::environment::child_env())
        .env("PYTHONUNBUFFERED", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Run a short `sleap-connect` CLI command synchronously with a timeout.
fn run_cli_with_timeout(
    bin: &Path,
    args: &[String],
    timeout: Duration,
) -> Result<(bool, String, String), String> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_command_env(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run {}: {e}", bin.display()))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let read_all = |pipe: Option<std::process::ChildStdout>| {
        std::thread::spawn(move || {
            let mut buf = String::new();
            if let Some(mut p) = pipe {
                use std::io::Read;
                let _ = p.read_to_string(&mut buf);
            }
            buf
        })
    };
    let out_handle = read_all(stdout_pipe);
    let err_handle = std::thread::spawn(move || {
        let mut buf = String::new();
        if let Some(mut p) = stderr_pipe {
            use std::io::Read;
            let _ = p.read_to_string(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!(
                        "sleap-connect {} timed out after {}s",
                        args.first().map(String::as_str).unwrap_or("command"),
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed waiting for sleap-connect: {e}"));
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    Ok((status.success(), stdout, stderr))
}

fn cli_failure_detail(stdout: &str, stderr: &str) -> String {
    let detail = if !stderr.trim().is_empty() {
        stderr.trim()
    } else {
        stdout.trim()
    };
    if detail.is_empty() {
        "no output".to_string()
    } else {
        detail.to_string()
    }
}

/// `sleap-connect status --json` across every worker on this machine. Errors
/// (spawn failure, timeout, non-zero exit, unparseable output) are returned,
/// never turned into "no workers".
fn query_cli_status(bin: &Path) -> Result<CliStatusOutput, String> {
    let args = vec!["status".to_string(), "--json".to_string()];
    let (ok, stdout, stderr) = run_cli_with_timeout(bin, &args, CLI_CMD_TIMEOUT)?;
    if !ok {
        return Err(format!(
            "sleap-connect status --json failed: {}",
            cli_failure_detail(&stdout, &stderr)
        ));
    }
    parse_cli_status_json(&stdout)
}

/// Find a worker's data dir in `status --json` by its pid.
fn lookup_data_dir(bin: &Path, worker_pid: u32) -> Option<String> {
    query_cli_status(bin).ok().and_then(|cli| {
        cli.workers
            .into_iter()
            .find(|w| w.pid == worker_pid && !w.different_host)
            .map(|w| w.data_dir)
            .filter(|d| !d.trim().is_empty())
    })
}

fn run_targeted_stop(bin: &Path, data_dir: &str, cancel_jobs: bool) -> Result<(), String> {
    let args = build_stop_args(data_dir, cancel_jobs);
    match run_cli_with_timeout(bin, &args, CLI_STOP_TIMEOUT)? {
        (true, _, _) => Ok(()),
        (false, stdout, stderr) => Err(cli_failure_detail(&stdout, &stderr)),
    }
}


/// Whether the child in the state is gone: someone else took it (the exit
/// teardown) or it has exited (then reap it here).
fn child_gone(worker: &ManagedWorker) -> bool {
    let mut g = worker.lock();
    let exited = match g.child.as_mut() {
        None => return true,
        Some(mc) => !matches!(mc.child.try_wait(), Ok(None)),
    };
    if exited {
        g.child = None;
    }
    exited
}

fn wait_child_gone(worker: &ManagedWorker, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if child_gone(worker) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(STOP_POLL_INTERVAL);
    }
}

/// Signal the worker's process group, but only while its child is still in
/// the state unreaped (so the pid can't have been reused).
#[cfg(unix)]
fn signal_child_group(worker: &ManagedWorker, sig: i32) {
    let mut g = worker.lock();
    if let Some(mc) = g.child.as_mut() {
        if matches!(mc.child.try_wait(), Ok(None)) {
            // SAFETY: kill(2) on the worker's own process group (setpgid at spawn).
            unsafe {
                libc::kill(-(mc.spawn_pid as i32), sig);
            }
        }
    }
}

/// Last resort: take the child out of the state and kill + reap it.
fn kill_and_reap(worker: &ManagedWorker) {
    let taken = worker.lock().child.take();
    if let Some(mut mc) = taken {
        #[cfg(unix)]
        if matches!(mc.child.try_wait(), Ok(None)) {
            // SAFETY: as above; the child is not reaped yet.
            unsafe {
                libc::kill(-(mc.spawn_pid as i32), libc::SIGKILL);
            }
        }
        let _ = mc.child.kill();
        let _ = mc.child.wait();
    }
}

/// Stop the managed child, which STAYS in the shared state until it is
/// reaped: every step polls it through the state lock, so the exit teardown
/// can take and kill it at any moment and this then simply finds it gone.
///
/// With `cancel_jobs`, first ask the worker (`stop --data-dir <its dir>
/// --cancel-jobs`) to cancel its jobs; without it, running jobs are left
/// detached. Returns a user-facing problem if the jobs couldn't be cancelled
/// as asked; the worker itself is always stopped.
fn terminate_in_state(
    worker: &ManagedWorker,
    cancel_jobs: bool,
    env: &WorkerEnv,
    data_dir: Option<String>,
    worker_pid: Option<u32>,
) -> Result<(), String> {
    let mut problem: Option<String> = None;
    let known_dir = || -> Option<String> {
        data_dir.clone().or_else(|| {
            let (bin, pid) = (env.bin.as_ref()?, worker_pid?);
            lookup_data_dir(bin, pid)
        })
    };

    if cancel_jobs {
        match (env.bin.as_ref(), known_dir()) {
            (Some(bin), Some(dir)) => match run_targeted_stop(bin, &dir, true) {
                // The worker is now cancelling its jobs and stopping; give it
                // the grace period before any signal could cut that short.
                Ok(()) => {
                    wait_child_gone(worker, env.stop_grace);
                }
                Err(e) => problem = Some(format!("Couldn't cancel the worker's jobs: {e}")),
            },
            _ => {
                problem = Some(
                    "Couldn't find this worker's data folder, so its running jobs were not \
                     cancelled. They may still be running."
                        .to_string(),
                );
            }
        }
    }

    if child_gone(worker) {
        return problem.map_or(Ok(()), Err);
    }

    #[cfg(unix)]
    {
        // Detached GPU jobs run in their own session, so signalling the
        // worker's group leaves them running unless they were cancelled above.
        signal_child_group(worker, libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        // No signals: ask the worker to stop through its own admin channel
        // (targeted; never a bare `stop`), then kill the process we spawned.
        // `--parent-pid` still stops a worker that outlives its launcher once
        // this app exits.
        if !cancel_jobs {
            if let (Some(bin), Some(dir)) = (env.bin.as_ref(), known_dir()) {
                let _ = run_targeted_stop(bin, &dir, false);
            }
        }
    }
    if !wait_child_gone(worker, env.stop_grace) {
        kill_and_reap(worker);
    }
    problem.map_or(Ok(()), Err)
}

/// Kill a child taken out of the state, quickly and without the CLI (exit
/// path, main thread): SIGTERM to its group, a short grace, then SIGKILL.
fn quick_kill(mut mc: ManagedChild, grace: Duration) {
    #[cfg(unix)]
    {
        if matches!(mc.child.try_wait(), Ok(None)) {
            // SAFETY: the worker's own process group; the child isn't reaped.
            unsafe {
                libc::kill(-(mc.spawn_pid as i32), libc::SIGTERM);
            }
        }
        let deadline = Instant::now() + grace;
        while matches!(mc.child.try_wait(), Ok(None)) && Instant::now() < deadline {
            std::thread::sleep(STOP_POLL_INTERVAL);
        }
        if matches!(mc.child.try_wait(), Ok(None)) {
            unsafe {
                libc::kill(-(mc.spawn_pid as i32), libc::SIGKILL);
            }
        }
    }
    #[cfg(not(unix))]
    let _ = grace;
    let _ = mc.child.kill();
    let _ = mc.child.wait();
}

fn spawn_log_reader<R: std::io::Read + Send + 'static>(pipe: R, logs: Arc<Mutex<LogRing>>) {
    std::thread::spawn(move || {
        let reader = BufReader::new(pipe);
        for line in reader.lines() {
            match line {
                Ok(l) => {
                    if let Ok(mut ring) = logs.lock() {
                        ring.push(l);
                    }
                }
                Err(_) => break,
            }
        }
    });
}

/// `~/.sleap/app/managed-worker`: the app's own directory, not shared `/tmp`.
fn default_ready_dir() -> PathBuf {
    crate::sleap_home::app_dir()
        .unwrap_or_else(|| std::env::temp_dir().join(".sleap-app"))
        .join("managed-worker")
}

/// Create `dir` if needed and make sure it is a real directory (not a
/// symlink) owned by us and closed to everyone else (0700 on Unix).
pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
        if !meta.is_dir() {
            return Err(format!("{} is not a directory", dir.display()));
        }
        // SAFETY: geteuid has no preconditions.
        if meta.uid() != unsafe { libc::geteuid() } {
            return Err(format!("{} is not owned by this user", dir.display()));
        }
        if meta.mode() & 0o077 != 0 {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("chmod {}: {e}", dir.display()))?;
        }
    }
    #[cfg(not(unix))]
    {
        let meta = std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(format!("{} is not a directory", dir.display()));
        }
    }
    Ok(())
}

/// Read a ready file only if it is a regular file (not a symlink, FIFO, ...)
/// owned by the current user.
fn read_ready_file(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no preconditions.
        if meta.uid() != unsafe { libc::geteuid() } {
            return None;
        }
    }
    std::fs::read_to_string(path).ok()
}

/// The ready file's `gpu_lock_path` is accepted only if it is exactly
/// `<data dir>/gpu_hold.json` for the data dir `status --json` reports for this
/// worker's pid — never just "some absolute path", since the app writes there.
/// Returns the path the app will write (built from the data dir).
pub fn validate_gpu_lock_path(announced: Option<&str>, data_dir: Option<&str>) -> Result<PathBuf, String> {
    let data_dir = data_dir
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .ok_or("its data folder isn't listed in `status --json`")?;
    let announced = announced
        .map(Path::new)
        .ok_or("its ready file has no gpu_lock_path")?;
    let canon_dir = std::fs::canonicalize(data_dir)
        .map_err(|e| format!("its data folder {data_dir} can't be resolved ({e})"))?;
    let parent_ok = announced.is_absolute()
        && announced.file_name().and_then(|n| n.to_str()) == Some(GPU_LOCK_FILENAME)
        && announced
            .parent()
            .and_then(|p| std::fs::canonicalize(p).ok())
            .is_some_and(|p| p == canon_dir);
    if !parent_ok {
        return Err(format!(
            "its gpu_lock_path ({}) isn't {GPU_LOCK_FILENAME} in its data folder",
            announced.display()
        ));
    }
    Ok(canon_dir.join(GPU_LOCK_FILENAME))
}

fn unique_ready_file_path(env: &WorkerEnv, generation: u64) -> PathBuf {
    let mut nonce = [0u8; 6];
    let _ = getrandom::getrandom(&mut nonce);
    let hex: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
    env.ready_dir.join(format!(
        "sleap-managed-worker-ready-{}-{}-{}.json",
        env.app_pid, generation, hex
    ))
}

/// The error for a worker that exited before writing its ready file. Exit 2 is
/// Click's usage error (one plain line on stderr): the worker rejected the
/// arguments this app passes, which means it is too old for them (or they are
/// wrong), not that it crashed.
pub fn early_exit_message(code: Option<i32>, how: &str, tail: &str) -> String {
    if code == Some(2) {
        let detail = if tail.is_empty() { String::new() } else { format!(" ({tail})") };
        return format!(
            "sleap-connect on this computer rejected the arguments SLEAP passes it{detail}. It is \
             probably too old for sharing from SLEAP: update it (or report this if it is current)."
        );
    }
    if tail.is_empty() {
        format!("sleap-connect exited before becoming ready ({how}).")
    } else {
        format!("sleap-connect exited before becoming ready ({how}): {tail}")
    }
}

/// If our tracked child has exited, record it. Returns `true` when that was
/// unexpected (it was `starting`/`running`).
fn reap_if_exited(inner: &mut ManagedWorkerInner, app_pid: u32) -> bool {
    if inner.state == STATE_STARTING {
        // The start loop watches the child while starting and reports the
        // exit with the worker's last output; reaping here would hide it.
        return false;
    }
    let exited = match inner.child.as_mut() {
        Some(mc) => match mc.child.try_wait() {
            Ok(Some(status)) => Some(status.code()),
            Ok(None) => None,
            Err(_) => Some(None),
        },
        None => None,
    };
    let Some(code) = exited else { return false };
    inner.child = None;
    let was_active = inner.is_active();
    inner.clear_runtime_fields();
    inner.sync_gpu_lock_logged(app_pid);
    if was_active {
        inner.state = STATE_ERROR.to_string();
        let tail = inner.logs.lock().map(|r| r.tail(3)).unwrap_or_default();
        let base = match code {
            Some(c) => format!("The sharing worker exited unexpectedly (exit code {c})."),
            None => "The sharing worker exited unexpectedly.".to_string(),
        };
        inner.error = Some(if tail.is_empty() { base } else { format!("{base} {tail}") });
        return true;
    }
    false
}

// ---------------------------------------------------------------------------
// Supervisor operations (blocking; run them off the async executor)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct StartRequest {
    pub network_scope: String,
    pub shared_folders: Vec<String>,
    pub worker_name: Option<String>,
}

/// Apply a `status --json` result to the state (workers, API level, errors).
fn apply_cli_status(g: &mut ManagedWorkerInner, cli: Result<CliStatusOutput, String>, app_pid: u32) {
    g.api_checked = true;
    match cli {
        Ok(cli) => {
            g.managed_api = cli.managed_api;
            g.status_error = None;
            let stopping = g.stopping_pid;
            let workers = cli
                .workers
                .into_iter()
                .filter(|w| stopping.is_none() || Some(w.pid) != stopping)
                .collect();
            let parts = partition_cli_workers_with(workers, g.pid, app_pid, &pid_alive);
            g.external_workers = parts.external;
            g.orphaned_workers = parts.orphaned;
            g.other_app_workers = parts.other_app;
            if let Some(entry) = parts.ours {
                if !entry.data_dir.trim().is_empty() {
                    g.data_dir = Some(entry.data_dir);
                }
                if entry.worker_name.is_some() {
                    g.worker_name = entry.worker_name;
                }
                if entry.node_id.is_some() {
                    g.node_id = entry.node_id;
                }
                if entry.network_scope.is_some() {
                    g.network_scope = entry.network_scope;
                }
                g.relay_host = entry.relay_host;
                if entry.port.is_some() {
                    g.port = entry.port;
                }
                g.shared_folders = entry.shared_folders;
                g.paired_devices = entry.paired_devices;
                g.running_jobs = entry.jobs.running;
                g.queued_jobs = entry.jobs.queued;
            }
        }
        Err(e) => {
            // Contract: a failing `status --json` means "too old to manage".
            g.managed_api = None;
            g.status_error = Some(e);
        }
    }
}

/// Start the managed worker and wait (up to the startup timeout) for its ready
/// file. Blocking.
pub fn start_blocking(
    worker: &ManagedWorker,
    env: &WorkerEnv,
    req: &StartRequest,
    notify: Notify,
) -> Result<ManagedWorkerStatus, String> {
    let scope_flag = validate_network_scope(&req.network_scope)?;
    let folders = validate_shared_folders(&req.shared_folders, env.home.as_deref(), &env.sensitive_dirs)?;
    let bin = env.bin.clone().ok_or_else(|| NOT_INSTALLED.to_string())?;

    // 1. Claim `starting` atomically, before anything slow.
    let (generation, logs) = {
        let mut g = worker.lock();
        reap_if_exited(&mut g, env.app_pid);
        match g.state.as_str() {
            STATE_STARTING | STATE_RUNNING => {
                return Err("Sharing is already running.".to_string());
            }
            STATE_STOPPING => {
                return Err("Sharing is still stopping. Try again in a moment.".to_string());
            }
            _ => {}
        }
        g.generation = g.generation.wrapping_add(1);
        g.state = STATE_STARTING.to_string();
        g.error = None;
        g.clear_runtime_fields();
        g.network_scope = Some(req.network_scope.trim().to_string());
        g.shared_folders = folders.clone();
        g.worker_name = req
            .worker_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Ok(mut ring) = g.logs.lock() {
            ring.clear();
        }
        (g.generation, Arc::clone(&g.logs))
    };
    notify(&worker.snapshot(env));

    // Record a failure for THIS start (unless a stop/teardown superseded it).
    let fail = |msg: String| -> Result<ManagedWorkerStatus, String> {
        let status = {
            let mut g = worker.lock();
            if g.generation == generation {
                g.state = STATE_ERROR.to_string();
                g.error = Some(msg.clone());
                g.clear_runtime_fields();
            }
            g.snapshot(env)
        };
        notify(&status);
        Err(msg)
    };

    // 2. API level + other workers. Fails closed: if we can't see what is
    //    running, we don't start a second worker next to it.
    let probe = query_cli_status(&bin);
    let probe_err = probe.as_ref().err().cloned();
    let blocker = {
        let mut g = worker.lock();
        if g.generation != generation {
            return Err(START_CANCELLED.to_string());
        }
        apply_cli_status(&mut g, probe, env.app_pid);
        if let Some(e) = probe_err {
            Some(format!(
                "sleap-connect on this computer needs updating to share it from SLEAP \
                 (its `status --json` failed: {e}). Without it SLEAP also can't check for \
                 other workers, so it won't start one."
            ))
        } else if g.managed_api.unwrap_or(0) < MANAGED_API_REQUIRED {
            Some(
                "sleap-connect on this computer needs updating to share it from SLEAP \
                 (it doesn't support app-managed workers yet)."
                    .to_string(),
            )
        } else if !g.other_app_workers.is_empty() {
            Some(
                "Another running copy of SLEAP is already sharing this computer. Stop sharing \
                 there first."
                    .to_string(),
            )
        } else if !g.orphaned_workers.is_empty() {
            Some(
                "A sharing worker from an earlier SLEAP session is still running. Stop it \
                 (or take it over) before starting a new one."
                    .to_string(),
            )
        } else if has_local_worker(&g.external_workers) {
            Some(
                "Another sleap-connect worker is already running on this computer. Stop it \
                 first before starting sharing from SLEAP."
                    .to_string(),
            )
        } else {
            None
        }
    };
    if let Some(msg) = blocker {
        return fail(msg);
    }

    // 3. Spawn UNDER the state lock, so from the instant the process exists it
    //    is reachable by stop / quit / teardown.
    if let Err(e) = ensure_private_dir(&env.ready_dir) {
        return fail(format!("Couldn't prepare SLEAP's private folder for the worker handoff: {e}"));
    }
    let ready_file = unique_ready_file_path(env, generation);
    let _ = std::fs::remove_file(&ready_file);
    let args = build_serve_args(
        &ready_file,
        scope_flag,
        &folders,
        req.worker_name.as_deref(),
        env.app_pid,
    );
    let spawn_err = {
        let mut g = worker.lock();
        if g.generation != generation || g.state != STATE_STARTING {
            return Err(START_CANCELLED.to_string());
        }
        let mut cmd = Command::new(&bin);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_command_env(&mut cmd);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // SAFETY: setpgid(0, 0) is async-signal-safe; it makes the worker
            // lead its own process group so stop can signal the group.
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setpgid(0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        match cmd.spawn() {
            Ok(mut child) => {
                if let Some(stdout) = child.stdout.take() {
                    spawn_log_reader(stdout, Arc::clone(&logs));
                }
                if let Some(stderr) = child.stderr.take() {
                    spawn_log_reader(stderr, Arc::clone(&logs));
                }
                let spawn_pid = child.id();
                g.child = Some(ManagedChild { child, spawn_pid });
                None
            }
            Err(e) => Some(format!("Failed to start sleap-connect: {e}")),
        }
    };
    if let Some(msg) = spawn_err {
        return fail(msg);
    }

    // 4. Wait for the ready file. The child stays in the state; this loop only
    //    polls it, so a stop meanwhile takes it and we just notice.
    let deadline = Instant::now() + env.startup_timeout;
    let ready = loop {
        let ready = read_ready_file(&ready_file)
            .filter(|raw| !raw.trim().is_empty())
            .and_then(|raw| parse_ready_file_json(&raw).ok());
        let mut g = worker.lock();
        if g.generation != generation {
            let _ = std::fs::remove_file(&ready_file);
            return Err(START_CANCELLED.to_string());
        }
        let exited = match g.child.as_mut() {
            None => {
                drop(g);
                let _ = std::fs::remove_file(&ready_file);
                return Err(START_CANCELLED.to_string());
            }
            Some(mc) => match mc.child.try_wait() {
                Ok(Some(st)) => Some((
                    st.code(),
                    st.code()
                        .map(|c| format!("exit code {c}"))
                        .unwrap_or_else(|| "terminated by signal".to_string()),
                )),
                Err(e) => Some((None, e.to_string())),
                Ok(None) => None,
            },
        };
        if let Some((code, how)) = exited {
            g.child = None;
            drop(g);
            let _ = std::fs::remove_file(&ready_file);
            // Let the log readers flush the last lines.
            std::thread::sleep(Duration::from_millis(50));
            let tail = logs.lock().map(|r| r.tail(3)).unwrap_or_default();
            return fail(early_exit_message(code, &how, &tail));
        }
        if let Some(payload) = ready {
            // Still `starting`: the ready file is checked against what
            // `status --json` says before anything is trusted from it.
            break payload;
        }
        if Instant::now() >= deadline {
            // Stop it like any stop (child stays reachable until reaped), then
            // report the timeout.
            g.state = STATE_STOPPING.to_string();
            drop(g);
            let _ = std::fs::remove_file(&ready_file);
            let _ = terminate_in_state(worker, false, env, None, None);
            return fail(format!(
                "Timed out after {}s waiting for sleap-connect to become ready.",
                env.startup_timeout.as_secs()
            ));
        }
        drop(g);
        std::thread::sleep(STARTUP_POLL_INTERVAL);
    };
    let _ = std::fs::remove_file(&ready_file);

    // 5. Check the ready file against `status --json` (the worker's data dir,
    //    by its pid) and only then trust it: the GPU lock path must be exactly
    //    <data dir>/gpu_hold.json, since the app writes that file.
    let cli = query_cli_status(&bin);
    let data_dir = cli.as_ref().ok().and_then(|c| {
        c.workers
            .iter()
            .find(|w| w.pid == ready.pid && !w.different_host)
            .map(|w| w.data_dir.clone())
    });
    let lock_path = match validate_gpu_lock_path(ready.gpu_lock_path.as_deref(), data_dir.as_deref()) {
        Ok(p) => p,
        Err(why) => {
            {
                let mut g = worker.lock();
                if g.generation != generation {
                    return Err(START_CANCELLED.to_string());
                }
                g.state = STATE_STOPPING.to_string();
            }
            let _ = terminate_in_state(worker, false, env, data_dir.clone(), Some(ready.pid));
            return fail(format!(
                "sleap-connect started but didn't keep its side of the contract with SLEAP \
                 ({why}), so SLEAP stopped it. Update sleap-connect, or report this if it is \
                 current."
            ));
        }
    };

    let status = {
        let mut g = worker.lock();
        if g.generation != generation || g.child.is_none() {
            return Err(START_CANCELLED.to_string());
        }
        g.state = STATE_RUNNING.to_string();
        g.error = None;
        g.pid = Some(ready.pid);
        g.node_id = ready.node_id.clone();
        if ready.worker_name.is_some() {
            g.worker_name = ready.worker_name.clone();
        }
        if ready.network_scope.is_some() {
            g.network_scope = ready.network_scope.clone();
        }
        g.relay_host = ready.relay_host.clone();
        g.port = ready.port;
        g.shared_folders = ready.shared_folders.clone();
        g.external_workers.clear();
        g.orphaned_workers.clear();
        g.other_app_workers.clear();
        apply_cli_status(&mut g, cli, env.app_pid);
        g.gpu_lock_path = Some(lock_path.clone());
        // A lock left by an earlier SLEAP that crashed (its pid is gone)
        // holds nothing; clear it when we aren't about to hold one.
        if g.local_gpu_jobs.is_empty() && g.gpu_lock_held.is_none() {
            remove_stale_gpu_lock(&lock_path);
        }
        g.sync_gpu_lock_logged(env.app_pid);
        g.snapshot(env)
    };
    notify(&status);
    Ok(status)
}

/// Stop the managed worker. Running jobs are left detached unless
/// `cancel_jobs`. Blocking. Always ends with the worker stopped; a failure to
/// cancel jobs as asked is reported in `error`.
pub fn stop_blocking(
    worker: &ManagedWorker,
    env: &WorkerEnv,
    cancel_jobs: bool,
    notify: Notify,
) -> ManagedWorkerStatus {
    if wait_while_stopping(worker, env) {
        // Another stop owned the child and has finished terminating it.
        return worker.snapshot(env);
    }
    // The child stays in the state while it is stopped (see
    // terminate_in_state), so the exit teardown can always reach it.
    let (my_gen, has_child, data_dir, worker_pid) = {
        let mut g = worker.lock();
        g.generation = g.generation.wrapping_add(1);
        let has_child = g.child.is_some();
        let data_dir = g.data_dir.clone();
        let worker_pid = g.pid;
        g.stopping_pid = if has_child { worker_pid } else { None };
        g.state = if has_child { STATE_STOPPING } else { STATE_STOPPED }.to_string();
        g.error = None;
        g.clear_runtime_fields();
        g.sync_gpu_lock_logged(env.app_pid);
        (g.generation, has_child, data_dir, worker_pid)
    };
    notify(&worker.snapshot(env));

    let problem = if has_child {
        terminate_in_state(worker, cancel_jobs, env, data_dir, worker_pid).err()
    } else {
        None
    };

    let status = {
        let mut g = worker.lock();
        g.stopping_pid = None;
        if g.generation == my_gen {
            g.state = STATE_STOPPED.to_string();
            g.error = problem;
        }
        g.snapshot(env)
    };
    notify(&status);
    status
}

/// If a stop is already terminating the worker, wait for it (bounded by how
/// long a stop can take) instead of racing it. True if one was in flight.
fn wait_while_stopping(worker: &ManagedWorker, env: &WorkerEnv) -> bool {
    let deadline = Instant::now() + CLI_STOP_TIMEOUT + env.stop_grace * 2;
    let mut waited = false;
    while worker.lock().state == STATE_STOPPING && Instant::now() < deadline {
        waited = true;
        std::thread::sleep(STOP_POLL_INTERVAL);
    }
    waited
}

/// Exit-path teardown (`RunEvent::Exit`, logout, update relaunch): there is no
/// one to ask, so take the safe choice — stop serving, leave running jobs
/// detached. Works in every phase, including `starting` and during another
/// stop (which leaves the child in the state, so it is taken here).
///
/// Runs on the main thread while the app quits, so it is bounded: no CLI
/// calls, no waiting on other threads, just SIGTERM → [`EXIT_GRACE`] →
/// SIGKILL on Unix and a kill on Windows. `--parent-pid` stops a worker
/// that outlives its launcher once the app is gone.
pub fn teardown_blocking(worker: &ManagedWorker, env: &WorkerEnv) {
    let child = {
        let mut g = worker.lock();
        g.generation = g.generation.wrapping_add(1);
        let child = g.child.take();
        g.state = STATE_STOPPED.to_string();
        g.stopping_pid = None;
        g.clear_runtime_fields();
        // Local jobs are killed by the exit path too; drop our GPU lock.
        g.local_gpu_jobs.clear();
        g.sync_gpu_lock_logged(env.app_pid);
        child
    };
    if let Some(mc) = child {
        quick_kill(mc, env.exit_grace());
    }
}

/// Refresh from `sleap-connect status --json`. Blocking.
pub fn refresh_blocking(worker: &ManagedWorker, env: &WorkerEnv) -> ManagedWorkerStatus {
    {
        let mut g = worker.lock();
        reap_if_exited(&mut g, env.app_pid);
    }
    let cli = env.bin.as_deref().map(query_cli_status);
    let mut g = worker.lock();
    reap_if_exited(&mut g, env.app_pid);
    if let Some(cli) = cli {
        apply_cli_status(&mut g, cli, env.app_pid);
    }
    g.snapshot(env)
}

/// Which non-owned workers [`stop_others_blocking`] should stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OtherWorkers {
    /// CLI workers on this host.
    External,
    /// `--managed` workers on this host that aren't our child, parent gone.
    Orphaned,
    /// `--managed` workers of another running SLEAP.
    OtherApp,
}

/// Stop the other local workers of one kind, each by its explicit data dir.
/// Never touches our own child (it is excluded by pid) and never issues a bare
/// `stop`. Blocking.
pub fn stop_others_blocking(
    worker: &ManagedWorker,
    env: &WorkerEnv,
    which: OtherWorkers,
    cancel_jobs: bool,
) -> Result<(), String> {
    let bin = env.bin.clone().ok_or_else(|| NOT_INSTALLED.to_string())?;
    let (managed_pid, cached) = {
        let g = worker.lock();
        let cached = match which {
            OtherWorkers::External => g.external_workers.clone(),
            OtherWorkers::Orphaned => g.orphaned_workers.clone(),
            OtherWorkers::OtherApp => g.other_app_workers.clone(),
        };
        (g.pid, cached)
    };
    let targets = match query_cli_status(&bin) {
        Ok(cli) => {
            let parts = partition_cli_workers(cli.workers, managed_pid);
            match which {
                OtherWorkers::External => parts.external,
                OtherWorkers::Orphaned => parts.orphaned,
                OtherWorkers::OtherApp => parts.other_app,
            }
        }
        // Cached entries carry explicit data dirs, so they stay targeted.
        Err(_) => cached,
    };
    let own_dir = worker.lock().data_dir.clone();
    let targets: Vec<ExternalWorkerInfo> = targets
        .into_iter()
        .filter(|w| Some(w.pid) != managed_pid)
        .filter(|w| own_dir.as_deref() != Some(w.data_dir.as_str()))
        .collect();
    if !has_local_worker(&targets) {
        return Ok(());
    }
    let invocations = build_stop_external_invocations(&targets, cancel_jobs);
    if invocations.is_empty() {
        return Err(
            "Couldn't tell which data folder that worker uses, so SLEAP didn't stop it. Stop it \
             from a terminal with `sleap-connect stop --data-dir <folder>`."
                .to_string(),
        );
    }
    let mut errors = Vec::new();
    for args in invocations {
        match run_cli_with_timeout(&bin, &args, CLI_STOP_TIMEOUT) {
            Ok((true, _, _)) => {}
            Ok((false, stdout, stderr)) => errors.push(cli_failure_detail(&stdout, &stderr)),
            Err(e) => errors.push(e),
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(format!("Failed to stop the other worker: {}", errors.join("; ")))
    }
}

/// A local GPU job registered with the supervisor; dropping it releases the
/// job (and the GPU lock once no local job is left).
pub struct LocalGpuJobGuard {
    worker: ManagedWorker,
    app_pid: u32,
    id: u64,
}

impl Drop for LocalGpuJobGuard {
    fn drop(&mut self) {
        let mut g = self.worker.lock();
        g.local_gpu_jobs.retain(|j| j.id != self.id);
        g.sync_gpu_lock_logged(self.app_pid);
    }
}

/// Register a local GPU job (`kind` = `"training"` | `"inference"`).
///
/// The lock is taken BEFORE asking the worker whether it is busy, so there is
/// no window in which both sides start: if the worker started a job before
/// seeing our lock, the check below sees it and we back out; if it looks after,
/// the lock keeps its job queued. Refuses (and releases) when the managed
/// worker reports a running job, or when that can't be checked. Blocking.
pub fn begin_local_gpu_job(
    worker: &ManagedWorker,
    env: &WorkerEnv,
    kind: &str,
) -> Result<LocalGpuJobGuard, String> {
    let (guard, worker_pid, running) = {
        let mut g = worker.lock();
        reap_if_exited(&mut g, env.app_pid);
        let id = g.next_gpu_job_id;
        g.next_gpu_job_id += 1;
        g.local_gpu_jobs.push(LocalGpuJob {
            id,
            kind: kind.to_string(),
        });
        let locked = g.sync_gpu_lock(env.app_pid);
        let guard = LocalGpuJobGuard {
            worker: worker.clone(),
            app_pid: env.app_pid,
            id,
        };
        if let Err(e) = locked {
            drop(g);
            drop(guard);
            return Err(format!(
                "Local {kind} didn't start: SLEAP {e}, so this computer's sharing worker could \
                 start a remote job at the same time. Stop sharing this computer to run it anyway."
            ));
        }
        (guard, g.pid, g.state == STATE_RUNNING)
    };
    if !running {
        return Ok(guard);
    }
    let Some(bin) = env.bin.as_deref() else {
        return Ok(guard);
    };
    let busy = match query_cli_status(bin) {
        Ok(cli) => cli
            .workers
            .iter()
            .find(|w| Some(w.pid) == worker_pid && !w.different_host)
            .map(|w| w.jobs.running)
            .unwrap_or(0),
        Err(e) => {
            drop(guard);
            return Err(format!(
                "Couldn't check whether this computer is running a job for SLEAP Connect ({e}), \
                 so local {kind} didn't start. Stop sharing this computer to run it anyway."
            ));
        }
    };
    {
        let mut g = worker.lock();
        g.running_jobs = busy;
    }
    if busy > 0 {
        drop(guard);
        return Err(remote_jobs_busy_message(kind, busy));
    }
    Ok(guard)
}

// ---------------------------------------------------------------------------
// Tauri glue
// ---------------------------------------------------------------------------

/// Sync the tray for `status` WITHOUT waiting on the main thread: tray and
/// window calls run there, and a stop thread that waited on them while the
/// main thread is busy quitting (`RunEvent::Exit` teardown) would stall. So
/// the tray update is queued with `run_on_main_thread` and `tray_available`
/// reports whether an icon exists right now (a lookup, no main thread).
fn finalize_status<R: Runtime>(app: &AppHandle<R>, mut status: ManagedWorkerStatus) -> ManagedWorkerStatus {
    let (app2, snapshot) = (app.clone(), status.clone());
    let _ = app.run_on_main_thread(move || {
        crate::tray::sync_tray(&app2, &snapshot);
    });
    status.tray_available = crate::tray::tray_exists(app);
    status
}

fn emit_status<R: Runtime>(app: &AppHandle<R>, status: &ManagedWorkerStatus) -> ManagedWorkerStatus {
    let status = finalize_status(app, status.clone());
    let _ = app.emit(STATUS_EVENT, &status);
    status
}

fn worker_state<R: Runtime>(app: &AppHandle<R>) -> ManagedWorker {
    app.state::<ManagedWorker>().inner().clone()
}

/// Watch for the child dying on its own while running.
fn spawn_liveness_watcher<R: Runtime>(app: AppHandle<R>, worker: ManagedWorker) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        let env = WorkerEnv::detect();
        loop {
            interval.tick().await;
            let changed = {
                let mut g = worker.lock();
                if g.state != STATE_RUNNING {
                    break;
                }
                if reap_if_exited(&mut g, env.app_pid) {
                    Some(g.snapshot(&env))
                } else {
                    None
                }
            };
            if let Some(status) = changed {
                log::warn!("[managed-worker] worker exited unexpectedly: {:?}", status.error);
                emit_status(&app, &status);
                break;
            }
        }
    });
}

/// Stop serving (async wrapper used by commands and `app_quit_clean`).
pub async fn stop_managed_worker_internal<R: Runtime>(
    app: &AppHandle<R>,
    cancel_jobs: bool,
) -> Result<ManagedWorkerStatus, String> {
    let worker = worker_state(app);
    let app2 = app.clone();
    let status = tauri::async_runtime::spawn_blocking(move || {
        let env = WorkerEnv::detect();
        let notify = |s: &ManagedWorkerStatus| {
            emit_status(&app2, s);
        };
        stop_blocking(&worker, &env, cancel_jobs, &notify)
    })
    .await
    .map_err(|e| format!("Stop task failed: {e}"))?;
    Ok(finalize_status(app, status))
}

/// Synchronous teardown for `RunEvent::Exit` and other paths with no prompt.
pub fn teardown_sync<R: Runtime>(app: &AppHandle<R>) {
    if let Some(worker) = app.try_state::<ManagedWorker>() {
        teardown_blocking(worker.inner(), &WorkerEnv::detect());
    }
    crate::tray::remove_tray(app);
}

/// Register a local GPU job from an async command (see [`begin_local_gpu_job`]).
pub async fn begin_local_gpu_job_async<R: Runtime>(
    app: &AppHandle<R>,
    kind: &'static str,
) -> Result<LocalGpuJobGuard, String> {
    let worker = worker_state(app);
    let guard = tauri::async_runtime::spawn_blocking(move || {
        begin_local_gpu_job(&worker, &WorkerEnv::detect(), kind)
    })
    .await
    .map_err(|e| format!("GPU lock task failed: {e}"))??;
    let status = worker_state(app).snapshot(&WorkerEnv::detect());
    emit_status(app, &status);
    Ok(guard)
}

/// GPU hold of the warm `overlay-serve` sidecar (a model resident on the GPU
/// for as long as overlays are on). Taken in `start_overlay_serve`, dropped in
/// `stop_overlay_serve` and on exit.
#[derive(Default)]
pub struct OverlayGpuHold(pub Mutex<Option<LocalGpuJobGuard>>);

/// GPU holds taken by the frontend around a whole multi-step local job (a
/// top-down training runs one `sleap-nn` per model, then inference; without a
/// hold spanning them, the lock would drop between steps and the worker could
/// start a remote job in the gap). Keyed by id, tagged with the window that
/// took it so a reload or close releases it.
#[derive(Default)]
pub struct GpuHolds(Mutex<(u64, std::collections::HashMap<u64, (String, LocalGpuJobGuard)>)>);

/// Release every hold a window took (it closed or reloaded).
pub fn release_gpu_holds_for<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let Some(holds) = app.try_state::<GpuHolds>() else { return };
    let dropped: Vec<LocalGpuJobGuard> = {
        let mut g = holds.0.lock().unwrap_or_else(|e| e.into_inner());
        let ids: Vec<u64> = g.1.iter().filter(|(_, (l, _))| l == label).map(|(id, _)| *id).collect();
        ids.into_iter().filter_map(|id| g.1.remove(&id)).map(|(_, guard)| guard).collect()
    };
    drop(dropped); // guards take the worker lock in Drop: outside the holds lock
}

// ---------------------------------------------------------------------------
// Tauri commands (registered in BOTH src-tauri/src/lib.rs and build.rs)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn managed_worker_status<R: Runtime>(app: AppHandle<R>) -> Result<ManagedWorkerStatus, String> {
    let worker = worker_state(&app);
    let status = tauri::async_runtime::spawn_blocking(move || {
        refresh_blocking(&worker, &WorkerEnv::detect())
    })
    .await
    .map_err(|e| format!("Status task failed: {e}"))?;
    Ok(finalize_status(&app, status))
}

#[tauri::command]
pub async fn managed_worker_start<R: Runtime>(
    app: AppHandle<R>,
    network_scope: String,
    shared_folders: Vec<String>,
    worker_name: Option<String>,
) -> Result<ManagedWorkerStatus, String> {
    let worker = worker_state(&app);
    let req = StartRequest {
        network_scope,
        shared_folders,
        worker_name,
    };
    let app2 = app.clone();
    let worker2 = worker.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let env = WorkerEnv::detect();
        let notify = |s: &ManagedWorkerStatus| {
            emit_status(&app2, s);
        };
        start_blocking(&worker2, &env, &req, &notify)
    })
    .await
    .map_err(|e| format!("Start task failed: {e}"))?;
    let status = result?;
    spawn_liveness_watcher(app.clone(), worker);
    Ok(finalize_status(&app, status))
}

#[tauri::command]
pub async fn managed_worker_stop<R: Runtime>(
    app: AppHandle<R>,
    cancel_jobs: Option<bool>,
) -> Result<ManagedWorkerStatus, String> {
    stop_managed_worker_internal(&app, cancel_jobs.unwrap_or(false)).await
}

#[tauri::command]
pub async fn managed_worker_pair_code<R: Runtime>(app: AppHandle<R>) -> Result<PairCodeResult, String> {
    let worker = worker_state(&app);
    let (data_dir, fallback_node_id) = {
        let g = worker.lock();
        (g.data_dir.clone(), g.node_id.clone())
    };
    let bin = resolve_sleap_connect_bin().ok_or_else(|| "sleap-connect is not installed.".to_string())?;
    let (ok, stdout, stderr) = tauri::async_runtime::spawn_blocking(move || {
        let mut args = vec!["pair".to_string()];
        if let Some(dir) = data_dir {
            args.push("--data-dir".to_string());
            args.push(dir);
        }
        args.push("--json".to_string());
        run_cli_with_timeout(&bin, &args, CLI_CMD_TIMEOUT)
    })
    .await
    .map_err(|e| format!("Pair code task failed: {e}"))??;
    if !ok {
        return Err(format!(
            "Failed to generate pairing code: {}",
            cli_failure_detail(&stdout, &stderr)
        ));
    }
    let mut res = parse_pair_code_json(&stdout)?;
    if res.node_id.is_none() {
        res.node_id = fallback_node_id;
    }
    Ok(res)
}

#[tauri::command]
pub async fn managed_worker_revoke_client<R: Runtime>(
    app: AppHandle<R>,
    node_id: String,
) -> Result<ManagedWorkerStatus, String> {
    let trimmed = node_id.trim().to_string();
    if trimmed.is_empty() {
        return Err("node_id cannot be empty".to_string());
    }
    let bin = resolve_sleap_connect_bin().ok_or_else(|| "sleap-connect is not installed.".to_string())?;
    let data_dir = worker_state(&app).lock().data_dir.clone();
    let (ok, stdout, stderr) = tauri::async_runtime::spawn_blocking(move || {
        let args = build_revoke_client_args(&trimmed, data_dir.as_deref());
        run_cli_with_timeout(&bin, &args, CLI_CMD_TIMEOUT)
    })
    .await
    .map_err(|e| format!("Revoke client task failed: {e}"))??;
    if !ok {
        return Err(format!(
            "Failed to revoke paired device: {}",
            cli_failure_detail(&stdout, &stderr)
        ));
    }
    let status = managed_worker_status(app.clone()).await?;
    Ok(emit_status(&app, &status))
}

/// Stop other local workers, by explicit data dir: `which` = "external"
/// (CLI workers, the default), "orphaned" (managed, parent gone) or
/// "other_app" (another running SLEAP's). The frontend asks first when one
/// runs a job (`requestStopOtherWorkers`).
#[tauri::command]
pub async fn managed_worker_stop_external<R: Runtime>(
    app: AppHandle<R>,
    cancel_jobs: Option<bool>,
    which: Option<String>,
) -> Result<ManagedWorkerStatus, String> {
    let worker = worker_state(&app);
    let which = match which.as_deref().unwrap_or("external") {
        "external" => OtherWorkers::External,
        "orphaned" => OtherWorkers::Orphaned,
        "other_app" => OtherWorkers::OtherApp,
        other => return Err(format!("Unknown worker group \"{other}\"")),
    };
    let cancel = cancel_jobs.unwrap_or(false);
    let worker2 = worker.clone();
    tauri::async_runtime::spawn_blocking(move || {
        stop_others_blocking(&worker2, &WorkerEnv::detect(), which, cancel)
    })
    .await
    .map_err(|e| format!("Stop worker task failed: {e}"))??;
    worker.lock().error = None;
    let status = managed_worker_status(app.clone()).await?;
    Ok(emit_status(&app, &status))
}

/// Take a GPU hold for a local job (`kind` = "training" | "inference"): the
/// same check and lock as `run_python_command`, held until
/// `managed_worker_gpu_hold_end` (or the window closes / reloads).
#[tauri::command]
pub async fn managed_worker_gpu_hold_begin<R: Runtime>(
    app: AppHandle<R>,
    window: tauri::Window<R>,
    kind: String,
) -> Result<u64, String> {
    let kind = classify_gpu_job(Some(&kind), "", &[])?
        .ok_or_else(|| "GPU hold needs a kind".to_string())?;
    let guard = begin_local_gpu_job_async(&app, kind).await?;
    let holds = app.state::<GpuHolds>();
    let mut g = holds.0.lock().unwrap_or_else(|e| e.into_inner());
    g.0 += 1;
    let id = g.0;
    g.1.insert(id, (window.label().to_string(), guard));
    Ok(id)
}

#[tauri::command]
pub async fn managed_worker_gpu_hold_end<R: Runtime>(app: AppHandle<R>, id: u64) -> Result<(), String> {
    let guard = {
        let holds = app.state::<GpuHolds>();
        let mut g = holds.0.lock().unwrap_or_else(|e| e.into_inner());
        g.1.remove(&id)
    };
    drop(guard);
    let status = worker_state(&app).snapshot(&WorkerEnv::detect());
    emit_status(&app, &status);
    Ok(())
}

#[tauri::command]
pub async fn managed_worker_set_close_to_tray<R: Runtime>(
    app: AppHandle<R>,
    enabled: bool,
) -> Result<ManagedWorkerStatus, String> {
    let worker = worker_state(&app);
    let status = {
        let mut g = worker.lock();
        g.close_to_tray = enabled;
        g.snapshot(&WorkerEnv::detect())
    };
    Ok(emit_status(&app, &status))
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
#[path = "managed_worker_tests.rs"]
mod tests;
