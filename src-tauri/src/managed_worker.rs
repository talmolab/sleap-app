//! Desktop-managed `sleap-connect` worker supervisor ("Share This Computer").
//!
//! Runs a dedicated foreground `sleap-connect serve --foreground --managed --no-auto-share-cwd`
//! child process bound to the `sleap-app` lifecycle — completely separate from
//! `RunningProcess` (local training/inference), `OverlayServe`, `ZmqRelay`, and
//! `ProgressRelay`.
//!
//! Safety guarantees:
//! - Never shares CWD implicitly (`--no-auto-share-cwd`); rejects `/` and `$HOME`
//!   (and sensitive home dotdirs) as defense-in-depth before spawning.
//! - Detects any external CLI `sleap-connect` worker via `sleap-connect status --json`
//!   and refuses to collide on the default data dir.
//! - Unix: spawns in its own process group (`setpgid(0, 0)`) so graceful stop sends
//!   `SIGTERM` (with 5s wait + `SIGKILL` fallback) cleanly without touching detached
//!   GPU jobs (which run in their own session) unless `cancel_jobs = true`.
//! - Windows: uses `CREATE_NO_WINDOW` and binds the child to a Job Object with
//!   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so force-quitting `sleap-app` never
//!   orphans the worker.

use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// Tauri event emitted whenever the managed worker's status changes.
pub const STATUS_EVENT: &str = "managed-worker-status";

/// Maximum stdout/stderr log lines kept in memory.
pub const MAX_LOG_LINES: usize = 200;

/// Startup timeout waiting for `--ready-file`.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
const STARTUP_POLL_INTERVAL: Duration = Duration::from_millis(100);

/// Graceful stop timeout before escalating to SIGKILL / hard kill.
const STOP_GRACE_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Timeout for short CLI probe commands (`status --json`, `pair --json`, etc.).
const CLI_CMD_TIMEOUT: Duration = Duration::from_secs(8);

/// Timeout for `sleap-connect stop --cancel-jobs --json`.
const CLI_STOP_TIMEOUT: Duration = Duration::from_secs(12);

/// Executable filename for `sleap-connect` on this OS.
#[cfg(windows)]
const SLEAP_CONNECT_EXE: &str = "sleap-connect.exe";
#[cfg(not(windows))]
const SLEAP_CONNECT_EXE: &str = "sleap-connect";

/// Sensitive subdirectories inside `$HOME` that must never be shared directly.
const BLOCKED_HOME_SUBDIRS: &[&str] = &[
    ".sleap-connect",
    ".sleap-rtc",
    ".sleap-app",
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".config/gcloud",
];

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
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ManagedWorkerStatus {
    /// `"stopped" | "starting" | "running" | "error"`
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
    pub external_workers: Vec<ExternalWorkerInfo>,
    pub error: Option<String>,
    pub installed: bool,
    pub sleap_connect_bin: Option<String>,
    pub close_to_tray: bool,
    pub local_gpu_busy: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PairCodeResult {
    pub code: String,
    pub expires_at: Option<f64>,
    #[serde(default)]
    pub node_id: Option<String>,
}

// ---------------------------------------------------------------------------
// CLI wire schemas (matching Wave 2 Shared Contract)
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
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub struct CliStatusOutput {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub workers: Vec<CliWorkerEntry>,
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
}

// ---------------------------------------------------------------------------
// Windows Job Object wrapper (KILL_ON_JOB_CLOSE)
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    type Handle = *mut c_void;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    pub struct JobHandle(Handle);

    // SAFETY: Win32 Job Object HANDLEs are process-global kernel handles safe to
    // pass across threads; ownership is unique and CloseHandle runs once on Drop.
    unsafe impl Send for JobHandle {}

    impl Drop for JobHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = std::ptr::null_mut();
            }
        }
    }

    /// Create an anonymous Job Object with `KILL_ON_JOB_CLOSE` and assign `child` to it.
    pub fn assign_kill_on_close(child: &Child) -> Option<JobHandle> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let handle = JobHandle(job);
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle.0,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok == 0 {
                return None;
            }
            let proc_handle = child.as_raw_handle();
            if AssignProcessToJobObject(handle.0, proc_handle) == 0 {
                return None;
            }
            Some(handle)
        }
    }
}

struct ManagedChild {
    child: Child,
    pid: u32,
    #[cfg(windows)]
    _job: Option<win_job::JobHandle>,
}

// ---------------------------------------------------------------------------
// Supervisor State
// ---------------------------------------------------------------------------

pub struct ManagedWorkerInner {
    state: String,
    generation: u64,
    child: Option<ManagedChild>,
    pid: Option<u32>,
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
    error: Option<String>,
    close_to_tray: bool,
}

impl Default for ManagedWorkerInner {
    fn default() -> Self {
        Self {
            state: "stopped".to_string(),
            generation: 0,
            child: None,
            pid: None,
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
            error: None,
            close_to_tray: false,
        }
    }
}

impl ManagedWorkerInner {
    fn clear_runtime_fields(&mut self) {
        self.pid = None;
        self.worker_name = None;
        self.node_id = None;
        self.network_scope = None;
        self.relay_host = None;
        self.port = None;
        self.shared_folders.clear();
        self.paired_devices.clear();
        self.running_jobs = 0;
        self.queued_jobs = 0;
    }

    fn snapshot(&self, bin: Option<String>, local_gpu_busy: bool) -> ManagedWorkerStatus {
        let logs = self
            .logs
            .lock()
            .map(|r| r.snapshot())
            .unwrap_or_default();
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
            error: self.error.clone(),
            installed: bin.is_some(),
            sleap_connect_bin: bin,
            close_to_tray: self.close_to_tray,
            local_gpu_busy,
        }
    }
}

/// Dedicated Tauri managed state for the Desktop-managed `sleap-connect` worker.
/// Never shares `RunningProcess`.
#[derive(Clone, Default)]
pub struct ManagedWorker(pub Arc<Mutex<ManagedWorkerInner>>);

impl ManagedWorker {
    /// True ONLY when both the managed worker is active (`starting` or `running`)
    /// AND the user explicitly enabled opt-in close-to-tray.
    pub fn should_hide_to_tray(&self) -> bool {
        let guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        should_hide_to_tray_state(&guard.state, guard.close_to_tray)
    }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

pub fn should_hide_to_tray_state(state: &str, close_to_tray: bool) -> bool {
    close_to_tray && matches!(state, "starting" | "running")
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

/// Logical normalization matching `lib.rs::normalize_path`.
fn normalize_path(path: PathBuf) -> PathBuf {
    let mut parts: Vec<Component> = Vec::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                if matches!(parts.last(), Some(Component::Normal(_))) {
                    parts.pop();
                }
            }
            Component::CurDir => {}
            other => parts.push(other),
        }
    }
    parts.iter().collect()
}

