#!/usr/bin/env pwsh
<#
.SYNOPSIS
Builds the FreePlayer Windows host (Win32 + WebView2) for amd64 or ARM64.

.DESCRIPTION
Runs on an amd64 Windows machine for both architectures: MSVC ships an ARM64
cross toolchain (vcvarsamd64_arm64.bat), so no ARM hardware is needed to build.
The release workflow ships one zip per architecture:
FreePlayer-<version>-win-amd64-<timestamp>.zip and
FreePlayer-<version>-win-arm64-<timestamp>.zip.
The result is a self-contained folder next to the exe:

    <build-dir>/FreePlayer.exe
    <build-dir>/web/               (the Vite bundle copied by CMake)
    <build-dir>/WebView2Loader.dll  (not used: the static loader is linked in)

WebView2 and SQLite are fetched by CMake on a cold cache
(-DFP_WEBVIEW2_DIR / -DFP_SQLITE_DIR for offline builds).

.PARAMETER Arch
amd64 (default) or arm64. `x64` is accepted as an alias for amd64. ARM64 output
only runs on Windows on ARM (amd64 Windows cannot execute ARM64 binaries), which
is why CI only compiles it.

.PARAMETER Configuration
Debug or Release (default Release).

.PARAMETER Toolchain
clang (default) or msvc. `clang` builds with the upstream LLVM driver
(`clang.exe --target=...-windows-msvc`) and lld instead of cl.exe; the MSVC CRT,
Windows SDK and WRL headers are still required. Both Windows architectures
cross-compile from an amd64 machine. With -Oz + LTO (what this script passes)
the clang binary is about 20% smaller than the MSVC one, which is why it is the
default; `msvc` keeps the cl.exe build available.

.PARAMETER SkipWeb
Reuse the existing dist/ instead of running `pnpm build`.

.PARAMETER Test
Build and run fp_tests.exe plus the host `--self-test` gate.

.PARAMETER Package
Produce build/release/FreePlayer-<version>-win-<arch>-<timestamp>.zip.
Packaging enables LTO (smaller binary, slower link); pass -NoLto to disable it.

.PARAMETER Lto
Force link-time optimisation for any build (implied by -Package).

.PARAMETER NoLto
Disable the LTO that -Package enables.

.EXAMPLE
pwsh scripts/build-windows.ps1 -Arch amd64 -Test -Package
#>
[CmdletBinding()]
param(
  [ValidateSet('amd64', 'arm64', 'x64')][string]$Arch = 'amd64',
  [ValidateSet('Debug', 'Release')][string]$Configuration = 'Release',
  # clang (default) or msvc. clang means the upstream LLVM driver
  # (clang.exe --target=<triple>-windows-msvc), not clang-cl: same CRT, Windows
  # SDK and WRL headers, but one compiler frontend for every platform.
  [ValidateSet('msvc', 'clang')][string]$Toolchain = 'clang',
  [switch]$SkipWeb,
  [switch]$Test,
  [switch]$Package,
  [switch]$Lto,
  [switch]$NoLto,
  [string]$BuildDir
)

$ErrorActionPreference = 'Stop'
# `x64` stays a supported alias for older scripts/docs, but artifacts are named
# with the architecture the Windows ecosystem uses for release assets (amd64).
if ($Arch -eq 'x64') { $Arch = 'amd64' }
$Root = Split-Path -Parent $PSScriptRoot
if (-not $BuildDir) { $BuildDir = Join-Path $Root "build\windows-$Arch" }

function Find-Clang {
  $command = Get-Command clang -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  foreach ($candidate in @(
      (Join-Path ${env:ProgramFiles} 'LLVM\bin\clang.exe'),
      (Join-Path ${env:ProgramFiles(x86)} 'LLVM\bin\clang.exe'))) {
    if (Test-Path $candidate) { return $candidate }
  }
  throw "clang not found. Install LLVM (winget install LLVM.LLVM) and re-run."
}

function Find-VcVars([string]$TargetArch) {
  $candidates = @()
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  if (Test-Path $vswhere) {
    $install = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($install) { $candidates += $install }
  }
  foreach ($base in @(${env:ProgramFiles}, ${env:ProgramFiles(x86)})) {
    if (-not $base) { continue }
    $vsRoot = Join-Path $base 'Microsoft Visual Studio'
    if (Test-Path $vsRoot) {
      $candidates += Get-ChildItem $vsRoot -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'Community' } |
        Where-Object { Test-Path $_ }
    }
  }
  $bat = if ($TargetArch -eq 'arm64') { 'vcvarsamd64_arm64.bat' } else { 'vcvars64.bat' }
  foreach ($install in $candidates) {
    $path = Join-Path $install "VC\Auxiliary\Build\$bat"
    if (Test-Path $path) { return $path }
  }
  throw "Visual Studio MSVC build tools not found; install Visual Studio with the C++ workload."
}

function Get-PackageVersion {
  $pkg = Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json
  $version = $pkg.version
  try {
    git -C $Root describe --tags --exact-match 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { return $version }
    $hash = (git -C $Root rev-parse --short HEAD).Trim()
    if ($hash) { return "$version-$hash" }
  } catch {
    # no git (source tarball): plain package version
  }
  return $version
}

if (-not $SkipWeb) {
  Write-Host "==> building the web bundle (pnpm build)"
  Push-Location $Root
  try {
    & corepack pnpm build
    if ($LASTEXITCODE -ne 0) { throw "pnpm build failed with exit code $LASTEXITCODE" }
  } finally { Pop-Location }
}

