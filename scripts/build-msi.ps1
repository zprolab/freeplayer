# Builds the per-user MSI installer(s) for FreePlayer.
#
# The MSI contains only the app (exe + web bundle + licence files). WebView2 is
# deliberately NOT embedded: the app asks at launch and opens Microsoft's online
# Evergreen bootstrapper when the runtime is missing, which keeps both MSIs tiny.
#
# Requirements: WiX Toolset v5 (`dotnet tool install --global wix --version 5.0.2`)
# and an existing build from scripts/build-windows.ps1 for the target arch.
#
# Examples:
#   pwsh scripts/build-msi.ps1                 # both amd64 and arm64
#   pwsh scripts/build-msi.ps1 -Arch amd64
#   pwsh scripts/build-msi.ps1 -Build          # build the host first

[CmdletBinding()]
param(
  [ValidateSet('amd64', 'arm64', 'both')][string]$Arch = 'both',
  [switch]$Build,
  [switch]$SkipWeb,
  [string]$OutDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'build\release')
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$InstallerDir = Join-Path $Root 'installer'
$PackageVersion = (Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version
# MSI ProductVersion is numeric (four fields max); map "2.0.0-alpha.4" to 2.0.0.4.
$baseVersion = ($PackageVersion -split '-')[0]
$preRelease = ($PackageVersion -split '-', 2)[1]
$preNumer = 0
if ($preRelease -match '\.(\d+)$') { $preNumer = [int]$Matches[1] }
$msiVersion = "$baseVersion.$preNumer"

# Stable UpgradeCodes per architecture; ProductCodes are deterministic per
# version so rebuilding the same version repairs/replaces instead of stacking.
$upgradeCodes = @{
  amd64 = '8E7C2D4A-6F1B-4C3E-9A2D-5B8F0C1E7A31'
  arm64 = 'C4A9F3B1-2D6E-47A8-9F5C-1E3B7D2A6C48'
}

function Get-DeterministicGuid([string]$Text) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Text)) }
  finally { $sha.Dispose() }
  $guidBytes = [byte[]]($bytes[0..15])
  $guidBytes[7] = [byte](($guidBytes[7] -band 0x0F) -bor 0x50)   # version 5 layout
  $guidBytes[8] = [byte](($guidBytes[8] -band 0x3F) -bor 0x80)   # RFC 4122 variant
  return ([guid]::new($guidBytes)).ToString().ToUpperInvariant()
}

function Resolve-Wix {
  $command = Get-Command wix -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  $candidate = Join-Path $env:USERPROFILE '.dotnet\tools\wix.exe'
  if (Test-Path $candidate) { return $candidate }
  throw "wix not found. Install WiX v5 with: dotnet tool install --global wix --version 5.0.2"
}

function Build-Msi([string]$TargetArch) {
  $buildDir = Join-Path $Root "build\windows-$TargetArch"
  $exe = Join-Path $buildDir 'FreePlayer.exe'
  $webDir = Join-Path $buildDir 'web'
  if ($Build -or -not (Test-Path $exe) -or -not (Test-Path (Join-Path $webDir 'index.html'))) {
    Write-Host "==> building the $TargetArch host"
    $buildArgs = @('-Arch', $TargetArch, '-SkipWeb:$SkipWeb')
    & pwsh -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\build-windows.ps1') @buildArgs
    if ($LASTEXITCODE -ne 0) { throw "build-windows.ps1 failed for $TargetArch" }
  }
  if (-not (Test-Path $exe)) { throw "missing $exe" }
  if (-not (Test-Path (Join-Path $webDir 'index.html'))) { throw "missing web bundle under $webDir" }

  $wixArch = if ($TargetArch -eq 'amd64') { 'x64' } else { 'arm64' }
  $productCode = Get-DeterministicGuid "FreePlayer:$($upgradeCodes[$TargetArch]):$PackageVersion"
  $shortcutGuid = Get-DeterministicGuid "FreePlayer:StartMenuShortcut:$TargetArch"
  $outMsi = Join-Path $OutDir "FreePlayer-$PackageVersion-win-$TargetArch.msi"
  New-Item -ItemType Directory -Force $OutDir | Out-Null
  Write-Host "==> $outMsi"

  $wixArgs = @(
    'build',
    '-arch', $wixArch,
    '-d', "ExePath=$exe",
    '-d', "WebDir=$webDir",
    '-d', "DocsDir=$Root",
    '-d', "IconPath=$(Join-Path $Root 'core\src\platform\windows\assets\FreePlayer.ico')",
    '-d', "DisplayVersion=$PackageVersion",
    '-d', "MsiVersion=$msiVersion",
    '-d', "ProductCode=$productCode",
    '-d', "UpgradeCode=$($upgradeCodes[$TargetArch])",
    '-d', "ShortcutGuid=$shortcutGuid",
    '-out', $outMsi,
    (Join-Path $InstallerDir 'FreePlayer.wxs')
  )
  & $script:Wix @wixArgs
  if ($LASTEXITCODE -ne 0) { throw "wix build failed for $TargetArch" }
  return $outMsi
}

$script:Wix = Resolve-Wix
$targets = if ($Arch -eq 'both') { @('amd64', 'arm64') } else { @($Arch) }
$built = @()
foreach ($target in $targets) {
  $built += Build-Msi $target
}
"---"
foreach ($msi in $built) {
  $item = Get-Item $msi
  "{0}  {1} bytes  sha256={2}" -f $item.Name, $item.Length, (Get-FileHash $msi -Algorithm SHA256).Hash
}
