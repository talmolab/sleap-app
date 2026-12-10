pub mod render;
pub mod text;

#[cfg(windows)]
mod win_preview;
#[cfg(windows)]
mod win_reg;
#[cfg(windows)]
mod win_stream;
#[cfg(windows)]
mod win_thumb;

#[cfg(windows)]
mod com_exports {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering};

    use windows::core::{implement, Error, Interface, IUnknown, Result, GUID, HRESULT};
    use windows::Win32::Foundation::{
        BOOL, CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_FAIL, E_POINTER, HINSTANCE,
        HMODULE, S_FALSE, S_OK,
    };
    use windows::Win32::System::Com::{IClassFactory, IClassFactory_Impl};
    use windows::Win32::System::LibraryLoader::{DisableThreadLibraryCalls, GetModuleFileNameW};
    use windows::Win32::System::SystemServices::DLL_PROCESS_ATTACH;

    use crate::win_preview::SlpPreviewHandler;
    use crate::win_reg::{
        register_per_user, unregister_per_user, CLSID_PREVIEW_HANDLER, CLSID_THUMBNAIL_PROVIDER,
    };
    use crate::win_thumb::SlpThumbnailProvider;

    static DLL_MODULE: AtomicIsize = AtomicIsize::new(0);
    static DLL_OBJECT_COUNT: AtomicUsize = AtomicUsize::new(0);

    pub(crate) fn inc_object_count() {
        DLL_OBJECT_COUNT.fetch_add(1, Ordering::SeqCst);
    }

    pub(crate) fn dec_object_count() {
        DLL_OBJECT_COUNT.fetch_sub(1, Ordering::SeqCst);
    }

    pub(crate) fn dll_hinstance() -> HINSTANCE {
        HINSTANCE(DLL_MODULE.load(Ordering::Relaxed) as *mut c_void)
    }

    fn current_dll_path() -> std::result::Result<String, String> {
        let hmod = HMODULE(DLL_MODULE.load(Ordering::Relaxed) as *mut c_void);
        let mut buf = vec![0u16; 32768];
        let len = unsafe { GetModuleFileNameW(hmod, &mut buf) } as usize;
        if len == 0 || len >= buf.len() {
            return Err("GetModuleFileNameW failed".into());
        }
        Ok(String::from_utf16_lossy(&buf[..len]))
    }

    #[derive(Clone, Copy)]
    enum FactoryKind {
        Thumbnail,
        Preview,
    }

    #[implement(IClassFactory)]
    struct SlpClassFactory {
        kind: FactoryKind,
    }

    impl SlpClassFactory {
        fn new(kind: FactoryKind) -> Self {
            inc_object_count();
            Self { kind }
        }
    }

    impl Drop for SlpClassFactory {
        fn drop(&mut self) {
            dec_object_count();
        }
    }

    impl IClassFactory_Impl for SlpClassFactory_Impl {
        fn CreateInstance(
            &self,
            punkouter: Option<&IUnknown>,
            riid: *const GUID,
            ppvobject: *mut *mut c_void,
        ) -> Result<()> {
            if ppvobject.is_null() || riid.is_null() {
                return Err(Error::from(E_POINTER));
            }
            unsafe {
                *ppvobject = std::ptr::null_mut();
            }
            if punkouter.is_some() {
                return Err(Error::from(CLASS_E_NOAGGREGATION));
            }

            let unk: IUnknown = match self.kind {
                FactoryKind::Thumbnail => SlpThumbnailProvider::new().into(),
                FactoryKind::Preview => SlpPreviewHandler::new().into(),
            };
            unsafe { unk.query(riid, ppvobject).ok() }
        }

        fn LockServer(&self, flock: BOOL) -> Result<()> {
            if flock.as_bool() {
                inc_object_count();
            } else {
                dec_object_count();
            }
            Ok(())
        }
    }

    #[no_mangle]
    pub unsafe extern "system" fn DllMain(
        hinst: HINSTANCE,
        reason: u32,
        _reserved: *mut c_void,
    ) -> BOOL {
        if reason == DLL_PROCESS_ATTACH {
            DLL_MODULE.store(hinst.0 as isize, Ordering::Relaxed);
            let _ = DisableThreadLibraryCalls(HMODULE(hinst.0));
        }
        BOOL(1)
    }

    #[no_mangle]
    pub unsafe extern "system" fn DllGetClassObject(
        rclsid: *const GUID,
        riid: *const GUID,
        ppv: *mut *mut c_void,
    ) -> HRESULT {
        if ppv.is_null() || rclsid.is_null() || riid.is_null() {
            return E_POINTER;
        }
        *ppv = std::ptr::null_mut();

        let clsid = *rclsid;
        let kind = if clsid == CLSID_THUMBNAIL_PROVIDER {
            FactoryKind::Thumbnail
        } else if clsid == CLSID_PREVIEW_HANDLER {
            FactoryKind::Preview
        } else {
            return CLASS_E_CLASSNOTAVAILABLE;
        };

        let factory: IClassFactory = SlpClassFactory::new(kind).into();
        factory.query(riid, ppv)
    }

    #[no_mangle]
    pub unsafe extern "system" fn DllCanUnloadNow() -> HRESULT {
        if DLL_OBJECT_COUNT.load(Ordering::SeqCst) == 0 {
            S_OK
        } else {
            S_FALSE
        }
    }

    #[no_mangle]
    pub unsafe extern "system" fn DllRegisterServer() -> HRESULT {
        match current_dll_path().and_then(|p| register_per_user(&p)) {
            Ok(()) => S_OK,
            Err(_) => E_FAIL,
        }
    }

    #[no_mangle]
    pub unsafe extern "system" fn DllUnregisterServer() -> HRESULT {
        unregister_per_user();
        S_OK
    }
}

#[cfg(windows)]
pub(crate) use com_exports::{dec_object_count, dll_hinstance, inc_object_count};