fn canonical_or_normalized(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| normalize_path(path.to_path_buf()))
}

/// Defense-in-depth validation of folders passed to `--share`.
///
/// Allows an empty list (`--no-auto-share-cwd` allows zero shared folders).
/// Rejects non-existent paths, non-directories, filesystem root (`/`), `$HOME`
/// itself, and sensitive home subdirectories (`.ssh`, `.sleap-connect`, etc.).
pub fn validate_shared_folders(
    folders: &[String],
    home_dir: Option<&Path>,
) -> Result<Vec<String>, String> {
    let canonical_home = home_dir.map(canonical_or_normalized);
    let mut seen = HashSet::new();
    let mut validated = Vec::with_capacity(folders.len());

    for raw in folders {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("Shared folder path cannot be empty".to_string());
        }
        let path = Path::new(trimmed);
        if !path.exists() {
            return Err(format!("Shared folder does not exist: {trimmed}"));
        }
        if !path.is_dir() {
            return Err(format!("Shared path is not a directory: {trimmed}"));
        }
        let canon = canonical_or_normalized(path);
        if canon.parent().is_none() {
            return Err(format!(
                "Refusing to share filesystem root ({}). Choose a specific project or data folder instead.",
                canon.display()
            ));
        }
        if let Some(ref home) = canonical_home {
            if &canon == home {
                return Err(format!(
                    "Refusing to share your entire home directory ({}). Choose a specific project or data folder instead.",
                    canon.display()
                ));
            }
            for sub in BLOCKED_HOME_SUBDIRS {
                let blocked = home.join(sub);
                let blocked_canon = canonical_or_normalized(&blocked);
                if canon == blocked_canon || canon.starts_with(&blocked_canon) {
                    return Err(format!(
                        "Refusing to share sensitive directory ({}).",
                        canon.display()
                    ));
                }
            }
        }
        let canon_str = canon.to_string_lossy().into_owned();
        if seen.insert(canon_str.clone()) {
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
) -> Vec<String> {
    let mut args = vec![
        "serve".to_string(),
        "--foreground".to_string(),
        "--managed".to_string(),
        "--no-auto-share-cwd".to_string(),
        "--ready-file".to_string(),
        ready_file.to_string_lossy().into_owned(),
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
    for dir in path_dirs {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    for dir in tool_dirs {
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

pub fn parse_cli_status_json(raw: &str) -> Result<CliStatusOutput, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(CliStatusOutput::default());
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

/// Partition `sleap-connect status --json` entries into:
/// - `managed`: the entry matching our own supervised child (same pid and `mode == "managed"`).
/// - `external`: every other running worker (CLI foreground/background/ephemeral or foreign pid).
pub fn partition_cli_workers(
    workers: Vec<CliWorkerEntry>,
    managed_pid: Option<u32>,
) -> (Option<CliWorkerEntry>, Vec<ExternalWorkerInfo>) {
    let mut managed = None;
    let mut external = Vec::new();
    for entry in workers {
        let is_ours = managed_pid.is_some_and(|pid| pid == entry.pid)
            && !entry.different_host
            && (entry.mode == "managed" || entry.mode.is_empty());
        if is_ours && managed.is_none() {
            managed = Some(entry);
        } else {
            external.push(ExternalWorkerInfo {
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
            });
        }
    }
    (managed, external)
}

fn has_local_external_worker(externals: &[ExternalWorkerInfo]) -> bool {
    externals.iter().any(|w| !w.different_host)
}

/// Build the argv for `sleap-connect clients remove`, always inserting `--`
/// before `node_id` so base64url keys starting with `-` (~1/64 Ed25519 keys)
/// are never misparsed by Click as CLI options.
pub fn build_revoke_client_args(node_id: &str) -> Vec<String> {
    vec![
        "clients".to_string(),
        "remove".to_string(),
        "--yes".to_string(),
        "--".to_string(),
        node_id.trim().to_string(),
    ]
}

/// Build one `sleap-connect stop` argv per unique local (`!different_host`)
/// external worker `data_dir`, falling back to bare `stop` only when no
/// explicit `data_dir` is known. Ensures non-default `--data-dir` and
/// `--ephemeral` external workers are actually stopped rather than returning
/// `{"stopped": []}`.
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
        let mut args = vec![
            "stop".to_string(),
            "--data-dir".to_string(),
            dir.to_string(),
        ];
        if cancel_jobs {
            args.push("--cancel-jobs".to_string());
        }
        args.push("--json".to_string());
        invocations.push(args);
    }
    if invocations.is_empty() {
        let mut args = vec!["stop".to_string()];
        if cancel_jobs {
            args.push("--cancel-jobs".to_string());
        }
        args.push("--json".to_string());
        invocations.push(args);
    }
    invocations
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
        .map_err(|e| format!("Failed to spawn {}: {e}", bin.display()))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_handle = std::thread::spawn(move || {
        let mut buf = String::new();
        if let Some(mut p) = stdout_pipe {
            use std::io::Read;
            let _ = p.read_to_string(&mut buf);
        }
        buf
    });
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

fn query_cli_status(bin: &Path) -> Result<CliStatusOutput, String> {
    let args = vec!["status".to_string(), "--json".to_string()];
    let (ok, stdout, stderr) = run_cli_with_timeout(bin, &args, CLI_CMD_TIMEOUT)?;
    if !ok {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(format!("sleap-connect status failed: {detail}"));
    }
    parse_cli_status_json(&stdout)
}

/// Gracefully stop a `ManagedChild`, escalating to SIGKILL / hard kill after 5s.
fn terminate_managed_child(mut managed: ManagedChild, cancel_jobs: bool, bin: Option<&Path>) {
    // When cancelling jobs (or graceful Windows shutdown), ask `sleap-connect stop`
    // to cleanly cancel detached jobs via its local admin channel first.
    if cancel_jobs {
        if let Some(b) = bin {
            let args = vec![
                "stop".to_string(),
                "--cancel-jobs".to_string(),
                "--json".to_string(),
            ];
            let _ = run_cli_with_timeout(b, &args, CLI_STOP_TIMEOUT);
        }
    }

    // Check if the child already exited (e.g. via `stop --cancel-jobs`).
    if matches!(managed.child.try_wait(), Ok(Some(_))) {
        return;
    }

    #[cfg(unix)]
    {
        let pgid = -(managed.pid as i32);
        // Send SIGTERM to the child's own process group (detached GPU jobs live in
        // their own session via start_new_session=True, so they survive unless
        // cancelled above).
        unsafe {
            libc::kill(pgid, libc::SIGTERM);
        }
        let deadline = Instant::now() + STOP_GRACE_TIMEOUT;
        loop {
            match managed.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(STOP_POLL_INTERVAL);
                }
                _ => break,
            }
        }
        // Escalate to SIGKILL on process group + direct kill.
        unsafe {
            libc::kill(pgid, libc::SIGKILL);
        }
        let _ = managed.child.kill();
        let _ = managed.child.wait();
    }

    #[cfg(windows)]
    {
        if !cancel_jobs {
            if let Some(b) = bin {
                let args = vec!["stop".to_string(), "--json".to_string()];
                let _ = run_cli_with_timeout(b, &args, STOP_GRACE_TIMEOUT);
            }
        }
        let deadline = Instant::now() + STOP_GRACE_TIMEOUT;
        loop {
            match managed.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(STOP_POLL_INTERVAL);
                }
                _ => break,
            }
        }
        let _ = managed.child.kill();
        let _ = managed.child.wait();
        // Dropping `managed._job` closes the Job Object handle (KILL_ON_JOB_CLOSE).
    }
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

fn unique_ready_file_path(generation: u64) -> PathBuf {
    let mut nonce = [0u8; 6];
    let _ = getrandom::getrandom(&mut nonce);
    let hex: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
    std::env::temp_dir().join(format!(
        "sleap-managed-worker-ready-{}-{}-{}.json",
        std::process::id(),
        generation,
        hex
    ))
}

fn is_local_gpu_busy<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<crate::RunningProcess>()
        .and_then(|rp| rp.0.lock().ok().map(|g| g.is_some()))
        .unwrap_or(false)
}

