# Build standalone WeCoWorker Windows Desktop Installer (WeCoWorker-Setup-0.3.4-x64.exe)
# Usage: powershell -ExecutionPolicy Bypass -File packaging/build_wecoworker_windows.ps1
$ErrorActionPreference = "Stop"

$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $Here
$PyInst = Join-Path $Root ".venv\Scripts\pyinstaller.exe"

if (-not (Test-Path $PyInst)) {
  throw "PyInstaller not found at $PyInst. Run: uv pip install --python .\.venv\Scripts\python.exe pyinstaller tzdata typer"
}

$isccCandidates = @(
  "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
  "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
  "C:\Program Files\Inno Setup 6\ISCC.exe"
)
$iscc = $isccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) {
  $iscc = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
}
if (-not $iscc) {
  throw "Inno Setup 6 (ISCC.exe) not found. Install via: winget install --source winget --id JRSoftware.InnoSetup"
}

$running = Get-Process -Name "WeCoWorker" -ErrorAction SilentlyContinue
if ($running) {
  Write-Host "Stopping running WeCoWorker desktop process..."
  $running | Stop-Process -Force
  Start-Sleep -Seconds 1
}

Write-Host "==> [1/2] PyInstaller: bundling WeCoWorker desktop app + GUI + 50 skills" -ForegroundColor Cyan
& $PyInst --noconfirm --clean `
  --distpath (Join-Path $Here "dist") `
  --workpath (Join-Path $Here "build") `
  (Join-Path $Here "wecoworker-desktop.spec")
if ($LASTEXITCODE -ne 0) { throw "PyInstaller build failed ($LASTEXITCODE)" }

Write-Host "==> [2/2] Inno Setup 6: compiling InstallShield-style Windows Setup (.exe)" -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path (Join-Path $Here "release") | Out-Null
& $iscc (Join-Path $Here "wecoworker.iss")
if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed ($LASTEXITCODE)" }

$setupExe = Get-ChildItem (Join-Path $Here "release\WeCoWorker-Setup-*.exe") | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$hash = (Get-FileHash -Path $setupExe.FullName -Algorithm SHA256).Hash
$sizeMB = [math]::Round($setupExe.Length / 1MB, 2)
Write-Host ""
Write-Host "BUILD SUCCESS:" -ForegroundColor Green
Write-Host "  File  : $($setupExe.FullName)"
Write-Host "  Size  : $sizeMB MB"
Write-Host "  SHA256: $hash"
