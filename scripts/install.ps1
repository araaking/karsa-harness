# Installs Karsa Harness on Windows, ensures `karsa` works from any folder, and runs `karsa setup`.
# Usage (from the repo folder):
#   .\scripts\install.ps1            # installs and runs `karsa setup`
#   .\scripts\install.ps1 -NoSetup   # install only (skip `karsa setup`)
#   .\scripts\install.ps1 -ShimOnly  # only rewrite the `karsa` launchers (`karsa update` runs this)

[CmdletBinding()]
param(
  [switch]$NoSetup,
  [switch]$Setup, # kept for compatibility; setup now runs by default
  [switch]$ShimOnly
)

$ErrorActionPreference = "Stop"
# `karsa update` needs a failing exit code to say that the launcher was not rewritten.
trap { [Console]::Error.WriteLine($_); exit 1 }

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

if (-not $ShimOnly) {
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
}

if (-not (Test-Path $bunBin)) {
  New-Item -ItemType Directory -Path $bunBin -Force | Out-Null
}

# -ShimOnly never takes `karsa` away from another checkout.
$shimPath = Join-Path $bunBin "karsa.cmd"
$oldShim = ""
if ($ShimOnly -and (Test-Path $shimPath)) {
  $oldShim = [System.IO.File]::ReadAllText($shimPath)
  $plain = $oldShim.Replace("%%", "%").Replace("%%", "%")
  if ($plain.IndexOf($entry, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
    Write-Host "$shimPath starts another checkout; left alone."
    exit 0
  }
}

# Every way to start Karsa must keep Bun from reading the current folder's bunfig.toml (its preload
# runs code) and .env, so both shims pass the flags. Bun's own `bun link <pkg>` launcher (.exe + .bunx)
# passes none, and .exe shadows .cmd via PATHEXT: remove it.
foreach ($bunLauncher in @((Join-Path $bunBin "karsa.exe"), (Join-Path $bunBin "karsa.bunx"))) {
  if (Test-Path $bunLauncher) {
    Remove-Item $bunLauncher -Force
    Write-Host "Removed Bun's launcher ($bunLauncher); the karsa.cmd shim replaces it."
  }
}
# An empty file of this repo, so that --config does not depend on how Bun treats NUL.
$noConfig = Join-Path $repoRoot "scripts\empty-bunfig.toml"

# cmd.exe expands %NAME% inside a .cmd file, so % in a path is doubled; `call` expands the line twice.
$useCall = $bunPath -match '\.(cmd|bat)$'
$percent = if ($useCall) { "%%%%" } else { "%%" }
$cmdBun = $bunPath.Replace("%", $percent)
$cmdEntry = $entry.Replace("%", $percent)
$cmdNoConfig = $noConfig.Replace("%", $percent)
$invoke = if ($useCall) { "call `"$cmdBun`"" } else { "`"$cmdBun`"" }
# The shim switches the console to UTF-8 (paths may hold non-ASCII characters) and puts the user's
# code page back afterwards, keeping karsa's exit code.
$shim = @(
  "@echo off"
  "setlocal"
  "for /f `"tokens=2 delims=:.`" %%a in ('chcp') do for %%b in (%%a) do set `"KARSA_CP=%%b`""
  "chcp 65001 >nul"
  "$invoke --no-env-file `"--config=$cmdNoConfig`" run `"$cmdEntry`" %*"
  "set `"KARSA_EXIT=%ERRORLEVEL%`""
  "if defined KARSA_CP chcp %KARSA_CP% >nul"
  "exit /b %KARSA_EXIT%"
) -join "`r`n"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$shimText = $shim + "`r`n"
# `karsa update` runs while cmd.exe still reads the old karsa.cmd, and cmd.exe goes on at the same byte
# offset in the new file. Blank lines cover that offset, so it only exits with karsa's code.
if ($oldShim.EndsWith($shimText)) {
  $shimText = $oldShim
} elseif ($oldShim) {
  $blank = "`r`n" * $utf8NoBom.GetByteCount($oldShim)
  $shimText = "@echo off`r`ngoto karsa`r`n" + $blank + "exit /b %ERRORLEVEL%`r`n:karsa`r`n" + $shimText
}
[System.IO.File]::WriteAllText($shimPath, $shimText, $utf8NoBom)
Write-Host "Created wrapper shim at $shimPath (using $bunPath)"

# Also create a POSIX shim so `karsa` works inside Git Bash on Windows (PATHEXT still picks karsa.cmd in PowerShell/CMD).
$shShimPath = Join-Path $bunBin "karsa"
$shBun = ($bunPath -replace '\\', '/') -replace "'", "'\''"
$shEntry = ($entry -replace '\\', '/') -replace "'", "'\''"
$shNoConfig = ($noConfig -replace '\\', '/') -replace "'", "'\''"
$shShim = "#!/usr/bin/env sh`nexec '$shBun' --no-env-file --config='$shNoConfig' run '$shEntry' " + '"$@"' + "`n"
[System.IO.File]::WriteAllText($shShimPath, $shShim, $utf8NoBom)
if ($ShimOnly) { exit 0 }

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
