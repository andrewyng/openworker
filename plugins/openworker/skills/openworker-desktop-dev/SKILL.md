---
name: openworker-desktop-dev
description: Run, debug or change the OpenWorker Desktop App from this repository checkout (Python coworker server, React/Vite UI, optional Tauri shell). Use when developing the Desktop App itself, not when building a separate app with the Harness SDK.
---

# Develop the OpenWorker Desktop App

The Desktop App is a native shell plus GUI over a local Python agent server. It is not the Harness SDK. Use this skill inside an OpenWorker checkout.

## Prerequisites

From `README.md` and `CONTRIBUTING.md`:

- Python 3.10+
- Node.js 20+
- For the packaged desktop shell: Rust via rustup (Tauri 2 platform prerequisites)

## Bootstrap once

```sh
bash packaging/setup_dev_env.sh
```

Creates `.venv` with the coworker package. On Windows, use WSL for this bootstrap flow (see `CONTRIBUTING.md` and issue #9).

## Start the local agent server

```sh
.venv/bin/python -m coworker.server.run --cwd ~/some/project --port 8765
```

Windows (after a working venv): `.venv\Scripts\python -m coworker.server.run ...`

Useful flags from `coworker/server/run.py`: `--cwd`, `--model`, `--host`, `--port`. Prefer documented defaults unless the user asks otherwise.

The standalone server writes a per-launch token at `<state-dir>/sidecar-8765.token`. Vite reads that user-only file. For direct API calls, send its value in the `X-OpenWorker-Token` header. The desktop app uses an in-memory launch token and does not write that token to disk.

## Start the UI

In a second terminal:

```sh
cd surfaces/gui
npm install
npm run dev
```

`CONTRIBUTING.md` asks for `npm ci` before GUI tests or development when you need a clean install.

Browser UI listens on the Vite dev port. For the full desktop window instead of the browser UI:

```sh
cd surfaces/gui
npm run tauri dev
```

The Tauri shell launches the window and supervises the server.

## Architecture reminder

```text
OpenWorker Desktop App          native shell + GUI
local agent server (Python)     engine · tools · connectors (aisuite)
your files / tools / model      runs with your keys on your machine
```

Connectors and MCP are configured in the app (see `docs/desktop/guides/connectors.md`). Sandboxing docs: `docs/openshell.md`, `docs/macos-sandbox.md`, `docs/windows-sandbox.md`. Model setup for the Desktop App: `docs/desktop-models.md` and `docs/local-servers.md`.

## Tests that match Desktop App work

| Area | Focused | Broader |
| --- | --- | --- |
| Python backend | `.venv/bin/pytest tests/test_relevant_area.py -q` | `.venv/bin/pytest tests -q --cov=coworker --cov-report=term-missing` |
| GUI logic | `cd surfaces/gui && npm test -- path/to/relevant.test.tsx` | `cd surfaces/gui && npx tsc --noEmit && npm test` |
| GUI e2e | `cd surfaces/gui && npx playwright test e2e/relevant.spec.ts` | `cd surfaces/gui && npx playwright install chromium && npm run e2e` |

CI uses Python 3.12, Node 20, and the hermetic Playwright suite.

## Do not confuse with the Harness SDK

- Desktop App engine: Python under `coworker/`
- Apps you build: TypeScript/Rust Harness under `harness/` and `@openworkerai/harness-sdk`

For SDK app work, switch to the `openworker-harness-sdk` skill.

More pointers: [references/desktop-paths.md](references/desktop-paths.md).
