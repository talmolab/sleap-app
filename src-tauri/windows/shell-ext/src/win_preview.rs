//! Windows Shell `IPreviewHandler` + `IInitializeWithStream` + `IOleWindow` +
//! `IObjectWithSite` + `IPreviewHandlerVisuals` COM component for File Explorer's
//! Preview Pane (`Alt+P`), hosted out-of-process inside `prevhost.exe`.

use std::cell::RefCell;
use std::ffi::c_void;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, OnceLock};

use slp_ql_core::reader::SlpDocument;
use windows::core::{implement, w, Error, Interface, IUnknown, Result, GUID, PCWSTR};
use windows::Win32::Foundation::{
    BOOL, COLORREF, E_FAIL, E_INVALIDARG, E_NOTIMPL, E_POINTER, E_UNEXPECTED, HWND, LPARAM,
    LRESULT, POINT, RECT, WPARAM,
};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, EndPaint, InvalidateRect, ScreenToClient, StretchDIBits, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, LOGFONTW, PAINTSTRUCT, SRCCOPY,
};
use windows::Win32::System::Com::IStream;
use windows::Win32::System::Ole::{
    IObjectWithSite, IObjectWithSite_Impl, IOleWindow, IOleWindow_Impl,
};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetFocus, ReleaseCapture, SetCapture, SetFocus, VK_END, VK_HOME, VK_LEFT, VK_RIGHT, VK_SPACE,
};
use windows::Win32::UI::Shell::PropertiesSystem::{
    IInitializeWithStream, IInitializeWithStream_Impl,
};
use windows::Win32::UI::Shell::{
    IPreviewHandler, IPreviewHandlerFrame, IPreviewHandlerVisuals, IPreviewHandlerVisuals_Impl,
    IPreviewHandler_Impl,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetCursorPos, GetWindowLongPtrW,
    LoadCursorW, RegisterClassW, SetCursor, SetParent, SetWindowLongPtrW, SetWindowPos, ShowWindow,
    CS_HREDRAW, CS_VREDRAW, GWLP_USERDATA, HTCLIENT, IDC_ARROW, IDC_HAND, MSG, SWP_NOACTIVATE,
    SWP_NOZORDER, SW_SHOW, WM_CAPTURECHANGED, WM_ERASEBKGND, WM_KEYDOWN, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_NCDESTROY, WM_PAINT, WM_SETCURSOR,
    WM_SETTINGCHANGE, WM_SIZE, WM_THEMECHANGED, WNDCLASSW, WS_CHILD, WS_CLIPSIBLINGS, WS_VISIBLE,
};

use crate::render::{
    pixmap_to_bgra, render_preview_pane, HitMap, PreviewSession, PreviewTheme,
};
use crate::win_reg::detect_windows_dark_mode;
use crate::win_stream::ComStreamStorage;
use crate::{dec_object_count, dll_hinstance, inc_object_count};

const PREVIEW_WND_CLASS: PCWSTR = w!("SLEAPSlpPreviewPaneWindow");
static CLASS_REGISTERED: OnceLock<bool> = OnceLock::new();

fn ensure_window_class() -> bool {
    *CLASS_REGISTERED.get_or_init(|| unsafe {
        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(preview_wnd_proc),
            hInstance: dll_hinstance(),
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            lpszClassName: PREVIEW_WND_CLASS,
            ..Default::default()
        };
        RegisterClassW(&wc) != 0
    })
}

/// State attached to the child preview `HWND` via `GWLP_USERDATA`.
/// Freed automatically in `WM_NCDESTROY`.
struct WindowState {
    session: PreviewSession,
    hit_map: HitMap,
    cached_bgra: Vec<u8>,
    cached_w: u32,
    cached_h: u32,
    cached_dpi: u32,
    dirty: bool,
    scrubbing: bool,
}

impl WindowState {
    fn new(session: PreviewSession) -> Self {
        Self {
            session,
            hit_map: HitMap::default(),
            cached_bgra: Vec::new(),
            cached_w: 0,
            cached_h: 0,
            cached_dpi: 96,
            dirty: true,
            scrubbing: false,
        }
    }

