<#
.SYNOPSIS
  DSH Agent Bridge - one-click uninstaller for Windows 11 (10 and Server work too).

.DESCRIPTION
  Stops any running DSH Agent Bridge relay process (server.py), removes the
  per-user logon autostart shortcut, deletes the synced user token directory
  (%LOCALAPPDATA%\dsh-agent-bridge), and removes the installed package directory
  (with a safety guard so a git source checkout is never deleted).

.PARAMETER Dest
  Installed package directory to remove. Default: %LOCALAPPDATA%\DSH-Agent-Bridge

.PARAMETER KeepFiles
  Keep the installed directory on disk (only stop relay and remove autostart/token).

.PARAMETER KeepToken
  Keep %LOCALAPPDATA%\dsh-agent-bridge\bridge-token.txt.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\uninstall-windows.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install\uninstall-windows.ps1 -Dest "D:\Tools\DSH-Agent-Bridge"
#>
[CmdletBinding()]
param(
  [string]$Dest = (Join-Path $env:LOCALAPPDATA 'DSH-Agent-Bridge'),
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

function Say($m) { Write-Host $m }

# 1. Stop running relay process (only verified server.py instances)
$stopped = New-Object System.Collections.Generic.List[int]
$candidatePids = New-Object System.Collections.Generic.HashSet[int]

if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
  $conns = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    if ($c.OwningProcess -gt 0) { [void]$candidatePids.Add([int]$c.OwningProcess) }
  }
} else {
  $lines = netstat -ano | Select-String -Pattern ":$port\s+.*LISTENING\s+(\d+)"
  foreach ($m in $lines) {
    $procId = [int]$m.Matches[0].Groups[1].Value
    if ($procId -gt 0) { [void]$candidatePids.Add($procId) }
  }
}

try {
  $pyProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -and $_.CommandLine -like '*agent-bridge*server.py*'
  }
  foreach ($p in $pyProcs) {
    if ($p.ProcessId -gt 0) { [void]$candidatePids.Add([int]$p.ProcessId) }
  }
} catch {}

foreach ($procId in $candidatePids) {
  try {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $procId" -ErrorAction SilentlyContinue
    if ($proc -and $proc.CommandLine -like '*server.py*') {
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      $stopped.Add($procId)
    }
  } catch {}
}

if ($stopped.Count -gt 0) {
  for ($i = 0; $i -lt 15; $i++) {
    try {
      Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 1 | Out-Null
      Start-Sleep -Milliseconds 200
    } catch {
      break
    }
  }
  Say "relay: stopped PID(s) $($stopped -join ', ') on port $port"
} else {
  Say "relay: not running on port $port"
}

# 2. Remove Startup autostart VBS
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$vbs = Join-Path $startup 'agent-bridge.vbs'
if (Test-Path -LiteralPath $vbs) {
  Remove-Item -LiteralPath $vbs -Force
  Say "autostart: removed $vbs"
} else {
  Say "autostart: not present ($vbs)"
}

# 3. Remove synced user token directory
$userTokenDir = Join-Path $env:LOCALAPPDATA 'dsh-agent-bridge'
if ($KeepToken) {
  Say "token: kept (-KeepToken)"
} elseif (Test-Path -LiteralPath $userTokenDir) {
  Remove-Item -LiteralPath $userTokenDir -Recurse -Force
  Say "token: removed $userTokenDir"
} else {
  Say "token: not present ($userTokenDir)"
}

# 4. Remove installed package directory (never delete a git source checkout)
if ($KeepFiles) {
  Say "files: kept (-KeepFiles)"
} elseif (Test-Path -LiteralPath $destFull) {
  $isSource = [string]::Equals($destFull, $src, [System.StringComparison]::OrdinalIgnoreCase)
  $hasGit = Test-Path -LiteralPath (Join-Path $destFull '.git')
  if ($isSource -or $hasGit) {
    Say "files: skipped removing $destFull (detected source repository)"
  } else {
    Remove-Item -LiteralPath $destFull -Recurse -Force
    Say "files: removed $destFull"
  }
} else {
  Say "files: not present ($destFull)"
}

Say ''
Say 'Uninstall complete.'
Say 'Remaining manual steps (if applicable):'
Say '  1. Open chrome://extensions and remove "DSH Agent Bridge".'
Say '  2. Remove dsh-agent-bridge from your DSH profile or MCP client config.'