fn emit_and_sync_tray<R: Runtime>(app: &AppHandle<R>, status: &ManagedWorkerStatus) {
    crate::tray::sync_tray(app, status);
    let _ = app.emit(STATUS_EVENT, status);
}

/// Check if our tracked child has already exited and update state if so.
/// Returns `true` if the child transitioned out of running unexpectedly.
fn reap_if_exited(inner: &mut ManagedWorkerInner) -> bool {
    let exited = if let Some(ref mut mc) = inner.child {
        match mc.child.try_wait() {
            Ok(Some(status)) => Some(status.code()),
            Ok(None) => None,
            Err(_) => Some(None),
        }
    } else {
        None
    };

    if let Some(code) = exited {
        inner.child = None;
        inner.clear_runtime_fields();
        if inner.state == "running" || inner.state == "starting" {
            inner.state = "error".to_string();
            inner.error = Some(match code {
                Some(c) => format!("Managed worker exited unexpectedly (exit code {c})."),
                None => "Managed worker exited unexpectedly.".to_string(),
            });
            return true;
        }
    }
    false
}

/// Spawn a lightweight watcher that detects unexpected child crashes while running.
fn spawn_liveness_watcher<R: Runtime>(app: AppHandle<R>, worker: ManagedWorker, generation: u64) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        loop {
            interval.tick().await;
            let bin = resolve_sleap_connect_bin().map(|p| p.to_string_lossy().into_owned());
            let local_busy = is_local_gpu_busy(&app);
            let maybe_status = {
                let mut guard = worker.0.lock().unwrap_or_else(|e| e.into_inner());
                if guard.generation != generation || guard.state != "running" {
                    break;
                }
                if reap_if_exited(&mut guard) {
                    Some(guard.snapshot(bin, local_busy))
                } else {
                    None
                }
            };
            if let Some(status) = maybe_status {
                log::warn!("[managed-worker] child exited unexpectedly: {:?}", status.error);
                emit_and_sync_tray(&app, &status);
                break;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Internal lifecycle helpers (used by commands, tray, and quit cleanup)
// ---------------------------------------------------------------------------

/// Stop the managed worker cleanly, update tray, and emit status.
pub async fn stop_managed_worker_internal<R: Runtime>(
    app: &AppHandle<R>,
    cancel_jobs: bool,
) -> Result<ManagedWorkerStatus, String> {
    let worker = app.state::<ManagedWorker>().inner().clone();
    let bin_path = resolve_sleap_connect_bin();

    let child_to_stop = {
        let mut guard = worker.0.lock().map_err(|e| e.to_string())?;
        guard.generation = guard.generation.wrapping_add(1);
        guard.state = "stopped".to_string();
        guard.error = None;
        guard.clear_runtime_fields();
        guard.child.take()
    };

    if let Some(mc) = child_to_stop {
        let bin_clone = bin_path.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            terminate_managed_child(mc, cancel_jobs, bin_clone.as_deref());
        })
        .await;
    }

    let bin_str = bin_path.map(|p| p.to_string_lossy().into_owned());
    let local_busy = is_local_gpu_busy(app);
    let status = {
        let guard = worker.0.lock().map_err(|e| e.to_string())?;
        guard.snapshot(bin_str, local_busy)
    };
    emit_and_sync_tray(app, &status);
    Ok(status)
}

/// Synchronous teardown called from `RunEvent::Exit` (and fallback shutdown paths)
/// so native Cmd+Q or OS exit never leaks the worker child process.
pub fn teardown_sync<R: Runtime>(app: &AppHandle<R>) {
    let Some(worker) = app.try_state::<ManagedWorker>() else {
        return;
    };
    let child_to_stop = {
        let mut guard = worker.0.lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.wrapping_add(1);
        guard.state = "stopped".to_string();
        guard.clear_runtime_fields();
        guard.child.take()
    };
    if let Some(mc) = child_to_stop {
        let bin = resolve_sleap_connect_bin();
        terminate_managed_child(mc, false, bin.as_deref());
    }
    crate::tray::remove_tray(app);
}