    fn ensure_rendered(&mut self, w: u32, h: u32, dpi: u32) {
        if w == 0 || h == 0 {
            return;
        }
        if !self.dirty && self.cached_w == w && self.cached_h == h && self.cached_dpi == dpi {
            return;
        }
        let scale = (dpi as f32 / 96.0).clamp(1.0, 4.0);
        if let Some((pixmap, hits)) = render_preview_pane(&self.session, w, h, scale) {
            self.cached_bgra = pixmap_to_bgra(&pixmap);
            self.cached_w = pixmap.width();
            self.cached_h = pixmap.height();
            self.cached_dpi = dpi;
            self.hit_map = hits;
            self.dirty = false;
        }
    }
}

struct HandlerInner {
    stream: Option<IStream>,
    parent_hwnd: HWND,
    rect: RECT,
    preview_hwnd: HWND,
    site: Option<IUnknown>,
    theme: PreviewTheme,
}

// SAFETY: Preview handler COM instances use Apartment (STA) threading; every
// COM method and window message runs on the same STA thread inside `prevhost.exe`.
struct StaCell<T>(RefCell<T>);
unsafe impl<T> Send for StaCell<T> {}
unsafe impl<T> Sync for StaCell<T> {}

#[implement(
    IPreviewHandler,
    IInitializeWithStream,
    IOleWindow,
    IObjectWithSite,
    IPreviewHandlerVisuals
)]
pub struct SlpPreviewHandler {
    inner: StaCell<HandlerInner>,
}

fn resolve_system_theme(fallback_colorref: Option<u32>) -> PreviewTheme {
    match detect_windows_dark_mode() {
        Some(true) => PreviewTheme::dark(),
        Some(false) => PreviewTheme::light(),
        None => fallback_colorref
            .map(PreviewTheme::from_colorref)
            .unwrap_or_else(PreviewTheme::light),
    }
}

impl SlpPreviewHandler {
    pub fn new() -> Self {
        inc_object_count();
        Self {
            inner: StaCell(RefCell::new(HandlerInner {
                stream: None,
                parent_hwnd: HWND::default(),
                rect: RECT::default(),
                preview_hwnd: HWND::default(),
                site: None,
                theme: resolve_system_theme(None),
            })),
        }
    }

    fn destroy_preview_window(inner: &mut HandlerInner) {
        if !inner.preview_hwnd.0.is_null() {
            unsafe {
                let _ = DestroyWindow(inner.preview_hwnd);
            }
            inner.preview_hwnd = HWND::default();
        }
    }
}

impl Drop for SlpPreviewHandler {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.inner.0.try_borrow_mut() {
            Self::destroy_preview_window(&mut inner);
            inner.stream = None;
            inner.site = None;
        }
        dec_object_count();
    }
}

impl IInitializeWithStream_Impl for SlpPreviewHandler_Impl {
    fn Initialize(&self, pstream: Option<&IStream>, _grfmode: u32) -> Result<()> {
        let stream = pstream.ok_or_else(|| Error::from(E_INVALIDARG))?;
        let mut inner = self.inner.0.borrow_mut();
        inner.stream = Some(stream.clone());
        Ok(())
    }
}

