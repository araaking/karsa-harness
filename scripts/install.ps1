# Installs Karsa Harness on Windows, ensures `karsa` works from any folder, and runs `karsa setup`.
# Usage (from the repo folder):
#   .\scripts\install.ps1            # installs and runs `karsa setup`
#   .\scripts\install.ps1 -NoSetup   # install only (skip `karsa setup`)

[CmdletBinding()]
param(
  [switch]$NoSetup,
  [switch]$Setup # kept for compatibility; setup now runs by default
)

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$entry = Join-Path $repoRoot "src\cli\main.ts"
$bunInstall = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $env:USERPROFILE ".bun" }
$bunBin = Join-Path $bunInstall "bin"
$defaultBunExe = Join-Path $bunBin "bun.exe"

$bunApp = Get-Command bun -CommandType Application -ErrorAction SilentlyContinue |
  Where-Object { $_.Source -like "*.exe" } |
  Select-Object -First 1
if (-not $bunApp) {
  if (Test-Path $defaultBunExe) {
    $env:Path = "$bunBin;$env:Path"
    $bunPath = $defaultBunExe
  } else {
    $anyBun = Get-Command bun -CommandType Application -ErrorAction SilentlyContinue |
      Where-Object { $_.Source -match '\.(exe|cmd|bat)$' } |
      Select-Object -First 1
    if ($anyBun -and $anyBun.Source) {
      $bunPath = $anyBun.Source
    } else {
      Write-Error "Bun is not installed. Install it first with:`n  powershell -c `"irm bun.sh/install.ps1 | iex`""
      exit 1
    }
  }
} else {
  $bunPath = $bunApp.Source
}

Push-Location $repoRoot
try {
  Write-Host "Installing dependencies..."
  & $bunPath install --production --frozen-lockfile
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
  Write-Host "To develop Karsa, run ``bun install`` in $repoRoot to get the dev dependencies."
} finally {
  Pop-Location
}

if (-not (Test-Path $bunBin)) {
  New-Item -ItemType Directory -Path $bunBin -Force | Out-Null
}

# Bun's `bun link <pkg>` launcher (.exe + .bunx) fails on some Windows setups with
# "error: bun is not installed in %PATH%". Use a direct .cmd shim pointing to the resolved bun binary,
# and remove a broken Bun-generated karsa.exe/karsa.bunx pair (since .exe shadows .cmd via PATHEXT).
$bunShimExe = Join-Path $bunBin "karsa.exe"
$bunShimMeta = Join-Path $bunBin "karsa.bunx"
$keepExistingExe = $false
if ((Test-Path $bunShimExe) -and (Test-Path $bunShimMeta)) {
  try {
    & $bunShimExe --help *> $null
    if ($LASTEXITCODE -eq 0) {
      $keepExistingExe = $true
    } else {
      Remove-Item $bunShimExe, $bunShimMeta -Force
      Write-Host "Removed broken Bun launcher shim ($bunShimExe)."
    }
  } catch {
    Remove-Item $bunShimExe, $bunShimMeta -Force
    Write-Host "Removed broken Bun launcher shim ($bunShimExe)."
  }
}

if (-not $keepExistingExe) {
  $shimPath = Join-Path $bunBin "karsa.cmd"
  # cmd.exe expands %NAME% inside a .cmd file, so % in a path is doubled; `call` expands the line twice.
  $useCall = $bunPath -match '\.(cmd|bat)$'
  $percent = if ($useCall) { "%%%%" } else { "%%" }
  $cmdBun = $bunPath.Replace("%", $percent)
  $cmdEntry = $entry.Replace("%", $percent)
  $invoke = if ($useCall) { "call `"$cmdBun`"" } else { "`"$cmdBun`"" }
  $shim = @(
    "@echo off"
    "$invoke run `"$cmdEntry`" %*"
  ) -join "`r`n"
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($shimPath, $shim + "`r`n", $utf8NoBom)
  Write-Host "Created wrapper shim at $shimPath (using $bunPath)"

  # Also create a POSIX shim so `karsa` works inside Git Bash on Windows (PATHEXT still picks karsa.cmd in PowerShell/CMD).
  $shShimPath = Join-Path $bunBin "karsa"
  $shBun = ($bunPath -replace '\\', '/') -replace "'", "'\''"
  $shEntry = ($entry -replace '\\', '/') -replace "'", "'\''"
  $shShim = "#!/usr/bin/env sh`nexec '$shBun' run '$shEntry' " + '"$@"' + "`n"
  [System.IO.File]::WriteAllText($shShimPath, $shShim, $utf8NoBom)
}

# Read and write the registry value itself: [Environment]::GetEnvironmentVariable returns %VAR%
# entries expanded, and writing that back would freeze them.
$envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
$userPath = [string]$envKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$pathKind = if ($envKey.GetValueNames() -contains "Path") { $envKey.GetValueKind("Path") } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
$entries = @()
if ($userPath) {
  $entries = $userPath -split ";" | Where-Object { $_ -ne "" }
}
$normBin = $bunBin.TrimEnd("\").ToLowerInvariant()
$alreadyInUserPath = $entries | Where-Object {
  [Environment]::ExpandEnvironmentVariables($_).TrimEnd("\").ToLowerInvariant() -eq $normBin
}
if (-not $alreadyInUserPath) {
  $newUserPath = (@($entries) + $bunBin) -join ";"
  $envKey.SetValue("Path", $newUserPath, $pathKind)
  # Setting and removing a throwaway variable tells running programs that the environment changed.
  [Environment]::SetEnvironmentVariable("KARSA_PATH_REFRESH", "1", "User")
  [Environment]::SetEnvironmentVariable("KARSA_PATH_REFRESH", $null, "User")
  Write-Host "Added $bunBin to your User PATH (open a new terminal for other windows to pick it up)."
}
$envKey.Close()

$sessionEntries = $env:Path -split ";" | Where-Object { $_ -ne "" }
if (-not ($sessionEntries | Where-Object { $_.TrimEnd("\").ToLowerInvariant() -eq $normBin })) {
  $env:Path = "$bunBin;$env:Path"
}

if (-not $NoSetup) {
  & karsa setup
  exit $LASTEXITCODE
}

Write-Host ""
Write-Host "Done! Try:"
Write-Host "  karsa setup"
Write-Host "  karsa doctor"