// ---------------------------------------------------------------------------
// Tauri commands (registered in BOTH src-tauri/src/lib.rs and build.rs)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn managed_worker_status<R: Runtime>(
    app: AppHandle<R>,
    worker: tauri::State<'_, ManagedWorker>,
) -> Result<ManagedWorkerStatus, String> {
    let worker_arc = worker.inner().clone();
    let bin_path = resolve_sleap_connect_bin();
    let bin_str = bin_path
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned());

    // First check if our child already died unexpectedly.
    let managed_pid = {
        let mut guard = worker_arc.0.lock().map_err(|e| e.to_string())?;
        reap_if_exited(&mut guard);
        guard.pid
    };

    // Query `sleap-connect status --json` off the async executor when installed.
    let cli_status = if let Some(bin) = bin_path {
        tauri::async_runtime::spawn_blocking(move || query_cli_status(&bin))
            .await
            .ok()
            .and_then(Result::ok)
    } else {
        None
    };

    let local_busy = is_local_gpu_busy(&app);
    let status = {
        let mut guard = worker_arc.0.lock().map_err(|e| e.to_string())?;
        reap_if_exited(&mut guard);
        if let Some(cli) = cli_status {
            let (ours, externals) = partition_cli_workers(cli.workers, managed_pid);
            guard.external_workers = externals;
            if let Some(entry) = ours {
                if let Some(name) = entry.worker_name {
                    guard.worker_name = Some(name);
                }
                if let Some(nid) = entry.node_id {
                    guard.node_id = Some(nid);
                }
                if let Some(scope) = entry.network_scope {
                    guard.network_scope = Some(scope);
                }
                guard.relay_host = entry.relay_host;
                if let Some(port) = entry.port {
                    guard.port = Some(port);
                }
                guard.shared_folders = entry.shared_folders;
                guard.paired_devices = entry.paired_devices;
                guard.running_jobs = entry.jobs.running;
                guard.queued_jobs = entry.jobs.queued;
            }
        }
        guard.snapshot(bin_str, local_busy)
    };

    crate::tray::sync_tray(&app, &status);
    Ok(status)
}

