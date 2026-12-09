# OpenWorker agent plugin

Shared skills for coding agents that need to use or contribute to OpenWorker.
The same package is listed from the agent-agnostic marketplace
(`.agents/plugins/marketplace.json`) and the Claude Code marketplace
(`.claude-plugin/marketplace.json`).

## Install

Agent-agnostic / Codex:

```sh
codex plugin marketplace add andrewyng/openworker
codex plugin add openworker@openworker
```

Claude Code:

```sh
claude plugin marketplace add andrewyng/openworker
claude plugin install openworker@openworker
```

## Skills

| Skill | Use when |
| --- | --- |
| `openworker-harness-sdk` | Building desktop, web or Node apps with `@openworkerai/harness-sdk` |
| `openworker-desktop-dev` | Running or changing the Desktop App from this repository |
| `openworker-contribute` | Preparing a focused contribution against upstream `main` |

For the separately published Harness builder skill installer (no clone required), see
[`skills/README.md`](../../skills/README.md) in the repository root.
