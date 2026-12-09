# WeCoWorker vendor open-source repositories bootstrap script
# Usage: powershell -ExecutionPolicy Bypass -File scripts/setup_vendor.ps1 [-SkipBuild]
#   -SkipBuild  clone/sync only; skip building the weOPENUI packages the GUI imports.
param([switch]$SkipBuild)
$ErrorActionPreference = "Stop"

# Native commands don't trip $ErrorActionPreference in Windows PowerShell 5.1.
function Invoke-Checked {
  param([string]$Label, [scriptblock]$Command)
  & $Command
  if ($LASTEXITCODE -ne 0) { throw "$Label failed (exit code $LASTEXITCODE)" }
}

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
    Invoke-Checked "git clone $($r.dir)" { git clone --depth 1 $r.url $dest }
  }
}

Write-Host "[sync] Syncing weOPENUI system prompt -> coworker/generative_ui_prompt.txt"
Invoke-Checked "sync_openui_prompt" { node (Join-Path $root "scripts/sync_openui_prompt.mjs") }

if ($SkipBuild) {
  Write-Host "[skip] weOPENUI package build (-SkipBuild)"
} else {
  # surfaces/gui/openui-aliases.ts resolves @openuidev/* to vendor/weopenui/packages/*/dist,
  # so these packages must be built before `npm run dev` / vitest can load the GenUI renderer.
  $weopenui = Join-Path $vendor "weopenui"
  $pkgJson = Get-Content (Join-Path $weopenui "package.json") -Raw | ConvertFrom-Json
  $pnpm = if ($pkgJson.packageManager) { $pkgJson.packageManager } else { "pnpm@10" }
  $filters = @(
    "@openuidev/lang-core",
    "@openuidev/react-lang",
    "@openuidev/react-headless",
    "@openuidev/react-components",
    "@openuidev/react-ui"
  ) | ForEach-Object { "--filter"; "$_..." }  # trailing "..." = include workspace deps

  Push-Location $weopenui
  try {
    Write-Host "[build] Installing weOPENUI dependencies ($pnpm)"
    Invoke-Checked "pnpm install" { npx -y $pnpm install @filters }
    Write-Host "[build] Building weOPENUI packages used by surfaces/gui"
    Invoke-Checked "pnpm build" { npx -y $pnpm @filters build }
  } finally {
    Pop-Location
  }
}

Write-Host "Done! All 10 vendor packs are ready."
