# WeCoWorker vendor open-source repositories bootstrap script
# Usage: powershell -ExecutionPolicy Bypass -File scripts/setup_vendor.ps1
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$vendor = Join-Path $root "vendor"
New-Item -ItemType Directory -Force -Path $vendor | Out-Null

$repos = @(
  @{ dir = "weopenui"; url = "https://github.com/happytalkman/weOPENUI.git" },
  @{ dir = "stitch-skills"; url = "https://github.com/google-labs-code/stitch-skills.git" },
  @{ dir = "diagram-design"; url = "https://github.com/shimo4228/diagram-design.git" },
  @{ dir = "awesome-design-md"; url = "https://github.com/VoltAgent/awesome-design-md.git" },
  @{ dir = "last30days-skill"; url = "https://github.com/mvanhorn/last30days-skill.git" },
  @{ dir = "autoclip"; url = "https://github.com/zhouxiaoka/autoclip.git" },
  @{ dir = "ppt-master"; url = "https://github.com/hugohe3/ppt-master.git" },
  @{ dir = "security-audit-skill"; url = "https://github.com/alirezarezvani/security-audit-skill.git" },
  @{ dir = "anthropic-skills"; url = "https://github.com/anthropics/skills.git" },
  @{ dir = "auto-ontology"; url = "https://github.com/happytalkman/auto-ontology.git" }
)

foreach ($r in $repos) {
  $dest = Join-Path $vendor $r.dir
  if (Test-Path (Join-Path $dest ".git")) {
    Write-Host "[skip] vendor/$($r.dir) already exists"
  } else {
    Write-Host "[clone] $($r.url) -> vendor/$($r.dir)"
    git clone --depth 1 $r.url $dest
  }
}

Write-Host "[sync] Syncing weOPENUI system prompt -> coworker/generative_ui_prompt.txt"
node (Join-Path $root "scripts/sync_openui_prompt.mjs")
Write-Host "Done! All 10 vendor packs are ready."
