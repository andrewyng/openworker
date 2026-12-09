# Harness SDK map

Pointers into the OpenWorker repository. Prefer these over guessing APIs.

## Packages

| Package | Role |
| --- | --- |
| `@openworkerai/harness-sdk` | TypeScript SDK (npm); manages the Rust harness as a child process |
| `@openworkerai/openworker-harness-builder` | Installer for the app-building skill across coding agents |
| Rust crates under `harness/` | In-process embedding and native host work |

Published skill releases record a tested SDK pin in `references/installation.json` inside the installed skill. Skill and SDK versions can differ.

## Builder skill agents

| `--agent` | Destination |
| --- | --- |
| `openworker` | `.coworker/skills/` or the Desktop App global skills folder |
| `claude` | `.claude/skills/` or `~/.claude/skills/` |
| `copilot` | `.github/skills/` or `~/.copilot/skills/` |
| `codex`, `cursor`, `gemini`, `opencode`, `windsurf`, `agents` | `.agents/skills/` or `~/.agents/skills/` |

Detection without naming an agent: `npx @openworkerai/openworker-harness-builder --detect-agents --project .` (or `--global`). Replacement of an existing skill needs confirmation or `--replace-existing`.

## Docs index

Start at `docs/harness/guides/index.md` for the full guide table. Installation is `docs/harness/guides/installation.md` (`npm install @openworkerai/harness-sdk` only).
