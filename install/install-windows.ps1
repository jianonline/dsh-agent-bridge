<#
.SYNOPSIS
  DSH Agent Bridge - one-click installer/manager for Windows 11 (10 and Server work too).

.DESCRIPTION
  Copies the package to a destination, creates the shared local auth token,
  restarts/starts the relay on 127.0.0.1:9231 (or DSH_AGENT_BRIDGE_PORT),
  registers a per-user logon autostart shortcut, and prints the extension folder
  to load in chrome://extensions. Also supports -Status, -McpConfig, and -Uninstall.

.PARAMETER Dest
  Install directory. Default: %LOCALAPPDATA%\DSH-Agent-Bridge

.PARAMETER NoAutostart
  Do not register the logon autostart entry.

.PARAMETER NoStart
  Do not start the relay now.

.PARAMETER Status
  Check relay health, Chrome extension connectivity, and autostart status.

.PARAMETER McpConfig
  Print ready-to-paste MCP server JSON config (uses -Preset full|core).

.PARAMETER Preset
  Tool preset for -McpConfig: full (32 tools, default) or core (12 essential tools).

.PARAMETER Uninstall
  Stop the relay, remove autostart, token, and installed files (delegates to uninstall-windows.ps1).

.PARAMETER KeepFiles
  With -Uninstall: keep installed files on disk.

.PARAMETER KeepToken
  With -Uninstall: keep %LOCALAPPDATA%\dsh-agent-bridge\bridge-token.txt.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\install-windows.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Status

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -McpConfig -Preset core

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\install-windows.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [string]$Dest = (Join-Path $env:LOCALAPPDATA 'DSH-Agent-Bridge'),
  [switch]$NoAutostart,
  [switch]$NoStart,
  [switch]$Status,
  [switch]$McpConfig,
  [ValidateSet('full', 'core')]
  [string]$Preset = 'full',
  [switch]$Uninstall,
  [switch]$KeepFiles,
  [switch]$KeepToken
)

$ErrorActionPreference = 'Stop'
$src = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')).TrimEnd('\', '/')
$destFull = [System.IO.Path]::GetFullPath($Dest).TrimEnd('\', '/')
$port = 9231
if ($env:DSH_AGENT_BRIDGE_PORT -and $env:DSH_AGENT_BRIDGE_PORT -match '^\d+$') {
  $port = [int]$env:DSH_AGENT_BRIDGE_PORT
}
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$vbs = Join-Path $startup 'agent-bridge.vbs'

function Say($m) { Write-Host $m }
function Fail($m) { Write-Error $m; exit 1 }

if ($Uninstall) {
  $uninstaller = Join-Path $PSScriptRoot 'uninstall-windows.ps1'
  if (-not (Test-Path -LiteralPath $uninstaller)) { Fail "missing $uninstaller" }
  & $uninstaller -Dest $destFull -KeepFiles:$KeepFiles -KeepToken:$KeepToken
  exit $LASTEXITCODE
}

if ($McpConfig) {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { Fail 'Node.js not found in PATH. Install Node.js 18+ to use the MCP server.' }
  $mcpEntry = Join-Path $destFull 'mcp-server\index.mjs'
  if (-not (Test-Path -LiteralPath $mcpEntry)) {
    $mcpEntry = Join-Path $src 'mcp-server\index.mjs'
  }
  if (-not (Test-Path -LiteralPath $mcpEntry)) { Fail "mcp-server\index.mjs not found" }
  & $nodeCmd.Source $mcpEntry --print-config --preset $Preset
  exit $LASTEXITCODE
}

if ($Status) {
  Say "=== DSH Agent Bridge Status (Windows) ==="
  Say "install dir : $destFull ($(if (Test-Path -LiteralPath $destFull) { 'exists' } else { 'not installed' }))"
  Say "autostart   : $vbs ($(if (Test-Path -LiteralPath $vbs) { 'registered' } else { 'not registered' }))"
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2
    $extState = if ($h.extensionConnected) { 'connected' } else { 'disconnected' }
    Say "relay       : running on http://127.0.0.1:$port (v$($h.version), $($h.deployment), extension=$extState)"
  } catch {
    Say "relay       : not reachable on http://127.0.0.1:$port"
  }
  exit 0
}

function Test-RealPython([string]$exePath) {
  if (-not $exePath -or -not (Test-Path -LiteralPath $exePath)) { return $false }
  if ($exePath -like '*\Microsoft\WindowsApps\*') { return $false }
  try {
    & $exePath -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)" 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  }
}