$vsvars = Find-VcVars $Arch
Write-Host "==> MSVC environment: $vsvars"
New-Item -ItemType Directory -Force $BuildDir | Out-Null

$cmakeArgs = @(
  '-S', (Join-Path $Root 'core'),
  '-B', $BuildDir,
  '-G', 'Ninja',
  "-DCMAKE_BUILD_TYPE=$Configuration",
  '-DFP_BUILD_MACOS_APP=OFF'
)
# Pin the compilers instead of letting CMake take whichever cl/clang happens to
# be first on PATH: an LLVM install ahead of vcvars silently switches the build.
if ($Toolchain -eq 'clang') {
  $clang = Find-Clang
  $env:PATH = "$(Split-Path -Parent $clang);$env:PATH"
  $target = if ($Arch -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }
  Write-Host "==> toolchain: clang ($clang) targeting $target"
  $cmakeArgs += @(
    '-DCMAKE_C_COMPILER=clang',
    '-DCMAKE_CXX_COMPILER=clang',
    "-DCMAKE_C_FLAGS=--target=$target",
    "-DCMAKE_CXX_FLAGS=--target=$target",
    '-DCMAKE_EXE_LINKER_FLAGS=-fuse-ld=lld',
    # Same intent as MSVC's /O1 /GR- /Gy: optimise for size, no RTTI.
    "-DCMAKE_C_FLAGS_RELEASE=--target=$target -Oz -DNDEBUG",
    "-DCMAKE_CXX_FLAGS_RELEASE=--target=$target -Oz -fno-rtti -DNDEBUG"
  )
} else {
  Write-Host "==> toolchain: MSVC (cl)"
  $cmakeArgs += @('-DCMAKE_C_COMPILER=cl', '-DCMAKE_CXX_COMPILER=cl')
}
$useLto = $false
if ($Configuration -eq 'Release' -and -not $NoLto) {
  if ($Lto -or $Package) { $useLto = $true }
}
# Always pass the switch explicitly: a build directory that once enabled LTO
# would otherwise keep FP_LTO=ON from its CMake cache.
$cmakeArgs += if ($useLto) { '-DFP_LTO=ON' } else { '-DFP_LTO=OFF' }
Write-Host "==> LTO: $(if ($useLto) { 'on' } else { 'off' })"
# This command line is handed to cmd.exe, which splits on whitespace, so any
# argument carrying a space (a checkout under e.g. "C:\Users\Eason Zhang\...")
# must be quoted or CMake sees the path truncated at the first space.
$quotedArgs = $cmakeArgs | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }
$buildTarget = if ($Test) { 'FreePlayer fp_tests' } else { 'FreePlayer' }
$command = "call `"$vsvars`" >nul && cmake $($quotedArgs -join ' ') && cmake --build `"$BuildDir`" --target $buildTarget"
cmd.exe /d /c $command
if ($LASTEXITCODE -ne 0) { throw "Windows build failed with exit code $LASTEXITCODE" }

$exe = Join-Path $BuildDir 'FreePlayer.exe'
if (-not (Test-Path $exe)) { throw "build did not produce $exe" }
if (-not (Test-Path (Join-Path $BuildDir 'web\index.html'))) {
  throw "web bundle missing: run `pnpm build` (or omit -SkipWeb) so dist/ exists"
}
Write-Host "==> $exe"

if ($Test) {
  Write-Host "==> running fp_tests.exe"
  & (Join-Path $BuildDir 'fp_tests.exe')
  if ($LASTEXITCODE -ne 0) { throw "core tests failed with exit code $LASTEXITCODE" }
  Write-Host "==> running the host self-test (core + Media Foundation + WIC + code pages)"
  # Start-Process -Wait is required here: FreePlayer.exe is a WIN32 GUI
  # subsystem binary, and PowerShell's `&` does not reliably wait for one, which
  # would leave the process holding the exe and hide its exit code. Redirect the
  # log so CI shows the PASS lines of the headless self-test.
  $selfTestLog = Join-Path $BuildDir 'selftest.log'
  $process = Start-Process -FilePath $exe -ArgumentList '--self-test' -Wait -PassThru `
    -RedirectStandardOutput $selfTestLog -RedirectStandardError (Join-Path $BuildDir 'selftest.err.log')
  if (Test-Path $selfTestLog) { Get-Content $selfTestLog | Write-Host }
  if ($process.ExitCode -ne 0) {
    throw "host self-test failed with exit code $($process.ExitCode)"
  }
}

if ($Package) {
  $version = Get-PackageVersion
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $releaseDir = Join-Path $Root 'build\release'
  $stage = Join-Path $BuildDir 'package'
  $appDir = Join-Path $stage 'FreePlayer'
  if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
  New-Item -ItemType Directory -Force $appDir | Out-Null
  Copy-Item $exe $appDir
  Copy-Item (Join-Path $BuildDir 'web') (Join-Path $appDir 'web') -Recurse
  foreach ($doc in @('LICENSE', 'THIRD-PARTY-NOTICES.txt', 'SOURCE-DISTRIBUTION.md')) {
    $source = Join-Path $Root $doc
    if (Test-Path $source) { Copy-Item $source $appDir }
  }
  New-Item -ItemType Directory -Force $releaseDir | Out-Null
  $zip = Join-Path $releaseDir "FreePlayer-$version-win-$Arch-$stamp.zip"
  if (Test-Path $zip) { Remove-Item $zip -Force }
  Compress-Archive -Path $appDir -DestinationPath $zip -CompressionLevel Optimal
  Write-Host "==> $zip"
}
