# Register (or remove) a Windows logon Scheduled Task so WeCoWorker backend + Cloudflare Tunnel
# start automatically after reboot without requiring administrator elevation.
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/install_autostart.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/install_autostart.ps1 -Uninstall
param(
  [switch]$Uninstall
)
$ErrorActionPreference = "Stop"

$taskName = "WeCoWorkerRemote"
$root = Split-Path -Parent $PSScriptRoot
$script = Join-Path $root "scripts\start_wecoworker_remote.ps1"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Removed scheduled task '$taskName'."
  exit 0
}

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "WeCoWorker local backend + Cloudflare Tunnel (coworker.weaid.ai)" -Force | Out-Null
Write-Host "Registered Windows logon task '$taskName' -> $script"
