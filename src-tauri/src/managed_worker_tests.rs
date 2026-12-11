//! Tests for `managed_worker.rs`.
//!
//! The pure-helper tests run everywhere. The lifecycle tests (`#[cfg(unix)]`)
//! drive the real supervisor functions against a real child process: a small
//! `/bin/sh` script standing in for `sleap-connect`. Its `serve` writes the
//! ready file (pid, gpu_lock_path, ...) and then `exec sleep`s, so it is a live
//! process the supervisor must spawn, track and kill; every invocation appends
//! its argv to a log, so the tests can check exactly which CLI calls were made
//! (e.g. that no `stop` ever went out without `--data-dir`).

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn scratch(tag: &str) -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "sleap_mw_{tag}_{}_{n}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // Canonical, so paths compare equal to what canonicalize() returns (/private/tmp on macOS).
    std::fs::canonicalize(&dir).unwrap()
}

fn ext(data_dir: &str, pid: u32, mode: &str, different_host: bool) -> ExternalWorkerInfo {
    ExternalWorkerInfo {
        data_dir: data_dir.into(),
        pid,
        hostname: "local".into(),
        different_host,
        mode: mode.into(),
        background: false,
        worker_name: None,
        node_id: None,
        network_scope: None,
        relay_host: None,
        port: None,
        running_jobs: 0,
        queued_jobs: 0,
        parent_pid: None,
    }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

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
fn validate_shared_folders_allows_empty_and_returns_canonical_dedup() {
    let base = scratch("folders");
    let sub = base.join("project_data");
    std::fs::create_dir_all(&sub).unwrap();
    let home = base.join("fake_home");
    std::fs::create_dir_all(&home).unwrap();

    assert_eq!(validate_shared_folders(&[], Some(&home), &[]).unwrap(), Vec::<String>::new());

    let s1 = sub.to_string_lossy().into_owned();
    let s2 = sub.join(".").to_string_lossy().into_owned();
    let s3 = base.join("fake_home").join("..").join("project_data").to_string_lossy().into_owned();
    let res = validate_shared_folders(&[s1, s2, s3], Some(&home), &[]).unwrap();
    // The canonical path is exactly what the worker will share (literal under --managed).
    let canonical = plain_path(std::fs::canonicalize(&sub).unwrap());
    assert_eq!(res, vec![canonical.to_string_lossy().into_owned()]);

    let _ = std::fs::remove_dir_all(&base);
}

// Windows has no such names.
#[cfg(unix)]
#[test]
fn validate_shared_folders_keeps_a_colon_in_a_name() {
    let base = scratch("colon");
    let home = base.join("fake_home");
    std::fs::create_dir_all(&home).unwrap();

    // A folder whose name contains ':' stays one literal path.
    let colon = base.join("mice:2026");
    std::fs::create_dir_all(&colon).unwrap();
    let res = validate_shared_folders(&[colon.to_string_lossy().into_owned()], Some(&home), &[]).unwrap();
    assert_eq!(res, vec![colon.to_string_lossy().into_owned()]);

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn validate_shared_folders_rejects_root_home_ancestors_sensitive_and_missing() {
    let base = scratch("reject");
    let users = base.join("Users");
    let home = users.join("alice");
    let ssh = home.join(".ssh");
    let ssh_sub = ssh.join("keys");
    let connect_dir = home.join(".sleap-connect");
    let gcloud = home.join(".config").join("gcloud");
    let ok = home.join("Data");
    let file = base.join("not_a_dir.txt");
    for d in [&ssh_sub, &connect_dir, &ok, &gcloud] {
        std::fs::create_dir_all(d).unwrap();
    }
    std::fs::write(&file, b"hi").unwrap();
    let s = |p: &Path| p.to_string_lossy().into_owned();

    #[cfg(unix)]
    assert!(validate_shared_folders(&["/".to_string()], Some(&home), &[]).is_err());
    // Home itself, and every ancestor of it.
    assert!(validate_shared_folders(&[s(&home)], Some(&home), &[]).is_err());
    assert!(validate_shared_folders(&[s(&users)], Some(&home), &[])
        .unwrap_err()
        .contains("contains your home folder"));
    assert!(validate_shared_folders(&[s(&base)], Some(&home), &[]).is_err());
    // A symlink that resolves to an ancestor of home is refused too.
    #[cfg(unix)]
    {
        let link = base.join("link_to_users");
        std::os::unix::fs::symlink(&users, &link).unwrap();
        assert!(validate_shared_folders(&[s(&link)], Some(&home), &[]).is_err());
    }
    // Sensitive dot-dirs and anything inside them.
    assert!(validate_shared_folders(&[s(&ssh)], Some(&home), &[]).is_err());
    assert!(validate_shared_folders(&[s(&ssh_sub)], Some(&home), &[]).is_err());
    assert!(validate_shared_folders(&[s(&connect_dir)], Some(&home), &[]).is_err());
    // ...and anything that CONTAINS one: ~/.config exposes ~/.config/gcloud.
    assert!(validate_shared_folders(&[s(&home.join(".config"))], Some(&home), &[]).is_err());
    assert!(validate_shared_folders(&[s(&gcloud)], Some(&home), &[]).is_err());
    // The sensitive folders of the shared ~/.sleap, but not its model cache.
    let (sleap_connect, sleap_app, models) =
        (home.join(".sleap").join("connect"), home.join(".sleap").join("app"), home.join(".sleap").join("models"));
    for d in [&sleap_connect, &sleap_app, &models] {
        std::fs::create_dir_all(d).unwrap();
    }
    assert!(validate_shared_folders(&[s(&sleap_connect)], Some(&home), &[]).is_err());
    assert!(validate_shared_folders(&[s(&sleap_app)], Some(&home), &[]).is_err());
    assert!(validate_shared_folders(&[s(&models)], Some(&home), &[]).is_ok());
    // Wherever $SLEAP_HOME / $SLEAP_CONNECT_HOME put them (passed in).
    let moved = base.join("elsewhere").join("connect");
    std::fs::create_dir_all(moved.join("protocol_v1")).unwrap();
    assert!(validate_shared_folders(&[s(&moved)], Some(&home), &[]).is_ok());
    assert!(validate_shared_folders(&[s(&moved)], Some(&home), &[moved.clone()]).is_err());
    assert!(validate_shared_folders(&[s(&moved.join("protocol_v1"))], Some(&home), &[moved.clone()]).is_err());
    assert!(validate_shared_folders(&[s(&base.join("elsewhere"))], Some(&home), &[moved.clone()]).is_err());
    // Non-directory, non-existent, empty.
    assert!(validate_shared_folders(&[s(&file)], Some(&home), &[]).is_err());
    assert!(validate_shared_folders(&[s(&base.join("nope"))], Some(&home), &[]).is_err());
    assert!(validate_shared_folders(&["   ".to_string()], Some(&home), &[]).is_err());
    // A normal folder inside home is fine.
    assert!(validate_shared_folders(&[s(&ok)], Some(&home), &[]).is_ok());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn is_within_handles_roots_and_sibling_prefixes() {
    assert!(is_within(Path::new("/Users/alice"), Path::new("/Users")));
    assert!(is_within(Path::new("/Users/alice"), Path::new("/")));
    assert!(is_within(Path::new("/Users"), Path::new("/Users/")));
    assert!(!is_within(Path::new("/Users2/alice"), Path::new("/Users")));
    assert!(!is_within(Path::new("/Users"), Path::new("/Users/alice")));
}

#[test]
fn resolve_sleap_connect_bin_prefers_env_then_path_then_tool_dirs() {
    let base = scratch("bin");
    let (env_dir, path_dir, tool_dir) = (base.join("env"), base.join("path"), base.join("tool"));
    for d in [&env_dir, &path_dir, &tool_dir] {
        std::fs::create_dir_all(d).unwrap();
    }
    let env_bin = env_dir.join("custom-sleap-connect");
    let path_bin = path_dir.join("sleap-connect");
    let tool_bin = tool_dir.join("sleap-connect");
    for b in [&env_bin, &path_bin, &tool_bin] {
        std::fs::write(b, b"").unwrap();
    }
    let r = |env: Option<&str>, path: &[PathBuf], tool: &[PathBuf]| {
        resolve_sleap_connect_bin_with(env, path, tool, "sleap-connect")
    };
    assert_eq!(r(Some(env_bin.to_str().unwrap()), &[path_dir.clone()], &[tool_dir.clone()]), Some(env_bin));
    assert_eq!(r(None, &[path_dir.clone()], &[tool_dir.clone()]), Some(path_bin));
    assert_eq!(r(Some("/nonexistent/x"), &[base.join("empty")], &[tool_dir.clone()]), Some(tool_bin));
    assert_eq!(r(None, &[], &[]), None);
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn parse_ready_file_json_parses_contract_payload_with_gpu_lock_path() {
    let raw = r#"{
      "pid": 12345, "node_id": "abcDEF123", "worker_name": "Lab-GPU",
      "address": "ws://127.0.0.1:9631", "port": 9631, "blob_port": 9632,
      "network_scope": "remote", "relay_host": "us.relay.sleap.ai", "mode": "managed",
      "shared_folders": ["/data/mice"], "gpu_lock_path": "/home/a/.sleap-connect/gpu.lock"
    }"#;
    let parsed = parse_ready_file_json(raw).unwrap();
    assert_eq!(parsed.pid, 12345);
    assert_eq!(parsed.node_id.as_deref(), Some("abcDEF123"));
    assert_eq!(parsed.port, Some(9631));
    assert_eq!(parsed.mode.as_deref(), Some("managed"));
    assert_eq!(parsed.shared_folders, vec!["/data/mice"]);
    assert_eq!(parsed.gpu_lock_path.as_deref(), Some("/home/a/.sleap-connect/gpu.lock"));
    assert!(parse_ready_file_json("{}").is_err());
    assert!(parse_ready_file_json(r#"{"pid":0}"#).is_err());
}

#[test]
fn parse_status_json_reads_managed_api_and_fails_on_garbage() {
    let ok = parse_cli_status_json(r#"{"managed_api": 1, "workers": []}"#).unwrap();
    assert_eq!(ok.managed_api, Some(1));
    let old = parse_cli_status_json(r#"{"workers": []}"#).unwrap();
    assert_eq!(old.managed_api, None);
    // Not swallowed: empty or unparseable output is an error, not "no workers".
    assert!(parse_cli_status_json("").is_err());
    assert!(parse_cli_status_json("Traceback (most recent call last):").is_err());
}

#[test]
fn classify_status_error_spots_an_old_cli() {
    // Typer/rich's boxed usage error from a CLI without `--json`.
    let boxed = "sleap-connect status --json failed: Usage: sleap-connect status [OPTIONS]\n\
        Try 'sleap-connect status --help' for help.\n\
        ╭─ Error ──────────────────────╮\n\
        │ No such option: --json       │\n\
        ╰──────────────────────────────╯";
    assert_eq!(classify_status_error(boxed), STATUS_ERROR_CLI_TOO_OLD);
    assert_eq!(
        classify_status_error("sleap-connect status --json failed: Error: No such command 'status'."),
        STATUS_ERROR_CLI_TOO_OLD
    );
    assert_eq!(
        classify_status_error("sleap-connect status --json timed out after 10s"),
        STATUS_ERROR_FAILED
    );
    assert_eq!(classify_status_error("Invalid status JSON: expected value"), STATUS_ERROR_FAILED);
}

#[test]
fn partition_separates_ours_external_and_orphaned_managed() {
    let raw = r#"{ "managed_api": 1, "workers": [
        {"data_dir": "/h/.sleap-connect", "pid": 1001, "mode": "managed", "different_host": false,
         "paired_devices": [{"node_id": "c1", "name": "iPad"}], "jobs": {"running": 1, "queued": 2},
         "gpu_hold": true},
        {"data_dir": "/h/eph", "pid": 2002, "mode": "background", "background": true},
        {"data_dir": "/h/.sleap-connect-old", "pid": 3003, "mode": "managed"},
        {"data_dir": "/nfs/x", "pid": 4004, "mode": "managed", "different_host": true}
    ]}"#;
    let parsed = parse_cli_status_json(raw).unwrap();
    let parts = partition_cli_workers(parsed.workers.clone(), Some(1001));
    let ours = parts.ours.expect("our pid");
    assert_eq!((ours.pid, ours.jobs.running, ours.jobs.queued), (1001, 1, 2));
    assert!(ours.gpu_hold);
    assert_eq!(ours.paired_devices[0].name, "iPad");
    assert_eq!(parts.external.iter().map(|w| w.pid).collect::<Vec<_>>(), vec![2002, 4004]);
    // A local --managed worker that isn't our child is left over, not "an external CLI worker".
    assert_eq!(parts.orphaned.iter().map(|w| w.pid).collect::<Vec<_>>(), vec![3003]);

    // With no child of our own, a local managed worker is orphaned.
    let none = partition_cli_workers(parsed.workers, None);
    assert!(none.ours.is_none());
    assert_eq!(none.orphaned.iter().map(|w| w.pid).collect::<Vec<_>>(), vec![1001, 3003]);
}

#[test]
fn managed_workers_of_another_live_app_are_not_called_left_over() {
    let raw = r#"{ "managed_api": 1, "workers": [
        {"data_dir": "/a", "pid": 11, "mode": "managed", "parent_pid": 500},
        {"data_dir": "/b", "pid": 12, "mode": "managed", "parent_pid": 501},
        {"data_dir": "/c", "pid": 13, "mode": "managed"},
        {"data_dir": "/d", "pid": 14, "mode": "managed", "parent_pid": 999}
    ]}"#;
    let workers = parse_cli_status_json(raw).unwrap().workers;
    // 500 is alive (another SLEAP); 501 is dead; 999 is us; 13 predates parent_pid.
    let alive = |p: u32| p == 500 || p == 999;
    let parts = partition_cli_workers_with(workers, None, 999, &alive);
    assert_eq!(parts.other_app.iter().map(|w| w.pid).collect::<Vec<_>>(), vec![11]);
    assert_eq!(parts.orphaned.iter().map(|w| w.pid).collect::<Vec<_>>(), vec![12, 13, 14]);
    assert_eq!(parts.other_app[0].parent_pid, Some(500));
}

#[test]
fn gpu_lock_path_must_be_gpu_hold_json_in_the_known_data_dir() {
    let base = scratch("lockpath");
    let data = base.join("data");
    let elsewhere = base.join("elsewhere");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::create_dir_all(&elsewhere).unwrap();
    let d = data.to_string_lossy().into_owned();
    let good = data.join(GPU_LOCK_FILENAME);
    assert_eq!(
        validate_gpu_lock_path(Some(good.to_str().unwrap()), Some(&d)).unwrap(),
        std::fs::canonicalize(&data).unwrap().join(GPU_LOCK_FILENAME)
    );
    // Any other file, directory, relative path, or unknown data dir is refused.
    let bad = [
        data.join("other.json"),
        elsewhere.join(GPU_LOCK_FILENAME),
        base.join(".bashrc"),
        PathBuf::from("gpu_hold.json"),
        data.join("..").join("elsewhere").join(GPU_LOCK_FILENAME),
    ];
    for b in &bad {
        assert!(validate_gpu_lock_path(Some(b.to_str().unwrap()), Some(&d)).is_err(), "{b:?}");
    }
    assert!(validate_gpu_lock_path(None, Some(&d)).is_err());
    assert!(validate_gpu_lock_path(Some(good.to_str().unwrap()), None).is_err());
    #[cfg(unix)]
    {
        // A data-dir symlink pointing elsewhere doesn't sneak a path through.
        let link = base.join("link");
        std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
        let via = link.join(GPU_LOCK_FILENAME);
        assert!(validate_gpu_lock_path(Some(via.to_str().unwrap()), Some(&d)).is_err());
    }
    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn ready_dir_is_private_and_ready_files_must_be_plain_files() {
    use std::os::unix::fs::PermissionsExt;
    let base = scratch("private");
    let dir = base.join("ready");
    ensure_private_dir(&dir).unwrap();
    assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
    // A symlink in place of the directory is refused.
    let link = base.join("ready-link");
    std::os::unix::fs::symlink(&dir, &link).unwrap();
    assert!(ensure_private_dir(&link).is_err());
    // Ready file: a regular file we own is read; a symlink to one is not.
    let real = dir.join("ready.json");
    std::fs::write(&real, r#"{"pid": 5}"#).unwrap();
    assert!(read_ready_file(&real).is_some());
    let sym = dir.join("ready-sym.json");
    std::os::unix::fs::symlink(&real, &sym).unwrap();
    assert!(read_ready_file(&sym).is_none());
    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn gpu_lock_is_never_written_through_a_symlink() {
    let base = scratch("locksym");
    let victim = base.join("victim.txt");
    std::fs::write(&victim, "precious").unwrap();
    let lock = base.join(GPU_LOCK_FILENAME);
    std::os::unix::fs::symlink(&victim, &lock).unwrap();
    assert!(write_gpu_lock(&lock, std::process::id(), "training", unix_now()).is_err());
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), "precious");
    assert!(read_gpu_lock(&lock).is_none(), "a symlinked lock is ignored");
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn parse_cli_status_json_handles_explicit_null_optional_fields() {
    let raw = r#"{"workers": [{
      "data_dir": "/tmp/custom", "pid": 3003, "hostname": null, "different_host": false,
      "mode": "managed", "background": false, "worker_name": null, "node_id": null,
      "network_scope": "local", "relay_host": null, "port": 9631, "shared_folders": null,
      "paired_devices": [{"node_id": "-bLOq", "name": null, "platform": null,
        "app_version": null, "paired_at": null, "last_seen_at": null}],
      "jobs": {"running": null, "queued": null}, "gpu_hold": null }]}"#;
    let parsed = parse_cli_status_json(raw).unwrap();
    let w = &parsed.workers[0];
    assert_eq!(w.hostname, "");
    assert!(w.shared_folders.is_empty());
    assert_eq!((w.jobs.running, w.jobs.queued), (0, 0));
    assert!(!w.gpu_hold);
    assert_eq!(w.paired_devices[0].name, "");
}

#[test]
fn parse_pair_code_json_handles_valid_and_missing_code() {
    let ok = parse_pair_code_json(r#"{"code":"sleap1abc","expires_at":1.5,"node_id":"n"}"#).unwrap();
    assert_eq!(ok.code, "sleap1abc");
    // sleap-connect 0.1's one pairing code, as `pair --json` prints it, passes through untouched.
    let code = "sleap-ambnhbkzq6yvvdngys4qg7rv2ukva2yy2kjvdyawy56r4sab5as4kkl7id4tzvdzz3ncuusa5bbw4xl7imyam3ibar7qaaabewp4tkq";
    let raw = format!(r#"{{"node_id":"n","addrs":[],"secret":"s","expires_at":1765229000.5,"code":"{code}"}}"#);
    let new = parse_pair_code_json(&raw).unwrap();
    assert_eq!(new.code, code);
    assert_eq!(new.expires_at, Some(1765229000.5));
    assert!(parse_pair_code_json(r#"{"expires_at":123}"#).is_err());
    assert!(parse_pair_code_json(r#"{"code":"   "}"#).is_err());
}

#[test]
fn build_serve_args_passes_parent_pid_managed_and_literal_shares() {
    let args = build_serve_args(
        Path::new("/tmp/ready.json"),
        "--local-only",
        &["/data/a".to_string(), "/data/b:labels".to_string()],
        Some("My Workstation"),
        4242,
    );
    assert_eq!(
        args,
        vec![
            "serve", "--foreground", "--managed", "--no-auto-share-cwd",
            "--ready-file", "/tmp/ready.json", "--parent-pid", "4242", "--local-only",
            "--worker-name", "My Workstation",
            "--share", "/data/a", "--share", "/data/b:labels",
        ]
    );
    let minimal = build_serve_args(Path::new("/tmp/r.json"), "--lan", &[], Some("  "), 1);
    assert_eq!(
        minimal,
        vec![
            "serve", "--foreground", "--managed", "--no-auto-share-cwd",
            "--ready-file", "/tmp/r.json", "--parent-pid", "1", "--lan",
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
    assert_eq!(ring.tail(2), format!("line-{} | line-{}", MAX_LOG_LINES + 33, MAX_LOG_LINES + 34));
}

#[test]
fn should_hide_to_tray_requires_both_active_state_and_opt_in() {
    assert!(!should_hide_to_tray_state("stopped", true));
    assert!(!should_hide_to_tray_state("stopping", true));
    assert!(!should_hide_to_tray_state("error", true));
    assert!(!should_hide_to_tray_state("running", false));
    assert!(should_hide_to_tray_state("running", true));
    assert!(should_hide_to_tray_state("starting", true));
}

#[test]
fn revoke_args_insert_double_dash_and_target_the_data_dir() {
    let key = "-bLOqMJ4bFrRwFgFZas-0gfkqsmzJe-7TCaDz_AT3jY";
    assert_eq!(build_revoke_client_args(key, None), vec!["clients", "remove", "--yes", "--", key]);
    assert_eq!(
        build_revoke_client_args(key, Some("/h/.sleap-connect")),
        vec!["clients", "--data-dir", "/h/.sleap-connect", "remove", "--yes", "--", key]
    );
}

#[test]
fn stop_invocations_are_always_targeted_and_never_bare() {
    let externals = vec![
        ext("/tmp/eph-a", 101, "background", false),
        ext("/tmp/eph-a", 102, "background", false), // same dir: once
        ext("/Users/alice/.sleap-connect", 103, "foreground", false),
        ext("/nfs/other-host", 204, "background", true), // other host: skipped
        ext("  ", 305, "foreground", false),             // unknown dir: skipped, never bare
    ];
    assert_eq!(
        build_stop_external_invocations(&externals, false),
        vec![
            vec!["stop", "--data-dir", "/tmp/eph-a", "--json"],
            vec!["stop", "--data-dir", "/Users/alice/.sleap-connect", "--json"],
        ]
    );
    assert_eq!(
        build_stop_external_invocations(&externals[..1], true),
        vec![vec!["stop", "--data-dir", "/tmp/eph-a", "--cancel-jobs", "--json"]]
    );
    // Nothing known → nothing issued (the first draft fell back to a bare `stop`,
    // which targets the default data dir = this app's own worker).
    assert!(build_stop_external_invocations(&[], false).is_empty());
    assert!(build_stop_external_invocations(&externals[4..], true).is_empty());
}

#[test]
fn usage_error_exit_reads_as_too_old_not_a_crash() {
    let m = early_exit_message(Some(2), "exit code 2", "Error: No such option: --parent-pid");
    assert!(m.contains("rejected the arguments") && m.contains("too old"), "{m}");
    assert!(m.contains("--parent-pid"), "{m}");
    let crash = early_exit_message(Some(7), "exit code 7", "boom");
    assert_eq!(crash, "sleap-connect exited before becoming ready (exit code 7): boom");
}

#[test]
fn classify_gpu_job_uses_explicit_kind_then_sleap_nn_subcommand() {
    let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(classify_gpu_job(Some("training"), "x", &[]).unwrap(), Some("training"));
    assert_eq!(classify_gpu_job(Some("inference"), "x", &[]).unwrap(), Some("inference"));
    assert!(classify_gpu_job(Some("mining"), "x", &[]).is_err());
    assert_eq!(classify_gpu_job(None, "sleap-nn", &a(&["train", "--config-name", "c"])).unwrap(), Some("training"));
    assert_eq!(classify_gpu_job(None, "/u/bin/sleap-nn", &a(&["track"])).unwrap(), Some("inference"));
    assert_eq!(classify_gpu_job(None, "sleap-nn.exe", &a(&["predict"])).unwrap(), Some("inference"));
    // TensorRT/ONNX export uses the GPU too.
    assert_eq!(classify_gpu_job(None, "sleap-nn", &a(&["export"])).unwrap(), Some("inference"));
    assert_eq!(classify_gpu_job(None, "sleap-nn", &a(&["--version"])).unwrap(), None);
    assert_eq!(classify_gpu_job(None, "python", &a(&["-c", "train"])).unwrap(), None);
}

#[test]
fn gpu_lock_write_is_atomic_json_and_release_only_removes_our_own() {
    let dir = scratch("lock");
    let lock = dir.join("gpu.lock");
    let me = std::process::id();
    assert!(write_gpu_lock(&lock, me, "training", 1700).unwrap());
    let info = read_gpu_lock(&lock).unwrap();
    assert_eq!(info, GpuLockInfo { pid: me, kind: "training".into(), started_at: 1700 });
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&lock).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "lock must be owner-only");
    }
    // No temp files left behind.
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

    // A lock held by another LIVE process is left alone, and not removed by us.
    let mut other = Command::new("sleep").arg("30").spawn().unwrap();
    let other_pid = other.id();
    std::fs::write(&lock, format!(r#"{{"pid": {other_pid}, "kind": "inference", "started_at": 1}}"#)).unwrap();
    assert!(!gpu_lock_is_stale(&read_gpu_lock(&lock).unwrap()));
    assert!(!write_gpu_lock(&lock, me, "training", 2).unwrap());
    remove_gpu_lock_if_ours(&lock, me);
    assert_eq!(read_gpu_lock(&lock).unwrap().pid, other_pid);

    // Once that process is dead the lock is stale: ignored, and replaced.
    let _ = other.kill();
    let _ = other.wait();
    assert!(gpu_lock_is_stale(&read_gpu_lock(&lock).unwrap()));
    assert!(write_gpu_lock(&lock, me, "inference", 3).unwrap());
    assert_eq!(read_gpu_lock(&lock).unwrap().pid, me);
    remove_gpu_lock_if_ours(&lock, me);
    assert!(!lock.exists());
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// Lifecycle tests against a real child process (Unix)
// ---------------------------------------------------------------------------

#[cfg(unix)]
mod lifecycle {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Mutex as StdMutex;

    /// A fake `sleap-connect` in its own scratch dir. Control files in `dir`
    /// steer it: `ready_delay` (seconds before writing the ready file),
    /// `exit_before_ready`, `status.json` (replaces the default status output),
    /// `status_fail`, `stop_hang` (seconds `stop` takes), `lock_path` (what the
    /// ready file announces as gpu_lock_path). By default `status --json` lists
    /// the running fake worker with data dir `<dir>/data`.
    struct FakeWorker {
        dir: PathBuf,
        bin: PathBuf,
        log: PathBuf,
        lock: PathBuf,
        data_dir: PathBuf,
    }

    impl FakeWorker {
        fn new(tag: &str) -> Self {
            let dir = scratch(tag);
            let bin = dir.join("sleap-connect");
            let log = dir.join("calls.log");
            let lock = dir.join("data").join(GPU_LOCK_FILENAME);
            let data_dir = dir.join("data");
            std::fs::create_dir_all(&data_dir).unwrap();
            let d = dir.display();
            let script = format!(
                r#"#!/bin/sh
echo "$*" >> "{d}/calls.log"
case "$1" in
  serve)
    ready=""; prev=""
    for a in "$@"; do
      if [ "$prev" = "--ready-file" ]; then ready="$a"; fi
      prev="$a"
    done
    if [ -f "{d}/ready_delay" ]; then sleep "$(cat "{d}/ready_delay")"; fi
    if [ -f "{d}/exit_before_ready" ]; then echo "fake worker: boom" >&2; exit 7; fi
    echo $$ > "{d}/worker.pid"
    lock="{d}/data/gpu_hold.json"
    if [ -f "{d}/lock_path" ]; then lock="$(cat "{d}/lock_path")"; fi
    if [ "$lock" = "none" ]; then lockjson=""; else lockjson=", \"gpu_lock_path\": \"$lock\""; fi
    printf '{{"pid": %s, "node_id": "fake-node", "network_scope": "local", "mode": "managed", "shared_folders": []%s}}' "$$" "$lockjson" > "$ready.tmp"
    mv "$ready.tmp" "$ready"
    exec sleep 300
    ;;
  status)
    if [ -f "{d}/status_fail" ]; then echo "fake status failure" >&2; exit 2; fi
    if [ -f "{d}/status.json" ]; then cat "{d}/status.json"; exit 0; fi
    if [ -f "{d}/worker.pid" ] && kill -0 "$(cat "{d}/worker.pid")" 2>/dev/null; then
      printf '{{"managed_api": 1, "workers": [{{"data_dir": "{d}/data", "pid": %s, "mode": "managed", "different_host": false, "jobs": {{"running": 0, "queued": 0}}}}]}}' "$(cat "{d}/worker.pid")"
    else
      echo '{{"managed_api": 1, "workers": []}}'
    fi
    ;;
  stop)
    if [ -f "{d}/stop_hang" ]; then sleep "$(cat "{d}/stop_hang")"; fi
    echo '{{"stopped": []}}' ;;
  pair) echo '{{"code": "sleap-fake", "expires_at": 1, "node_id": "fake-node"}}' ;;
esac
"#
            );
            std::fs::write(&bin, script).unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            Self { dir, bin, log, lock, data_dir }
        }

        fn env(&self) -> WorkerEnv {
            WorkerEnv {
                bin: Some(self.bin.clone()),
                app_pid: std::process::id(),
                home: Some(self.dir.join("home")),
                sensitive_dirs: Vec::new(),
                ready_dir: self.dir.clone(),
                startup_timeout: Duration::from_secs(10),
                stop_grace: Duration::from_secs(3),
            }
        }

        fn set(&self, name: &str, body: &str) {
            std::fs::write(self.dir.join(name), body).unwrap();
        }

        /// `status --json` lists our worker (by pid) with `running` jobs.
        fn report_ours(&self, pid: u32, running: u32) {
            self.set(
                "status.json",
                &format!(
                    r#"{{"managed_api": 1, "workers": [{{"data_dir": "{}", "pid": {pid},
                       "mode": "managed", "different_host": false,
                       "jobs": {{"running": {running}, "queued": 0}}}}]}}"#,
                    self.data_dir.display()
                ),
            );
        }

        fn calls(&self) -> Vec<String> {
            std::fs::read_to_string(&self.log)
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        }
    }

    impl Drop for FakeWorker {
        fn drop(&mut self) {
            if let Ok(pid) = std::fs::read_to_string(self.dir.join("worker.pid")) {
                if let Ok(pid) = pid.trim().parse::<i32>() {
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn quiet(_: &ManagedWorkerStatus) {}

    fn req() -> StartRequest {
        StartRequest {
            network_scope: "local".into(),
            shared_folders: vec![],
            worker_name: None,
        }
    }

    /// Exited (and reaped) — not merely a zombie.
    fn gone(pid: u32) -> bool {
        !pid_alive(pid)
    }

    fn wait_until(timeout: Duration, mut f: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if f() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        f()
    }

    fn assert_no_untargeted_stop(fake: &FakeWorker) {
        for call in fake.calls() {
            if call.starts_with("stop") {
                assert!(call.contains("--data-dir "), "untargeted stop issued: {call:?}");
            }
        }
    }

    #[test]
    fn start_passes_parent_pid_and_stop_kills_the_child() {
        let fake = FakeWorker::new("stop");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let status = start_blocking(&worker, &env, &req(), &quiet).unwrap();
        assert_eq!(status.state, STATE_RUNNING);
        let pid = status.pid.unwrap();
        assert!(pid_alive(pid));

        let serve = fake.calls().into_iter().find(|c| c.starts_with("serve")).unwrap();
        assert!(serve.contains(&format!("--parent-pid {}", std::process::id())), "{serve}");
        assert!(serve.contains("--managed") && serve.contains("--no-auto-share-cwd"));

        let stopped = stop_blocking(&worker, &env, false, &quiet);
        assert_eq!(stopped.state, STATE_STOPPED);
        assert!(gone(pid), "worker still alive after stop");
        assert_no_untargeted_stop(&fake);
    }

    #[test]
    fn teardown_during_starting_kills_the_child() {
        let fake = FakeWorker::new("teardown");
        fake.set("ready_delay", "5");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let (w2, env2) = (worker.clone(), env.clone());
        let starter = std::thread::spawn(move || start_blocking(&w2, &env2, &req(), &quiet));

        // The child is reachable from the shared state while still starting.
        let mut spawn_pid = 0;
        assert!(wait_until(Duration::from_secs(5), || {
            let g = worker.lock();
            if let Some(mc) = g.child.as_ref() {
                spawn_pid = mc.spawn_pid;
            }
            spawn_pid != 0
        }));
        assert_eq!(worker.lock().state, STATE_STARTING);
        assert!(pid_alive(spawn_pid));

        teardown_blocking(&worker, &env);
        assert!(gone(spawn_pid), "starting worker survived teardown");
        let res = starter.join().unwrap();
        assert_eq!(res.unwrap_err(), START_CANCELLED);
        assert_eq!(worker.lock().state, STATE_STOPPED);
        assert!(!fake.dir.join("worker.pid").exists(), "worker got as far as ready");
    }

    #[test]
    fn stop_during_starting_kills_the_child() {
        let fake = FakeWorker::new("stopstart");
        fake.set("ready_delay", "5");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let (w2, env2) = (worker.clone(), env.clone());
        let starter = std::thread::spawn(move || start_blocking(&w2, &env2, &req(), &quiet));
        let mut spawn_pid = 0;
        assert!(wait_until(Duration::from_secs(5), || {
            spawn_pid = worker.lock().child.as_ref().map(|c| c.spawn_pid).unwrap_or(0);
            spawn_pid != 0
        }));
        let status = stop_blocking(&worker, &env, false, &quiet);
        assert_eq!(status.state, STATE_STOPPED);
        assert!(gone(spawn_pid));
        assert!(starter.join().unwrap().is_err());
    }

    #[test]
    fn second_concurrent_start_is_refused() {
        let fake = FakeWorker::new("concurrent");
        fake.set("ready_delay", "1");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let (w, e, b) = (worker.clone(), env.clone(), barrier.clone());
                std::thread::spawn(move || {
                    b.wait();
                    start_blocking(&w, &e, &req(), &quiet)
                })
            })
            .collect();
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let oks = results.iter().filter(|r| r.is_ok()).count();
        assert_eq!(oks, 1, "{results:?}");
        let err = results.iter().find_map(|r| r.as_ref().err()).unwrap();
        assert!(err.contains("already running"), "{err}");
        // Exactly one worker process was ever spawned.
        assert_eq!(fake.calls().iter().filter(|c| c.starts_with("serve")).count(), 1);
        stop_blocking(&worker, &env, false, &quiet);
    }

    #[test]
    fn start_refuses_old_worker_and_failing_status_fails_closed() {
        let fake = FakeWorker::new("api");
        let worker = ManagedWorker::default();
        let env = fake.env();

        fake.set("status.json", r#"{"workers": []}"#); // no managed_api
        let err = start_blocking(&worker, &env, &req(), &quiet).unwrap_err();
        assert!(err.contains("needs updating"), "{err}");
        let snap = worker.snapshot(&env);
        assert!(snap.needs_update);
        assert_eq!(snap.state, STATE_ERROR);

        std::fs::remove_file(fake.dir.join("status.json")).unwrap();
        fake.set("status_fail", "");
        let err = start_blocking(&worker, &env, &req(), &quiet).unwrap_err();
        assert!(err.contains("needs updating") && err.contains("fake status failure"), "{err}");
        assert!(worker.snapshot(&env).status_error.is_some());

        // Neither attempt spawned a worker.
        assert!(!fake.calls().iter().any(|c| c.starts_with("serve")));
    }

    #[test]
    fn start_refuses_external_and_reports_orphaned_managed_workers() {
        let fake = FakeWorker::new("others");
        let worker = ManagedWorker::default();
        let env = fake.env();

        fake.set(
            "status.json",
            r#"{"managed_api": 1, "workers": [{"data_dir": "/x/.sleap-connect", "pid": 77,
               "mode": "managed", "different_host": false}]}"#,
        );
        let err = start_blocking(&worker, &env, &req(), &quiet).unwrap_err();
        assert!(err.contains("earlier SLEAP session"), "{err}");
        let snap = worker.snapshot(&env);
        assert_eq!(snap.orphaned_workers.len(), 1);
        assert!(snap.external_workers.is_empty());

        fake.set(
            "status.json",
            r#"{"managed_api": 1, "workers": [{"data_dir": "/x/cli", "pid": 78,
               "mode": "foreground", "different_host": false}]}"#,
        );
        let err = start_blocking(&worker, &env, &req(), &quiet).unwrap_err();
        assert!(err.contains("Another sleap-connect worker"), "{err}");
        assert!(!fake.calls().iter().any(|c| c.starts_with("serve")));

        // Stopping them is targeted by data dir.
        stop_others_blocking(&worker, &env, OtherWorkers::External, false).unwrap();
        fake.set(
            "status.json",
            r#"{"managed_api": 1, "workers": [{"data_dir": "/x/.sleap-connect", "pid": 77,
               "mode": "managed", "different_host": false}]}"#,
        );
        stop_others_blocking(&worker, &env, OtherWorkers::Orphaned, false).unwrap();
        let stops: Vec<_> = fake.calls().into_iter().filter(|c| c.starts_with("stop")).collect();
        assert_eq!(stops, vec!["stop --data-dir /x/cli --json", "stop --data-dir /x/.sleap-connect --json"]);
    }

    #[test]
    fn stop_others_with_unknown_data_dir_issues_no_stop() {
        let fake = FakeWorker::new("unknown");
        let worker = ManagedWorker::default();
        let env = fake.env();
        fake.set(
            "status.json",
            r#"{"managed_api": 1, "workers": [{"data_dir": "", "pid": 79, "mode": "foreground"}]}"#,
        );
        let err = stop_others_blocking(&worker, &env, OtherWorkers::External, true).unwrap_err();
        assert!(err.contains("--data-dir"), "{err}");
        assert!(!fake.calls().iter().any(|c| c.starts_with("stop")));
    }

    #[test]
    fn cancel_on_stop_targets_our_data_dir_or_issues_nothing() {
        // Data dir known (learned from status --json by the worker's pid).
        let fake = FakeWorker::new("cancel");
        let worker = ManagedWorker::default();
        let env = fake.env();
        fake.set("ready_delay", "0.3");
        let (w2, env2) = (worker.clone(), env.clone());
        let starter = std::thread::spawn(move || start_blocking(&w2, &env2, &req(), &quiet));
        // Publish our pid in status before the post-ready probe runs.
        assert!(wait_until(Duration::from_secs(5), || fake.dir.join("worker.pid").exists()));
        let pid: u32 = std::fs::read_to_string(fake.dir.join("worker.pid")).unwrap().trim().parse().unwrap();
        fake.report_ours(pid, 1);
        starter.join().unwrap().unwrap();
        // The post-ready probe may have run before our status file was written
        // (the fake's own status has the data dir, but no jobs): ask again.
        let status = refresh_blocking(&worker, &env);
        assert_eq!(status.data_dir.as_deref(), Some(fake.data_dir.to_str().unwrap()));
        assert_eq!(status.running_jobs, 1);

        let stopped = stop_blocking(&worker, &env, true, &quiet);
        assert!(stopped.error.is_none(), "{:?}", stopped.error);
        assert!(gone(pid));
        let expected = format!("stop --data-dir {} --cancel-jobs --json", fake.data_dir.display());
        assert!(fake.calls().contains(&expected), "{:?}", fake.calls());
        assert_no_untargeted_stop(&fake);

        // Data dir unknown at stop time (lost, and status no longer lists our
        // pid): no stop goes out at all, the worker is still stopped, and the
        // user is told jobs weren't cancelled.
        let fake = FakeWorker::new("cancel_unknown");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let status = start_blocking(&worker, &env, &req(), &quiet).unwrap();
        let pid = status.pid.unwrap();
        worker.lock().data_dir = None;
        fake.set("status.json", r#"{"managed_api": 1, "workers": []}"#);
        let stopped = stop_blocking(&worker, &env, true, &quiet);
        assert!(gone(pid));
        assert!(stopped.error.as_deref().unwrap_or("").contains("not cancelled"));
        assert!(!fake.calls().iter().any(|c| c.starts_with("stop")), "{:?}", fake.calls());
    }

    #[test]
    fn worker_exiting_before_ready_reports_its_output() {
        let fake = FakeWorker::new("early");
        fake.set("exit_before_ready", "");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let err = start_blocking(&worker, &env, &req(), &quiet).unwrap_err();
        assert!(err.contains("exit code 7"), "{err}");
        assert!(err.contains("boom"), "{err}");
        assert_eq!(worker.lock().state, STATE_ERROR);
        assert!(worker.lock().child.is_none());
    }

    #[test]
    fn gpu_lock_follows_local_jobs_and_remote_jobs_refuse_local_ones() {
        let fake = FakeWorker::new("gpulock");
        let worker = ManagedWorker::default();
        let env = fake.env();

        // A lock left by a crashed earlier SLEAP (dead pid) is cleared at ready.
        {
            let mut dead = Command::new("true").spawn().unwrap();
            let dead_pid = dead.id();
            dead.wait().unwrap();
            std::fs::write(&fake.lock, format!(r#"{{"pid": {dead_pid}, "kind": "training", "started_at": 1}}"#)).unwrap();
            let pid = start_blocking(&worker, &env, &req(), &quiet).unwrap().pid.unwrap();
            assert!(!fake.lock.exists(), "stale lock survived a new start");
            stop_blocking(&worker, &env, false, &quiet);
            assert!(gone(pid));
        }

        // A local job before sharing starts: no lock path known yet, no file.
        let early = begin_local_gpu_job(&worker, &env, "training").unwrap();
        assert!(!fake.lock.exists());
        // Sharing starts while it runs: the lock is written at ready.
        let status = start_blocking(&worker, &env, &req(), &quiet).unwrap();
        let pid = status.pid.unwrap();
        let info = read_gpu_lock(&fake.lock).expect("lock written at ready");
        assert_eq!((info.pid, info.kind.as_str()), (std::process::id(), "training"));
        // started_at is the lock's creation time (the worker compares it with
        // the holder's process start time to spot a reused pid).
        assert!(unix_now().abs_diff(info.started_at) <= 5, "{info:?}");
        assert!(status.local_gpu_busy);
        drop(early);
        assert!(!fake.lock.exists(), "lock not removed when the local job ended");

        // Worker idle → a local job starts and holds the lock until it ends.
        fake.report_ours(pid, 0);
        let job = begin_local_gpu_job(&worker, &env, "inference").unwrap();
        assert_eq!(read_gpu_lock(&fake.lock).unwrap().kind, "inference");
        drop(job);
        assert!(!fake.lock.exists());

        // Worker running a remote job → local job refused, and no lock left behind.
        fake.report_ours(pid, 1);
        let err = begin_local_gpu_job(&worker, &env, "training").err().unwrap();
        assert!(err.contains("running 1 job for SLEAP Connect"), "{err}");
        assert!(!fake.lock.exists());
        assert!(!worker.snapshot(&env).local_gpu_busy);

        // Can't check → refused too (fails closed).
        fake.set("status_fail", "");
        assert!(begin_local_gpu_job(&worker, &env, "training").is_err());
        assert!(!fake.lock.exists());
        std::fs::remove_file(fake.dir.join("status_fail")).unwrap();

        // A stale lock (dead holder) doesn't block us: it is replaced, then removed.
        fake.report_ours(pid, 0);
        let mut dead = Command::new("true").spawn().unwrap();
        let dead_pid = dead.id();
        dead.wait().unwrap();
        std::fs::write(&fake.lock, format!(r#"{{"pid": {dead_pid}, "kind": "training", "started_at": 1}}"#)).unwrap();
        let job = begin_local_gpu_job(&worker, &env, "training").unwrap();
        assert_eq!(read_gpu_lock(&fake.lock).unwrap().pid, std::process::id());
        drop(job);
        assert!(!fake.lock.exists());

        // A local job outliving the worker keeps its lock until the job ends.
        let job = begin_local_gpu_job(&worker, &env, "training").unwrap();
        stop_blocking(&worker, &env, false, &quiet);
        assert!(fake.lock.exists(), "lock dropped while the local job still runs");
        drop(job);
        assert!(!fake.lock.exists());
        assert_no_untargeted_stop(&fake);
    }

    #[test]
    fn statuses_are_notified_through_the_lifecycle() {
        let fake = FakeWorker::new("notify");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let seen = StdMutex::new(Vec::<String>::new());
        let notify = |s: &ManagedWorkerStatus| seen.lock().unwrap().push(s.state.clone());
        start_blocking(&worker, &env, &req(), &notify).unwrap();
        stop_blocking(&worker, &env, false, &notify);
        let seen = seen.into_inner().unwrap();
        assert_eq!(seen.first().map(String::as_str), Some(STATE_STARTING));
        assert!(seen.contains(&STATE_RUNNING.to_string()));
        assert!(seen.contains(&STATE_STOPPING.to_string()));
        assert_eq!(seen.last().map(String::as_str), Some(STATE_STOPPED));
    }

    #[test]
    fn status_polls_during_startup_dont_hide_why_it_failed() {
        let fake = FakeWorker::new("pollstart");
        fake.set("ready_delay", "0.5");
        fake.set("exit_before_ready", "");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let (w2, env2) = (worker.clone(), env.clone());
        let starter = std::thread::spawn(move || start_blocking(&w2, &env2, &req(), &quiet));
        // Poll like the UI does while the worker is starting and dying.
        let deadline = Instant::now() + Duration::from_secs(5);
        while !starter.is_finished() && Instant::now() < deadline {
            refresh_blocking(&worker, &env);
            let _ = begin_local_gpu_job(&worker, &env, "training");
        }
        let err = starter.join().unwrap().unwrap_err();
        assert!(err.contains("exit code 7"), "{err}");
    }

    #[test]
    fn a_stop_during_a_stop_waits_and_teardown_finds_nothing_left() {
        let fake = FakeWorker::new("doublestop");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let pid = start_blocking(&worker, &env, &req(), &quiet).unwrap().pid.unwrap();
        let handles: Vec<_> = (0..2)
            .map(|i| {
                let (w, e) = (worker.clone(), env.clone());
                std::thread::spawn(move || {
                    if i == 0 {
                        stop_blocking(&w, &e, false, &quiet).state
                    } else {
                        std::thread::sleep(Duration::from_millis(5));
                        teardown_blocking(&w, &e);
                        w.lock().state.clone()
                    }
                })
            })
            .collect();
        for h in handles {
            assert_eq!(h.join().unwrap(), STATE_STOPPED);
        }
        assert!(gone(pid));
    }

    #[test]
    fn a_gpu_lock_that_cant_be_written_refuses_the_local_job() {
        let fake = FakeWorker::new("lockfail");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let pid = start_blocking(&worker, &env, &req(), &quiet).unwrap().pid.unwrap();
        fake.report_ours(pid, 0);
        worker.lock().gpu_lock_path = Some(fake.dir.join("no-such-dir").join("gpu.lock"));
        let err = begin_local_gpu_job(&worker, &env, "training").err().unwrap();
        assert!(err.contains("couldn't write the GPU lock"), "{err}");
        assert!(worker.lock().local_gpu_jobs.is_empty(), "refused job left registered");
        stop_blocking(&worker, &env, false, &quiet);
    }

    #[test]
    fn a_ready_file_with_a_bad_or_missing_gpu_lock_path_is_a_contract_failure() {
        for (tag, announced) in [("badlock", "/etc/passwd".to_string()), ("nolock", "none".to_string())] {
            let fake = FakeWorker::new(tag);
            fake.set("lock_path", &announced);
            let worker = ManagedWorker::default();
            let env = fake.env();
            let err = start_blocking(&worker, &env, &req(), &quiet).unwrap_err();
            assert!(err.contains("contract"), "{err}");
            let pid: u32 = std::fs::read_to_string(fake.dir.join("worker.pid")).unwrap().trim().parse().unwrap();
            assert!(gone(pid), "worker left running after a contract failure");
            assert_eq!(worker.lock().state, STATE_ERROR);
            assert!(worker.lock().gpu_lock_path.is_none());
        }
    }

    #[test]
    fn exit_teardown_during_an_in_flight_stop_is_quick_and_kills_the_child() {
        // A stop that is stuck: its notify blocks (as a tray call waiting on a
        // busy main thread would) and its `stop --cancel-jobs` hangs.
        let fake = FakeWorker::new("exitstop");
        fake.set("stop_hang", "6");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let pid = start_blocking(&worker, &env, &req(), &quiet).unwrap().pid.unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let rx = StdMutex::new(rx);
        let (w2, env2) = (worker.clone(), env.clone());
        let stopper = std::thread::spawn(move || {
            let blocking_notify = |s: &ManagedWorkerStatus| {
                if s.state == STATE_STOPPING {
                    let _ = rx.lock().unwrap().recv_timeout(Duration::from_secs(30));
                }
            };
            stop_blocking(&w2, &env2, true, &blocking_notify)
        });
        assert!(wait_until(Duration::from_secs(5), || worker.lock().state == STATE_STOPPING));
        assert!(worker.lock().child.is_some(), "the in-flight stop must leave the child reachable");

        let t0 = Instant::now();
        teardown_blocking(&worker, &env);
        let took = t0.elapsed();
        assert!(took < Duration::from_secs(3), "teardown blocked for {took:?}");
        assert!(gone(pid), "child survived the exit teardown");
        tx.send(()).unwrap();
        let _ = stopper.join();
    }

    #[test]
    fn startup_timeout_keeps_the_child_reachable_until_reaped() {
        let fake = FakeWorker::new("timeout");
        fake.set("ready_delay", "30");
        let worker = ManagedWorker::default();
        let mut env = fake.env();
        env.startup_timeout = Duration::from_millis(400);
        let err = start_blocking(&worker, &env, &req(), &quiet).unwrap_err();
        assert!(err.contains("Timed out"), "{err}");
        assert!(worker.lock().child.is_none());
        assert_eq!(worker.lock().state, STATE_ERROR);
    }

    #[test]
    fn unexpected_exit_while_running_becomes_an_error() {
        let fake = FakeWorker::new("crash");
        let worker = ManagedWorker::default();
        let env = fake.env();
        let pid = start_blocking(&worker, &env, &req(), &quiet).unwrap().pid.unwrap();
        unsafe {
            libc::kill(pid as i32, libc::SIGKILL);
        }
        assert!(wait_until(Duration::from_secs(5), || {
            refresh_blocking(&worker, &env).state == STATE_ERROR
        }));
        assert!(worker.snapshot(&env).error.unwrap().contains("exited unexpectedly"));
    }
}

// ---------------------------------------------------------------------------
// Against a REAL sleap-connect worker (opt-in)
// ---------------------------------------------------------------------------

/// Runs the supervisor against a real `sleap-connect` that implements the
/// managed contract. Not run by default (needs that build installed):
///
/// ```text
/// SLEAP_CONNECT_IT_BIN=/path/to/sleap-connect SLEAP_CONNECT_IT_HOME=/isolated/home \
///   cargo test --lib managed_worker::tests::real_worker -- --ignored --nocapture --test-threads=1
/// ```
///
/// `SLEAP_CONNECT_IT_HOME` becomes the worker's `HOME` (so its data dir and
/// trust store are throwaway) via a small wrapper script.
#[cfg(unix)]
mod real_worker {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::ExitStatusExt;

    struct Real {
        env: WorkerEnv,
        home: PathBuf,
        bin: PathBuf,
    }

    fn real() -> Real {
        let bin = PathBuf::from(std::env::var("SLEAP_CONNECT_IT_BIN").expect("SLEAP_CONNECT_IT_BIN"));
        let home = PathBuf::from(std::env::var("SLEAP_CONNECT_IT_HOME").expect("SLEAP_CONNECT_IT_HOME"));
        std::fs::create_dir_all(&home).unwrap();
        let home = std::fs::canonicalize(home).unwrap();
        let dir = scratch("real");
        let wrapper = dir.join("sleap-connect");
        std::fs::write(
            &wrapper,
            format!(
                "#!/bin/sh\necho \"$*\" >> \"{}/calls.log\"\nHOME=\"{}\" exec \"{}\" \"$@\"\n",
                dir.display(),
                home.display(),
                bin.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        Real {
            env: WorkerEnv {
                bin: Some(wrapper),
                app_pid: std::process::id(),
                home: Some(home.clone()),
                sensitive_dirs: Vec::new(),
                ready_dir: dir,
                startup_timeout: Duration::from_secs(60),
                stop_grace: Duration::from_secs(10),
            },
            home,
            bin,
        }
    }

    fn quiet(_: &ManagedWorkerStatus) {}

    fn status(r: &Real) -> CliStatusOutput {
        query_cli_status(r.env.bin.as_ref().unwrap()).expect("status --json")
    }

    fn wait_exit(child: &mut Child, timeout: Duration) -> Option<std::process::ExitStatus> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(Some(st)) = child.try_wait() {
                return Some(st);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        None
    }

    #[test]
    #[ignore]
    fn real_worker_lifecycle_gpu_hold_and_targeted_cancel() {
        let r = real();
        let cli = status(&r);
        assert_eq!(cli.managed_api, Some(1), "worker lacks managed_api");
        assert!(cli.workers.is_empty(), "isolated HOME already has a worker: {:?}", cli.workers);

        // A folder whose name has ':' must be shared as ONE literal path.
        let shared = r.home.join("mice:2026");
        std::fs::create_dir_all(&shared).unwrap();
        let worker = ManagedWorker::default();
        let req = StartRequest {
            network_scope: "local".into(),
            shared_folders: vec![shared.to_string_lossy().into_owned()],
            worker_name: Some("IT worker".into()),
        };
        let t0 = Instant::now();
        let st = start_blocking(&worker, &r.env, &req, &quiet).expect("start");
        eprintln!("ready after {:?}: pid {:?} data_dir {:?}", t0.elapsed(), st.pid, st.data_dir);
        let pid = st.pid.unwrap();
        let st = if st.data_dir.is_some() { st } else { refresh_blocking(&worker, &r.env) };
        let data_dir = st.data_dir.clone().expect("data dir learned from status --json");
        assert_eq!(st.shared_folders, vec![shared.to_string_lossy().into_owned()], "{st:?}");
        let lock = worker.lock().gpu_lock_path.clone().expect("ready file gpu_lock_path");
        assert!(lock.is_absolute());
        eprintln!("gpu_lock_path {}", lock.display());

        // Local job → the worker sees a live hold; job ends → hold gone.
        let ours = |cli: &CliStatusOutput| cli.workers.iter().find(|w| w.pid == pid).cloned().unwrap();
        assert!(!ours(&status(&r)).gpu_hold);
        let job = begin_local_gpu_job(&worker, &r.env, "training").expect("no remote job running");
        assert!(lock.exists());
        assert!(ours(&status(&r)).gpu_hold, "worker doesn't see the GPU hold");
        drop(job);
        assert!(!lock.exists());
        assert!(!ours(&status(&r)).gpu_hold);

        // Stop with cancel: one targeted stop, worker gone, nothing left running.
        let stopped = stop_blocking(&worker, &r.env, true, &quiet);
        assert!(stopped.error.is_none(), "{:?}", stopped.error);
        assert!(!pid_alive(pid));
        assert!(status(&r).workers.is_empty());
        let calls = std::fs::read_to_string(r.env.ready_dir.join("calls.log")).unwrap();
        let stops: Vec<&str> = calls.lines().filter(|l| l.starts_with("stop")).collect();
        assert_eq!(stops, vec![format!("stop --data-dir {data_dir} --cancel-jobs --json").as_str()]);
    }

    #[test]
    #[ignore]
    fn real_worker_exits_when_its_parent_dies_and_is_seen_as_orphaned_meanwhile() {
        let r = real();
        assert!(status(&r).workers.is_empty());
        // A stand-in "app" process the worker watches.
        let mut parent = Command::new("sleep").arg("600").spawn().unwrap();
        let ready = r.env.ready_dir.join("ready.json");
        let mut w = Command::new(&r.bin);
        w.args(build_serve_args(&ready, "--local-only", &[], None, parent.id()))
            .env("HOME", &r.home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut worker_proc = w.spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        while !ready.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
        let payload = parse_ready_file_json(&std::fs::read_to_string(&ready).unwrap()).unwrap();

        // To an app that didn't start it, it is NOT an external CLI worker: it
        // is another live app's (when the worker reports parent_pid, which is
        // alive here) or left over (older workers without parent_pid).
        let sup = ManagedWorker::default();
        let st = refresh_blocking(&sup, &r.env);
        assert!(st.external_workers.is_empty());
        let other: Vec<_> = st.other_app_workers.iter().map(|w| (w.pid, w.parent_pid)).collect();
        let orphan: Vec<_> = st.orphaned_workers.iter().map(|w| w.pid).collect();
        eprintln!("other_app {other:?} orphaned {orphan:?}");
        if other.is_empty() {
            assert_eq!(orphan, vec![payload.pid]);
        } else {
            assert_eq!(other, vec![(payload.pid, Some(parent.id()))]);
        }
        let err = start_blocking(&sup, &r.env, &StartRequest {
            network_scope: "local".into(),
            shared_folders: vec![],
            worker_name: None,
        }, &quiet)
        .unwrap_err();
        assert!(err.contains("earlier SLEAP session") || err.contains("Another running copy"), "{err}");

        // Kill the "app" hard: the worker must stop on its own, exit 0.
        let _ = parent.kill();
        let _ = parent.wait();
        let t0 = Instant::now();
        let exit = wait_exit(&mut worker_proc, Duration::from_secs(20));
        eprintln!("worker exit after parent death: {:?} in {:?}", exit, t0.elapsed());
        let exit = exit.expect("worker kept running after its parent died");
        assert_eq!(exit.code(), Some(0), "signal: {:?}", exit.signal());
        assert!(status(&r).workers.is_empty());
    }

    #[test]
    #[ignore]
    fn real_worker_stop_others_targets_the_orphan_by_data_dir() {
        let r = real();
        assert!(status(&r).workers.is_empty());
        let ready = r.env.ready_dir.join("ready2.json");
        let mut w = Command::new(&r.bin);
        // Parent = this test process: alive throughout, so only our stop ends it.
        w.args(build_serve_args(&ready, "--local-only", &[], None, std::process::id()))
            .env("HOME", &r.home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut worker_proc = w.spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        while !ready.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
        let sup = ManagedWorker::default();
        stop_others_blocking(&sup, &r.env, OtherWorkers::Orphaned, false).expect("stop orphan");
        assert!(wait_exit(&mut worker_proc, Duration::from_secs(15)).is_some(), "orphan still running");
        assert!(status(&r).workers.is_empty());
        let calls = std::fs::read_to_string(r.env.ready_dir.join("calls.log")).unwrap();
        for l in calls.lines().filter(|l| l.starts_with("stop")) {
            assert!(l.contains("--data-dir "), "untargeted: {l}");
        }
    }
}