impl IPreviewHandler_Impl for SlpPreviewHandler_Impl {
    fn SetWindow(&self, hwnd: HWND, prc: *const RECT) -> Result<()> {
        if prc.is_null() {
            return Err(Error::from(E_POINTER));
        }
        let rect = unsafe { *prc };
        let mut inner = self.inner.0.borrow_mut();
        inner.parent_hwnd = hwnd;
        inner.rect = rect;

        if !inner.preview_hwnd.0.is_null() {
            unsafe {
                let _ = SetParent(inner.preview_hwnd, hwnd);
                let _ = SetWindowPos(
                    inner.preview_hwnd,
                    None,
                    rect.left,
                    rect.top,
                    (rect.right - rect.left).max(1),
                    (rect.bottom - rect.top).max(1),
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
                let _ = InvalidateRect(inner.preview_hwnd, None, false);
            }
        }
        Ok(())
    }

    fn SetRect(&self, prc: *const RECT) -> Result<()> {
        if prc.is_null() {
            return Err(Error::from(E_POINTER));
        }
        let rect = unsafe { *prc };
        let mut inner = self.inner.0.borrow_mut();
        inner.rect = rect;

        if !inner.preview_hwnd.0.is_null() {
            unsafe {
                let _ = SetWindowPos(
                    inner.preview_hwnd,
                    None,
                    rect.left,
                    rect.top,
                    (rect.right - rect.left).max(1),
                    (rect.bottom - rect.top).max(1),
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
                let _ = InvalidateRect(inner.preview_hwnd, None, false);
            }
        }
        Ok(())
    }

    fn DoPreview(&self) -> Result<()> {
        let mut inner = self.inner.0.borrow_mut();
        if inner.parent_hwnd.0.is_null() {
            return Err(Error::from(E_UNEXPECTED));
        }
        let stream = inner
            .stream
            .clone()
            .ok_or_else(|| Error::from(E_UNEXPECTED))?;

        // Tear down any prior window if DoPreview is re-invoked.
        SlpPreviewHandler::destroy_preview_window(&mut inner);

        if !ensure_window_class() {
            return Err(Error::from(E_FAIL));
        }

        // Re-read Windows system Light/Dark preference on every preview so theme
        // switches take effect even if prevhost.exe stays pooled.
        inner.theme = resolve_system_theme(None);
        let theme = inner.theme;
        let open_res = catch_unwind(AssertUnwindSafe(|| -> std::result::Result<PreviewSession, String> {
            let storage = Arc::new(ComStreamStorage::new(&stream)?);
            let name = storage.display_name().to_string();
            let doc = SlpDocument::open_from_storage(storage, &name)?;
            Ok(PreviewSession::new(doc, theme))
        }));

        let session = match open_res {
            Ok(Ok(s)) => s,
            _ => return Err(Error::from(E_FAIL)),
        };

        let rect = inner.rect;
        let w = (rect.right - rect.left).max(1);
        let h = (rect.bottom - rect.top).max(1);
        let hwnd = unsafe {
            CreateWindowExW(
                Default::default(),
                PREVIEW_WND_CLASS,
                w!("SLEAP Preview"),
                WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS,
                rect.left,
                rect.top,
                w,
                h,
                inner.parent_hwnd,
                None,
                dll_hinstance(),
                None,
            )
        }
        .map_err(|_| Error::from(E_FAIL))?;

        let state_ptr = Box::into_raw(Box::new(WindowState::new(session)));
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, state_ptr as isize);
            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = InvalidateRect(hwnd, None, false);
        }

        inner.preview_hwnd = hwnd;
        Ok(())
    }

    fn Unload(&self) -> Result<()> {
        let mut inner = self.inner.0.borrow_mut();
        SlpPreviewHandler::destroy_preview_window(&mut inner);
        inner.stream = None;
        Ok(())
    }

    fn SetFocus(&self) -> Result<()> {
        let inner = self.inner.0.borrow();
        if !inner.preview_hwnd.0.is_null() {
            unsafe {
                let _ = SetFocus(inner.preview_hwnd);
            }
        }
        Ok(())
    }

    fn QueryFocus(&self) -> Result<HWND> {
        Ok(unsafe { GetFocus() })
    }

    fn TranslateAccelerator(&self, pmsg: *const MSG) -> Result<()> {
        if pmsg.is_null() {
            return Err(Error::from(E_POINTER));
        }
        let inner = self.inner.0.borrow();
        if let Some(site) = &inner.site {
            if let Ok(frame) = site.cast::<IPreviewHandlerFrame>() {
                return unsafe { frame.TranslateAccelerator(pmsg) };
            }
        }
        Err(Error::from(windows::Win32::Foundation::S_FALSE))
    }
}

impl IOleWindow_Impl for SlpPreviewHandler_Impl {
    fn GetWindow(&self) -> Result<HWND> {
        let inner = self.inner.0.borrow();
        if !inner.preview_hwnd.0.is_null() {
            Ok(inner.preview_hwnd)
        } else {
            Ok(inner.parent_hwnd)
        }
    }

    fn ContextSensitiveHelp(&self, _fentermode: BOOL) -> Result<()> {
        Err(Error::from(E_NOTIMPL))
    }
}

