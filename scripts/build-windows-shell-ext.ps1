<#
.SYNOPSIS
  Build, stage, and optionally register/unregister SLEAP's Windows File Explorer
  shell extension (IThumbnailProvider + IPreviewHandler for .slp files).

.DESCRIPTION
  Compiles src-tauri/windows/shell-ext (slp_shell_ext.dll) and stages it to
  src-tauri/windows/bin/slp_shell_ext.dll for Tauri Windows bundling (NSIS/MSI).

  For local testing on Windows without running a full installer:
    .\scripts\build-windows-shell-ext.ps1 -Register
  To remove the per-user registration:
    .\scripts\build-windows-shell-ext.ps1 -Unregister

  Registration is strictly per-user (HKCU) and requires no Administrator rights.

.PARAMETER Register
  Install the built DLL into %LOCALAPPDATA%\SLEAP\shell-ext\ and register both
  the Thumbnail Provider and Preview Handler in HKCU via regsvr32.

.PARAMETER Unregister
  Unregister both handlers from HKCU and remove the local test DLL (skip build).

.PARAMETER DebugBuild
  Build the debug profile instead of release (faster iteration).

.PARAMETER ClearThumbCache
  Restart File Explorer and clear the Windows thumbnail cache so existing .slp
  icons regenerate immediately after registering.
#>
[CmdletBinding()]
param(
    [switch] $Register,
    [switch] $Unregister,
    [switch] $DebugBuild,
    [switch] $ClearThumbCache
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
$CrateDir = Join-Path $RepoRoot 'src-tauri\windows\shell-ext'
$StageDir = Join-Path $RepoRoot 'src-tauri\windows\bin'
$StageDll = Join-Path $StageDir 'slp_shell_ext.dll'
$InstallDir = Join-Path $env:LOCALAPPDATA 'SLEAP\shell-ext'
$InstallDll = Join-Path $InstallDir 'slp_shell_ext.dll'

function Clear-WindowsThumbCache {
    Write-Host '==> Restarting Explorer and clearing thumbnail cache...'
    Stop-Process -Name explorer -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 600
    $cacheDir = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\Explorer'
    Get-ChildItem -Path $cacheDir -Filter 'thumbcache_*.db' -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
    Start-Process explorer.exe
}

if ($Unregister) {
    Write-Host '==> Unregistering SLEAP .slp shell extension (HKCU)...'
    if (Test-Path $InstallDll) {
        $p = Start-Process -FilePath 'regsvr32.exe' -ArgumentList @('/u', '/s', "`"$InstallDll`"") -Wait -PassThru
        if ($p.ExitCode -ne 0) {
            Write-Warning "regsvr32 /u exited with code $($p.ExitCode); cleaning registry keys directly."
        }
    }
    $keysToDelete = @(
        'HKCU:\Software\Classes\.slp\ShellEx\{e357fccd-a995-4576-b01f-234630154e96}',
        'HKCU:\Software\Classes\.slp\ShellEx\{8895b1c6-b41f-4c1c-a562-0d564250836f}',
        'HKCU:\Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A01}',
        'HKCU:\Software\Classes\CLSID\{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}'
    )
    foreach ($k in $keysToDelete) {
        if (Test-Path $k) {
            Remove-Item -Path $k -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    $phKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PreviewHandlers'
    if (Test-Path $phKey) {
        Remove-ItemProperty -Path $phKey -Name '{B7D9E4A1-6C3E-4F82-9A1B-5E8C3F2D4A02}' -ErrorAction SilentlyContinue
    }
    Remove-Item -Path $InstallDll -Force -ErrorAction SilentlyContinue
    Remove-Item -Path "$InstallDll.old" -Force -ErrorAction SilentlyContinue
    if ($ClearThumbCache) {
        Clear-WindowsThumbCache
    }
    Write-Host 'Done: SLEAP .slp shell extension unregistered.'
    exit 0
}

$profile = if ($DebugBuild) { 'debug' } else { 'release' }
$cargoArgs = @('build', '--lib')
if (-not $DebugBuild) {
    $cargoArgs += '--release'
}

Write-Host "==> Building slp_shell_ext.dll ($profile)..."
Push-Location $CrateDir
try {
    & cargo @cargoArgs
    if ($LASTEXITCODE -ne 0) {
        throw "cargo build failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
}

$BuiltDll = Join-Path $CrateDir "target\$profile\slp_shell_ext.dll"
if (-not (Test-Path $BuiltDll)) {
    throw "Expected built DLL not found at $BuiltDll"
}

New-Item -ItemType Directory -Path $StageDir -Force | Out-Null
Copy-Item -Path $BuiltDll -Destination $StageDll -Force
$sizeKb = [Math]::Round((Get-Item $StageDll).Length / 1KB, 1)
Write-Host "==> Staged $StageDll ($sizeKb KB)"

if ($Register) {
    # Terminate any pooled prevhost.exe so Explorer loads the freshly built DLL immediately.
    Stop-Process -Name prevhost -Force -ErrorAction SilentlyContinue

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    # If dllhost.exe / prevhost.exe holds a lock on the prior DLL, rename it aside first.
    if (Test-Path "$InstallDll.old") {
        Remove-Item -Path "$InstallDll.old" -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path $InstallDll) {
        try {
            Remove-Item -Path $InstallDll -Force -ErrorAction Stop
        } catch {
            Move-Item -Path $InstallDll -Destination "$InstallDll.old" -Force
        }
    }
    Copy-Item -Path $StageDll -Destination $InstallDll -Force

    Write-Host "==> Registering $InstallDll (per-user HKCU)..."
    $p = Start-Process -FilePath 'regsvr32.exe' -ArgumentList @('/s', "`"$InstallDll`"") -Wait -PassThru
    if ($p.ExitCode -ne 0) {
        throw "regsvr32 failed with exit code $($p.ExitCode)"
    }
    if ($ClearThumbCache) {
        Clear-WindowsThumbCache
    }
    Write-Host ''
    Write-Host 'Registered SLEAP .slp Explorer Thumbnails + Preview Pane (HKCU).'
    Write-Host '  - Thumbnails: open any folder with .slp files in Medium/Large/Extra Large Icons view.'
    Write-Host '  - Preview Pane: press Alt+P in File Explorer and select any .slp file.'
    Write-Host '  - If old blank icons are cached, re-run with -ClearThumbCache (or run Disk Cleanup -> Thumbnails).'
}
