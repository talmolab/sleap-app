//! Native menu-bar / system-tray icon for the Desktop-managed `sleap-connect` worker.
//!
//! Design principles:
//! - Zero menu-bar clutter when idle: the tray icon is created lazily ONLY while
//!   the managed worker is `starting` or `running`, and removed as soon as it stops.
//! - Live menu reflects current activity, network scope / relay host, and paired
//!   device count.
//! - Provides quick actions: Open SLEAP, Copy Pairing Code, Stop Serving, and
//!   Stop Serving & Quit. Both Stop items bring the window forward and hand the
//!   action to the frontend, which runs the one stop path that asks first when
//!   a remote job is running (`requestStopServing` / `quitApp`).
//! - Hide-to-tray is only ever allowed while a tray icon really exists
//!   ([`can_hide_to_tray`]); and the icon is never removed while every window
//!   is hidden — the window is shown first — so the app can't end up serving
//!   with no window and no icon.

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::managed_worker::ManagedWorkerStatus;

/// Stable tray icon id so we update or remove the same icon cleanly.
pub const TRAY_ID: &str = "sleap-managed-worker";

/// Event emitted to the frontend for tray actions handled in the UI (e.g. Copy Pairing Code).
pub const TRAY_ACTION_EVENT: &str = "managed-worker-tray-action";

pub const MENU_STATUS_ID: &str = "tray.status";
pub const MENU_OPEN_ID: &str = "tray.open";
pub const MENU_COPY_PAIR_ID: &str = "tray.copy_pair_code";
pub const MENU_STOP_ID: &str = "tray.stop_serving";
pub const MENU_STOP_QUIT_ID: &str = "tray.stop_and_quit";

/// Stored main window URL so `show_or_recreate_main_window` can rebuild `"main"`
/// with the exact same localhost / app URL if every window was somehow closed.
#[derive(Clone)]
pub struct MainWindowUrl(pub tauri::WebviewUrl);

/// True when the tray icon should be visible (only while the managed worker is active).
pub fn should_show_tray(state: &str) -> bool {
    matches!(state, "starting" | "running")
}

/// Format the disabled status header shown at the top of the tray menu.
pub fn format_tray_status_label(status: &ManagedWorkerStatus) -> String {
    if status.state == "starting" {
        return "SLEAP Worker: Starting…".to_string();
    }
    if status.state == "stopping" {
        return "SLEAP Worker: Stopping…".to_string();
    }
    if status.state != "running" {
        return "SLEAP Worker: Stopped".to_string();
    }

    let activity = if status.running_jobs > 0 {
        let s = if status.running_jobs == 1 { "" } else { "s" };
        if status.queued_jobs > 0 {
            format!("Busy ({} job{}, {} queued)", status.running_jobs, s, status.queued_jobs)
        } else {
            format!("Busy ({} job{})", status.running_jobs, s)
        }
    } else if status.queued_jobs > 0 {
        format!("Queued ({})", status.queued_jobs)
    } else {
        "Idle".to_string()
    };

    let scope = match status.network_scope.as_deref() {
        Some("remote") => match status.relay_host.as_deref().filter(|h| !h.is_empty()) {
            Some(host) => Some(format!("Remote ({host})")),
            None => Some("Remote".to_string()),
        },
        Some("lan") => Some("LAN".to_string()),
        Some("local") => Some("Local".to_string()),
        _ => None,
    };

    let devices = if !status.paired_devices.is_empty() {
        let n = status.paired_devices.len();
        Some(format!("{} device{}", n, if n == 1 { "" } else { "s" }))
    } else {
        None
    };

    let mut parts = vec![activity];
    if let Some(sc) = scope {
        parts.push(sc);
    }
    if let Some(dev) = devices {
        parts.push(dev);
    }

    format!("SLEAP Worker: {}", parts.join(" · "))
}

/// Build the tray context menu for the current worker status.
fn build_tray_menu<R: Runtime>(
    app: &AppHandle<R>,
    status: &ManagedWorkerStatus,
) -> tauri::Result<Menu<R>> {
    let header_label = format_tray_status_label(status);
    let menu = Menu::new(app)?;
    let status_item = MenuItem::with_id(app, MENU_STATUS_ID, &header_label, false, None::<&str>)?;
    let open_item = MenuItem::with_id(app, MENU_OPEN_ID, "Open SLEAP", true, None::<&str>)?;
    let copy_enabled = status.state == "running";
    let copy_item = MenuItem::with_id(
        app,
        MENU_COPY_PAIR_ID,
        "Copy Pairing Code",
        copy_enabled,
        None::<&str>,
    )?;
    let sep = PredefinedMenuItem::separator(app)?;
    let stop_item = MenuItem::with_id(app, MENU_STOP_ID, "Stop Serving", true, None::<&str>)?;
    let stop_quit_item =
        MenuItem::with_id(app, MENU_STOP_QUIT_ID, "Stop Serving & Quit", true, None::<&str>)?;

    menu.append(&status_item)?;
    menu.append(&open_item)?;
    menu.append(&copy_item)?;
    menu.append(&sep)?;
    menu.append(&stop_item)?;
    menu.append(&stop_quit_item)?;
    Ok(menu)
}

