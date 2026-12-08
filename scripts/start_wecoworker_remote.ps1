# Start WeCoWorker local backend (port 8765) + Cloudflare Tunnel (api-coworker.weaid.ai)
# Safe to run multiple times: checks whether port 8765 or cloudflared is already running.
# Usage: powershell -ExecutionPolicy Bypass -File scripts/start_wecoworker_remote.ps1
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $env:APPDATA "coworker"
$apiTokenFile = Join-Path $stateDir "remote-api.token"
$cfTokenFile = Join-Path $stateDir "cloudflared.token"

if (-not (Test-Path $apiTokenFile)) {
  throw "Missing $apiTokenFile. Generate it first or re-run deployment setup."
}
if (-not (Test-Path $cfTokenFile)) {
  throw "Missing $cfTokenFile. Re-fetch tunnel token with: cf tunnels token get <tunnel-id>"
}

$env:COWORKER_API_TOKEN = (Get-Content $apiTokenFile -Raw).Trim()
$env:COWORKER_WRITE_SIDECAR_TOKEN = "1"
$cfToken = (Get-Content $cfTokenFile -Raw).Trim()

$cloudflaredExe = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $cloudflaredExe) {
  $cloudflaredExe = "C:\Program Files (x86)\cloudflared\cloudflared.exe"
}
if (-not (Test-Path $cloudflaredExe)) {
  throw "cloudflared not found. Install via: winget install --source winget --id Cloudflare.cloudflared"
}

$existingCf = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue
$cfProc = $null
if ($existingCf) {
  Write-Host "[skip] cloudflared is already running (PID: $($existingCf[0].Id))."
} else {
  Write-Host "Starting cloudflared tunnel for api-coworker.weaid.ai -> http://127.0.0.1:8765 ..."
  $cfProc = Start-Process -FilePath $cloudflaredExe -ArgumentList @("tunnel", "--no-autoupdate", "run", "--token", $cfToken) -PassThru -WindowStyle Hidden
}

$portBusy = $false
try {
  $tcp = New-Object System.Net.Sockets.TcpClient
  $iar = $tcp.BeginConnect("127.0.0.1", 8765, $null, $null)
  $portBusy = $iar.AsyncWaitHandle.WaitOne(500, $false) -and $tcp.Connected
  $tcp.Close()
} catch {
  $portBusy = $false
}

if ($portBusy) {
  Write-Host "[skip] WeCoWorker backend is already listening on 127.0.0.1:8765."
  exit 0
}

try {
  Write-Host "Starting WeCoWorker backend on 127.0.0.1:8765 (https://coworker.weaid.ai & http://localhost:1420)..."
  & (Join-Path $root ".venv\Scripts\python.exe") -m coworker.server.run --cwd $root --port 8765
} finally {
  if ($cfProc -and -not $cfProc.HasExited) {
    Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue
  }
}