#[tauri::command]
pub async fn managed_worker_start<R: Runtime>(
    app: AppHandle<R>,
    worker: tauri::State<'_, ManagedWorker>,
    network_scope: String,
    shared_folders: Vec<String>,
    worker_name: Option<String>,
) -> Result<ManagedWorkerStatus, String> {
    let scope_flag = validate_network_scope(&network_scope)?;
    let validated_folders = validate_shared_folders(&shared_folders, dirs::home_dir().as_deref())?;

    let bin_path = resolve_sleap_connect_bin().ok_or_else(|| {
        "sleap-connect is not installed. Install sleap-connect first to share this computer."
            .to_string()
    })?;
    let bin_str = bin_path.to_string_lossy().into_owned();
    let worker_arc = worker.inner().clone();

    // Refuse if already starting or running.
    {
        let mut guard = worker_arc.0.lock().map_err(|e| e.to_string())?;
        reap_if_exited(&mut guard);
        if guard.state == "running" || guard.state == "starting" {
            return Err("Managed worker is already running.".to_string());
        }
    }

    // Refuse if an external CLI worker already holds this host's default data dir.
    let bin_probe = bin_path.clone();
    if let Ok(Ok(cli)) =
        tauri::async_runtime::spawn_blocking(move || query_cli_status(&bin_probe)).await
    {
        let (_ours, externals) = partition_cli_workers(cli.workers, None);
        if has_local_external_worker(&externals) {
            let local_busy = is_local_gpu_busy(&app);
            let status = {
                let mut guard = worker_arc.0.lock().map_err(|e| e.to_string())?;
                guard.external_workers = externals;
                guard.error = Some(
                    "An external sleap-connect CLI worker is already running on this computer. Stop it first before starting Desktop sharing."
                        .to_string(),
                );
                guard.snapshot(Some(bin_str), local_busy)
            };
            emit_and_sync_tray(&app, &status);
            return Err(status.error.unwrap_or_else(|| "External CLI worker running".into()));
        }
    }

    // Transition to "starting" and allocate a new generation + log ring.
    let (generation, logs_arc) = {
        let mut guard = worker_arc.0.lock().map_err(|e| e.to_string())?;
        guard.generation = guard.generation.wrapping_add(1);
        let gen = guard.generation;
        guard.state = "starting".to_string();
        guard.error = None;
        guard.clear_runtime_fields();
        guard.network_scope = Some(network_scope.trim().to_string());
        guard.shared_folders = validated_folders.clone();
        guard.worker_name = worker_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Ok(mut ring) = guard.logs.lock() {
            ring.clear();
        }
        (gen, Arc::clone(&guard.logs))
    };

    {
        let local_busy = is_local_gpu_busy(&app);
        let starting_snapshot = worker_arc
            .0
            .lock()
            .map_err(|e| e.to_string())?
            .snapshot(Some(bin_str.clone()), local_busy);
        emit_and_sync_tray(&app, &starting_snapshot);
    }

    let ready_file = unique_ready_file_path(generation);
    let _ = std::fs::remove_file(&ready_file);
    let args = build_serve_args(
        &ready_file,
        scope_flag,
        &validated_folders,
        worker_name.as_deref(),
    );

    let bin_spawn = bin_path.clone();
    let ready_for_spawn = ready_file.clone();
    let logs_for_spawn = Arc::clone(&logs_arc);

    // Spawn the foreground managed worker child.
    let spawn_result = tauri::async_runtime::spawn_blocking(move || -> Result<ManagedChild, String> {
        let mut cmd = Command::new(&bin_spawn);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_command_env(&mut cmd);

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // SAFETY: setpgid(0, 0) is async-signal-safe and places the worker in
            // its own process group so SIGTERM/SIGKILL cleanly stop it without
            // affecting detached GPU jobs (which start their own session).
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setpgid(0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start sleap-connect: {e}"))?;
        let pid = child.id();

        #[cfg(windows)]
        let job = win_job::assign_kill_on_close(&child);

        if let Some(stdout) = child.stdout.take() {
            spawn_log_reader(stdout, Arc::clone(&logs_for_spawn));
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_log_reader(stderr, Arc::clone(&logs_for_spawn));
        }

        Ok(ManagedChild {
            child,
            pid,
            #[cfg(windows)]
            _job: job,
        })
    })
    .await
    .map_err(|e| format!("Spawn task failed: {e}"))?;

    let mut managed_child = match spawn_result {
        Ok(mc) => mc,
        Err(err_msg) => {
            let _ = std::fs::remove_file(&ready_for_spawn);
            let local_busy = is_local_gpu_busy(&app);
            let status = {
                let mut guard = worker_arc.0.lock().map_err(|e| e.to_string())?;
                if guard.generation == generation {
                    guard.state = "error".to_string();
                    guard.error = Some(err_msg.clone());
                    guard.clear_runtime_fields();
                }
                guard.snapshot(Some(bin_str), local_busy)
            };
            emit_and_sync_tray(&app, &status);
            return Err(err_msg);
        }
    };

    // Poll for `--ready-file` JSON up to 20s, watching for early exit or stop.
    let worker_for_wait = worker_arc.clone();
    let bin_for_kill = bin_path.clone();
    let wait_result = tauri::async_runtime::spawn_blocking(
        move || -> Result<(ManagedChild, ReadyFilePayload), String> {
            let deadline = Instant::now() + STARTUP_TIMEOUT;
            loop {
                // Check if caller cancelled/stopped while starting.
                let cancelled = worker_for_wait
                    .0
                    .lock()
                    .map(|g| g.generation != generation)
                    .unwrap_or(true);
                if cancelled {
                    terminate_managed_child(managed_child, false, Some(&bin_for_kill));
                    let _ = std::fs::remove_file(&ready_file);
                    return Err("Managed worker startup cancelled.".to_string());
                }

                // Check ready-file atomically written by sleap-connect.
                if let Ok(raw) = std::fs::read_to_string(&ready_file) {
                    if !raw.trim().is_empty() {
                        match parse_ready_file_json(&raw) {
                            Ok(payload) => {
                                let _ = std::fs::remove_file(&ready_file);
                                return Ok((managed_child, payload));
                            }
                            Err(_) => {
                                // Still being written (unlikely with atomic rename) — retry briefly.
                            }
                        }
                    }
                }

                // Check for early process exit.
                if let Ok(Some(exit_status)) = managed_child.child.try_wait() {
                    let _ = std::fs::remove_file(&ready_file);
                    // Give log reader threads a tiny moment to flush final lines.
                    std::thread::sleep(Duration::from_millis(50));
                    let tail = logs_arc
                        .lock()
                        .ok()
                        .and_then(|r| {
                            let all = r.snapshot();
                            let last: Vec<String> = all.into_iter().rev().take(3).collect();
                            if last.is_empty() {
                                None
                            } else {
                                Some(last.into_iter().rev().collect::<Vec<_>>().join(" | "))
                            }
                        })
                        .unwrap_or_default();
                    let code_str = exit_status
                        .code()
                        .map(|c| format!("exit code {c}"))
                        .unwrap_or_else(|| "terminated by signal".to_string());
                    return Err(if tail.is_empty() {
                        format!("sleap-connect exited before becoming ready ({code_str}).")
                    } else {
                        format!("sleap-connect exited before becoming ready ({code_str}): {tail}")
                    });
                }

                if Instant::now() >= deadline {
                    terminate_managed_child(managed_child, false, Some(&bin_for_kill));
                    let _ = std::fs::remove_file(&ready_file);
                    return Err(format!(
                        "Timed out after {}s waiting for sleap-connect to become ready.",
                        STARTUP_TIMEOUT.as_secs()
                    ));
                }

                std::thread::sleep(STARTUP_POLL_INTERVAL);
            }
        },
    )
    .await
    .map_err(|e| format!("Startup wait task failed: {e}"))?;

    match wait_result {
        Ok((mc, ready)) => {
            let local_busy = is_local_gpu_busy(&app);
            let commit_result: Result<ManagedWorkerStatus, ManagedChild> = {
                let mut guard = worker_arc.0.lock().map_err(|e| e.to_string())?;
                if guard.generation != generation {
                    Err(mc)
                } else {
                    guard.pid = Some(if ready.pid != 0 { ready.pid } else { mc.pid });
                    guard.child = Some(mc);
                    guard.state = "running".to_string();
                    guard.error = None;
                    guard.node_id = ready.node_id;
                    if ready.worker_name.is_some() {
                        guard.worker_name = ready.worker_name;
                    }
                    if ready.network_scope.is_some() {
                        guard.network_scope = ready.network_scope;
                    }
                    guard.relay_host = ready.relay_host;
                    guard.port = ready.port;
                    guard.shared_folders = ready.shared_folders;
                    guard.external_workers.clear();
                    Ok(guard.snapshot(Some(bin_str), local_busy))
                }
            };

            let status = match commit_result {
                Ok(s) => s,
                Err(stale_mc) => {
                    // Stopped right as it became ready — terminate immediately without holding the lock.
                    let bin_c = bin_path.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        terminate_managed_child(stale_mc, false, Some(&bin_c));
                    })
                    .await;
                    return Err("Managed worker startup cancelled.".to_string());
                }
            };

            emit_and_sync_tray(&app, &status);
            spawn_liveness_watcher(app.clone(), worker_arc, generation);
            Ok(status)
        }
        Err(err_msg) => {
            let local_busy = is_local_gpu_busy(&app);
            let status = {
                let mut guard = worker_arc.0.lock().map_err(|e| e.to_string())?;
                if guard.generation == generation {
                    guard.state = "error".to_string();
                    guard.error = Some(err_msg.clone());
                    guard.clear_runtime_fields();
                }
                guard.snapshot(Some(bin_str), local_busy)
            };
            emit_and_sync_tray(&app, &status);
            Err(err_msg)
        }
    }
}

#[tauri::command]
pub async fn managed_worker_stop<R: Runtime>(
    app: AppHandle<R>,
    cancel_jobs: Option<bool>,
) -> Result<ManagedWorkerStatus, String> {
    stop_managed_worker_internal(&app, cancel_jobs.unwrap_or(false)).await
}