/// Show, unminimize, and focus the main window (or recreate it if no windows
/// exist). Returns the label of the window brought forward, and whether it was
/// just created (its page isn't listening for events yet).
pub fn show_or_recreate_main_window<R: Runtime>(app: &AppHandle<R>) -> Option<(String, bool)> {
    let windows = app.webview_windows();
    if let Some(win) = windows.get("main").or_else(|| windows.values().next()) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return Some((win.label().to_string(), false));
    }

    let url = app
        .try_state::<MainWindowUrl>()
        .map(|u| u.0.clone())
        .unwrap_or_else(|| tauri::WebviewUrl::App("index.html".into()));

    if let Ok(win) = tauri::WebviewWindowBuilder::new(app, "main", url)
        .title("SLEAP")
        .inner_size(1280.0, 800.0)
        .min_inner_size(800.0, 600.0)
        .resizable(true)
        .build()
    {
        let _ = win.show();
        let _ = win.set_focus();
        return Some((win.label().to_string(), true));
    }
    None
}

/// Tray actions waiting for a just-created window's page to start listening
/// (it collects them with `managed_worker_take_tray_action` once it does).
#[derive(Default)]
pub struct PendingTrayActions(pub std::sync::Mutex<std::collections::HashMap<String, String>>);

/// The page asks, once its tray listener is up, for an action that arrived
/// before it was (the tray recreated its window).
#[tauri::command]
pub fn managed_worker_take_tray_action<R: Runtime>(
    window: tauri::Window<R>,
    pending: tauri::State<'_, PendingTrayActions>,
) -> Option<String> {
    pending.0.lock().ok()?.remove(window.label())
}

/// Hand a tray action to ONE window — the one just brought forward — so a
/// prompt it triggers (running-job confirmation, quit) appears once, not in
/// every open window.
fn send_tray_action<R: Runtime>(app: &AppHandle<R>, action: &str) {
    match show_or_recreate_main_window(app) {
        Some((label, false)) => {
            let _ = app.emit_to(label.as_str(), TRAY_ACTION_EVENT, action);
        }
        Some((label, true)) => {
            // A new page isn't listening yet: queue it for the page to collect.
            if let Some(pending) = app.try_state::<PendingTrayActions>() {
                if let Ok(mut map) = pending.0.lock() {
                    map.insert(label, action.to_string());
                }
            }
        }
        None => log::warn!("[tray] no window to handle tray action {action}"),
    }
}

/// On Linux the tray needs libayatana-appindicator3 (or the older
/// libappindicator3) at runtime, and the tray backend PANICS if neither can be
/// loaded. Probe with `dlopen` first. Always true elsewhere.
pub fn indicator_library_available() -> bool {
    #[cfg(target_os = "linux")]
    {
        for name in [
            "libayatana-appindicator3.so.1",
            "libappindicator3.so.1",
            "libayatana-appindicator3.so",
            "libappindicator3.so",
        ] {
            let c = std::ffi::CString::new(name).expect("no NUL");
            // SAFETY: probe-load and immediately unload a system library.
            unsafe {
                let h = libc::dlopen(c.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
                if !h.is_null() {
                    libc::dlclose(h);
                    return true;
                }
            }
        }
        false
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

/// Whether the managed-worker tray icon exists (a manager lookup; safe from
/// any thread).
pub fn tray_exists<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.tray_by_id(TRAY_ID).is_some()
}

/// True when closing the last window may hide it instead of quitting: the
/// managed worker is active, the user opted in, AND a tray icon exists to
/// bring the window back (it may have failed to build, e.g. on a Linux
/// desktop without an indicator host).
pub fn can_hide_to_tray<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<crate::managed_worker::ManagedWorker>()
        .is_some_and(|w| w.should_hide_to_tray())
        && app.tray_by_id(TRAY_ID).is_some()
}

fn any_window_visible<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.webview_windows()
        .values()
        .any(|w| w.is_visible().unwrap_or(false))
}

/// Remove the managed-worker tray icon if currently shown.
pub fn remove_tray<R: Runtime>(app: &AppHandle<R>) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(false);
    }
    let _ = app.remove_tray_by_id(TRAY_ID);
}

