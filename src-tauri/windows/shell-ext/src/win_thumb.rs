//! Windows Shell `IThumbnailProvider` + `IInitializeWithStream` COM component
//! for rendering `.slp` file thumbnails in File Explorer (isolated inside `dllhost.exe`).

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::sync::{Arc, Mutex};

use slp_ql_core::reader::SlpDocument;
use windows::Win32::Foundation::{E_FAIL, E_INVALIDARG, E_POINTER, E_UNEXPECTED};
use windows::Win32::Graphics::Gdi::{
    CreateDIBSection, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
};
use windows::Win32::System::Com::IStream;
use windows::Win32::UI::Shell::PropertiesSystem::{
    IInitializeWithStream, IInitializeWithStream_Impl,
};
use windows::Win32::UI::Shell::{
    IThumbnailProvider, IThumbnailProvider_Impl, WTSAT_ARGB, WTS_ALPHATYPE,
};
use windows_core::{implement, Error, Result};

use crate::render::{pixmap_to_bgra, render_thumbnail};
use crate::win_stream::ComStreamStorage;
use crate::{dec_object_count, inc_object_count};

#[implement(IThumbnailProvider, IInitializeWithStream)]
pub struct SlpThumbnailProvider {
    stream: Mutex<Option<IStream>>,
}

impl SlpThumbnailProvider {
    pub fn new() -> Self {
        inc_object_count();
        Self {
            stream: Mutex::new(None),
        }
    }
}

impl Drop for SlpThumbnailProvider {
    fn drop(&mut self) {
        dec_object_count();
    }
}

impl IInitializeWithStream_Impl for SlpThumbnailProvider_Impl {
    fn Initialize(&self, pstream: Option<&IStream>, _grfmode: u32) -> Result<()> {
        let stream = pstream.ok_or_else(|| Error::from(E_INVALIDARG))?;
        let mut guard = self
            .stream
            .lock()
            .map_err(|_| Error::from(E_UNEXPECTED))?;
        // Per MSDN, IInitializeWithStream should only be initialized once.
        if guard.is_some() {
            return Err(Error::from(E_UNEXPECTED));
        }
        *guard = Some(stream.clone());
        Ok(())
    }
}

impl IThumbnailProvider_Impl for SlpThumbnailProvider_Impl {
    fn GetThumbnail(
        &self,
        cx: u32,
        phbmp: *mut HBITMAP,
        pdwalpha: *mut WTS_ALPHATYPE,
    ) -> Result<()> {
        if phbmp.is_null() || pdwalpha.is_null() {
            return Err(Error::from(E_POINTER));
        }
        unsafe {
            *phbmp = HBITMAP::default();
            *pdwalpha = WTSAT_ARGB;
        }

        let stream = {
            let guard = self
                .stream
                .lock()
                .map_err(|_| Error::from(E_UNEXPECTED))?;
            guard.clone().ok_or_else(|| Error::from(E_UNEXPECTED))?
        };

        let result = catch_unwind(AssertUnwindSafe(|| -> std::result::Result<HBITMAP, String> {
            let storage = Arc::new(ComStreamStorage::new(&stream)?);
            let name = storage.display_name().to_string();
            let doc = SlpDocument::open_from_storage(storage, &name)?;
            let pixmap = render_thumbnail(&doc, cx.clamp(16, 1024))
                .ok_or_else(|| "Failed to allocate thumbnail bitmap".to_string())?;
            create_dib_from_pixmap(&pixmap)
        }));

        match result {
            Ok(Ok(hbmp)) => {
                unsafe {
                    *phbmp = hbmp;
                    *pdwalpha = WTSAT_ARGB;
                }
                Ok(())
            }
            _ => Err(Error::from(E_FAIL)),
        }
    }
}

fn create_dib_from_pixmap(pixmap: &tiny_skia::Pixmap) -> std::result::Result<HBITMAP, String> {
    let w = pixmap.width() as i32;
    let h = pixmap.height() as i32;
    let bgra = pixmap_to_bgra(pixmap);

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            // Negative height creates a top-down DIB matching Pixmap row order.
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            biSizeImage: bgra.len() as u32,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bits_ptr: *mut std::ffi::c_void = ptr::null_mut();
    let hbmp = unsafe {
        CreateDIBSection(
            None,
            &bmi,
            DIB_RGB_COLORS,
            &mut bits_ptr,
            None,
            0,
        )
    }
    .map_err(|e| format!("CreateDIBSection failed: {e}"))?;

    if bits_ptr.is_null() {
        return Err("CreateDIBSection returned null pixel pointer".into());
    }

    unsafe {
        ptr::copy_nonoverlapping(bgra.as_ptr(), bits_ptr as *mut u8, bgra.len());
    }
    Ok(hbmp)
}