impl IObjectWithSite_Impl for SlpPreviewHandler_Impl {
    fn SetSite(&self, punksite: Option<&IUnknown>) -> Result<()> {
        let mut inner = self.inner.0.borrow_mut();
        inner.site = punksite.cloned();
        Ok(())
    }

    fn GetSite(&self, riid: *const GUID, ppvsite: *mut *mut c_void) -> Result<()> {
        if riid.is_null() || ppvsite.is_null() {
            return Err(Error::from(E_POINTER));
        }
        unsafe {
            *ppvsite = std::ptr::null_mut();
        }
        let inner = self.inner.0.borrow();
        let Some(site) = &inner.site else {
            return Err(Error::from(E_FAIL));
        };
        unsafe { site.query(riid, ppvsite).ok() }
    }
}

impl IPreviewHandlerVisuals_Impl for SlpPreviewHandler_Impl {
    fn SetBackgroundColor(&self, color: COLORREF) -> Result<()> {
        let mut inner = self.inner.0.borrow_mut();
        // Prefer the Windows system Light/Dark registry setting because Explorer
        // passes legacy COLOR_WINDOW (white) here even in Dark Mode; only fall
        // back to the host's COLORREF if the registry preference cannot be read.
        inner.theme = resolve_system_theme(Some(color.0));
        if !inner.preview_hwnd.0.is_null() {
            unsafe {
                let ptr = GetWindowLongPtrW(inner.preview_hwnd, GWLP_USERDATA) as *mut WindowState;
                if !ptr.is_null() {
                    (*ptr).session.theme = inner.theme;
                    (*ptr).dirty = true;
                }
                let _ = InvalidateRect(inner.preview_hwnd, None, false);
            }
        }
        Ok(())
    }

    fn SetFont(&self, _plf: *const LOGFONTW) -> Result<()> {
        Ok(())
    }

    fn SetTextColor(&self, _color: COLORREF) -> Result<()> {
        Ok(())
    }
}

fn lparam_xy(lparam: LPARAM) -> (f32, f32) {
    let x = (lparam.0 & 0xFFFF) as i16 as f32;
    let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as f32;
    (x, y)
}