#[tauri::command]
pub async fn managed_worker_pair_code<R: Runtime>(
    worker: tauri::State<'_, ManagedWorker>,
    _app: AppHandle<R>,
) -> Result<PairCodeResult, String> {
    let bin = resolve_sleap_connect_bin()
        .ok_or_else(|| "sleap-connect is not installed.".to_string())?;
    let fallback_node_id = worker
        .0
        .lock()
        .ok()
        .and_then(|g| g.node_id.clone());

    let (ok, stdout, stderr) = tauri::async_runtime::spawn_blocking(move || {
        let args = vec!["pair".to_string(), "--json".to_string()];
        run_cli_with_timeout(&bin, &args, CLI_CMD_TIMEOUT)
    })
    .await
    .map_err(|e| format!("Pair code task failed: {e}"))??;

    if !ok {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(format!("Failed to generate pairing code: {detail}"));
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
    worker: tauri::State<'_, ManagedWorker>,
    node_id: String,
) -> Result<ManagedWorkerStatus, String> {
    let trimmed = node_id.trim().to_string();
    if trimmed.is_empty() {
        return Err("node_id cannot be empty".to_string());
    }
    let bin = resolve_sleap_connect_bin()
        .ok_or_else(|| "sleap-connect is not installed.".to_string())?;

    let (ok, stdout, stderr) = tauri::async_runtime::spawn_blocking(move || {
        let args = build_revoke_client_args(&trimmed);
        run_cli_with_timeout(&bin, &args, CLI_CMD_TIMEOUT)
    })
    .await
    .map_err(|e| format!("Revoke client task failed: {e}"))??;

    if !ok {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else {
            stdout.trim()
        };
        return Err(format!("Failed to revoke paired device: {detail}"));
    }

    let status = managed_worker_status(app.clone(), worker).await?;
    emit_and_sync_tray(&app, &status);
    Ok(status)
}

#[tauri::command]
pub async fn managed_worker_stop_external<R: Runtime>(
    app: AppHandle<R>,
    worker: tauri::State<'_, ManagedWorker>,
    cancel_jobs: Option<bool>,
) -> Result<ManagedWorkerStatus, String> {
    let bin = resolve_sleap_connect_bin()
        .ok_or_else(|| "sleap-connect is not installed.".to_string())?;
    let cancel = cancel_jobs.unwrap_or(false);

    let (managed_pid, cached_externals) = {
        let guard = worker.0.lock().map_err(|e| e.to_string())?;
        (guard.pid, guard.external_workers.clone())
    };

    let stop_result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        // Prefer fresh `status --json` external workers so custom `--data-dir` /
        // `--ephemeral` workers are targeted accurately without ever touching our
        // own managed worker. Fall back to cached externals if status probe fails.
        let externals = match query_cli_status(&bin) {
            Ok(cli) => partition_cli_workers(cli.workers, managed_pid).1,
            Err(_) => cached_externals,
        };
        let invocations = build_stop_external_invocations(&externals, cancel);
        let mut errors = Vec::new();
        for args in invocations {
            match run_cli_with_timeout(&bin, &args, CLI_STOP_TIMEOUT) {
                Ok((true, _, _)) => {}
                Ok((false, stdout, stderr)) => {
                    let detail = if !stderr.trim().is_empty() {
                        stderr.trim().to_string()
                    } else {
                        stdout.trim().to_string()
                    };
                    errors.push(detail);
                }
                Err(e) => errors.push(e),
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "Failed to stop external CLI worker: {}",
                errors.join("; ")
            ))
        }
    })
    .await
    .map_err(|e| format!("Stop external worker task failed: {e}"))?;

    stop_result?;

    // Clear stale error banner once external worker is stopped and refresh status.
    {
        if let Ok(mut guard) = worker.0.lock() {
            guard.error = None;
        }
    }
    let status = managed_worker_status(app.clone(), worker).await?;
    emit_and_sync_tray(&app, &status);
    Ok(status)
}

