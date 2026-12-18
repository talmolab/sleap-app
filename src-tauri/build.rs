use tauri_build::{Attributes, DefaultPermissionRule, InlinedPlugin};

fn main() {
    // SPIKE (spike/tauri-localhost-origin): register `read_range` + `file_size` as an
    // INLINED plugin ("sleap") rather than bare app commands. From the http://localhost
    // origin the WebView is "remote", and Tauri blocks bare custom commands there; only
    // ACL-permitted PLUGIN commands are reachable. Inlining them under a plugin namespace
    // generates `sleap:allow-read-range` / `sleap:allow-file-size` (+ a `sleap:default`
    // that allows all its commands) which capabilities can grant — including a remote
    // capability. Unlike `AppManifest::commands`, an inlined plugin does NOT flip the
    // global app-ACL bit, so the app's other ~18 bare custom commands keep working on the
    // local (tauri://) build without needing per-command grants. NOTE: plugin commands are
    // ACL-checked on local too, so `sleap:default` must be granted for BOTH the local
    // origin (default.json) and the remote http://localhost origin (the runtime
    // `localhost_capability` added in lib.rs setup()).
    tauri_build::try_build(
        Attributes::new().plugin(
            "sleap",
            InlinedPlugin::new()
                // Every custom command the app needs while served from http://localhost.
                // Keep in sync with sleap_plugin()'s invoke_handler in lib.rs.
                .commands(&[
                    // file / native
                    "read_range",
                    "file_size",
                    // Linux bundled ffmpeg/ffprobe dir (#507)
                    "linux_tools_dir",
                    // native menu bar (macOS)
                    "set_app_menu",
                    "write_open",
                    "write_open_append",
                    "write_at",
                    "read_at",
                    "truncate_file",
                    "write_close",
                    "rename_file",
                    "copy_file",
                    "remove_file",
                    "get_initial_file",
                    "process_instance_id",
                    "get_initial_url",
                    "resolve_open",
                    "window_set_file",
                    "stash_open_paths",
                    "take_open_paths",
                    "read_image_file",
                    "list_image_files",
                    "path_exists",
                    // the app's own file browser (file_browser.rs)
                    "list_dir",
                    "list_roots",
                    "find_files_named",
                    "is_dir",
                    // the file browser's preview of a .slp file (slp_preview.rs)
                    "slp_preview",
                    "slp_preview_frame",
                    "reveal_in_file_manager",
                    "open_in_default_app",
                    "open_preferences_directory",
                    "preferences_file_update",
                    "computer_name",
                    // user-initiated fs-scope grants (fs_grants.rs)
                    "pick_open_paths",
                    "pick_save_path",
                    "regrant_trusted_project",
                    "forget_trusted_projects",
                    // environment (uv / python / training)
                    "detect_uv",
                    "detect_gpu",
                    "detect_accelerator",
                    "detect_sleap_nn_extras",
                    "check_sleap_nn_versions",
                    "gpu_stats",
                    "check_wandb_auth",
                    // account sign-ins: W&B, Hugging Face (credentials.rs)
                    "credential_status",
                    "credential_verify",
                    "credential_sign_in",
                    "credential_sign_out",
                    "list_uv_tools",
                    "list_python_interpreters",
                    "list_downloadable_pythons",
                    "check_python",
                    "install_python",
                    "install_uv_tool",
                    "upgrade_uv_tool",
                    "uninstall_uv_tool",
                    "update_uv",
                    "install_uv",
                    "run_python_command",
                    "cancel_command",
                    "export_nwb",
                    "start_overlay_serve",
                    "stop_overlay_serve",
                    "start_zmq_relay",
                    "send_training_stop",
                    "stop_zmq_relay",
                    "start_progress_relay",
                    "stop_progress_relay",
                    // iroh (remote compute, protocol-v2 transport)
                    "iroh_connect",
                    "iroh_send",
                    "iroh_disconnect",
                    // iroh blob range reads (item 2.4, job-result blobs)
                    "iroh_blob_open",
                    "iroh_blob_read_range",
                    "iroh_blob_close",
                    // iroh reverse-bootstrap pairing invite listener (`sleap2`)
                    "iroh_pair_invite_start",
                    "iroh_pair_invite_reply",
                    "iroh_pair_invite_cancel",
                    // desktop Ed25519 connect client identity (sign-only IPC) + narrow legacy path-mapping read
                    "connect_identity_pubkey",
                    "connect_identity_sign",
                    "connect_identity_migrate",
                    "read_legacy_path_mappings",
                    // self-update channels
                    "check_update",
                    "download_update",
                    "downloaded_update",
                    "install_downloaded_update",
                    "list_dev_branches",
                    // Claude connector (loopback MCP endpoint)
                    "mcp_start",
                    "mcp_stop",
                    "mcp_status",
                    "mcp_response",
                    // usage analytics (Help > Share Usage Data)
                    "analytics_post",
                    "system_info",
                    // SLEAP Share (credentials + streaming R2 uploads)
                    "sleap_share_load_credentials",
                    "sleap_share_save_credentials",
                    "sleap_share_clear_credentials",
                    "sleap_share_temp_path",
                    "sleap_share_upload_file",
                    "sleap_share_cancel_upload",
                    // Desktop-managed sleap-connect worker ("Share This Computer") + clean quit
                    "managed_worker_status",
                    "managed_worker_start",
                    "managed_worker_stop",
                    "managed_worker_pair_code",
                    "managed_worker_revoke_client",
                    "managed_worker_stop_external",
                    "managed_worker_set_close_to_tray",
                    "managed_worker_gpu_hold_begin",
                    "managed_worker_gpu_hold_end",
                    "managed_worker_take_tray_action",
                    "app_quit_clean",
                    "mcp_open_install_link",
                    "mcp_install_claude_extension",
                    "mcp_write_tool_cache",
                    "mcp_read_app_config",
                    "mcp_write_app_config",
                ])
                .default_permission(DefaultPermissionRule::AllowAllCommands),
        ),
    )
    .expect("failed to run tauri-build");
}
