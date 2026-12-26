# OpenWorker Agent Teams CLI reference

[Quickstart](../README.md) · [Automation](#automation) · [Commands](#commands) · [Terminal](#terminal-commands) · [Providers](#providers-and-models) · [Approvals](#approvals) · [Board](#board-and-worktrees) · [Skills and MCP](#skills-memory-and-tools) · [External agents](#external-agents) · [OpenShell](#openshell) · [Troubleshooting](#troubleshooting) · [Source builds](#source-builds-and-tests)

`owteams` and `owteams-cli` are equivalent. This reference tracks the code in this checkout. A published beta may have fewer commands or different labels. Check `owteams --version` and `owteams --help` on the machine running the job. In examples, uppercase names such as `SESSION_ID` stand for values you supply.

## Automation

Use `run` for one agent and one task. Use a Board when you need assignments, review tickets or integration across workers. A script driving `run` cannot resume a team session.

### A minimal unattended run

Configure a [provider](#providers-and-models) first. Run from a trusted project directory. The example uses a POSIX shell. Redirecting stdin prevents the CLI from waiting for a person at the terminal.

```sh
owteams run --approval-mode ask --format json \
  "Read the project and identify the test command. Do not edit files." </dev/null
```

To pass a document or pipe a prompt, choose one input source per call.

```sh
owteams run --prompt-file request.txt --format json
printf '%s\n' 'List the top-level source directories.' | owteams run --prompt-file -
owteams run -f notes.md -f diagram.png "Compare these two attachments."
```

An automation should set the working directory explicitly, keep stdout separate from stderr, check the process exit code and inspect the final event. Preserve the session ID when you need a follow-up. Review refusals and verify the requested outcome even after a successful exit.

### JSON and exit status

`run --format json` writes one JSON object per line. Ordinary events can describe model output, tools and interruptions. The final `type: "result"` event carries `status`, `finalOutput` when available, `sessionId`, `model`, `approvalMode`, `usage` and `ms`. A failed turn can include `failure`. A startup error can exit before emitting a result. Do not parse terminal decorations or assume the last text delta is the final answer.

This Python 3 example captures the final output, flags refused calls and avoids printing raw tool arguments. Use `owteams.cmd` in place of `owteams` if your Windows installation requires the npm command shim.

```python
import json
import subprocess

job = subprocess.run(
    ["owteams", "run", "--format", "json", "--approval-mode", "ask",
     "Read the project and identify its test command. Do not edit files."],
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, encoding="utf-8",
)
events = [json.loads(line) for line in job.stdout.splitlines() if line.strip()]
result = events[-1] if events else {}
if job.returncode or result.get("type") != "result" or result.get("status") != "completed":
    raise SystemExit(job.returncode or 1)
if any(e.get("type") == "approval" and e.get("decision") in ("refused", "deny")
       for e in events):
    raise SystemExit("An action was refused. Inspect the session before continuing.")
print(result.get("finalOutput", ""))
```

| Exit | Meaning | Next step |
| --- | --- | --- |
| 0 | Turn completed | Check the answer, evidence and any refused actions. |
| 1 | CLI or runtime error | Inspect stderr and the saved state before retrying. |
| 2 | Invalid arguments or configuration | Correct the invocation. |
| 3 | Turn failed or needs input | Read the result and resume interactively if a decision is pending. |
| 130 | Cancelled or interrupted by a signal | Check side effects before restarting. |

In default output mode the answer goes to stdout and activity to stderr. `session list --format json` produces a **single JSON array**, unlike the event stream from `run`. Session data and event records can contain private project text.

### Run input and interaction

| Input | Behavior |
| --- | --- |
| `--prompt TEXT` | Highest priority, followed by `--prompt-file`, positional words, then piped stdin. Empty prompts are rejected. |
| `--prompt-file PATH` | Read a UTF-8 prompt. Use `-` for stdin. |
| `-f PATH`, `--file PATH` | Attach up to eight regular files to a new prompt. Images, PDFs and UTF-8 text depend on model support. Paths resolve from the invoking directory, even with `--dir`. |
| `--format default`, `--format json` | Choose text or newline-delimited events. JSON alone does not disable interaction. |
| `--auto-answer` | Apply unattended question handling even at a terminal. This does not grant tool approvals. |

A run is attended when stdin and stderr are terminals and the prompt is not piped. When unattended, a call that needs human approval is refused. The agent may still complete the turn. Free-text questions receive a conservative fallback. A required choice can leave the run interrupted. Inspect it using `owteams -s SESSION_ID`. If a previous non-team turn is pending, `owteams run -s SESSION_ID` can continue it without a new prompt at a terminal.

## Commands

| Shell command | Purpose |
| --- | --- |
| `owteams [message]` | Start or resume this project’s team. An optional message starts the conversation. |
| `owteams team`, `owteams mode=team` | Explicit team launch. Use `--board` for the lower-level Board entry point, including explicitly named workers. |
| `owteams serve [--port PORT]` | Start or resume the [headless Board](#headless-board-on-a-remote-host). Configure the provider first. |
| `owteams solo [message]` | Start one agent without a Board. `owteams solo -c` continues the latest solo session. |
| `owteams run [message]` | Run one non-team turn and exit. See [automation](#automation). |
| `owteams session list [--format json]` | List saved sessions for this directory. `sessions` is an alias. |
| `owteams providers [list]`, `owteams models [PROVIDER]` | Inspect connections and model catalogs. |
| `owteams providers setup`, `owteams providers chatgpt` | Configure a provider interactively or connect a ChatGPT plan. |
| `owteams providers add NAME`, `owteams providers remove NAME` | Save or remove a project credential. |
| `owteams mcp list`, `owteams mcp add …`, `owteams mcp remove NAME` | Manage project MCP servers. See [MCP](#mcp-connections). |
| `owteams worker pair URL NAME`, `owteams worker join` | Connect a separately started worker to a running Board. See [joining](#join-an-existing-team). |

### Session and launch flags

| Flag | Meaning |
| --- | --- |
| `--dir PATH` | Use an existing directory for the project and session lookup. |
| `-c`, `--continue` | Resume the most recent compatible session. Use an explicit mode or ID to avoid ambiguity. |
| `-s ID`, `--session ID` | Resume the specified session. A unique prefix works. |
| `--fork` | With `-s` or `-c`, copy a non-team conversation and keep the original. Boards cannot be forked. |
| `-m PROVIDER/MODEL`, `--model PROVIDER/MODEL` | Select a model for a new or forked conversation. |
| `--approval-mode MODE` | Choose `ask`, `auto-approve` or `bypass-approvals`. |
| `--reviewer-model PROVIDER/MODEL` | Choose the model to review eligible actions in **Approve for me** mode. |
| `--env-file PATH` | Read an additional key file. Repeatable. |
| `--sandbox off`, `--sandbox openshell` | Choose host execution or [OpenShell](#openshell). A saved team or procedure can specify its backend. |
| `--board`, `--board-role NAME=ROLE` | Enable a Work board and optionally label each named worker. Repeat the role flag once per worker. |
| `--lead-runtime NAME` | Choose `openworker`, `claude` or `codex` for a new Board. The saved Lead runtime stays fixed. |
| `--worker-runtime NAME` | Explicitly enable a vendor worker runtime. Local teams detect installed CLIs automatically. OpenShell accepts `codex` here for app-server teams. |
| `--harness-protocol NAME`, `--team-protocol NAME` | Choose [sandbox transports](#sandbox-transports) for the native harness and vendor team respectively. |
| `--subagents` | Enable short-lived SDK sub-agents sharing the parent workspace and sandbox. Keep the flag when resuming. These are separate from roster workers. |
| `--thinking` | Show reasoning when supplied by the model. |
| `--no-color` | Disable terminal color. `NO_COLOR` also works. |
| `-h`, `--help`, `-v`, `--version` | Print usage or the installed version and exit. |

### Continuing work

```sh
owteams session list
owteams -s SESSION_ID
owteams solo -c --fork -m PROVIDER/MODEL
owteams run -s SOLO_SESSION_ID "Now check the empty case."
```

Run these separately. Exit the active CLI before starting another process against the same project state. A plain continuation keeps the saved model and runtime settings. A Board keeps its Lead conversation. Use `/compact` for a long session or a new directory for a separate team. A compatible local runtime may require a fresh decision the first time a changed application tool runs after resume. Finish or cancel pending turns before replacing their tools.

## Headless Board on a remote host

Run the normal CLI on your own machine or VM and control the team from a browser. This is a single operator session. Configure a provider on the host first, using the same account, project directory and `OW_HOME` you will use for the server. For interactive setup, run `owteams` once and exit with `/exit`.

On the host, from the project directory, start the Board in a persistent terminal such as tmux.

```sh
tmux new -s owteams
owteams serve --port 7331
```

Copy the private operator URL locally. Press **Ctrl+B**, then **D** to detach. The CLI stays in the foreground inside tmux. To stop it, reattach with `tmux attach -t owteams` and press **Ctrl+C**. For automatic startup after reboot, run the same foreground command under your service manager.

On your laptop, forward the same loopback port, replacing `USER@HOST` with your SSH destination.

```sh
ssh -N -L 127.0.0.1:7331:127.0.0.1:7331 USER@HOST
```

Open the full operator URL, including its path and fragment. Keep `127.0.0.1` and the port unchanged. Use the Board for Lead chat, questions, approvals and task assignments. Closing the tunnel disconnects your browser. The host keeps working until it needs input. Reconnect with the same tunnel. Preview servers use their own ports.

* Omit `--port` to pick a free port. The Board listens only on the host’s loopback interface. Both links are private. When neither output stream is a terminal, the CLI prints the path to `board-links.json`. Read its `operator` or `viewer` field on the host.
* Restarting the CLI rotates both links. Reuse the same project and profile to resume the Board. Inspect interrupted tasks before retrying. A fixed port does not preserve a running process.
* Local worker discovery uses the host account’s PATH and logins. Install and sign in to the desired CLIs there. OpenShell uses the same [sandbox options](#openshell) and runtime restrictions as an interactive team. Model inference runs wherever the selected provider serves the model.

## Terminal commands

These commands belong in the interactive prompt. Availability depends on the session and runtime. Type `/help` to see the active list.

| Command | Effect |
| --- | --- |
| `/status`, `/usage` | Show session details or tokens used in this window. |
| `/activity`, `Ctrl+O` | Inspect the last turn’s tool calls and decisions in a rich terminal. |
| `/attach-plan CARD` | Attach the latest completed Lead reply as a Markdown plan to a backlog ticket or open parent. |
| `/answer CARD [TEXT]`, `/chat TEXT` | Reopen a question or answer it directly. Press Esc in the ticket picker to answer later and return to chat. |
| `/board`, `/ui` | Open the operator Board or team workspace. |
| `/board view-only` | Open in View mode and print the viewer link. |
| `/board-links`, `/board links` | Print links without opening the browser. Redirected output points to a private file. |
| `/board work-1`, `/board usage [CARD]` | Open a ticket or inspect measured usage for the Board or a single ticket. |
| `/board channel NAME`, `/board mcp` | Read recent channel posts or print the read-only Board MCP URL. |
| `/worker [NAME]` | Open the roster or inspect a worker’s activity. Use arrows to select, Tab for approvals, Enter for activity and D to duplicate or invite another worker. |
| `/worker NAME approvals manual`, `/worker NAME approvals reviewer` | Set a local native worker’s mode. The older `auto` spelling also selects **Approve for me**. |
| `/worker stop [NAME]` | Stop a queued or active assignment. Specify a name if several are active. |
| `/computer-use view [MINUTES] [WORKER]`, `/computer-use control [MINUTES] [WORKER]` | Let the Lead see, or see and use, this screen. Shows what you are agreeing to and asks once: this turn, this session, or deny. With `control`, the agent may use the Start menu, the taskbar and the desktop; the first time it wants to click or type in any other program you are asked in this terminal and on the Board, and an answer in one closes the other: allow for this session, always (kept in `computer-use-apps.json` in the CLI home), or deny. Terminals, the Run box and code editors with a terminal are always refused. While any question waits for you (an approval, an agent's question, a program to allow), no agent can click or type. While an agent has control, every change made on the Board except Stop needs a second Confirm step, and the agent stays paused until you confirm or cancel. With a worker's name the answer is for that worker alone: if it is on a task the access starts now, otherwise it starts with its next task. Access for one task ends with that task; access for the session starts again with each of its tasks until the time runs out. Several agents may have access; one uses the screen at a time and the others wait in line. While an agent is at work, a mark on the desktop names it. Needs `--computer-use` at start (or `"computerUse": true` in the config file). Windows only; not for OpenShell teams, other runtimes or `serve`. |
| `--computer-use-roles lead,researcher` (or `"computerUseRoles": ["lead", "researcher"]` in the config file) | Switch computer use on for these roles only: `lead`, `worker` (a worker without a role) or a role name. Without it, `--computer-use` covers every role. When a worker needs the screen and has no access, the footer and the Board's Approvals page say so, with the command to give it. On the Board, Team → Add agent has a Computer use box for one agent on the OpenWorker engine; its setting comes before the role list. The Approvals page also lists access that waits for a worker's next task, with Stop to take it back. |
| `/computer-use status`, `/computer-use off [WORKER]` | Show the Lead and each worker that is working or holds access for its next task, or end access now. `off` without a name ends it for everyone; `off lead` ends the Lead's alone. Ctrl+Alt+Escape also ends it. |
| `/worker resolve TASK completed`, `/worker resolve TASK stopped` | Record a checked outcome using the Mailroom task ID. |
| `/board resolve CARD completed`, `/board resolve CARD stopped` | Resolve a card with no recorded Mailroom task. Inspect the checkout first. |
| `/settings` | Edit or publish operating procedures. Use the browser’s Settings for approval defaults. |
| `/team-operating-model [set TEXT]` | Show or replace the Lead’s project operating guide. |
| `/skill`, `/skill load NAME` | Browse, assign or load installed skills. |
| `/providers`, `/model [PROVIDER/MODEL]` | Manage connections or inspect the model. A supported model change can continue a standalone session in a copy. |
| `/output-limit [PROVIDER/MODEL] [TOKENS\|default]` | Show or change a model’s output limit in this project. Omit the model for the current native agent. Use `default` to clear the override. |
| `/approvals [MODE]` | Inspect or change approvals. Use the command values in [Approvals](#approvals). |
| `/sessions [NUMBER]`, `/new` | List or switch sessions, or start a new solo conversation. |
| `/compact [GUIDANCE]` | Summarize prior context between turns. The original transcript remains available. |
| `/pairing`, `/invite-token`, `/board invite`, `/board revoke` | [Pair, invite or revoke a worker](#join-an-existing-team). |
| `/help`, `/exit` | List commands or leave the session. |

Press **F2** to open the Board without losing your draft. **Esc** dismisses a menu first, then stops the foreground turn. Ctrl+C still works. During a turn, use `/status`, `/usage`, `/activity`, `/help` and `/board` immediately. Commands that change sessions need an idle prompt.

End a line with a backslash for multiline input. Pasted blocks are sent together. Enter during a native Board Lead turn sends guidance when steering is available. Other transports may queue the next message. Type `@` and part of a ticket ID, then use arrows and Tab or Enter to insert a reference. Ctrl+C stops a turn. Press it twice at an empty prompt to exit.

## Providers and models

Use `owteams providers setup` before running an unattended job. In a team session, use `/providers` or **Settings → Models & keys** instead of opening a second writer. A fresh interactive native session offers an API key, ChatGPT, vLLM or Ollama when no connection is usable. The full provider picker also offers OpenRouter sign-in and custom endpoints.

```sh
owteams providers list
owteams providers setup
owteams models openai
owteams providers chatgpt
owteams models chatgpt
```

Run only the commands you need. Catalog calls and sign-in require the relevant service. Use the provider’s actual model or deployment ID. For example, `huggingface/ORG/MODEL` keeps the slash inside the repository name. A compatible provider may accept a typed model ID even when the picker has no entry for it.

| Provider ID | Credential or endpoint | Model selection |
| --- | --- | --- |
| `chatgpt` | `owteams providers chatgpt` | Choose from the signed-in account catalog. Local native workers can share the plan. |
| `openai` | `OPENAI_API_KEY`, optional `OPENAI_BASE_URL` | Responses API |
| `anthropic` | `ANTHROPIC_API_KEY` | Anthropic Messages |
| `gemini` | `GEMINI_API_KEY` | Google Gemini |
| `openrouter` | `OPENROUTER_API_KEY` or OpenRouter sign-in | Use an OpenRouter model ID. Sign-in uses OpenRouter credits. |
| `fireworks`, `together` | `FIREWORKS_API_KEY`, `TOGETHER_API_KEY` respectively | Chat Completions |
| `nvidia` | `NVIDIA_API_KEY` | Choose a hosted Nemotron model including its namespace. |
| `huggingface` | `HF_TOKEN` with Inference Providers access | Use the repository ID. A `:provider` suffix can select an inference provider. |
| `bedrock` | `AWS_BEARER_TOKEN_BEDROCK` and `AWS_REGION` or `AWS_DEFAULT_REGION` | Use a Bedrock model or inference profile ID for the selected region. Default region is `us-west-2`. |
| `azure` | `AZURE_OPENAI_API_KEY` and `AZURE_OPENAI_ENDPOINT` | Foundry **Responses**. Pass the Azure deployment name. |
| `azure-chat` | Same Azure variables | Foundry **Chat Completions**. Pass the Azure deployment name. |
| `ollama` | Connect Ollama, default `http://127.0.0.1:11434/v1` | Start a tool-capable model first. |
| `llamacpp` | Connect llama.cpp, default `http://127.0.0.1:8080/v1`, optional `LLAMA_API_KEY` | Start `llama-server` on loopback or use an SSH tunnel. Choose **Find models**, select a model, then **Test & connect** to send a short chat request. |
| `vllm` | Connect vLLM, default `http://127.0.0.1:8000/v1`, optional `VLLM_API_KEY` | Choose a model served by that endpoint. |
| `local` | `OPENWORKER_LOCAL_URL` | OpenAI-compatible Chat Completions endpoint |

For Azure, enter the resource URL and choose the API supported by the deployment. The CLI also accepts Foundry URLs ending in `/openai/v1/chat/completions` or `/openai/v1/responses` and normalizes them to the resource base. For Bedrock, match the region to the selected profile. A model can appear in a provider catalog without being enabled for your account.

### Configuration and credential storage

The CLI resolves its profile from `OW_HOME`, then the older `OPENWORKER_CLI_HOME`, then `~/.openworker/cli`. The profile contains `config.json`, optional `env`, sign-in state and a `projects/` directory. Keep it private and outside your source tree. Project state is keyed by the resolved directory path. A symlink resolving to the same directory uses the same project state. A different profile or project path uses separate state.

```sh
# POSIX shell. Use a separate profile for a trial.
export OW_HOME="$(mktemp -d)"
owteams
```

A new profile still sees provider environment variables. For a clean onboarding test, use a shell without configured keys or model variables. Unset `OW_HOME` afterward to return to the previous profile.

- **Environment files.** The shell takes precedence. The CLI reads the profile’s `env`, then each `--env-file` in order. Each file fills missing or empty variables. Use one `NAME=value` per line. Blank lines and comments are ignored. Files are parsed as data.
- **Saved keys.** On macOS and Windows, `owteams providers add NAME` takes the configured environment variable or piped input and stores the connection for the project using Keychain or DPAPI. `owteams providers remove NAME` removes the saved connection. Revoke the key with the provider if needed. On Linux, use environment variables or a protected env file for persistence.
- **ChatGPT.** Open the printed link on the same computer. The renewable credential lives in `chatgpt-plan.json` under the profile. Keep the file and sign-in links private. Local native agents can share eligible inference. OpenShell needs a separately configured provider.
- **Model selection.** For a new local team, `-m` overrides `OPENWORKER_MODEL`, then the saved project model from setup, then the profile’s `model`. A saved ChatGPT plan or usable provider default may supply a fallback. Use an explicit model for reproducible jobs.
- **Worker models.** Set a role’s model under **Settings → Models & keys → Agent defaults**. A worker-specific model takes precedence for new assignments. Running assignments keep their model. Joined workers select their own model.

Provider setup preselects a compatible catalog entry. The selected model is saved per provider in the project’s `provider-defaults.json`. ChatGPT sign-in keeps a previously available plan model or picks the first visible one. A native worker inherits the project model unless assigned a role or worker override. In an idle worker’s chat, select the model name to change its next assignment.

For Claude Code, choose a versioned model such as **Opus 5.5** or **Fable 5.2**. Availability depends on your account. Codex lists visible models in the order reported by the installed CLI. **Refresh models** reloads the catalog. If discovery fails, pick a saved model or enter an exact ID.

### Example profile

Save this example as `config.json` in the CLI profile. It assumes a local server that exposes the model `coding-model`. Replace it with the ID your server returns. Omit `apiKeyEnv` for a keyless server.

```json
{
  "leadRuntime": "openworker",
  "model": "lab/coding-model",
  "approvalMode": "ask",
  "reviewerModel": "lab/coding-model",
  "providers": [
    {
      "id": "lab",
      "api": "chat-completions",
      "baseUrl": "http://127.0.0.1:8000/v1",
      "apiKeyEnv": "LAB_API_KEY"
    }
  ],
  "workerRoles": {
    "implementer": { "runtime": "openworker", "model": "lab/coding-model" }
  },
  "modelOutputLimits": { "lab/coding-model": 32768 },
  "workerConcurrency": { "implementer": 2, "verifier": 1 }
}
```

Native agents request up to **16,384 output tokens per model call** by default. Set profile defaults by full model ID in `modelOutputLimits`. Override them per project under **Settings → Models & keys → Agent defaults** or with `/output-limit lab/coding-model 32768`. The Lead and workers using that model pick up the change on their next turn. The range is 1–255,488 tokens, subject to the provider’s limits and the remaining turn budget. This leaves context size and compaction unchanged. ChatGPT plans and external CLIs manage their own output.

Provider IDs start with a lowercase letter and contain up to 32 lowercase letters, digits, hyphens or underscores. `chatgpt` is reserved. A custom ID matching another built-in ID overrides that provider. The supported `api` values are `responses`, `chat-completions`, `anthropic` and `gemini`. Use a versioned HTTPS base URL or loopback HTTP without embedded credentials.

`workerRoles` maps role IDs to a runtime and model. Supported runtimes are `openworker`, `claude`, `codex` and `opencode`. A mapping enables that runtime. Sandbox roles can also supply `openshellImage` and `openshellProvider`. `workerConcurrency` accepts positive integers for `implementer`, `verifier`, `researcher`, `designer` and `custom`. Limits apply across active Boards in that CLI process. The local runtime allows four concurrent turns per agent profile. Extra assignments wait for a free slot.

## Approvals

| CLI value | Display name | Behavior |
| --- | --- | --- |
| `ask` | **Ask me** | Ask for actions such as file edits and shell commands. Local reads and searches normally run directly. |
| `auto-approve` | **Approve for me** | AI can approve or deny the agent’s proposed tool calls. When unsure, it asks you. |
| `bypass-approvals` | Bypass approvals | Skip routine approval prompts. Fixed runtime restrictions and explicit owner merge decisions still apply. |

New native Board Leads and supported local Codex Leads default to **Approve for me**. Use `--approval-mode ask` for manual review. Explicit settings and resumed sessions keep their choices. Solo sessions and transports without a reviewer keep manual approval by default. Managed native Implementers and Verifiers start with **Approve for me** unless you change the Board default. Changing the Lead’s mode leaves worker choices alone.

- **Lead.** Use the Lead composer, **Settings → Approvals**, `/approvals MODE` or Shift+Tab. On a supported local native Lead, switch between **Ask me** and **Approve for me** during a turn. The new mode applies to future tool calls. A pending request still needs an answer. Switching to **Bypass approvals** requires an idle Lead. A standalone native conversation can continue in a copy after a mode change.
- **Worker.** The worker composer, Settings and `/worker` control the same per-worker policy. Press Tab on a worker or type `/worker implementer-1 approvals reviewer`. Use `manual` to switch back. Only local native workers with runtime support can change during a task. A waiting approval still requires its own answer.
- **Board default.** Save the default for new and duplicated native workers under **Settings → Approvals**. **Apply default to all** asks for confirmation before updating eligible existing workers. If an update fails, check the named workers individually.
- **Decision.** In the interactive picker choose a number or use arrows and Enter. Page through long files or diffs before approving. In a plain text prompt, `y` allows once, `a` grants the offered session permission and `n REASON` denies with an optional explanation. A session grant may cover different arguments to the same tool.

Routine assigned Board and team messaging calls can use application policy. The Lead can prepare a workspace, inspect submissions and integrate eligible changes. Ticket ownership, revision and evidence checks still apply. An agent can inspect and stop its own managed processes. Shell commands, starting a preview and external actions can still require review.

The reviewer receives relevant operator requests, collaborator reports and application facts as separate evidence when supported. A teammate cannot authorize an action. Missing context or a changed assignment can require a human decision. For a managed preview, the proposed tool’s restrictions and an already running listener are different facts.

In agent chat or **Approvals**, use **Allow once** for one request. If offered, **Allow shell commands for this session** covers later shell commands from this agent, even with different arguments. The same rule applies to other named tools. Choose **Don’t allow** to decline. Owner merge requests and one-time prompts cannot grant session access.

For eligible requests in Lead chat or **Approvals**, a timed permission can cover a ticket or all tickets on the Board. Durations are 30 minutes, 1 hour, 2 hours or 4 hours. Review **Approvals → Active permissions** to revoke a grant. A mode change or Board restart clears temporary grants. Owner merge decisions remain individual.

## Board and worktrees

### Access and routing

The host serves a loopback Board while the CLI runs. `/board` opens **Operator mode**. The private link grants editing, messaging and approval access. Do not paste it into a ticket, commit or shared log. With redirected output, the CLI prints the location of a private links file. `/board view-only` opens **View mode** even in a browser previously authorized to operate this Board. An authorized tab can switch modes. Viewers can still read the Board and its evidence. A loopback link only works on the host unless you arrange a separate connection.

Use **Hide sidebar** next to OpenWorker to reclaim the left panel. **Show sidebar** in the header restores it. The browser remembers the setting. Hover over a linked ticket, agent or known local commit in chat, or focus it with the keyboard, to preview its Board details. Press Esc to dismiss the preview.

While an agent works, expand groups of related operations to see individual commands, results and times. Completed progress folds under **Worked for**. Open it to inspect failures or filter for Board changes. Questions and approvals stay actionable above the composer.

Open an agent’s chat and select the **Inspect session** sidebar icon in the upper right to see current and queued tickets, milestone progress, recent completions, context usage, skills and approvals. **Agent messages** links handoffs and replies to their assignments and opens the agent’s DMs and group chats. On a ticket, **Activity** keeps the assignment, submission and review together.

In **Tools & MCP**, Operator mode shows registered native session tools and MCP tools assigned to the role. External runtimes and View mode show tools seen in recorded activity. Context estimates, token totals and compaction counts depend on what the runtime reports.

In **New task**, choose Unassigned, Let Lead assign, a role or a named worker. Routing to the Lead requests triage and dispatch. A reserved card waits if the worker is busy or offline. Change routing while the card is in Backlog. A direct operator message can steer an active native task or wait for the next assignment. Compatible chats accept one UTF-8 text file up to 64 KiB or one PNG, JPEG or WebP up to 1 MiB.

Use **Team → Add agent** to add a managed worker or invite another client. Custom roles save instructions, a capability summary, tags and skill references. **Tiles**, **List** and **Canvas** show the roster. Pause idle workers, drain busy ones or resume them from Team. Draining lets the active task finish and releases unstarted assignments to Backlog.

### Take a task or review a mock

In **New task**, choose **You** to take a task yourself. No worker starts. Open **For you** on the Work board and mark it done when you finish, or return it to Backlog. A dependent ticket waits for completion.

When an agent asks a question on a ticket, answer in chat, the terminal, the ticket or **For you**. In chat, check the reply target above the composer. Select **Answer later** to keep the question open and continue chatting. Use the pending question count to return to it. The terminal picker supports arrows, number keys, Enter and free text. Esc defers a ticket question. Use `/answer work-1` to reopen it. An answer clears the question across views. Required questions pause the affected ticket while the Lead can work elsewhere. Advisory questions show the default the agent will use after three seconds. Later answers are delivered while the assignment is active. A default never counts as user consent. Reviews and tool approvals always use separate decisions.

To save a proposal, hover over a completed Lead reply or focus its **Attach as plan** action. Preview the Markdown and choose a ticket. **Resources → Plans** keeps each version available to read or download. The latest version goes to future assignments, including subtasks without their own plan. Existing assignments keep the version they started with. Attaching a plan does not answer a question, approve a review or dispatch work.

For design sign-off, tell the Lead “Have the designer attach the mock to the ticket and ask me to review it before implementation.” The builder keeps the ticket. **Status** shows the workflow stage, **Assignee** shows who owns the work, and **Needs input** identifies who should respond. A Lead question during triage can leave the assignee unassigned. In **For you**, open the ticket, inspect the mock, and choose **Approve** or **Request changes**. For a question, choose **Send answer**. A waiting local worker continues in its session. A response to the Lead sends a Board update. Tool approvals stay separate.

**You** is the local operator. Anyone using the private operator link has the same authority. A view-only session can read the ticket. This workflow needs no GitHub account or additional sign-in.

### Keep one worker on a long task

In **Settings → Operating procedure**, choose **Let the Lead decide**, **Single agent** or **Parallel agents**. Save the template and select **Use for new tickets**. Override the strategy in **New task**, or tell the Lead to keep a new request with one named worker. Single-agent tickets can still receive independent verification.

The Lead plans sequential steps and the builder records progress and evidence in **Milestones**. Each parallel subtask can have its own plan. Plan review asks the Lead to wait in chat before dispatch. A direct assignment from the Board goes straight to its chosen worker.

Native workers can compact automatically, at selected boundaries, or after every intermediate milestone. Codex, Claude Code and Antigravity manage their own context windows. If one of these workers ends a turn after completing a milestone, the host resumes its saved session on the same ticket. A turn with no new completion and no report stops for inspection.

For a stopped local assignment, inspect its checkout and session first. Choose **Resume checkpoint** on the ticket or use `/board resume work-1`. If a crash left the previous attempt uncertain, confirm that it stopped before resuming. The terminal accepts `/worker resolve task-1 stopped` for a tracked attempt. Recovery keeps the original worker, conversation, Git base and checkout and records a new attempt. Restore missing sessions or checkouts before retrying. For a retained submission, review the existing commit.

### Assign and verify a ticket

The following names are agent tools. Use slash commands in the terminal and tool calls in a connected agent.

1. Call `workspace.prepare` when work needs a Git checkout. The local Lead can initialize Git and prepare a starting commit. Use the returned integration path. Each shell command starts in its own working directory.
2. Read the ticket with `work.get`. Use `work.create` with `parentId` to split independent parts. Use `dependencies` for prerequisites and `work.verify` for a verification assignment. These relationships serve different purposes.
3. Use `work.assign` with the current card ID and revision. A named worker takes precedence over ordinary role routing where the procedure permits. Re-read changed cards before retrying a mutation.
4. The Implementer checks the acceptance criteria, commits the intended files and submits a clean checkout with `workspace.submit`. Record evidence with `work.report` and the latest ticket revision. A process exit alone cannot replace a report.
5. A Verifier checks the exact submitted commit and records the results. Accept a passing review before integration. In local worktree mode, the Lead uses `workspace.integrate` and checks the receipt before accepting the implementation.
6. Check the combined result. A grouping parent normally returns to the Lead for review. **Mark Done once all subtasks are Done** opts into automatic closure. A parent with its own assignment still requires its handoff. A cancellation needs attention. A reopened child reopens an automatically closed parent or alerts the Lead for a manually closed one.

Starter teams default to **Let the Lead decide** without interrupting the first assignment. Choose Lead discretion, independent verification, Implementer evidence or custom instructions. Requiring independent checks can add a reusable Verifier. **Settings → Lead memory → Verification strategy** changes the preference for future work. An explicit procedure and existing ticket owners take precedence.

### Inspect the result

Local workers use separate linked worktrees. The Lead integrates into a dedicated branch named `openworker/<scope>`. Use the reported path or locate the Lead in the worktree list. The shell examples below inspect changes without moving your current branch. Run them from your original checkout, substituting the actual integration branch for `TEAM_BRANCH`.

```sh
git worktree list
git branch --list 'openworker/*'
git log --oneline HEAD..TEAM_BRANCH
git diff --stat HEAD...TEAM_BRANCH
git diff HEAD...TEAM_BRANCH
```

A clean original checkout is expected. Review the diff and test the integrated checkout before merging it into your branch. Local integration does not publish changes. The [GitHub branches procedure](#operating-procedures) uses a remote workflow.

### Recovery

| Situation | Action |
| --- | --- |
| Verification blocked by the environment | Fix the blocker and reassign the same check with `work.assign`. Activity retains earlier attempts. |
| A replacement verification is necessary | Use `work.verify` with `replaces`. Match the source, commit, criteria and description. Only acceptance of a passing check supersedes the unchanged blocker. |
| Commit submitted, report missing | Inspect and test the retained SHA with `workspace.checkout`. The Lead can use `work.recover_submission` with evidence. Independent review still applies. |
| Integration conflict | Send the listed conflicts back to the builder’s existing checkout. Resolve, run focused checks, commit the merge and submit again. Review the new revision. |
| Worker interrupted | Inspect its files and side effects before using `/worker resolve` or `/board resolve`. An uncertain outcome can block another assignment. |

### Visual reviews

For a UI review, ask for an interactive HTML mock. Open **View mock** from the ticket or follow the artifact link in Lead chat. The viewer uses the Board’s address. HTML runs in an isolated frame with inline scripts and styles. External assets and persistent storage are blocked. **Download** preserves the original file.

1. In **Preview**, try the interaction you want to discuss.
2. Select **Annotate** to freeze the visible design. In **Element** mode, hover to outline a visible HTML control and click to include its label and CSS selector. Use **Free pin** to mark any spot, including whitespace. Screenshots use location pins. A new pin opens for typing. Click the one-line summary or the pin to edit the comment. Click the summary again to collapse it, or remove the pin with ×. The current tab keeps a draft when storage is available.
3. **Request changes** sends the comments together with the annotated image when capture succeeds. If capture is unavailable, the agent receives numbered comments and positions. **Approve design** is a separate decision available when the draft is empty. A standalone artifact uses **Send feedback** and cannot approve a review.

Reopen a file from **Activity** or **Resources** to read past feedback. Image uploads and screenshots support pins. Text files support written feedback. Only operators can submit. A stale review must be reopened from its ticket.

Agents publish a single file with `work.upload_artifact`. For HTML, supply a `.html` filename and the complete `html` string, up to 1 MiB. Include `[View mock](artifact:ID)` with the returned ID in the review prompt and chat. Use `work.read_attachment` with the message ID in the operator’s reply to retrieve the annotated image.

### Managed static previews

For a local native agent, `preview.start` accepts a committed subdirectory such as `public` containing `index.html`. It serves a snapshot of supported static assets on `127.0.0.1`, with an OS-selected port. Limits are 128 files, 8 MiB per file and 16 MiB total. Keep private files outside the served folder. Other processes on the machine can access the URL.

Pass the returned ID to `preview.check`. The tool opens a fresh installed Chrome instance, restricts requests to that session’s preview, reports observations after each step and closes Chrome when finished. The example is a tool payload for a counter page.

```json
{
  "id": "PREVIEW_ID",
  "actions": [
    { "press": "Tab" },
    { "press": "Enter" },
    { "click": "Clicks: 1" },
    { "reload": true }
  ],
  "screenshot": true
}
```

Use up to 12 actions. A click matches exact visible text. Key choices are Tab, Enter, Space, Escape and the arrow keys. Check the title, text, stylesheets and focus in the returned observations. The screenshot is optional. Stop temporary checks with `preview.stop`. A worker’s preview ends with its assignment. For web apps the Lead should verify and leave a preview running from the integration checkout unless you opt out. The latest managed static preview appears under **Resources** on the matching ticket. An operator can stop it and restart the same committed folder while the CLI is running. If the integration revision changes, ask the Lead for a new preview. Apps that need a backend use the process tools and a separate readiness check. The static preview controls do not manage arbitrary processes.

### Activity and usage

Open a ticket’s **Activity** to inspect assignments, evidence, reviews and retries. The agent view groups tools and decisions by turn. Use **Inspect session** for agent messages, tools and usage. Use `/board usage` for measured session totals or `/board usage work-1` for a single ticket. Each attempt has its own record. Verification usage contributes once to its source ticket. Unattributed Lead usage stays under coordination.

Usage receipts live in `telemetry.sqlite` alongside project journals. Cached input is part of input. A context estimate for the most recent call is separate from cumulative usage. Missing measurements appear as **Not reported** or **partial**. These counts cannot tell you how much of an account’s subscription allowance remains.

### Agent communication

Read the ticket and artifacts before asking for clarification. Use `team.ask_peer` with the other worker’s ticket ID and a brief factual question. A worker can ask about a source, dependency, sibling or related review. Busy workers receive a direct message. An idle native worker can use a separate model turn without tools to answer from its handoff. This consumes model quota and requires the original team process. Preserve important answers on the ticket. If a reply is unavailable, continue other work or escalate to the Lead.

Use `work.list_conversations` to discover channels. `work.open_conversation` takes one peer for a DM, or a title and members for a group. Pass the returned ID to `work.post_channel`, `work.read_channel` or `work.react`. The operator can read team conversations. The terminal’s `/board channel common` reads recent posts.

`work.mute_channel` suppresses routine updates for the named channel or all channels if omitted. DMs, approvals and Board controls remain available. Release the same selection with `work.unmute_channel`. A completed, stopped or revoked assignment also releases mutes. The agent receives a catch-up count at the next Board interaction. Updates can steer an active turn on supported runtimes.

## Skills, memory and tools

### Instructions and memory

| Scope | Where to configure it |
| --- | --- |
| Project instructions | Put `AGENTS.md` in the local project folder. The CLI reads up to 32,000 characters. |
| Lead workflow | Use `/team-operating-model` or edit `TEAM_OPERATING_GUIDE.md` in the host project. The next Lead turn picks up the guide. |
| Project preferences | In Operator mode, open **Settings → Lead memory** for a compatible local native Lead. An operator can mark an entry **Always include** for future turns. The Lead can edit content and search other memories. |
| One task | Include the exception in the request, such as “Skip the mock for this task.” Ask the Lead to remember a preference if it should persist. |
| Assigned role | Set the role’s instructions, installed skills and connector grants. Use a separate role if only some workers should have a tool. |

In **Team**, select the Lead and open **Lead memory**. Review requirements, technical preferences, testing and delivery, or other project memories. **Always include** supplies the preference on each turn. The Lead can search other memories as needed. A request for this task alone does not change your saved defaults.

### Skills

The bundled `artifact-design` skill guides the Lead and Implementers when creating interactive HTML mocks and responding to pins. It is enabled by default for those roles when no explicit role assignment exists. An explicit list, including an empty list, takes precedence. Existing CSS conventions and compiled inline Tailwind styles are both supported.

Select a managed native agent under **Team → Role skills**. Check the source and select skills for everyone with that role. Remove missing entries by unchecking them. Changes apply on the next turn and grant no tool permissions.

Use `/skill` to browse, load or unload a skill for the conversation, or assign it to a role. `/skill load personal:release-review` loads the personal copy by name. The prefix identifies the source.

| Reference | File |
| --- | --- |
| `project:review-ui` or `review-ui` | `.agents/skills/review-ui/SKILL.md` in the project |
| `personal:release-review` | `~/.agents/skills/release-review/SKILL.md` |
| `bundled:join-work-board` | `skills/join-work-board/SKILL.md` in the CLI package |

Use lowercase letters, digits and hyphens in directory names, starting with a letter or digit. The maximum name length is 80 characters. Use regular UTF-8 files up to 16 KiB. Discovery makes a skill available. Role assignments and conversation selections determine which instructions load.

This example assigns the two installed skills in `.agents/skill-roles.yaml`.

```yaml
roles:
  lead:
    - personal:release-review
  verifier:
    - project:review-ui
```

### MCP connections

For local native teams, choose **Team → Add agent → Tools** to add a Streamable HTTP endpoint and authorize a connector. Complete OAuth in the browser when required. Choose the tools the role should receive. Reuse the connection from **Settings → MCP connections** and edit grants under **Models & keys → Agent defaults → Manage tools**.

The host brokers calls for active assignments. Native agents of the same role share that role’s grants. New worker assignments receive connector discovery only with active role grants. Reading the local list of granted tools needs no approval. Invoking an external tool follows the agent’s approval policy. When an automated review escalates a decision, the approval prompt includes the reviewer’s reason if available. The CLI profile can reuse connections across projects. OAuth storage requires the system credential store.

For a project-specific MCP server, register an executable or a loopback Streamable HTTP endpoint. Repeat `--tool` for each allowed tool. Substitute your executable and tool names.

```sh
owteams mcp add calendar http http://127.0.0.1:3000/mcp --tool list_events
owteams mcp add localfixture stdio /absolute/path/to/server --tool ping -- --server-argument
owteams mcp list
owteams mcp remove calendar
owteams mcp remove localfixture
```

Use a distinct server name, starting with a letter. `coding` is reserved. HTTP registration accepts `127.0.0.1` or `[::1]` without credentials, query or fragment. Stdio arguments follow `--`. Configured MCP tools require approval in **Ask me** mode. Changing an endpoint can require a new server name. For standalone conversations, fork after changing the tool set.

`/board mcp` serves a different purpose. It prints a read-only interface to the current Board. Use a scoped invitation for an agent that needs to claim work.

## External agents

A native OpenWorker agent using a ChatGPT plan, a Codex CLI process started by the Lead and a separately launched Codex client have different lifecycles and permissions.

### Managed vendor CLIs

Install the vendor CLI on the host, sign in and ensure it is on `PATH`. Choose a Lead runtime on a new Board. Keep the same runtime when resuming. Examples below are alternatives.

```sh
owteams team --lead-runtime codex --approval-mode auto-approve
owteams team --lead-runtime claude --approval-mode ask
```

In a local team, open **Team → Add agent**, pick a role, and choose Claude Code, Codex, OpenCode or Antigravity under **Runtime**. The picker looks for executables on the CLI host and refreshes each time it opens. Missing CLIs have a **Setup guide** link. Sign in using the vendor CLI before assigning work.

Antigravity runs as a local managed worker via `agy acp`. The Board supplies assignment tools over MCP and displays permission requests from Antigravity. Leave the model blank to use Antigravity’s default or enter a model ID supported by your Antigravity CLI.

For a role-routed team, add a `workerRoles` mapping to the [profile](#example-profile). Use model IDs available to your vendor clients.

```json
{
  "workerRoles": {
    "implementer": { "runtime": "claude", "model": "sonnet" },
    "verifier": { "runtime": "codex", "model": "YOUR_CODEX_MODEL" }
  }
}
```

The Lead can inspect roles with `team.personas`, create a worker with `team.spawn` and route `work.create` or `work.verify` by role. A managed role uses the runtime in its mapping. Native OpenWorker workers still need a provider even if the Lead signs in through its own CLI.

Managed vendor workers run in assignment worktrees using the host user’s permissions. A temporary MCP endpoint exposes the active card, brief messages and appropriate submission tools. Report evidence or a blocker before exiting. Use `OPENWORKER_CODEX_MODEL` for a supported Codex fallback model and `OPENWORKER_CLAUDE_SETTINGS` for an operator-controlled Claude settings file.

A local managed Codex Lead can send permission requests to the Board. **Approve for me** mode uses the Codex reviewer where supported. New local Codex and Claude Code worker processes request their respective automatic permission modes when configured. Active vendor processes retain their starting mode. Check each vendor’s login and policy separately.

### Join an existing team

**Pair a second CLI.** In the host terminal, type `/pairing start`. On the same machine, run the following command in another terminal.

```sh
owteams worker pair ADDRESS alex --dir /path/to/project
```

Enter the six-digit code on the Board, check the worker identity and runtime, choose a role and accept. Terminal equivalents are `/pairing inspect CODE`, `/pairing accept CODE ROLE` and `/pairing decline CODE`. Use `/pairing stop` to close the window and invalidate outstanding requests. The pairing window lasts five minutes. Paired workers receive one-hour grants.

**Use an invitation.** In the Lead terminal, type `/board invite qa-verifier --role verifier --ttl 3600`. From the second terminal, run `owteams worker join --dir /path/to/project` and paste the invitation at the hidden prompt. The joining CLI uses its own model and approval prompts. It claims one card at a time. Use `/board revoke qa-verifier` to withdraw access. Issue a fresh invitation for the saved identity after a Lead restart.

**Connect an independent MCP client.** Run `/invite-token alex --role researcher --ttl 1h` on a Git Board. Configure the returned Streamable HTTP URL and bearer credential in the client. Keep the token out of prompts and logs. Follow the [bundled join instructions](../skills/join-work-board/SKILL.md). Send `join_request` with a stable client UUID, worker name, runtime and model, then poll `claim`. Invitations can cover multiple assignments until expiry. Preserve the identity across reconnects. Investigate an uncertain claim before requesting another assignment.

The joined CLI forwards measured usage. Other MCP clients can send deltas via `work_report_usage` or report a baseline followed by cumulative samples for the same session. Reuse the source event ID on retries. An invited CLI worker can put a regular file up to 1 MiB in its temporary evidence directory and call `evidence.attach` with the ticket ID and filename.

**Remote workers.** In **Team → Invite agent → Connect from another machine**, follow the displayed SSH forwarding instructions. Use the forwarded loopback address on the worker machine. Remote code assignments require the GitHub branches procedure and separate repository credentials on the worker. Closing the tunnel disconnects the worker. Revoke the invitation separately to withdraw permission.

### Optional visual evidence for external workers

Set `OPENWORKER_BROWSER_WORKERS` to a comma-separated list of local managed external reviewer names before launch. Install Chrome on the host. On a Git verification assignment, `browser_play` opens a committed HTML entry in an isolated mobile context. A caption attaches the PNG to the ticket. `work_share_screenshot` references it in a conversation. The Board stores the image by content hash in `telemetry.sqlite`. Anyone with the viewing link can see that evidence.

For marketing assignments, include the worker in `OPENWORKER_VIDEO_WORKERS` and install Chrome, `ffmpeg` and `ffprobe`. `browser_record` can capture up to five shots within 30 seconds, producing a silent portrait MP4 and poster. Use `work_share_video` to share the saved clip. These tools are separate from native `preview.check`.

## OpenShell

### Operating procedures

Use `/settings` in the team terminal or **Settings → Operating procedure** on the Board. Choose who builds, reviews and closes, then save the workspace default or publish the selected procedure for future tickets. A linked verification follows its source ticket. Active tickets keep their existing procedure and owners.

| Mode | Where agents work | How changes move |
| --- | --- | --- |
| 1 · Local worktrees | Host checkouts | The CLI integrates submitted commits on a local team branch. |
| 2 · OpenShell | Independent sandbox checkouts | The host transfers Git bundles and integrates reviewed changes. |
| 3 · GitHub branches | Sandboxes with Git over HTTPS | The builder pushes a branch, the reviewer checks its SHA and the closer merges to the repository’s default branch. |

**Mode 3 changes the remote repository.** Start from a commit on the project’s GitHub origin. Configure a repository-scoped GitHub provider in OpenShell and attach it to each participating sandbox. `OPENWORKER_GITHUB_PROVIDER` selects a configured provider. Each sandbox needs the Git executable and the required repository access. Keep the ticket branch available through confirmation. Record repository, branch and full SHA in the handoff. A changed tip needs another review. The closer checks that the reviewed revision reached the remote default branch before closing.

To keep a Board with one person supervising a single coding agent, choose **Lead** for builder, reviewer and closer where the procedure permits. A requirement for independent verification still needs another agent. Use `owteams solo` when you do not need tickets.

### Guided local setup

On macOS or Linux, start Docker and a local OpenShell gateway. Run `owteams team --sandbox openshell` in the project. Select a compatible gateway provider or configure one at the prompt. The CLI chooses a project sandbox name and checks for a Linux runtime matching Docker’s architecture. Managed worker sandboxes are provisioned on assignment. For a noninteractive run, specify an existing provider and model.

The host keeps the Board and terminal. The sandbox executes the harness and uses the model provider configured for that environment. A host ChatGPT sign-in does not configure a sandbox. Project MCP configuration and host-side project instructions apply to local mode.

| Option | Scope |
| --- | --- |
| `--openshell-gateway NAME` | Select a local gateway. Defaults to the active gateway. |
| `--openshell-sandbox NAME` | Attach to an existing sandbox or name one for explicit setup. |
| `--openshell-workspace PATH` | Existing in-sandbox folder. Linux default is `/sandbox/work`. |
| `--openshell-runtime PATH` | Path to the matching executable inside the sandbox. Windows MXC requires it. |
| `--openshell-model-url URL` | Provider endpoint as seen from inside the sandbox. |
| `--openshell-keyless` | Use a keyless model server on the sandbox loopback with an explicit model URL. |
| `--openshell-worker NAME` | Attach a separate named worker. Repeat in interactive mode. |
| `--openshell-worker-workspace PATH` | Worker workspace override. Use a separate writable grant per worker on MXC. |
| `--openshell-image IMAGE` | OCI image for managed setup. |
| `--openshell-install-runtime PATH` | Host path to the matching Linux binary to install during setup. |
| `--openshell-provider NAME` | Existing gateway provider attached during setup. |

### Manage or attach a Linux sandbox

For explicit managed setup, supply an image and matching Linux executable together. The image needs `sh`, `sleep` and `sha256sum`. Git teams need Git. Vendor workers may also require Node.js and a vendor CLI.

```sh
owteams --sandbox openshell --openshell-sandbox ow-dev \
  --openshell-image node:24-bookworm-slim \
  --openshell-install-runtime /path/to/linux/openworker-harness \
  --openshell-provider YOUR_PROVIDER -m anthropic/YOUR_MODEL
```

Managed sandboxes stop when the CLI exits and retain their workspaces for resume. Use a new sandbox name when changing the installed executable. For a sandbox you manage separately, prepare the runtime, workspace and provider before attaching. The following example creates a sandbox and then attaches to it.

```sh
openshell sandbox create --name ow-dev --from node:24-bookworm-slim \
  --detach --no-auto-providers -- /bin/sleep infinity
openshell sandbox upload ow-dev /path/to/linux/openworker-harness /sandbox
openshell sandbox exec --name ow-dev --no-tty --no-login-shell -- mkdir -p /sandbox/work
openshell sandbox provider attach ow-dev YOUR_PROVIDER --wait
owteams --sandbox openshell --openshell-sandbox ow-dev \
  --openshell-workspace /sandbox/work --openshell-runtime /sandbox/openworker-harness \
  -m openai/YOUR_MODEL
```

Allow the provider endpoint for the runtime executable in the sandbox network policy. The runtime uses the sandbox’s `SSL_CERT_FILE` trust bundle where applicable. If you replace a pinned runtime, restart the sandbox. For a local model inside the sandbox, an example is `--openshell-model-url http://127.0.0.1:8000/v1 --openshell-keyless`.

Attach distinct names for the Lead and workers on the same gateway. This example assumes all three are already prepared.

```sh
owteams --sandbox openshell --openshell-sandbox ow-lead \
  --openshell-worker ow-implementer --openshell-worker ow-verifier \
  --board --board-role ow-implementer=Implementer --board-role ow-verifier=Verifier
```

`--dir` selects the host project for session lookup. The agent uses its sandbox workspace. For a standalone sandbox run, prepare the source files there or use `run -f` to attach inputs. Use `-c` or `-s ID` to resume. The operator manages the lifecycle of separately attached sandboxes.

### Windows MXC

The Windows path attaches to **named, ready MXC sandboxes** using Mode 3. Set the project default before starting the team. Use a native Lead and native workers. Give each sandbox a separate writable directory and stage a matching Windows harness and Git installation read-only. Attach the model and repository providers. Replace the paths and model in this PowerShell example.

```powershell
$env:OPENWORKER_MXC_GIT = 'C:\tools\git\cmd\git.exe'
owteams team --sandbox openshell --openshell-sandbox lead `
  --openshell-workspace C:\teams\lead --openshell-runtime C:\tools\openworker-harness.exe `
  --openshell-worker implementer-1 --board-role implementer-1=Implementer `
  --openshell-worker verifier-1 --board-role verifier-1=Verifier `
  --approval-mode ask -m anthropic/YOUR_MODEL
```

The host serves the Board and runs the Windows harness over OpenShell exec with ACP on standard input and output. The worker grants in this example are `C:\teams\implementer-1` and `C:\teams\verifier-1`. Guided Docker setup, the Linux install flags and vendor worker launch flags do not apply here.

### Sandbox transports

- **Native OpenWorker Lead.** Linux uses the native protocol by default. Set `--harness-protocol acp` to use the bundled adapter with Node.js 20+ and the matching harness in the Lead sandbox. The host supplies a scoped Board MCP endpoint for each turn. Resume with `owteams team -c`. Pending integration decisions stay scoped to a ticket revision and SHA.
- **Codex app server.** New OpenShell Git teams with a Codex Lead or configured Codex worker select `--team-protocol app-server`. Use a loopback-bound gateway and an image with a compatible, authenticated Codex CLI. The client uses a private gateway WebSocket and dispatches Board tools on the host. Use `--team-protocol native` for the earlier launcher on a new team. Resumed teams keep their saved protocol.
- **Claude Code over ACP.** For a configured Claude Code worker, `--team-protocol acp --approval-mode auto-approve` requests the vendor’s automatic mode. A client permission request in that mode fails the assignment. Set `CLAUDE_CODE_EXECUTABLE` in the image when the provider profile requires a particular executable.

For an independently prepared Codex service, the sandbox must start the app server. Substitute the configured image and provider.

```sh
openshell sandbox create --name codex-verifier --from "$CODEX_IMAGE" \
  --provider "$CODEX_PROVIDER" --detach --no-tty --expose 4500 -- \
  codex app-server --listen ws://127.0.0.1:4500
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| The setup picker never appears | Check `owteams providers`, the profile, environment variables and project defaults. A saved team resumes its existing settings. `run` and `serve` need credentials configured in advance. |
| Model selection fails | Run `owteams models PROVIDER` where supported. Check the provider prefix, resource endpoint, deployment name or region. Saved and environment endpoints must agree. |
| Project state is locked | Close the CLI serving this project or use its Board. Avoid starting a second writer to the same state. |
| A session cannot resume | Check the real project path, `OW_HOME`, selected runtime, sandbox and tool configuration. An older development session may require the exact original binary. Keep the original state intact. |
| A worker is queued | Check dependencies, worker availability, concurrency and **Team → Readiness**. A joined worker must be connected. |
| A worker asks despite LLM review | Inspect the decision in Activity. An uncertain action still requires an answer. Changing the mode affects future calls. |
| The original folder looks unchanged | Inspect the [integration worktree](#inspect-the-result) and the ticket’s submission and merge evidence. |
| The Board is read-only | Open `/board` in the running host CLI. An authorized browser can change the current tab to Operator mode. |
| Browser verification fails | Check that Chrome is installed, the committed folder contains `index.html` and the ID belongs to the current session. A successful HTTP request alone does not verify interactions. |
| The sandbox cannot reach a model | Check the gateway provider attachment, executable policy, architecture and endpoint from inside each sandbox. |
| A machine enrollment command is unknown | The Python `openworker` CLI handles `join`, `up` and `machine`. `owteams worker join` is for a Board invitation. |

## Source builds and tests

The CLI uses the repository’s TypeScript SDK and matching Rust runtime. Use Node.js 20+, Git and the toolchain in `harness/rust-toolchain.toml`. From the repository root, build the runtime, SDK and CLI in that order.

```sh
(cd harness && cargo build --release --locked -p openworker-sdk --bin openworker-harness)
npm --prefix harness/typescript-sdk ci
npm --prefix harness/typescript-sdk run build
npm --prefix workerbots ci
npm --prefix workerbots run build
node workerbots/dist/main.js --help
```

Use `node /absolute/path/to/workerbots/dist/main.js` from the target project. `OPENWORKER_EXECUTABLE` overrides runtime discovery. Otherwise the SDK looks for its packaged runtime and the checkout can fall back to the repository’s release build. A mismatched SDK and runtime can prevent startup.

From the repository root, run local checks with the scripted test host. The host path below assumes the standard Cargo target directory on macOS or Linux.

```sh
npm --prefix workerbots test
(cd harness && cargo build --locked -p openworker-sdk --features test-support --bin sdk-test-host)
OW_TS_TEST_HOST="$PWD/harness/target/debug/sdk-test-host" npm --prefix workerbots run test:integration
npm --prefix workerbots run test:preview
```

Pseudo-terminal tests require Python 3 on macOS or Linux. The preview test needs installed Chrome. Live checks consume provider quota. From `workerbots/`, `OW_CLI_LIVE_ENV_FILE=/path/to/model.env npm run test:live` uses real inference. `node scripts/probe-local-team.mjs claude codex` exercises authenticated vendor CLIs in a temporary project.

### Experimental connected Board

Use a trusted local Standalone Serve instance and the SDK built with this checkout.
Set `OW_APP_TOKEN` to the application bearer in the launching shell. Run in a
fresh Git repository with a private CLI profile.

```sh
owteams serve --connect http://127.0.0.1:8090 --model serve/qwen3-coder-next --sandbox off --approval-mode ask
```

The model ID after `serve/` must exist on the server's configured provider.
The local SDK host still maintains Board metadata and Git worktrees. The
Lead and native workers submit model turns through the connected service.
The CLI owns the callbacks and uses its existing role checks. Browser
disconnects leave the CLI running. Keep the CLI and server online during
work. A disconnected handler cannot be silently replaced during a turn.
Use the same launch options and state roots when resuming an idle Board.

This mode is limited to local native roles, text messages and authorized
Board tools. In a local Git assignment on macOS or Linux, workers can ask
to read a tracked text file at the checkout root (up to 32 KiB). An
Implementer can also request a unique text replacement and a commit of
that file against the reviewed HEAD. Each checkout action requires a
one-time decision. Linked Verifiers have read-only checkout tools and
must report the exact commit they tested.

This mode does not expose arbitrary host shell, third-party coding
agents or project MCP servers through the connected model. The Ask me
profile is the qualification target. Keep private links and tokens out of
logs. Local operators sharing an app bearer are trusted peers.