#[tauri::command]
pub async fn managed_worker_set_close_to_tray<R: Runtime>(
    app: AppHandle<R>,
    worker: tauri::State<'_, ManagedWorker>,
    enabled: bool,
) -> Result<ManagedWorkerStatus, String> {
    let bin_str = resolve_sleap_connect_bin().map(|p| p.to_string_lossy().into_owned());
    let local_busy = is_local_gpu_busy(&app);
    let status = {
        let mut guard = worker.0.lock().map_err(|e| e.to_string())?;
        guard.close_to_tray = enabled;
        guard.snapshot(bin_str, local_busy)
    };
    emit_and_sync_tray(&app, &status);
    Ok(status)
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_network_scope_maps_valid_and_rejects_unknown() {
        assert_eq!(validate_network_scope("local").unwrap(), "--local-only");
        assert_eq!(validate_network_scope("lan").unwrap(), "--lan");
        assert_eq!(validate_network_scope("remote").unwrap(), "--remote");
        assert_eq!(validate_network_scope("  lan ").unwrap(), "--lan");
        assert!(validate_network_scope("").is_err());
        assert!(validate_network_scope("public").is_err());
        assert!(validate_network_scope("--remote").is_err());
    }

    #[test]
    fn validate_shared_folders_allows_empty_and_dedups_valid_dirs() {
        let base = std::env::temp_dir().join(format!("sleap_mw_folders_{}", std::process::id()));
        let sub = base.join("project_data");
        std::fs::create_dir_all(&sub).unwrap();
        let home = base.join("fake_home");
        std::fs::create_dir_all(&home).unwrap();

        // Empty list is explicitly allowed (--no-auto-share-cwd).
        assert_eq!(validate_shared_folders(&[], Some(&home)).unwrap(), Vec::<String>::new());

        let s1 = sub.to_string_lossy().into_owned();
        let s2 = sub.join(".").to_string_lossy().into_owned();
        let res = validate_shared_folders(&[s1, s2], Some(&home)).unwrap();
        assert_eq!(res.len(), 1);
        assert_eq!(PathBuf::from(&res[0]), canonical_or_normalized(&sub));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validate_shared_folders_rejects_root_home_sensitive_and_missing() {
        let base = std::env::temp_dir().join(format!("sleap_mw_reject_{}", std::process::id()));
        let home = base.join("home");
        let ssh = home.join(".ssh");
        let connect_dir = home.join(".sleap-connect");
        let file = base.join("not_a_dir.txt");
        std::fs::create_dir_all(&ssh).unwrap();
        std::fs::create_dir_all(&connect_dir).unwrap();
        std::fs::write(&file, b"hi").unwrap();

        // Root rejected.
        #[cfg(unix)]
        assert!(validate_shared_folders(&["/".to_string()], Some(&home)).is_err());

        // Home rejected.
        assert!(
            validate_shared_folders(&[home.to_string_lossy().into_owned()], Some(&home)).is_err()
        );

        // Sensitive dotdirs inside home rejected.
        assert!(
            validate_shared_folders(&[ssh.to_string_lossy().into_owned()], Some(&home)).is_err()
        );
        assert!(
            validate_shared_folders(&[connect_dir.to_string_lossy().into_owned()], Some(&home))
                .is_err()
        );

        // Non-directory & non-existent & empty rejected.
        assert!(
            validate_shared_folders(&[file.to_string_lossy().into_owned()], Some(&home)).is_err()
        );
        assert!(
            validate_shared_folders(
                &[base.join("does-not-exist").to_string_lossy().into_owned()],
                Some(&home)
            )
            .is_err()
        );
        assert!(validate_shared_folders(&["   ".to_string()], Some(&home)).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_sleap_connect_bin_prefers_env_then_path_then_tool_dirs() {
        let base = std::env::temp_dir().join(format!("sleap_mw_bin_{}", std::process::id()));
        let env_dir = base.join("env");
        let path_dir = base.join("path");
        let tool_dir = base.join("tool");
        std::fs::create_dir_all(&env_dir).unwrap();
        std::fs::create_dir_all(&path_dir).unwrap();
        std::fs::create_dir_all(&tool_dir).unwrap();

        let env_bin = env_dir.join("custom-sleap-connect");
        let path_bin = path_dir.join("sleap-connect");
        let tool_bin = tool_dir.join("sleap-connect");
        std::fs::write(&env_bin, b"").unwrap();
        std::fs::write(&path_bin, b"").unwrap();
        std::fs::write(&tool_bin, b"").unwrap();

        // 1. Env override wins.
        let r1 = resolve_sleap_connect_bin_with(
            Some(env_bin.to_str().unwrap()),
            &[path_dir.clone()],
            &[tool_dir.clone()],
            "sleap-connect",
        );
        assert_eq!(r1.as_deref(), Some(env_bin.as_path()));

        // 2. PATH wins over tool_dirs when env override unset or missing.
        let r2 = resolve_sleap_connect_bin_with(
            None,
            &[path_dir.clone()],
            &[tool_dir.clone()],
            "sleap-connect",
        );
        assert_eq!(r2.as_deref(), Some(path_bin.as_path()));

        // 3. tool_dirs fallback when PATH lacks it.
        let r3 = resolve_sleap_connect_bin_with(
            Some("/nonexistent/sleap-connect"),
            &[base.join("empty")],
            &[tool_dir.clone()],
            "sleap-connect",
        );
        assert_eq!(r3.as_deref(), Some(tool_bin.as_path()));

        // 4. None when absent everywhere.
        let r4 = resolve_sleap_connect_bin_with(None, &[], &[], "sleap-connect");
        assert_eq!(r4, None);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn parse_ready_file_json_parses_contract_payload() {
        let raw = r#"{
          "pid": 12345,
          "node_id": "abcDEF123",
          "worker_name": "Lab-GPU",
          "address": "ws://127.0.0.1:9631",
          "port": 9631,
          "blob_port": 9632,
          "network_scope": "remote",
          "relay_host": "us.relay.sleap.ai",
          "mode": "managed",
          "shared_folders": ["/data/mice"]
        }"#;
        let parsed = parse_ready_file_json(raw).unwrap();
        assert_eq!(parsed.pid, 12345);
        assert_eq!(parsed.node_id.as_deref(), Some("abcDEF123"));
        assert_eq!(parsed.worker_name.as_deref(), Some("Lab-GPU"));
        assert_eq!(parsed.port, Some(9631));
        assert_eq!(parsed.network_scope.as_deref(), Some("remote"));
        assert_eq!(parsed.relay_host.as_deref(), Some("us.relay.sleap.ai"));
        assert_eq!(parsed.mode.as_deref(), Some("managed"));
        assert_eq!(parsed.shared_folders, vec!["/data/mice"]);

        assert!(parse_ready_file_json("{}").is_err());
        assert!(parse_ready_file_json(r#"{"pid":0}"#).is_err());
    }

    #[test]
    fn parse_status_json_and_partition_external_workers() {
        let raw = r#"{
          "workers": [
            {
              "data_dir": "/Users/alice/.sleap-connect",
              "pid": 1001,
              "hostname": "macbook.local",
              "different_host": false,
              "mode": "managed",
              "background": false,
              "worker_name": "Alice MacBook",
              "node_id": "managed-node",
              "network_scope": "lan",
              "relay_host": null,
              "port": 9631,
              "shared_folders": ["/Users/alice/Data"],
              "paired_devices": [
                {
                  "node_id": "client-1",
                  "name": "iPad",
                  "platform": "web",
                  "app_version": "0.2.0",
                  "paired_at": 1764300000.0,
                  "last_seen_at": 1764300100.0
                }
              ],
              "jobs": { "running": 1, "queued": 2 }
            },
            {
              "data_dir": "/Users/alice/.sleap-connect",
              "pid": 2002,
              "hostname": "macbook.local",
              "different_host": false,
              "mode": "background",
              "background": true,
              "worker_name": "CLI Worker",
              "node_id": "cli-node",
              "network_scope": "remote",
              "relay_host": "us.relay.sleap.ai",
              "port": 9633,
              "shared_folders": [],
              "paired_devices": [],
              "jobs": { "running": 0, "queued": 0 }
            }
          ]
        }"#;
        let parsed = parse_cli_status_json(raw).unwrap();
        assert_eq!(parsed.workers.len(), 2);

        let (ours, externals) = partition_cli_workers(parsed.workers.clone(), Some(1001));
        let ours = ours.expect("should match managed worker pid");
        assert_eq!(ours.pid, 1001);
        assert_eq!(ours.jobs.running, 1);
        assert_eq!(ours.jobs.queued, 2);
        assert_eq!(ours.paired_devices.len(), 1);
        assert_eq!(ours.paired_devices[0].name, "iPad");

        assert_eq!(externals.len(), 1);
        assert_eq!(externals[0].pid, 2002);
        assert_eq!(externals[0].mode, "background");
        assert!(has_local_external_worker(&externals));

        // When no managed pid is tracked, BOTH workers look external.
        let (ours_none, externals_all) = partition_cli_workers(parsed.workers, None);
        assert!(ours_none.is_none());
        assert_eq!(externals_all.len(), 2);
    }

    #[test]
    fn parse_pair_code_json_handles_valid_and_missing_code() {
        let ok = parse_pair_code_json(
            r#"{"code":"sleap1abc123","expires_at":1764300600.5,"node_id":"node-xyz"}"#,
        )
        .unwrap();
        assert_eq!(ok.code, "sleap1abc123");
        assert_eq!(ok.expires_at, Some(1764300600.5));
        assert_eq!(ok.node_id.as_deref(), Some("node-xyz"));

        assert!(parse_pair_code_json(r#"{"expires_at":123}"#).is_err());
        assert!(parse_pair_code_json(r#"{"code":"   "}"#).is_err());
    }

    #[test]
    fn build_serve_args_includes_managed_and_no_auto_share_cwd() {
        let args = build_serve_args(
            Path::new("/tmp/ready.json"),
            "--remote",
            &["/data/a".to_string(), "/data/b".to_string()],
            Some("My Workstation"),
        );
        assert_eq!(
            args,
            vec![
                "serve",
                "--foreground",
                "--managed",
                "--no-auto-share-cwd",
                "--ready-file",
                "/tmp/ready.json",
                "--remote",
                "--worker-name",
                "My Workstation",
                "--share",
                "/data/a",
                "--share",
                "/data/b",
            ]
        );

        let minimal = build_serve_args(Path::new("/tmp/r.json"), "--local-only", &[], Some("  "));
        assert_eq!(
            minimal,
            vec![
                "serve",
                "--foreground",
                "--managed",
                "--no-auto-share-cwd",
                "--ready-file",
                "/tmp/r.json",
                "--local-only",
            ]
        );
    }

    #[test]
    fn log_ring_stays_bounded_at_max_lines() {
        let mut ring = LogRing::default();
        for i in 0..(MAX_LOG_LINES + 35) {
            ring.push(format!("line-{i}"));
        }
        let snap = ring.snapshot();
        assert_eq!(snap.len(), MAX_LOG_LINES);
        assert_eq!(snap.first().map(String::as_str), Some("line-35"));
        assert_eq!(
            snap.last().map(String::as_str),
            Some(format!("line-{}", MAX_LOG_LINES + 34).as_str())
        );
    }

    #[test]
    fn should_hide_to_tray_requires_both_active_state_and_opt_in() {
        assert!(!should_hide_to_tray_state("stopped", false));
        assert!(!should_hide_to_tray_state("stopped", true));
        assert!(!should_hide_to_tray_state("error", true));
        assert!(!should_hide_to_tray_state("running", false));
        assert!(!should_hide_to_tray_state("starting", false));
        assert!(should_hide_to_tray_state("running", true));
        assert!(should_hide_to_tray_state("starting", true));
    }

    #[test]
    fn parse_cli_status_json_handles_explicit_null_optional_fields() {
        let raw = r#"{
          "workers": [
            {
              "data_dir": "/tmp/custom-worker",
              "pid": 3003,
              "hostname": null,
              "different_host": false,
              "mode": "managed",
              "background": false,
              "worker_name": null,
              "node_id": null,
              "network_scope": "local",
              "relay_host": null,
              "port": 9631,
              "shared_folders": null,
              "paired_devices": [
                {
                  "node_id": "-bLOqMJ4bFrRwFgFZas-0gfkqsmzJe-7TCaDz_AT3jY",
                  "name": null,
                  "platform": null,
                  "app_version": null,
                  "paired_at": null,
                  "last_seen_at": null
                }
              ],
              "jobs": { "running": null, "queued": null }
            }
          ]
        }"#;
        let parsed = parse_cli_status_json(raw).expect("null optional fields must deserialize");
        assert_eq!(parsed.workers.len(), 1);
        let w = &parsed.workers[0];
        assert_eq!(w.hostname, "");
        assert_eq!(w.shared_folders, Vec::<String>::new());
        assert_eq!(w.jobs.running, 0);
        assert_eq!(w.jobs.queued, 0);
        assert_eq!(w.paired_devices.len(), 1);
        let d = &w.paired_devices[0];
        assert_eq!(d.node_id, "-bLOqMJ4bFrRwFgFZas-0gfkqsmzJe-7TCaDz_AT3jY");
        assert_eq!(d.name, "");
        assert_eq!(d.platform, "");
        assert_eq!(d.app_version, "");
        assert_eq!(d.paired_at, 0.0);
        assert_eq!(d.last_seen_at, 0.0);
    }

    #[test]
    fn build_revoke_client_args_inserts_double_dash_for_hyphen_node_ids() {
        let key = "-bLOqMJ4bFrRwFgFZas-0gfkqsmzJe-7TCaDz_AT3jY";
        assert_eq!(
            build_revoke_client_args(key),
            vec!["clients", "remove", "--yes", "--", key]
        );
    }

    #[test]
    fn build_stop_external_invocations_targets_each_local_data_dir_and_skips_remote_hosts() {
        let externals = vec![
            ExternalWorkerInfo {
                data_dir: "/tmp/ephemeral-a".into(),
                pid: 101,
                hostname: "local".into(),
                different_host: false,
                mode: "background".into(),
                background: true,
                worker_name: None,
                node_id: None,
                network_scope: None,
                relay_host: None,
                port: None,
                running_jobs: 0,
                queued_jobs: 0,
            },
            // Duplicate data_dir should only be stopped once.
            ExternalWorkerInfo {
                data_dir: "/tmp/ephemeral-a".into(),
                pid: 102,
                hostname: "local".into(),
                different_host: false,
                mode: "background".into(),
                background: true,
                worker_name: None,
                node_id: None,
                network_scope: None,
                relay_host: None,
                port: None,
                running_jobs: 0,
                queued_jobs: 0,
            },
            ExternalWorkerInfo {
                data_dir: "/Users/alice/.sleap-connect".into(),
                pid: 103,
                hostname: "local".into(),
                different_host: false,
                mode: "foreground".into(),
                background: false,
                worker_name: None,
                node_id: None,
                network_scope: None,
                relay_host: None,
                port: None,
                running_jobs: 1,
                queued_jobs: 0,
            },
            // Remote host worker must be ignored.
            ExternalWorkerInfo {
                data_dir: "/nfs/other-host".into(),
                pid: 204,
                hostname: "cluster-node-9".into(),
                different_host: true,
                mode: "background".into(),
                background: true,
                worker_name: None,
                node_id: None,
                network_scope: None,
                relay_host: None,
                port: None,
                running_jobs: 0,
                queued_jobs: 0,
            },
        ];

        assert_eq!(
            build_stop_external_invocations(&externals, false),
            vec![
                vec!["stop", "--data-dir", "/tmp/ephemeral-a", "--json"],
                vec!["stop", "--data-dir", "/Users/alice/.sleap-connect", "--json"],
            ]
        );
        assert_eq!(
            build_stop_external_invocations(&externals, true),
            vec![
                vec!["stop", "--data-dir", "/tmp/ephemeral-a", "--cancel-jobs", "--json"],
                vec![
                    "stop",
                    "--data-dir",
                    "/Users/alice/.sleap-connect",
                    "--cancel-jobs",
                    "--json"
                ],
            ]
        );
        // Empty fallback uses default stop invocation.
        assert_eq!(
            build_stop_external_invocations(&[], false),
            vec![vec!["stop", "--json"]]
        );
        assert_eq!(
            build_stop_external_invocations(&[], true),
            vec![vec!["stop", "--cancel-jobs", "--json"]]
        );
    }
}