/// Lazily create/update the tray icon while the managed worker is active,
/// or remove it completely when stopped/error so idle SLEAP has zero tray clutter.
/// Returns whether a tray icon exists afterwards.
pub fn sync_tray<R: Runtime>(app: &AppHandle<R>, status: &ManagedWorkerStatus) -> bool {
    if !should_show_tray(&status.state) {
        if app.tray_by_id(TRAY_ID).is_some() && !any_window_visible(app) {
            // Serving stopped while hidden to the tray: bring the window back
            // before the icon (the only way back to it) goes away.
            let _ = show_or_recreate_main_window(app);
        }
        remove_tray(app);
        return false;
    }

    let menu = match build_tray_menu(app, status) {
        Ok(m) => m,
        Err(e) => {
            log::warn!("[tray] failed to build tray menu: {e}");
            return app.tray_by_id(TRAY_ID).is_some();
        }
    };
    let tooltip = format_tray_status_label(status);

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_menu(Some(menu));
        let _ = tray.set_tooltip(Some(&tooltip));
        let _ = tray.set_visible(true);
        return true;
    }

    // Note: tray menu events are dispatched ONCE from the single global
    // `app.on_menu_event` handler in `lib.rs` (filtering `id.starts_with("tray.")`),
    // NOT via `TrayIconBuilder::on_menu_event`, because Tauri v2 pushes builder
    // menu listeners into a global vec that `remove_tray_by_id` does not prune.
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(&tooltip)
        .show_menu_on_left_click(true);

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    if !indicator_library_available() {
        // Sharing works without a tray; the window just never hides.
        log::warn!("[tray] no AppIndicator library on this system; not creating a tray icon");
        return false;
    }
    // Belt and braces: a tray backend that panics (rather than erroring) must
    // not take the app down — sharing has to keep working without a tray.
    let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| builder.build(app)));
    let built = match built {
        Ok(r) => r,
        Err(_) => {
            log::warn!("[tray] tray icon creation panicked; continuing without a tray");
            return false;
        }
    };
    match built {
        Ok(_) => true,
        Err(e) => {
            // No icon means no way back to a hidden window: can_hide_to_tray()
            // and the frontend (status.tray_available) then refuse to hide.
            log::warn!("[tray] failed to create managed worker tray icon: {e}");
            false
        }
    }
}

/// Handle a click on one of the managed worker tray menu items.
pub fn handle_tray_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    match id {
        MENU_OPEN_ID => {
            let _ = show_or_recreate_main_window(app);
        }
        MENU_COPY_PAIR_ID => send_tray_action(app, "copy-pair-code"),
        // Both stops go through the frontend's single stop path, which checks
        // for running remote jobs and asks before stopping (or quitting). The
        // window comes forward first so that prompt is visible.
        MENU_STOP_ID => send_tray_action(app, "stop-serving"),
        MENU_STOP_QUIT_ID => send_tray_action(app, "stop-and-quit"),
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::managed_worker::PairedDeviceInfo;

    fn sample_status(state: &str) -> ManagedWorkerStatus {
        ManagedWorkerStatus {
            state: state.to_string(),
            pid: Some(42),
            worker_name: Some("Lab Mac".to_string()),
            node_id: Some("node123".to_string()),
            network_scope: Some("lan".to_string()),
            relay_host: None,
            port: Some(9631),
            shared_folders: vec![],
            paired_devices: vec![],
            running_jobs: 0,
            queued_jobs: 0,
            logs: vec![],
            external_workers: vec![],
            orphaned_workers: vec![],
            other_app_workers: vec![],
            error: None,
            status_error: None,
            status_error_kind: None,
            installed: true,
            sleap_connect_bin: Some("/usr/local/bin/sleap-connect".to_string()),
            managed_api: Some(1),
            needs_update: false,
            data_dir: None,
            close_to_tray: false,
            tray_available: false,
            local_gpu_busy: false,
            let_jobs_finish_supported: true,
        }
    }

    #[test]
    fn tray_only_shows_while_starting_or_running() {
        assert!(!should_show_tray("stopped"));
        assert!(!should_show_tray("error"));
        assert!(should_show_tray("starting"));
        assert!(should_show_tray("running"));
    }

    #[test]
    fn status_label_formats_idle_remote_and_busy_devices() {
        assert_eq!(
            format_tray_status_label(&sample_status("starting")),
            "SLEAP Worker: Starting…"
        );
        assert_eq!(
            format_tray_status_label(&sample_status("stopped")),
            "SLEAP Worker: Stopped"
        );
        assert_eq!(
            format_tray_status_label(&sample_status("stopping")),
            "SLEAP Worker: Stopping…"
        );

        let mut remote = sample_status("running");
        remote.network_scope = Some("remote".to_string());
        remote.relay_host = Some("us.relay.sleap.ai".to_string());
        assert_eq!(
            format_tray_status_label(&remote),
            "SLEAP Worker: Idle · Remote (us.relay.sleap.ai)"
        );

        let mut busy = sample_status("running");
        busy.running_jobs = 1;
        busy.paired_devices = vec![
            PairedDeviceInfo {
                node_id: "d1".into(),
                name: "Laptop".into(),
                platform: "tauri".into(),
                app_version: "0.2.0".into(),
                paired_at: 0.0,
                last_seen_at: 0.0,
            },
            PairedDeviceInfo {
                node_id: "d2".into(),
                name: "Browser".into(),
                platform: "web".into(),
                app_version: "0.2.0".into(),
                paired_at: 0.0,
                last_seen_at: 0.0,
            },
        ];
        assert_eq!(
            format_tray_status_label(&busy),
            "SLEAP Worker: Busy (1 job) · LAN · 2 devices"
        );

        busy.running_jobs = 2;
        busy.queued_jobs = 3;
        busy.network_scope = Some("local".to_string());
        assert_eq!(
            format_tray_status_label(&busy),
            "SLEAP Worker: Busy (2 jobs, 3 queued) · Local · 2 devices"
        );
    }
}
