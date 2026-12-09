# Installs a pinned LLVM/clang for the Windows CI jobs.
#
# The windows runner image ships an LLVM that can lag behind what the MSVC STL
# accepts: STL 14.52 (VS 2026) static-asserts on Clang < 22, while the image
# still carries LLVM 20. Rather than silently building with whatever the image
# happens to have - or bypassing the STL's version check - CI installs the same
# LLVM release the Windows build was developed against, from the official
# clang+llvm archive (much smaller than the 640 MB MSI: zstd + tar are part of
# the runner image).
#
# Bump -Version here to move CI; keep it in step with the STL the image ships.
param(
  [string]$Version = '23.1.6',
  [string]$InstallDir = ''
)

$ErrorActionPreference = 'Stop'
if (-not $InstallDir) {
  $base = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { Join-Path $env:LOCALAPPDATA 'freeplayer-build-tools' }
  $InstallDir = Join-Path $base "llvm-$Version"
}

$clang = Join-Path $InstallDir 'bin\clang.exe'
if (Test-Path $clang) {
  Write-Host "==> LLVM $Version already installed at $InstallDir"
} else {
  $asset = "clang+llvm-$Version-x86_64-pc-windows-msvc.tar.zst"
  $url = "https://github.com/llvm/llvm-project/releases/download/llvmorg-$Version/$asset"
  $archive = Join-Path ([System.IO.Path]::GetTempPath()) $asset
  $tarball = Join-Path ([System.IO.Path]::GetTempPath()) ($asset -replace '\.zst$', '')

  Write-Host "==> downloading $url"
  curl.exe -L --fail --retry 3 -o $archive $url
  if ($LASTEXITCODE -ne 0) { throw "could not download $url" }

  # zstd and tar both ship with the windows runner image. The LLVM archive is
  # compressed with a 1 GiB window, above zstd's 128 MiB default decompression
  # limit, so raise it explicitly (the runner has enough RAM).
  & zstd -d --memory=2048MB -f -o $tarball $archive
  if ($LASTEXITCODE -ne 0) { throw "zstd could not decompress $archive" }
  New-Item -ItemType Directory -Force $InstallDir | Out-Null
  & tar -xf $tarball -C $InstallDir --strip-components=1
  if ($LASTEXITCODE -ne 0) { throw "tar could not extract $tarball" }
  Remove-Item $archive, $tarball -Force -ErrorAction SilentlyContinue
}

$bin = Join-Path $InstallDir 'bin'
$env:PATH = "$bin;$env:PATH"
# Later steps (and the build script) inherit this through GITHUB_PATH.
if ($env:GITHUB_PATH) { $bin | Out-File -FilePath $env:GITHUB_PATH -Append -Encoding utf8 }

& (Join-Path $bin 'clang.exe') --version | Select-Object -First 1