$py = $null
$pyCandidates = New-Object System.Collections.Generic.List[string]
if ($env:DSH_AGENT_BRIDGE_PYTHON) {
  $pyCandidates.Add($env:DSH_AGENT_BRIDGE_PYTHON)
}
foreach ($ver in @('314', '313', '312', '311', '310', '39', '38')) {
  $pyCandidates.Add((Join-Path $env:LOCALAPPDATA "Programs\Python\Python$ver\pythonw.exe"))
  $pyCandidates.Add((Join-Path $env:ProgramFiles "Python$ver\pythonw.exe"))
}
foreach ($cmdName in @('pythonw.exe', 'python.exe')) {
  foreach ($cmd in (Get-Command $cmdName -All -ErrorAction SilentlyContinue)) {
    $cand = $cmd.Source -replace 'python\.exe$', 'pythonw.exe'
    $pyCandidates.Add($cand)
  }
}
foreach ($cand in $pyCandidates) {
  if (Test-RealPython $cand) {
    $py = $cand
    break
  }
}
if (-not $py) { Fail 'Python 3.8+ not found. Install Python 3.8+ (python.org) and retry.' }
Say "python: $py"

if (-not [string]::Equals($destFull, $src, [System.StringComparison]::OrdinalIgnoreCase)) {
  New-Item -ItemType Directory -Force -Path $destFull | Out-Null
  $robocopy = Join-Path $env:SystemRoot 'System32\robocopy.exe'
  $rcArgs = @($src, $destFull, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP',
              '/XD', '.git', 'node_modules', '__pycache__',
              '/XF', 'bridge-token.txt', 'deployment.txt', '*.bak-*')
  & $robocopy @rcArgs | Out-Null
  if ($LASTEXITCODE -ge 8) { Fail "robocopy failed with exit code $LASTEXITCODE" }
  Say "installed into: $destFull"
}

$relayDir = Join-Path $destFull 'chrome-cdp\agent-bridge'
$extDir   = Join-Path $relayDir 'extension'
if (-not (Test-Path -LiteralPath (Join-Path $relayDir 'server.py'))) { Fail "server.py missing under $relayDir" }
if (-not (Test-Path -LiteralPath (Join-Path $extDir 'manifest.json'))) { Fail "extension manifest missing under $extDir" }

$deployFile = Join-Path $relayDir 'deployment.txt'
if (-not (Test-Path -LiteralPath $deployFile)) {
  $deployLabel = if ([string]::Equals($destFull, $src, [System.StringComparison]::OrdinalIgnoreCase)) { 'source' } else { 'installed' }
  [System.IO.File]::WriteAllText($deployFile, "$deployLabel`n", (New-Object System.Text.UTF8Encoding($false)))
}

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
$userTokenDir = Join-Path $env:LOCALAPPDATA 'dsh-agent-bridge'
New-Item -ItemType Directory -Force -Path $userTokenDir | Out-Null
Copy-Item -LiteralPath $tokenFile -Destination (Join-Path $userTokenDir 'bridge-token.txt') -Force

function Stop-ExistingRelay {
  $pids = New-Object System.Collections.Generic.HashSet[int]
  if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
    $conns = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
      if ($c.OwningProcess -gt 0) { [void]$pids.Add([int]$c.OwningProcess) }
    }
  } else {
    $lines = netstat -ano | Select-String -Pattern ":$port\s+.*LISTENING\s+(\d+)"
    foreach ($m in $lines) {
      $procId = [int]$m.Matches[0].Groups[1].Value
      if ($procId -gt 0) { [void]$pids.Add($procId) }
    }
  }
  foreach ($procId in $pids) {
    try {
      $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
      if ($proc -and $proc.CommandLine -like '*server.py*') {
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }
  for ($i = 0; $i -lt 15; $i++) {
    try {
      Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 1 | Out-Null
      Start-Sleep -Milliseconds 200
    } catch {
      break
    }
  }
}

if (-not $NoStart) {
  Stop-ExistingRelay
  & (Join-Path $destFull 'start-agent-bridge.cmd') | Out-Null
  $healthy = $false
  $h = $null
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 300
    try {
      $h = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2
      if ($h.ok) { $healthy = $true; break }
    } catch {}
  }
  if (-not $healthy) { Fail 'relay did not become healthy; run start-agent-bridge.cmd manually to see the error' }
  Say "relay: http://127.0.0.1:$port (version $($h.version), $($h.serverDir))"
} else {
  Say 'relay: not started (-NoStart)'
}

if (-not $NoAutostart) {
  New-Item -ItemType Directory -Force -Path $startup | Out-Null
  $cmd = (Join-Path $destFull 'start-agent-bridge.cmd') -replace '"', '""'
  $body = 'Set sh = CreateObject("WScript.Shell")' + "`r`n" + 'sh.Run """' + $cmd + '""", 0, False' + "`r`n"
  # Windows Script Host reads .vbs in the active system ANSI codepage (e.g. GBK on zh-CN)
  [System.IO.File]::WriteAllText($vbs, $body, [System.Text.Encoding]::Default)
  Say "autostart: $vbs"
}

Say ''
Say 'Done. Load the unpacked Chrome extension from:'
Say "  $extDir"
Say "Open chrome://extensions, enable Developer mode, choose 'Load unpacked', pick that folder,"
Say "then make sure the DSH bundle 'dsh-agent-bridge' is present in your DSH profile."
Say "Tip: run 'install\install-windows.ps1 -McpConfig' for Claude Code/Cursor/Codex/Gemini CLI,"
Say "     or 'install\uninstall-windows.ps1' to uninstall cleanly."
