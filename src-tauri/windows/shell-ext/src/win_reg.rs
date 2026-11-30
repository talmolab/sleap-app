//! Per-user (`HKCU`) COM registration/unregistration and Windows theme detection
//! for `slp_shell_ext.dll`.

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;

use windows::core::{GUID, PCWSTR};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegDeleteValueW, RegGetValueW, RegOpenKeyExW,
    RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, KEY_WRITE, REG_OPTION_NON_VOLATILE,
    REG_SZ, RRF_RT_REG_DWORD,
};
use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};

/// `{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}` — SLEAP `.slp` Thumbnail Provider
pub const CLSID_THUMBNAIL_PROVIDER: GUID =
    GUID::from_u128(0xB7D9E4A1_6C3E_4F82_9A1B_5E8C3F2D4A01);
pub const CLSID_THUMBNAIL_STR: &str = "{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}";

/// `{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}` — SLEAP `.slp` Preview Handler
pub const CLSID_PREVIEW_HANDLER: GUID =
    GUID::from_u128(0xB7D9E4A1_6C3E_4F82_9A1B_5E8C3F2D4A02);
pub const CLSID_PREVIEW_STR: &str = "{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}";

/// Standard Windows `IThumbnailProvider` ShellEx GUID.
const SHELLEX_THUMBNAIL_GUID: &str = "{e357fccd-a995-4576-b01f-234630154e96}";
/// Standard Windows `IPreviewHandler` ShellEx GUID.
const SHELLEX_PREVIEW_GUID: &str = "{8895b1c6-b41f-4c1c-a562-0d564250836f}";
/// 64-bit Windows Preview Handler Surrogate Host (`prevhost.exe`) AppID.
const PREVHOST_APPID_64: &str = "{6d2b5079-2f0b-48dd-ab7f-97cec514d30b}";

const PREVIEW_HANDLERS_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\PreviewHandlers";

fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn reg_set_sz(subkey: &str, name: Option<&str>, value: &str) -> Result<(), String> {
    let subkey_w = to_wide(subkey);
    let val_w = to_wide(value);
    let name_w = name.map(to_wide);
    let mut hkey = HKEY::default();

    unsafe {
        let status = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_w.as_ptr()),
            0,
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut hkey,
            None,
        );
        if status.is_err() {
            return Err(format!("RegCreateKeyExW({subkey}) failed: {:?}", status));
        }
        let bytes = std::slice::from_raw_parts(
            val_w.as_ptr() as *const u8,
            val_w.len() * std::mem::size_of::<u16>(),
        );
        let set_res = RegSetValueExW(
            hkey,
            name_w
                .as_ref()
                .map(|w| PCWSTR(w.as_ptr()))
                .unwrap_or(PCWSTR::null()),
            0,
            REG_SZ,
            Some(bytes),
        );
        let _ = RegCloseKey(hkey);
        if set_res.is_err() {
            return Err(format!("RegSetValueExW({subkey}) failed: {:?}", set_res));
        }
    }
    Ok(())
}

fn reg_delete_tree(subkey: &str) {
    let subkey_w = to_wide(subkey);
    unsafe {
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(subkey_w.as_ptr()));
    }
}

fn reg_delete_value(subkey: &str, name: &str) {
    let subkey_w = to_wide(subkey);
    let name_w = to_wide(name);
    let mut hkey = HKEY::default();
    unsafe {
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_w.as_ptr()),
            0,
            KEY_SET_VALUE,
            &mut hkey,
        )
        .is_ok()
        {
            let _ = RegDeleteValueW(hkey, PCWSTR(name_w.as_ptr()));
            let _ = RegCloseKey(hkey);
        }
    }
}

