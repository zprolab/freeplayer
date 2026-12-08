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
  # Passed through to build-windows.ps1 when the host has to be built.
  [ValidateSet('msvc', 'clang')][string]$Toolchain = 'clang',
  # Windows PowerShell 5.1 evaluates parameter defaults before $PSScriptRoot is
  # set, so the real default is resolved below from $Root.
  [string]$OutDir = '',
  # Optional override, mainly for testing upgrade/downgrade paths. Release builds
  # use package.json.
  [string]$Version = ''
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $Root 'build\release' }
$InstallerDir = Join-Path $Root 'installer'
$PackageVersion = if ($Version) { $Version } else { (Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json).version }

# MSI ProductVersion has only THREE numeric fields (major.minor.build, each up
# to 255/255/65535); Windows Installer ignores a fourth field when comparing
# versions for upgrades. Map semver so patch/prerelease ordering survives:
#   alpha.N -> x.y.(z*1000 + 0*100 + N)
#   beta.N  -> x.y.(z*1000 + 1*100 + N)
#   rc.N    -> x.y.(z*1000 + 2*100 + N)
#   final   -> x.y.(z*1000 + 999)
# So alpha.4=2.0.4 < alpha.5=2.0.5 < beta.1=2.0.101 < rc.1=2.0.201 <
# final=2.0.999 < 2.0.1-alpha.1=2.0.1001. This is what makes a newer MSI a
# real major upgrade instead of a second side-by-side install.
function ConvertTo-MsiVersion([string]$Semver) {
  $core = $Semver
  $pre = ''
  if ($Semver.Contains('-')) {
    $parts = $Semver -split '-', 2
    $core = $parts[0]
    $pre = $parts[1]
  }
  $numbers = @($core.Split('.') | ForEach-Object { [int]$_ })
  if ($numbers.Count -lt 3) { throw "unsupported version '$Semver' (expected x.y.z)" }
  $major, $minor, $patch = $numbers[0], $numbers[1], $numbers[2]
  if ($major -gt 255 -or $minor -gt 255 -or $patch -gt 64) {
    throw "version '$Semver' does not fit MSI's 3-field ProductVersion mapping"
  }
  $build = $patch * 1000
  if (-not $pre) {
    $build += 999
  } else {
    $phase = 300
    $number = 0
    if ($pre -match '^(?i)(alpha|beta|rc)(?:\.(\d+))?$') {
      $phase = switch ($Matches[1].ToLowerInvariant()) { 'alpha' { 0 } 'beta' { 100 } 'rc' { 200 } }
      if ($Matches[2]) { $number = [int]$Matches[2] }
    } elseif ($pre -match '^(\d+)$') {
      $number = [int]$Matches[1]
    }
    if ($number -lt 0 -or $number -ge 100) {
      throw "prerelease number in '$Semver' must be below 100 for MSI version mapping"
    }
    $build += $phase + $number
  }
  return "$major.$minor.$build"
}
$msiVersion = ConvertTo-MsiVersion $PackageVersion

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
    $buildArgs = @('-Arch', $TargetArch)
    if ($SkipWeb) { $buildArgs += '-SkipWeb' }
    if ($Toolchain -ne 'msvc') { $buildArgs += @('-Toolchain', $Toolchain) }
    # Reuse whichever PowerShell runs this script: `pnpm build:msi` launches
    # Windows PowerShell, which exists on stock machines where pwsh (7+) does not.
    $psHost = (Get-Process -Id $PID).Path
    # Out-Host keeps the child's console output out of this function's return
    # value; otherwise every line it prints would be collected into $built and
    # the summary loop below would try to Get-Item a log line instead of an MSI.
    & $psHost -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\build-windows.ps1') @buildArgs | Out-Host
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
