<#
.SYNOPSIS
  DSH Agent Bridge - one-click installer for Windows 11 (10 and Server work too).

.DESCRIPTION
  Copies the package to a destination, creates the shared local auth token,
  starts the relay on 127.0.0.1:9231, registers a per-user logon autostart
  shortcut, and prints the extension folder to load in chrome://extensions.

.PARAMETER Dest
  Install directory. Default: %LOCALAPPDATA%\DSH-Agent-Bridge

.PARAMETER NoAutostart
  Do not register the logon autostart entry.

.PARAMETER NoStart
  Do not start the relay now.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\install-windows.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Dest "D:\Tools\DSH-Agent-Bridge"
#>
[CmdletBinding()]
param(
  [string]$Dest = (Join-Path $env:LOCALAPPDATA 'DSH-Agent-Bridge'),
  [switch]$NoAutostart,
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
$src = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
function Say($m) { Write-Host $m }
function Fail($m) { Write-Error $m; exit 1 }

$py = $null
foreach ($cand in @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\pythonw.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\pythonw.exe'))) {
  if (Test-Path -LiteralPath $cand) { $py = $cand; break }
}
if (-not $py) {
  $cmd = Get-Command pythonw.exe -ErrorAction SilentlyContinue
  if ($cmd) { $py = $cmd.Source }
}
if (-not $py) {
  $cmd = Get-Command python.exe -ErrorAction SilentlyContinue
  if ($cmd) { $py = $cmd.Source -replace 'python\.exe$', 'pythonw.exe' }
}
if (-not $py -or -not (Test-Path -LiteralPath $py)) { Fail 'Python 3 not found. Install Python 3.8+ (python.org) and retry.' }
Say "python: $py"

if ($Dest -ne $src) {
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  $robocopy = Join-Path $env:SystemRoot 'System32\robocopy.exe'
  $rcArgs = @($src, $Dest, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP',
              '/XD', '.git', 'node_modules', '/XF', 'bridge-token.txt', '*.bak-*')
  & $robocopy @rcArgs | Out-Null
  if ($LASTEXITCODE -ge 8) { Fail "robocopy failed with exit code $LASTEXITCODE" }
  Say "installed into: $Dest"
}

$relayDir = Join-Path $Dest 'chrome-cdp\agent-bridge'
$extDir   = Join-Path $relayDir 'extension'
if (-not (Test-Path -LiteralPath (Join-Path $relayDir 'server.py'))) { Fail "server.py missing under $relayDir" }
if (-not (Test-Path -LiteralPath (Join-Path $extDir 'manifest.json'))) { Fail "extension manifest missing under $extDir" }

$tokenFile = Join-Path $relayDir 'bridge-token.txt'
$reuse = $false
if (Test-Path -LiteralPath $tokenFile) {
  $existing = (Get-Content -LiteralPath $tokenFile -Raw).Trim()
  if ($existing.Length -ge 40) { $reuse = $true; Say "token: reusing $tokenFile" }
}
if (-not $reuse) {
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $bytes = [byte[]]::new(64)
  $rng.GetBytes($bytes)
  $token = ([Convert]::ToBase64String($bytes) -replace '[+/=]', '').Substring(0, 43)
  [System.IO.File]::WriteAllText($tokenFile, $token, (New-Object System.Text.UTF8Encoding($false)))
  Say "token: generated $tokenFile"
}
Copy-Item -LiteralPath $tokenFile -Destination (Join-Path $extDir 'bridge-token.txt') -Force

if (-not $NoStart) {
  & (Join-Path $Dest 'start-agent-bridge.cmd') | Out-Null
  $healthy = $false
  $h = $null
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 300
    try {
      $h = Invoke-RestMethod -Uri 'http://127.0.0.1:9231/health' -TimeoutSec 2
      if ($h.ok) { $healthy = $true; break }
    } catch {}
  }
  if (-not $healthy) { Fail 'relay did not become healthy; run start-agent-bridge.cmd manually to see the error' }
  Say "relay: http://127.0.0.1:9231 (version $($h.version), $($h.serverDir))"
} else {
  Say 'relay: not started (-NoStart)'
}

if (-not $NoAutostart) {
  $startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
  New-Item -ItemType Directory -Force -Path $startup | Out-Null
  $vbs = Join-Path $startup 'agent-bridge.vbs'
  $cmd = Join-Path $Dest 'start-agent-bridge.cmd'
  $body = 'Set sh = CreateObject("WScript.Shell")' + "`r`n" + 'sh.Run """' + $cmd + '""", 0, False' + "`r`n"
  [System.IO.File]::WriteAllText($vbs, $body, (New-Object System.Text.UTF8Encoding($false)))
  Say "autostart: $vbs"
}

Say ''
Say 'Done. Load the unpacked Chrome extension from:'
Say "  $extDir"
Say "Open chrome://extensions, enable Developer mode, choose 'Load unpacked', pick that folder,"
Say "then make sure the DSH bundle 'dsh-agent-bridge' is present in your DSH profile."