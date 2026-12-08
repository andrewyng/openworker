# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for the standalone WeCoWorker Windows Desktop App (WeCoWorker.exe)."""

import glob
import os
import sys

from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules, copy_metadata

PACKAGING = SPECPATH
ROOT = os.path.dirname(PACKAGING)
GUI_DIST = os.path.join(ROOT, "surfaces", "gui", "dist")
ICON_PATH = os.path.join(ROOT, "surfaces", "gui", "src-tauri", "icons", "icon.ico")

hiddenimports = []
datas = []
binaries = []

for pkg in ("coworker", "aisuite", "mcp", "ddgs", "croniter", "docstring_parser"):
    hiddenimports += collect_submodules(pkg)

# Builtin personas, prompts (generative_ui_prompt.txt), and builtin skills
datas += collect_data_files("coworker")
datas += copy_metadata("openworker")

# Sandbox runner sources
datas += [
    (path, "coworker/sandbox/runner_src")
    for path in sorted(glob.glob(os.path.join(ROOT, "coworker", "sandbox", "runner", "*.py")))
]
datas += [
    (src, "aisuite/toolkits_src")
    for src, _ in collect_data_files("aisuite.toolkits", include_py_files=True)
]

# Prebuilt WeCoWorker GUI SPA (Korean UI + weOPENUI + Custom 3 components)
if os.path.isdir(GUI_DIST):
    datas.append((GUI_DIST, "gui_dist"))

# Bundle lightweight vendor SKILL.md packs (skip giant binary/git folders so installer stays lean)
VENDOR_SKILL_ROOTS = [
    os.path.join(ROOT, "vendor", "diagram-design", "skills"),
    os.path.join(ROOT, "vendor", "last30days-skill", "skills"),
    os.path.join(ROOT, "vendor", "autoclip", "skills"),
    os.path.join(ROOT, "vendor", "security-audit-skill", "skills"),
    os.path.join(ROOT, "vendor", "anthropic-skills", "skills"),
    os.path.join(ROOT, "vendor", "auto-ontology", "skills"),
    os.path.join(ROOT, "vendor", "stitch-skills", "plugins", "stitch-build", "skills"),
    os.path.join(ROOT, "vendor", "stitch-skills", "plugins", "stitch-design", "skills"),
    os.path.join(ROOT, "vendor", "stitch-skills", "plugins", "stitch-utilities", "skills"),
]
for vroot in VENDOR_SKILL_ROOTS:
    if not os.path.isdir(vroot):
        continue
    for entry in sorted(os.listdir(vroot)):
        sdir = os.path.join(vroot, entry)
        md = os.path.join(sdir, "SKILL.md")
        if os.path.isfile(md):
            datas.append((md, os.path.join("bundled_skills", entry)))

for pkg in ("uvicorn", "certifi", "anyio", "websockets", "pypdf", "tzdata", "pptx", "docx", "openpyxl"):
    try:
        d, b, h = collect_all(pkg)
        datas += d
        binaries += b
        hiddenimports += h
    except Exception:
        pass

hiddenimports = [
    m for m in hiddenimports if not m.startswith("coworker.connectors.experimental")
]

a = Analysis(
    [os.path.join(PACKAGING, "desktop_entry.py")],
    pathex=[ROOT],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "scipy", "pandas", "pytest", "IPython"],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="WeCoWorker",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    icon=ICON_PATH if os.path.isfile(ICON_PATH) else None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="WeCoWorker",
)
