; NSIS installer hooks for SLEAP's native Windows File Explorer shell extension
; (IThumbnailProvider + IPreviewHandler for .slp files, per-user HKCU registration).
;
; CLSIDs must match src-tauri/windows/shell-ext/src/win_reg.rs:
;   Thumbnail Provider : {B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}
;   Preview Handler    : {B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}
;   64-bit prevhost    : {6d2b5079-2f0b-48dd-ab7f-97cec514d30b}

!macro NSIS_HOOK_PREINSTALL
  ; If File Explorer (dllhost.exe / prevhost.exe) has slp_shell_ext.dll mapped,
  ; Windows refuses in-place overwrite but allows renaming the active DLL so
  ; the installer can drop the new DLL cleanly without a reboot prompt.
  ClearErrors
  Delete "$INSTDIR\slp_shell_ext.dll.old"
  IfFileExists "$INSTDIR\slp_shell_ext.dll" 0 +3
    ClearErrors
    Rename "$INSTDIR\slp_shell_ext.dll" "$INSTDIR\slp_shell_ext.dll.old"
  ClearErrors
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Clean up previous renamed DLL immediately if unlocked, else on next reboot.
  ClearErrors
  Delete /REBOOTOK "$INSTDIR\slp_shell_ext.dll.old"
  ClearErrors

  IfFileExists "$INSTDIR\slp_shell_ext.dll" 0 sleap_shell_ext_post_done
    ; 1. Thumbnail Provider CLSID (HKCU)
    WriteRegStr HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}" "" "SLEAP .slp Thumbnail Provider"
    WriteRegStr HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}\InprocServer32" "" "$INSTDIR\slp_shell_ext.dll"
    WriteRegStr HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}\InprocServer32" "ThreadingModel" "Apartment"

    ; 2. Preview Handler CLSID (HKCU, isolated in 64-bit prevhost.exe)
    WriteRegStr HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}" "" "SLEAP .slp Preview Handler"
    WriteRegStr HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}" "DisplayName" "SLEAP .slp Preview Handler"
    WriteRegStr HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}" "AppID" "{6d2b5079-2f0b-48dd-ab7f-97cec514d30b}"
    WriteRegStr HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}\InprocServer32" "" "$INSTDIR\slp_shell_ext.dll"
    WriteRegStr HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}\InprocServer32" "ThreadingModel" "Apartment"

    ; 3. Register preview handler in per-user PreviewHandlers list
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\PreviewHandlers" "{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}" "SLEAP .slp Preview Handler"

    ; 4. Bind both handlers to .slp
    WriteRegStr HKCU "Software\Classes\.slp\ShellEx\{e357fccd-a995-4576-b01f-234630154e96}" "" "{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}"
    WriteRegStr HKCU "Software\Classes\.slp\ShellEx\{8895b1c6-b41f-4c1c-a562-0d564250836f}" "" "{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}"

    ; Notify File Explorer to refresh thumbnails & preview associations
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  sleap_shell_ext_post_done:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Remove only SLEAP's specific shell extension keys/values
  DeleteRegKey HKCU "Software\Classes\.slp\ShellEx\{e357fccd-a995-4576-b01f-234630154e96}"
  DeleteRegKey HKCU "Software\Classes\.slp\ShellEx\{8895b1c6-b41f-4c1c-a562-0d564250836f}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\PreviewHandlers" "{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}"
  DeleteRegKey HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}"
  DeleteRegKey HKCU "Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}"

  ClearErrors
  Delete /REBOOTOK "$INSTDIR\slp_shell_ext.dll"
  Delete /REBOOTOK "$INSTDIR\slp_shell_ext.dll.old"
  ClearErrors

  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