/// Register both the Thumbnail Provider and Preview Handler per-user (`HKCU`).
pub fn register_per_user(dll_path: &str) -> Result<(), String> {
    // 1. Thumbnail Provider CLSID
    let thumb_clsid_key = format!(r"Software\Classes\CLSID\{CLSID_THUMBNAIL_STR}");
    let thumb_inproc_key = format!(r"{thumb_clsid_key}\InprocServer32");
    reg_set_sz(&thumb_clsid_key, None, "SLEAP .slp Thumbnail Provider")?;
    reg_set_sz(&thumb_inproc_key, None, dll_path)?;
    reg_set_sz(&thumb_inproc_key, Some("ThreadingModel"), "Apartment")?;

    // 2. Preview Handler CLSID (with 64-bit prevhost.exe surrogate AppID)
    let prev_clsid_key = format!(r"Software\Classes\CLSID\{CLSID_PREVIEW_STR}");
    let prev_inproc_key = format!(r"{prev_clsid_key}\InprocServer32");
    reg_set_sz(&prev_clsid_key, None, "SLEAP .slp Preview Handler")?;
    reg_set_sz(&prev_clsid_key, Some("DisplayName"), "SLEAP .slp Preview Handler")?;
    reg_set_sz(&prev_clsid_key, Some("AppID"), PREVHOST_APPID_64)?;
    reg_set_sz(&prev_inproc_key, None, dll_path)?;
    reg_set_sz(&prev_inproc_key, Some("ThreadingModel"), "Apartment")?;

    // 3. Global PreviewHandlers list (per-user)
    reg_set_sz(
        PREVIEW_HANDLERS_KEY,
        Some(CLSID_PREVIEW_STR),
        "SLEAP .slp Preview Handler",
    )?;

    // 4. Bind both handlers to .slp extension
    let slp_thumb_key = format!(r"Software\Classes\.slp\ShellEx\{SHELLEX_THUMBNAIL_GUID}");
    let slp_prev_key = format!(r"Software\Classes\.slp\ShellEx\{SHELLEX_PREVIEW_GUID}");
    reg_set_sz(&slp_thumb_key, None, CLSID_THUMBNAIL_STR)?;
    reg_set_sz(&slp_prev_key, None, CLSID_PREVIEW_STR)?;

    unsafe {
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None);
    }
    Ok(())
}

/// Remove only SLEAP's per-user (`HKCU`) shell extension entries.
pub fn unregister_per_user() {
    reg_delete_tree(&format!(r"Software\Classes\.slp\ShellEx\{SHELLEX_THUMBNAIL_GUID}"));
    reg_delete_tree(&format!(r"Software\Classes\.slp\ShellEx\{SHELLEX_PREVIEW_GUID}"));
    reg_delete_value(PREVIEW_HANDLERS_KEY, CLSID_PREVIEW_STR);
    reg_delete_tree(&format!(r"Software\Classes\CLSID\{CLSID_THUMBNAIL_STR}"));
    reg_delete_tree(&format!(r"Software\Classes\CLSID\{CLSID_PREVIEW_STR}"));

    unsafe {
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None);
    }
}

fn read_personalize_dword(value_name: &str) -> Option<u32> {
    let subkey = to_wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
    let value = to_wide(value_name);
    let mut data: u32 = 0;
    let mut size: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            PCWSTR(value.as_ptr()),
            RRF_RT_REG_DWORD,
            None,
            Some(&mut data as *mut u32 as *mut std::ffi::c_void),
            Some(&mut size),
        )
    };
    if status.is_ok() {
        Some(data)
    } else {
        None
    }
}

/// Detect the user's Windows Light/Dark app preference (`Some(true)` = dark,
/// `Some(false)` = light, `None` if unavailable).
///
/// File Explorer in Windows 10/11 still passes legacy `COLOR_WINDOW` (white) to
/// `IPreviewHandlerVisuals::SetBackgroundColor` even when Dark Mode is enabled,
/// so `AppsUseLightTheme` (falling back to `SystemUsesLightTheme`) is the
/// authoritative source for matching Windows Explorer's actual theme.
pub fn detect_windows_dark_mode() -> Option<bool> {
    read_personalize_dword("AppsUseLightTheme")
        .or_else(|| read_personalize_dword("SystemUsesLightTheme"))
        .map(|v| v == 0)
}