unsafe extern "system" fn preview_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let handled = catch_unwind(AssertUnwindSafe(|| -> Option<LRESULT> {
        let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowState;

        match msg {
            WM_ERASEBKGND => Some(LRESULT(1)),
            WM_SETCURSOR => {
                if !ptr.is_null() && ((lparam.0 & 0xFFFF) as u32) == HTCLIENT {
                    let mut pt = POINT::default();
                    if GetCursorPos(&mut pt).is_ok() && ScreenToClient(hwnd, &mut pt).as_bool() {
                        let cursor_id = if (*ptr).hit_map.is_interactive(pt.x as f32, pt.y as f32) {
                            IDC_HAND
                        } else {
                            IDC_ARROW
                        };
                        if let Ok(cur) = LoadCursorW(None, cursor_id) {
                            SetCursor(cur);
                            return Some(LRESULT(1));
                        }
                    }
                }
                None
            }
            WM_SIZE => {
                if !ptr.is_null() {
                    (*ptr).dirty = true;
                }
                let _ = InvalidateRect(hwnd, None, false);
                Some(LRESULT(0))
            }
            WM_SETTINGCHANGE | WM_THEMECHANGED => {
                if !ptr.is_null() {
                    let state = &mut *ptr;
                    let new_theme = resolve_system_theme(None);
                    if state.session.theme.is_dark != new_theme.is_dark {
                        state.session.theme = new_theme;
                        state.dirty = true;
                        let _ = InvalidateRect(hwnd, None, false);
                    }
                }
                None
            }
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let hdc = BeginPaint(hwnd, &mut ps);
                if !ptr.is_null() && !hdc.0.is_null() {
                    let mut rc = RECT::default();
                    let _ = GetClientRect(hwnd, &mut rc);
                    let w = (rc.right - rc.left).max(0) as u32;
                    let h = (rc.bottom - rc.top).max(0) as u32;
                    let dpi = {
                        let d = GetDpiForWindow(hwnd);
                        if d > 0 { d } else { 96 }
                    };
                    let state = &mut *ptr;
                    state.ensure_rendered(w, h, dpi);
                    if !state.cached_bgra.is_empty() && state.cached_w > 0 && state.cached_h > 0 {
                        let bmi = BITMAPINFO {
                            bmiHeader: BITMAPINFOHEADER {
                                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                                biWidth: state.cached_w as i32,
                                biHeight: -(state.cached_h as i32),
                                biPlanes: 1,
                                biBitCount: 32,
                                biCompression: BI_RGB.0,
                                biSizeImage: state.cached_bgra.len() as u32,
                                ..Default::default()
                            },
                            ..Default::default()
                        };
                        StretchDIBits(
                            hdc,
                            0,
                            0,
                            w as i32,
                            h as i32,
                            0,
                            0,
                            state.cached_w as i32,
                            state.cached_h as i32,
                            Some(state.cached_bgra.as_ptr() as *const c_void),
                            &bmi,
                            DIB_RGB_COLORS,
                            SRCCOPY,
                        );
                    }
                }
                let _ = EndPaint(hwnd, &ps);
                Some(LRESULT(0))
            }
            WM_LBUTTONDOWN => {
                let _ = SetFocus(hwnd);
                if !ptr.is_null() {
                    let state = &mut *ptr;
                    let (px, py) = lparam_xy(lparam);
                    let (changed, started_scrub) = state.session.handle_click(px, py, &state.hit_map);
                    if started_scrub {
                        state.scrubbing = true;
                        SetCapture(hwnd);
                    }
                    if changed {
                        state.dirty = true;
                        let _ = InvalidateRect(hwnd, None, false);
                    }
                }
                Some(LRESULT(0))
            }
            WM_MOUSEMOVE => {
                if !ptr.is_null() {
                    let state = &mut *ptr;
                    if state.scrubbing {
                        if let Some(track) = state.hit_map.scrubber_track {
                            let (px, _) = lparam_xy(lparam);
                            if state.session.scrub_to_x(px, track) {
                                state.dirty = true;
                                let _ = InvalidateRect(hwnd, None, false);
                            }
                        }
                    }
                }
                Some(LRESULT(0))
            }
            WM_LBUTTONUP | WM_CAPTURECHANGED => {
                if !ptr.is_null() {
                    let state = &mut *ptr;
                    if state.scrubbing {
                        state.scrubbing = false;
                        if msg == WM_LBUTTONUP {
                            let _ = ReleaseCapture();
                        }
                    }
                }
                Some(LRESULT(0))
            }
            WM_MOUSEWHEEL => {
                if !ptr.is_null() {
                    let delta = ((wparam.0 >> 16) as u16) as i16;
                    let step = if delta > 0 { -1 } else { 1 };
                    let state = &mut *ptr;
                    if state.session.step(step) {
                        state.dirty = true;
                        let _ = InvalidateRect(hwnd, None, false);
                    }
                }
                Some(LRESULT(0))
            }
            WM_KEYDOWN => {
                if !ptr.is_null() {
                    let state = &mut *ptr;
                    let vk = wparam.0 as u16;
                    let changed = if vk == VK_LEFT.0 {
                        state.session.step(-1)
                    } else if vk == VK_RIGHT.0 {
                        state.session.step(1)
                    } else if vk == VK_HOME.0 {
                        state.session.select_frame(0)
                    } else if vk == VK_END.0 {
                        let last = state.session.summary().preview_frames.len().saturating_sub(1);
                        state.session.select_frame(last)
                    } else if vk == VK_SPACE.0 {
                        state.session.show_poses = !state.session.show_poses;
                        true
                    } else {
                        false
                    };
                    if changed {
                        state.dirty = true;
                        let _ = InvalidateRect(hwnd, None, false);
                        return Some(LRESULT(0));
                    }
                }
                None
            }
            WM_NCDESTROY => {
                if !ptr.is_null() {
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                    drop(Box::from_raw(ptr));
                }
                Some(LRESULT(0))
            }
            _ => None,
        }
    }));

    match handled {
        Ok(Some(res)) => res,
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}
