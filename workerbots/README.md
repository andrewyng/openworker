# OpenWorker Agent Teams CLI

A coding agent in your terminal. You type a request, and it reads your project, edits files and runs commands. It asks before it changes anything.

The CLI uses the [OpenWorker harness SDK for TypeScript](https://github.com/andrewyng/openworker/blob/main/harness/typescript-sdk/README.md). The terminal interface runs on your machine. The Rust runtime runs on your machine by default, or inside a local OpenShell sandbox on macOS and Linux.

## Install the beta

Use Node.js 20 or newer. Install the beta and start it in your project folder.

```sh
npm install -g @openworkerai/agent-teams-cli@beta
owteams-cli
```

Both `owteams-cli` and `owteams` start or resume the project team. Choose a token provider on first launch. Run `owteams solo` for a single-agent chat.

Chat and Board triage can start in an empty folder. For coding work, the Lead initializes Git as needed. Commit any existing project files you want agents to see in their worktrees. In local mode, commands run with your permissions.

## Try it from a checkout

You need Node.js 20 or newer and the Rust toolchain in `harness/rust-toolchain.toml`. From the repository root:

```sh
(cd harness && cargo build --release --locked -p openworker-sdk --bin openworker-harness)
npm --prefix harness/typescript-sdk ci && npm --prefix harness/typescript-sdk run build
npm --prefix workerbots ci && npm --prefix workerbots run build
```

Give it a model key and start it in a project folder:

```sh
export ANTHROPIC_API_KEY=...
cd ~/code/my-project
node /path/to/openworker/workerbots/dist/main.js
```

## Use it

```text
owteams-cli [options] [message]       Start or resume the project team
owteams-cli team                      Explicit team launch (also mode=team)
owteams-cli solo [options] [message]  Start a single-agent chat without a Board
owteams-cli run [options] [message]   Do one task and exit
owteams-cli session list              List this folder's saved sessions
owteams-cli models [provider]         List the models a provider offers
owteams-cli providers                 Show which model providers have a key
```

### A Lead working without other agents

Use team mode when you want tickets and visible progress, including tasks handled by the Lead. A fresh managed local Git team normally seeds three implementer identities. Starting the Board does not start three model turns. The published operating procedure selects who builds, reviews, and closes each ticket. To have the Lead implement, select **Lead** as builder in that procedure. Use **Lead** for reviewer and closer as well if you want the whole ticket handled by one agent. A separate-verifier requirement still needs a verifier.

Use `owteams-cli solo` for direct chat and coding without a Board. `owteams-cli solo -c` continues the latest solo session; `owteams-cli team` returns to the project's team. Explicit `-s ID` keeps the saved session's mode when no launch mode is specified.

### In a session

In the interactive terminal the composer stays at the bottom during a turn. Enter sends guidance to a running native Board Lead, or queues a follow-up when the runtime handles messages between turns. The footer shows Manual approval, Auto review, or Bypass approvals. Shift+Tab switches between manual and review on an idle Lead that supports mode changes. At an approval, choose a numbered action with the arrow keys or type its number, then press Enter. A draft returns after the decision.

Type a request and press Enter. End a line with `\` to keep typing on the next line. A pasted block is sent as one message.

| Key or command | What it does |
|---|---|
| `Ctrl-C` | Stops the running turn. At an empty prompt, pressed twice, it exits |
| `/new` | Starts a new session |
| `/sessions` | Lists this folder's sessions. `/sessions 2` switches to one |
| `/model` | Shows the model. `/model provider/name` continues in a copy with that model |
| `/approvals` | Shows the approval mode. A native Board Lead or local managed Codex Lead applies `/approvals <mode>` to its next turn in the same team. Standalone native sessions continue in a copy. |
| `/compact [guidance]` | Summarizes earlier history in the current session |
| `/ui` | Opens this session's live mailroom in your browser |
| `/board [mcp]` | Opens the Work board or prints its local MCP URL when the board is enabled |
| `/worker` | Shows the latest task for each worker |
| `/skill` | Browse skills, load one for the native Lead conversation, or assign it to a role |
| `/skill load personal:release-review` | Load a personal skill into this conversation |
| `/worker stop [NAME]` | Stops an active worker task |
| `/worker resolve TASK completed\|stopped` | Records the outcome after you check an interrupted task |
| `/settings` | Edit workspace operating procedures, set the default or publish a procedure for new tickets |
| `/status` | Shows the session, model, mode and tokens used |
| `/help`, `/exit` | |

What you type while the agent is working appears at the next prompt.

### Sessions

Every session is saved. `-c` continues the last one in the folder, and `-s <id>` continues one by id. Any unique start of the id will do. `--fork` continues in a copy and keeps the original.

A standalone session keeps the model and approval mode it started with. Use `--fork` to move a session from the earlier macOS or Windows CLI prototype onto the native coding tools. To change either, fork it: `owteams-cli -c --fork -m anthropic/claude-haiku-5-5`.

When reopening a saved native session, the CLI asks a compatible SDK host to validate the saved agent, tools and execution policies. Sessions created with this support can continue across compatible runtime builds. Earlier sessions created with the published beta.3 and beta.5 binaries can migrate when their original configuration matches. A session created with an unrecognized older development binary may still require that exact binary. Live sessions keep checking the runner they started with.

When a local SQLite Board reopens its native Lead on a host with application-tool revision support, the CLI registers its current app tools with `toolFingerprinting: false`. The Lead keeps its conversation. A changed tool requires a fresh decision on first use. Unchanged tools retain valid grants. Finish or cancel pending turns before changing their tools. New sessions and OpenShell sessions use the normal fingerprint checks.

### Approval modes

| Mode | What happens |
|---|---|
| `ask` (default) | Reading and searching run freely. Edits and commands ask first |
| `auto-approve` | A reviewer model allows routine actions and asks you when it is unsure |
| `bypass-approvals` | Nothing asks. The runtime's fixed safety rules still apply |

When asked, answer `y` (yes, once), `a` (yes, always for this tool in this session) or `n` (no). Use `n <reason>` to explain a refusal to the agent.

The operator can change a native Board Lead’s mode between turns under **Settings → Lead approval mode**, or with `/approvals <mode>`. The Board and its conversation keep their identity. This requires a host with session approval mode support. The native reviewer uses the session’s reviewer model, or the Lead model if a reviewer has yet to be configured.

In Lead chat and the Approvals inbox, a ticket read, comment, assignment or verification request can be allowed once or for 30 minutes, 1 hour, 2 hours or 4 hours. The permission defaults to this ticket. Select **All tickets on this Board** to cover the same action by the same Lead across tickets. Assignment targets and review roles stay scoped. Hover or focus the approval mode in the composer to see the scope and expiry. Open **Approvals → Active permissions** to revoke a grant. Changing the mode or restarting the Board clears these temporary permissions. Owner merge decisions still require individual approval.

For a local managed Codex Lead, choose **Settings → Lead approval mode** from the operator Board, enter `/approvals auto-approve` in the TUI, or start with `owteams-cli mode=team --lead-runtime codex --approval-mode auto-approve`. The setting persists for this team. Codex supplies its built-in reviewer. OpenWorker accepts a matching review once for the same tool and arguments. Missing review evidence falls back to a human decision for writes. Explicit owner merge decisions still go through the Board. Settings shows the current mode in viewer sessions.

With LLM reviewer selected, new local Codex worker invocations request `--approve-for-me`. New local Claude Code worker invocations request `--permission-mode auto` and omit the wildcard MCP pre-allow. Existing assignments continue with their starting mode. Native OpenWorker sessions use the SDK approval modes above. The local managed Lead setting is independent of a registered native worker's approval policy.

### One task, then exit

```sh
owteams-cli run "fix the failing test"
owteams-cli run -c "now add a test for the empty case"
git diff | owteams-cli run --prompt-file - --format json
```

The agent's words go to standard output. Activity goes to standard error. `--format json` prints one event per line on standard output, ending with a `result` line.

When nobody is at the terminal:

- An action that needs approval is refused, and the refusal is recorded.
- A new session is told that nobody can answer questions, so the agent carries on without asking.
- A session that a person started pauses on a question. `owteams-cli -c` opens it so you can answer.

`--auto-answer` gives the same question handling at a terminal.

| Exit code | Meaning |
|---|---|
| 0 | The task finished |
| 1 | The CLI crashed |
| 2 | The command line could not be run as given |
| 3 | The run stopped early: it failed, or it is paused waiting for an answer |
| 130 | Stopped with Ctrl-C or a stop signal |

Use repeatable `-f/--file` flags to attach images, PDFs, or UTF-8 text to a new
`run` message. Paths are relative to the directory you ran the CLI from.

```sh
owteams-cli run -f notes.md -f diagram.png "Review these"
```

### Local team handoffs and previews

If a verification is blocked, the Lead can use `work.assign` again on that ticket. An explicit replacement uses `work.verify` with `replaces` and matching checks on the same commit. Acceptance links the obsolete blocker to the passing check.

Native teammates can ask `team.ask_peer` about a related ticket. Busy workers get a DM. An idle worker can answer from the saved handoff using a separate model call without tools. This requires the original team process and can consume model quota. A reply cannot grant permission.

For a committed static site, ask the Lead to preview a folder such as `public` and test it in Chrome. The local native team uses `preview.start` to serve a snapshot on loopback. It needs an `index.html` and supports up to 128 static assets totaling 16 MiB. Keep private material outside that folder. The URL is accessible to other local processes until stopped. Start a new preview after changing the commit.

`preview.check` opens that agent’s preview ID in fresh, installed Chrome. It can press keys, click visible text, reload and capture a final screenshot. Each call closes Chrome. Ask the Lead to stop the preview with `preview.stop` when finished. Run `npm run test:preview` in this directory to exercise the Chrome workflow.

## MCP servers

For a local OpenWorker team, open the Board in Operator mode and use **Add agent → Tools** to connect a Streamable HTTP MCP server and select the tools a role can use. Servers with OAuth prompt you to sign in in your browser. Every native agent in the role gets the same tool selection, and calls follow that agent's approval mode.

Use **Settings → MCP connections** to manage saved connections and **Agent defaults → Manage tools** to change a role's selection. Connections are reusable across projects with the same CLI profile. The host encrypts OAuth credentials with a key held in the system credential store and brokers tool calls for workers on active assignments.

Configure MCP tools per project using stdio or loopback Streamable HTTP. List the tool names you want to expose.

```sh
owteams-cli mcp add calendar http http://127.0.0.1:3000/mcp --tool list_events
owteams-cli mcp add localfixture stdio /absolute/path/to/server --tool ping -- --server-argument
owteams-cli mcp list
owteams-cli mcp remove calendar
```

In ask mode, configured MCP tools require approval. After changing the set, use
`--fork` to continue an existing conversation with the new tools. Use a fresh
server name when changing the endpoint for a previously registered MCP server.

## Models and keys

Local first-run setup offers **Enter an API key**, **Continue with ChatGPT**, **Connect vLLM**, and **Connect Ollama**. For a local server, accept its default loopback URL or enter your own, then choose a model from its catalog for the default team. You can also run `owteams-cli providers chatgpt` on the same computer before launching a team. Open the printed link, sign in, and authorize eligible inference using your ChatGPT plan. The CLI selects a model from your account catalog. A local native Lead and its native Implementers can share this connection across worktrees. Use `owteams-cli models chatgpt` to see the account catalog, or choose a model with `-m chatgpt/MODEL`. Manage plan usage in [ChatGPT settings](https://chatgpt.com/settings/usage).

The CLI keeps its renewable credential record in the CLI home as `chatgpt-plan.json` with owner-only file permissions on Unix. Token refresh is serialized across local CLI processes. OpenShell workers require a separately configured sandbox provider.

Run `OW_HOME=/tmp/my-agent-teams-profile owteams-cli` to choose an Agent Teams CLI profile. `OW_HOME` takes precedence over the older `OPENWORKER_CLI_HOME` setting. Use a fresh profile and Git project to try first-run setup. Provider variables such as `OPENAI_API_KEY` are also discovered from the calling shell, so launch with a clean environment when testing the picker. Reuse the same profile in another project to try the returning ChatGPT user experience. The normal profile is `~/.openworker/cli`.

For additional providers, run `owteams-cli providers setup` in a project before starting the team, or open `/providers` in the TUI. OpenRouter account sign-in uses your OpenRouter credits. For Ollama or vLLM, start a tool-capable model server and choose **Connect Ollama** or **Connect vLLM**. The CLI reads the server’s model catalog from its loopback endpoint. The default URLs are `http://127.0.0.1:11434/v1` and `http://127.0.0.1:8000/v1` respectively. Supply `VLLM_API_KEY` for an authenticated vLLM server. The setup command lets you choose the default model for new teams in that project.

A model is written `provider/model`, for example `anthropic/claude-sonnet-5-5`.

| Provider | Key |
|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` (`OPENAI_BASE_URL` to point elsewhere) |
| `openrouter` | `OPENROUTER_API_KEY` |
| `local` | none; set `OPENWORKER_LOCAL_URL` to an OpenAI-compatible server, such as `http://localhost:11434/v1` |

Keys are read from your environment, from `--env-file <path>`, or from `~/.openworker/cli/env`. They are passed to the runtime in memory and are not written to disk by the CLI. Commands the agent runs do not receive them. On macOS and Windows, use
`owteams-cli providers add NAME` to save the key from the provider's
environment variable or from piped input. The runtime uses Keychain or DPAPI.
The saved configuration is scoped to this project. Environment keys override
saved keys for the current invocation. Use `providers remove NAME` to revoke
the saved connection and `providers list` to see which providers are ready.
`models` uses keys supplied through environment or env files.

The model is chosen from `-m`, then `OPENWORKER_MODEL`, then `model` in `~/.openworker/cli/config.json`. With only an Anthropic key set, it defaults to `anthropic/claude-sonnet-5-5`.

`~/.openworker/cli/config.json` can also set `approvalMode`, `reviewerModel` and more providers:

```json
{
  "model": "spark/qwen3-coder",
  "providers": [{ "id": "spark", "api": "chat-completions", "baseUrl": "http://10.0.0.5:8000/v1" }]
}
```

## Project instructions

If the project folder has an `AGENTS.md`, the agent is given its contents on every turn.

With a compatible runtime, open **Settings → Lead memory** in Operator mode for a local native Lead. Working preferences and other memories belong to this project. Turn on **Always include** to supply an entry automatically from the next turn. The Lead can search the rest when needed.

For example, say “Skip the mock for this task” for a one-time exception or “Remember to show mocks only for new screens” to update a preference. The Lead can edit content. The operator controls automatic inclusion. Clearing a working preference leaves its slot empty and switches off automatic inclusion. Existing saved preferences migrate once.

## What to know

- **One window per folder.** The runtime locks its state, so a second `openworker` in the same folder is turned away. Different folders are fine.
- **Where things are kept.** Each project folder has its own state under `~/.openworker/cli/projects/`. Set `OPENWORKER_CLI_HOME` to move it.
- **Shell and background tasks.** The runtime runs commands in `/bin/sh` on macOS and Linux and in Windows PowerShell on Windows. The agent can start a server or build with `coding.process_start` and use the returned handle to check status, read output or stop it. With `log_file: true`, stdout and stderr also go to a workspace file, up to 512 KiB. The workspace file remains after the task stops.
- **Session compaction.** Use `/compact` between turns to summarize earlier history in the current session. Add guidance as `/compact Keep the decisions about the build`. The runtime retains the original transcript.
- **Answering questions.** When the agent offers choices, the runtime accepts only one of them, so you pick a number.
- **Platform checks.** Native preview installs have been exercised on macOS and Linux. Windows native qualification is pending.
- **Python carry-forward.** Machine enrollment, serving, status, keys, logs, service installation, and leave stay under `openworker join`, `openworker up`, and `openworker machine`. Existing Python scripts and TUI history stay with the Python CLI during the preview.

## Run in local OpenShell

### Guided setup

With Docker and a local OpenShell gateway running on macOS or Linux, start in
your project folder.

```sh
owteams-cli --sandbox openshell
```

The CLI picks a project sandbox name and verifies the packaged Linux runtime
for Docker's architecture. Choose an existing compatible Anthropic or OpenAI
provider, or add a key at the hidden prompt. OpenShell stores the credential
on the local gateway and serves model requests through its proxy. On exit,
the CLI stops the managed sandbox and keeps the workspace. Reopen it with
`owteams-cli -c`.

For a non-interactive run, pass an existing `--openshell-provider NAME` and
`-m provider/model`. You can supply `--openshell-install-runtime` when the
matching npm package is unavailable.

### Windows MXC qualification setup

On the Windows host, select **Mode 3 · GitHub branches** for the project and open its Git checkout at a commit available from its GitHub origin. Start three named MXC sandboxes on the local OpenShell gateway. Give each a separate writable directory. In this example the grants are `C:\teams\lead`, `C:\teams\implementer-1` and `C:\teams\verifier-1`. Stage the matching Windows harness and Git installation read-only. Attach the model provider and the repository-scoped GitHub provider to the participating sandboxes.

```powershell
$env:OPENWORKER_MXC_GIT = 'C:\tools\git\cmd\git.exe'
owteams-cli team --sandbox openshell --openshell-sandbox lead `
  --openshell-workspace C:\teams\lead --openshell-runtime C:\tools\openworker-harness.exe `
  --openshell-worker implementer-1 --board-role implementer-1=Implementer `
  --openshell-worker verifier-1 --board-role verifier-1=Verifier `
  --approval-mode ask -m anthropic/YOUR_MODEL
```

The host serves the Board. Each sandbox runs the Windows harness over OpenShell exec with ACP on standard input and output. The host exposes the Board tools for the active role on that connection. The Implementer pushes its branch, the Verifier checks the reported SHA in a separate checkout, and the designated closer confirms that SHA reached the repository’s default branch.

### Attach to a sandbox you prepared

Create or start a sandbox and prepare a workspace under `/sandbox`. Put the
Linux `openworker-harness` binary from the same release in the sandbox. Match
the binary's architecture to the sandbox image.

```sh
openshell sandbox create --name ow-dev --from node:24-bookworm-slim \
  --detach --no-auto-providers -- /bin/sleep infinity
openshell sandbox upload ow-dev /path/to/linux/openworker-harness /sandbox
openshell sandbox exec --name ow-dev --no-tty --no-login-shell -- mkdir -p /sandbox/work
```

For a hosted model, attach a provider you have already configured and allow
its model endpoint in OpenShell. The runtime reads the provider variable
inside the sandbox, such as `OPENAI_API_KEY`. The network rule must allow the
Linux runner's executable path. The runner reads the sandbox's `SSL_CERT_FILE`
bundle so it can verify HTTPS when OpenShell inspects the request. Restart the
sandbox after replacing a runner that OpenShell has already pinned.

```sh
openshell sandbox provider attach ow-dev YOUR_PROVIDER --wait
owteams-cli --sandbox openshell --openshell-sandbox ow-dev \
  --openshell-workspace /sandbox/work --openshell-runtime /sandbox/openworker-harness \
  -m openai/YOUR_MODEL
```

The example uses the active local gateway. Select another local gateway with
`--openshell-gateway NAME`. See [OpenShell sandbox management](https://docs.nvidia.com/openshell/latest/sandboxes/manage-sandboxes.html) for preparing the sandbox.

Use `--openshell-model-url` for an explicit endpoint as seen by the sandbox. For a
model server running inside the sandbox without authentication, add for example
`--openshell-model-url http://127.0.0.1:8000/v1 --openshell-keyless`. The CLI
keeps host model keys out of the sandbox. See [OpenShell inference](https://docs.nvidia.com/openshell/how-it-works/inference) for attaching a provider profile.

Use the OpenShell flags with `run` to start a new session, or use `-c` or
`-s` to restore a saved session.
`--dir` selects the host folder used to look up the session index. The agent
works in the sandbox folder. Prepare source files there explicitly or use
`run -f` to send an attachment. The transcript and runtime state are stored
in the sandbox. The CLI reconnects to the same sandbox when resuming. On exit,
the runner cleans up its managed commands and leaves the sandbox running.

OpenShell sessions include the built-in coding tools. Project MCP configuration
and host-side project instructions apply to local mode. Tests of
the packaged CLI used an in-sandbox loopback model and a hosted Anthropic model
through the OpenShell proxy.

### Add workers and open the mailroom

Prepare a separate sandbox with the same runtime and provider for each worker.
Repeat `--openshell-worker NAME` to add more than one. Use
`--openshell-worker-workspace PATH` if the workers use a different workspace
path from the lead. Each worker has a separate inbox and can run one task at
a time. The terminal identifies the worker on each approval prompt. Use
`/worker stop NAME` to stop one worker and leave the other agents running.

Type `/ui` to open the browser view. Select **Session trace** to follow a recent
lead request, model attempts, tool activity, approvals, and results from the
lead and its assigned workers. Use the **Turn** menu for earlier requests
and **View task** to inspect a worker's trace. The **Mailroom** channel shows
messages between agents and can be filtered by sender. The CLI serves the current conversation over loopback while it is open. It shows request and result text alongside timing and status metadata.
Tool arguments, raw tool output and model reasoning stay out of the trace.

Use `owteams-cli -c` to reopen the latest session in this folder, or
`owteams-cli -s ID` to pick one from `owteams-cli session list`.
The CLI restores the lead, worker roster, model settings, recent messages,
tasks, and traces from the saved session. Interrupted tasks with an
unconfirmed outcome show **Needs check**
and block new assignments to that worker. Inspect the worker and record the
outcome with `/worker resolve TASK completed` or `/worker resolve TASK stopped`.
The CLI never reruns an interrupted worker task automatically.
The session trace records lead turns from this preview onward. Earlier worker
traces remain available in **Tasks**.

The optional `--subagents` flag enables short-lived SDK sub-agents sharing the
parent workspace and sandbox. Keep the flag when continuing that session.

### Run a team with a Work board

From a Git checkout, run `owteams-cli --board` for a local team or
`owteams-cli --sandbox openshell --board` for a managed OpenShell team.
Each mode has its own lead instructions and workspace tools. The local team
uses separate linked worktrees under `.openworker/worktrees/`. OpenShell
uses independent sandbox checkouts and transfers Git bundles through the
host CLI. Guided OpenShell Git teams use a Git-capable image.

The lead can use `team.personas` and `team.spawn` to create an implementer,
verifier, researcher, or a worker with custom instructions. The CLI
provisions a checkout when the worker first gets a task. Managed OpenShell
teams also provision a sandbox at that point. For attached OpenShell
sandboxes, name the workers and optionally give them role labels.

Open **Team → Readiness** to see each agent’s runtime, configured model, latest connection or assignment evidence, and scheduling status. An invitation shows **Waiting to join** until the worker connects. A managed worker shows **Awaiting first run** until an assignment provides evidence.

```sh
owteams-cli --sandbox openshell --openshell-sandbox ow-lead \
  --openshell-worker ow-implementer --openshell-worker ow-verifier \
  --board --board-role ow-implementer=Implementer --board-role ow-verifier=Verifier
```

Set worker limits in `~/.openworker/cli/config.json` if you want fewer
concurrent turns. The CLI reads these settings at startup, including when
you continue a session.

```json
{
  "workerConcurrency": {
    "implementer": 2,
    "verifier": 1,
    "researcher": 3,
    "custom": 2
  }
}
```

Each entry is optional and takes a positive integer. A limit applies across
the active boards in that CLI process, for local and OpenShell teams.
`custom` covers workers with custom instructions or no named preset. The local
runtime also allows at most four active turns per agent profile. When a
limit is reached, extra cards stay **Assigned** and start automatically as
slots free up.

The CLI pins the initial checkout at the repository's committed HEAD and
creates a dedicated local integration branch. An implementation worker commits
its changes and calls `workspace.submit`. The Lead can assign a
verification card with `work.verify` to the builder or a separate reviewer. The review starts when the source reaches review or Done. Write the procedure on the card. A returning builder normally reuses its own worktree. Use `checkout: "fresh"` for a separate checkout or `checkout: "existing"` to explicitly reuse an accessible builder workspace. The Board records the submitted target, observed HEAD and working changes when available. The reviewer can report from a modified checkout. The Lead decides when the evidence suffices and uses
`workspace.integrate` to merge the reviewed revision before accepting the
implementation. Parallel changes that merge cleanly keep their original reviews.
A conflict returns to the implementation worker in its existing checkout and
conversation, with the target merge already in progress. Resolve the listed
paths, run the focused checks, commit the merge and submit as usual. Linked
verifiers receive the new revision. The ticket Activity records each handoff.

To split work, keep the original card as a parent. Pass its ID as `parentId` to
`work.create` for each part and assign the parts separately. Subtasks can have
their own subtasks. Use `dependencies` for prerequisites and `work.verify` for
verification. Neither counts as a subtask. Read `work.get` to see direct subtasks.

An unassigned parent that groups work moves to review when its subtasks finish.
The Lead receives a notification to check the combined result. Set
`autoCompleteOnSubtasksDone` on creation or use `work.set_completion` with the
current ticket revision to opt into automatic closure. Operator choices take
precedence. Cancelled subtasks require Lead attention. Reopening a child reopens
automatically closed parents and alerts the Lead for a manually closed parent.
A parent with its own assignment still needs its normal handoff and integration.

The Board records revision references and evidence. Use Mailroom for brief
messages and questions. Accepted dependencies can start once their worker is
free. Review and blocker deliveries wake an idle lead. A runtime with session
steering delivers updates to an active lead at its next model step. Older
runtimes deliver the update when the active turn returns control to the CLI.

Open `/board` or choose **Work board** under `/ui` to see assignments, status,
evidence, and worker traces. **Normal** shows status columns. **Cozy** groups
rows by status and keeps the assignees aligned. The browser remembers your view.
Choose **New task** to save quietly in Backlog, ask the Lead to assign it, route
to a configured role, or reserve it for a named worker. A busy or offline worker
keeps its reservation. **Change routing** is available on Backlog cards.
The URL printed by the active team CLI grants edit access through its fragment.
Opening just the URL before the fragment gives a read-only view.

`/board mcp` prints the read-only, loopback
Streamable HTTP MCP URL. Lead and worker tools reach the same server through
SDK callbacks, with permissions scoped to their role. The CLI restores the
cards, roster, and Git references when you continue with `-c`.

#### Attempt usage and channel updates

Use `/board usage` for the session total or `/board usage work-1` for one card.
The browser Board also has **Show usage** and an expandable attempt journal
with the worker, runtime, timestamps, outcome and token breakdown. An ordinary
implementation attempt is recorded at dispatch. For an independently joined
worker the attempt opens at claim. Each retry gets its own entry.
A linked verification attempt lives on its verification card and contributes
once to the source card's review subtotal. Board/session totals are computed
from unique model observations. Unattributed Lead activity stays under coordination.

The facilitator stores attempts and token receipts in `telemetry.sqlite` beside
the project Board journals. Continue the same session with `-c` to reopen it.
OpenWorker records native model usage events. Managed vendor wrappers consume
their structured usage receipts when supplied. The joined OpenWorker CLI
forwards measured usage automatically. Other MCP clients can report measured
deltas with `work_report_usage`, or send a baseline for the current assignment
and subsequent cumulative samples from the same session. Reuse the source
event ID on retries. Missing measurements show **Not reported** or **partial**.
Cached input is included within input. The agent panel labels a native
context estimate from the most recent model call separately from cumulative usage.

A Lead or browser user can request quiet work when creating a task. The
worker acknowledges it with `work.mute_channel` after it takes the assignment.
Omit `channel` to mute all channels, or supply a lowercase channel name.
The crossed bell beside the worker identifies an active mute. Release the
same selection with `work.unmute_channel`. Completing, stopping or revoking
the assignment also releases its mutes. Muting leaves direct messages,
approvals and Board control available.

The workspace includes **#common**, **#celebration**, **Group chats** and **Agent DMs**. Operators can browse transcripts, reaction counts and participants. Open **Agents** for a message or steer. In the terminal, `/board channel NAME` reads recent channel posts.

Agents discover teammates with `work.list_conversations`. Use `work.open_conversation` with one peer for a DM or a title and selected members for a group. Pass the returned ID to `work.read_channel` or `work.post_channel`. Agents can cheer posts using `work.react`. Group and direct messages are delivered to participants. The Board holds official updates and decisions.

Ordinary updates can steer a running managed OpenWorker turn. Workers
without a steering transport receive updates with their next Board tool
response. Muted channel posts remain in the shared history. On release the
worker receives one unread count per affected channel at the next Board
interaction, including its next assignment when the prior attempt has ended.

#### Team mode

Start a Lead with `owteams-cli` or `owteams-cli team`. In a new Git project, this creates a Board and Mailroom immediately. Restarting in the same environment resumes the latest team Lead. Use `/compact` for a long session and a fresh project folder for a new team.

A fresh local managed Git team starts with a Lead and three native Implementers. Workers launch when assigned. With the starter procedure the implementer records verification evidence on the ticket for the Lead. Open **Team → Add agent** in the operator Board to add a managed worker or invite an external agent. A custom type saves its instructions, capability summary, tags and installed skill names for reuse. Tiles, List and Canvas show the same roster. Queue counts include assigned tickets waiting to start and exclude current work.

The interactive local starter team asks about verification when the Lead prepares the workspace or dispatches the first implementation. Let the Lead decide, require an independent Verifier, use Implementer checks, or give custom instructions. Choosing independent verification adds a reusable Verifier with LLM reviewer approvals. Edit **Verification strategy** in Lead memory to change the preference. Existing assignments retain their owners and an explicitly published procedure takes precedence.

Local native agents can use their assigned Board and team messaging tools without a separate approval for each call. The Lead can prepare the workspace, inspect submissions and integrate eligible changes. Board checks on ticket revisions, evidence and ownership still apply. Shell commands, starting servers and external tools still follow the selected approval mode. An agent can check logs and stop processes it started in the same running session.

If a worker submitted a commit but lost its final report, the Lead can inspect and test that exact commit, then use `work.recover_submission` to record evidence and return the ticket to review. Any required independent verification still applies.

Select a worker on **Team** to pause it while idle, drain it while busy, or resume it. Draining lets the active assignment finish and returns unstarted tickets to Backlog. The Lead receives the released ticket IDs through Board updates. **Change model** applies to new managed assignments. Independently joined workers select their model in their own client. The Agents sidebar scrolls separately and offers search by name or role once the roster exceeds ten agents, including the Lead.

Use `/team-operating-model` to inspect the Lead’s guide. Set it with `/team-operating-model set TEXT` or edit `TEAM_OPERATING_GUIDE.md` in the host project. It applies on the next Lead turn. The guide follows the seeded evidence procedure or the configured review workflow. Users can request self-review for one task or for the project. Only the Lead accepts or reopens cards. Reopening keeps the previous evidence and integration receipt in the card’s decision history. Add `--sandbox=openshell` to keep the facilitator on the host and run the lead and each managed worker in their own sandboxes.

The lead can select a role such as `implementer` on `work.create` or `work.verify`, then call `work.assign` with the card ID and revision. Configure the available roles in `~/.openworker/cli/config.json`:

```json
{
  "model": "anthropic/claude-sonnet-5-5",
  "workerRoles": {
    "implementer": { "runtime": "claude", "model": "sonnet" },
    "verifier": { "runtime": "codex", "model": "gpt-5.6-sol" }
  }
}
```

A mapped role authorizes its configured runtime. Untagged and unknown roles use the default OpenWorker model. Explicitly addressing a joined worker reserves the card for that identity. Inspect the role, resolved runtime and model in the Board card details. The local agents use their own provider credentials. For OpenShell, use a worker image containing Node, Git and the selected executable, and attach a provider profile authorizing that executable. A role may specify `openshellImage` and `openshellProvider` when it needs a different image or provider from the lead. The worker MCP relay only handles tools for its active assignment.

#### Join from an independently started agent

On a running Git Board, run `/invite-token alex --role researcher --ttl 1h`. A joined worker uses the facilitator host’s worktree and its own runtime. Configure the printed URL as a Streamable HTTP MCP server in the external client and set its bearer from the printed token. Load the bundled `skills/join-work-board/SKILL.md`. The client calls `join_request` with its name, persistent client UUID, runtime and model, then polls `claim`. The same invitation covers multiple cards until expiry. Use `/board revoke alex` to end access. The local endpoint and worktrees are reachable from clients running as the user on the same host. Codex can register the endpoint with `codex mcp add workboard --url URL --bearer-token-env-var OPENWORKER_BOARD_TOKEN`.

#### Run installed agents as local team members

In a local Git project, enable the vendor CLIs you want this lead to launch:

```sh
owteams-cli --board --worker-runtime claude --worker-runtime codex --worker-runtime opencode
```

Ask the lead to “spawn a Claude Code implementer called builder and a Codex verifier called reviewer. Assign the fix to builder and have reviewer verify the submitted commit.” The lead can discover the enabled runtimes with `team.personas`. The optional `runtime` on `team.spawn` selects `claude`, `codex`, `opencode`, or the default `openworker`, independently of the preset or custom worker instructions. Enable the same vendor runtimes when continuing a saved team.

Install and sign in to each selected CLI on the host. OpenWorker launches the executable on PATH in the assignment worktree. Each adapter uses its vendor's local authentication, model configuration and unattended tool permissions. For a Codex account with a different supported model, set `OPENWORKER_CODEX_MODEL`. To supply an operator-controlled Claude Code permissions file, set `OPENWORKER_CLAUDE_SETTINGS` to its path. External agents do not use the OpenWorker lead's approval dialog.

During the assignment the worker gets a temporary loopback MCP endpoint with tools for its card, brief Mailroom messages and, on implementation cards, Git submission. The endpoint expires when the run ends. Local workers share the host user's filesystem permissions. The Board displays runtime event types and records the worker's evidence or blocker. A successful process exit without a Board report blocks the card.

To launch a local team with a managed Claude Code Lead, run `owteams-cli mode=team --lead-runtime claude --approval-mode ask` in a fresh Git project. The CLI uses the installed `claude` executable and its local authentication. Open `/board` to send the Lead a message, follow assignments or resolve an approval. Restart with `owteams-cli mode=team` in the same project to reopen that team. The native OpenWorker Lead is the default. Managed Leads accept text messages. Claude Code uses its native JSON stream. Select `--lead-runtime codex` for the Codex app server, which can send permission requests back to the Board. Local Codex reads and a denied write have been qualified. The full Codex implement/review/merge workflow is still under qualification. The selected CLI uses its own model account. Native OpenWorker workers require their own configured provider when assigned.

After building the CLI, `node scripts/probe-local-team.mjs claude codex` runs a live, billable two-worker proof in a new temporary Git project, using the installed vendor CLIs. Its scripted lead calls the real team and Board tools, integrates the verified SHA, and checks the tests. The printed directory contains the resulting worktrees and Board journal.

#### Invite a worker from a second CLI

Start a local Git team with `owteams-cli --board` and open `/board` or send a first message. In the lead terminal, run:

```text
/board invite qa-verifier --role verifier --ttl 3600
```

In a second terminal on the same machine, run `owteams-cli worker join
--dir /path/to/project` and paste the invitation at the hidden prompt. The
second CLI uses its own model settings and shows its own approval prompts.
It waits for cards assigned to `qa-verifier` and runs them one at a time in
the lead-prepared worktrees. Review results appear on the lead's Board.

Each invited CLI assignment receives a temporary evidence folder. Save a screenshot or document there and call `evidence.attach` with the ticket ID and filename. The tool uploads up to 1 MiB and returns an artifact ID to reference in the report.

The invitation can be reused until its deadline. The worker client renews
its short-lived connection automatically and keeps a single claim through a
temporary disconnect. If the worker process exits before recording an
outcome, reconnecting marks the claim for an outcome check. Use `/board revoke
qa-verifier` to end access early or `/board invite qa-verifier` to issue a fresh
invitation. Invitations connect to the running lead over loopback. After
restarting the lead, issue a new invitation for the saved worker identity.

For an interrupted card, inspect its worker sandbox before recording an
outcome. Use `/worker resolve TASK completed|stopped` when Mailroom has the
task, or `/board resolve CARD completed|stopped` when the card has no recorded
task.

### Prepare the sandbox from the CLI

Give the CLI an OCI image and an explicit matching Linux executable to create
or reuse a project-owned sandbox. Use an image with `sh`, `sleep`, and
`sha256sum`. Supply an existing OpenShell provider for hosted inference.

```sh
owteams-cli --sandbox openshell --openshell-sandbox ow-dev \
  --openshell-image node:24-bookworm-slim \
  --openshell-install-runtime /path/to/linux/openworker-harness \
  --openshell-provider YOUR_PROVIDER -m anthropic/claude-haiku-5-5
```

The same setup also prepares each sandbox named by `--openshell-worker`.
Use a new sandbox name when changing the installed binary. When the CLI exits,
it stops the sandboxes it manages and preserves their workspaces. When you
continue the session, it restarts those same sandboxes. After a crash it stops
any sandboxes left running by the previous invocation before reopening them.
Sandboxes you attach without managed setup stay under your control. Start
those in OpenShell yourself if you stopped them.
If a hosted model fails during startup, check that its provider is attached
to each sandbox in OpenShell.

For sessions saved by an earlier preview, continue once with your original
OpenShell flags to save those settings for future launches.

## Tests

```sh
npm test                                   # unit tests, no runtime needed
OW_TS_TEST_HOST=/path/to/sdk-test-host npm run test:integration
OW_CLI_LIVE_ENV_FILE=/path/to/model.env npm run test:live
```

The integration tests use the scripted test runtime that the SDK's own tests use:

```sh
cargo build --locked -p openworker-sdk --features test-support --bin sdk-test-host
```

Some of them drive the CLI through a real pseudo-terminal with `test/pty_drive.py`, which needs Python 3 on macOS or Linux. The live tests call a real model and cost a little.

#### Browser play-tests and screenshot evidence

For local managed external reviewers, set `OPENWORKER_BROWSER_WORKERS` to a comma-separated list of worker names before starting the team CLI. Install Chrome on the facilitator. On a Git verification assignment the worker can use `browser_play` to open a committed HTML entry, tap, click, press keys, and inspect the returned mobile screenshot. The preview serves the submitted Git revision and its local static assets in an isolated browser context. A caption saves the PNG to the review ticket. An optional ticket ID also links it to another review of the same commit and source assigned to that worker. Use `work_share_screenshot` to reference the capture from a channel or a conversation the agent belongs to.

The CLI stores the PNG once per Board by content hash in the project's existing state directory, in `telemetry.sqlite`. Ticket and post records reference that hash. Thumbnails open the original. A session's read URL can display its evidence. Browser approval decisions require the operator tab opened by the CLI, a matching pending request and the operator write credential. Allow once and Deny answer the same request as the terminal. Mailroom and Session trace remain available under Diagnostics.

#### Gameplay marketing videos

Give a local external worker the marketing role and include its name in `OPENWORKER_VIDEO_WORKERS` before starting the CLI. The facilitator needs Chrome and the `ffmpeg` and `ffprobe` executables on PATH. On a marketing ticket the worker can scout the committed game using `browser_play`, including held keys and touch drags. It can then direct up to five consecutive shots with `browser_record`, choosing actions, shot lengths, and on-screen headlines within a 30-second shot budget. The output is a silent portrait MP4.

The recording uses the assignment’s starting revision, or the submitted revision on a verification ticket. The CLI stores the clip and its poster once per Board in `telemetry.sqlite`. The worker can use `work_share_video` with the returned video ID to post it in a channel or conversation. Both the full ticket and the post have inline playback, seeking and fullscreen controls.

### Engineering team operating procedures

Open **Settings → Operating procedures** in the Board, or type `/settings` in a team terminal. Select a mode, set who implements, reviews and closes, and save task-sizing guidance and additional instructions. A new team starts from the workspace default. Ask the Lead to switch procedures to publish a selection for future tickets. A linked review uses its source ticket's procedure. The ticket shows the resolved owners once assigned.

Mode 1 uses local worktrees. Mode 2 uses OpenShell sandboxes and host-transferred Git bundles. In either mode the builder commits and submits the clean revision, the reviewer tests it in a fresh checkout, and the closer integrates the reviewed SHA. The Lead can use `workspace.checkout` to open a ticket revision in a separate writable directory.

Mode 3 uses the project's GitHub origin and Git over HTTPS in OpenShell. Start the team on a commit available on that origin. Attach a repository-scoped GitHub provider to the participating sandboxes, or set `OPENWORKER_GITHUB_PROVIDER` to the configured provider name when starting the CLI. The operator provisions the real credential in OpenShell. The Git helper reads the sandbox placeholder at request time. Use a profile that admits fetch and push to the selected repository.

In Mode 3 the builder pushes the ticket branch and records its repository, branch and full commit SHA in a ticket comment. The reviewer comments with the same branch, tested SHA and evidence. The closer merges the reviewed revision into the repository's default branch and confirms that GitHub contains the commit before closing. Keep the ticket branch available through confirmation. A changed branch tip requires a new review. Local and OpenShell modes require their corresponding runtime when starting assignments.

**Pair a local worker.** Open **Team → Invite agent** and start listening, or use `/pairing start`. On the same machine run `owteams-cli worker pair ADDRESS NAME --dir PROJECT` in the joining terminal. Enter the six-digit code on the Board, check the worker name and runtime, select the granted role and accept. The joining process redeems its private key and connects to Board MCP. Stop listening to clear outstanding requests; a window also closes after five minutes. Paired workers receive one-hour grants. For token-capable MCP clients use **Invite token** and copy the bearer into the client's credential settings. Revoke a joined worker from its Team details or with `/board revoke NAME`.

**Remote workers.** In **Team → Invite agent**, expand **Connect from another machine**. On the team host, run the displayed SSH command with the worker machine as its destination. This forwards the worker service to loopback on that machine. Give the worker the displayed MCP address or pairing command. Remote code assignments use the GitHub branches procedure and a separate repository credential on the worker. Closing the tunnel disconnects the worker. Revoke the invitation to withdraw access.

### OpenShell-managed Codex app server

New OpenShell Git teams with a Codex Lead or a configured Codex worker use the gateway app-server connection. To select it explicitly, add `--team-protocol app-server` to your team command. For example, configure a Verifier role with `runtime: "codex"`, its Codex model, and the appropriate `openshellImage` and `openshellProvider`. The CLI uses that role mapping when the Lead assigns a review. Use `--team-protocol native` to select the previous worker launcher for a new team. Existing sessions resume with the protocol saved for them.

The operator's OpenShell gateway must be loopback-bound. The image must contain a compatible Codex CLI (tested with 0.153.4) and its model login setup. Model access comes from the configured provider or image authentication setup. The harness attaches an explicitly selected provider during sandbox creation so the main process can receive its credential handles. With a suitable image and provider, the equivalent standalone launch is:

```sh
openshell sandbox create --name codex-verifier --from "$CODEX_IMAGE" \
  --provider "$CODEX_PROVIDER" --detach --no-tty --expose 4500 -- \
  codex app-server --listen ws://127.0.0.1:4500
```

A trailing `-- codex` starts the interactive terminal UI. The `app-server` arguments start the protocol service OpenWorker can drive. For an existing service, use the normal named sandbox options and map the worker role to Codex. The CLI discovers the published default service from OpenShell and checks the sandbox identity on reconnect. It uses the private gateway WebSocket to start a thread and stream tool activity. Board tools are registered as Codex client-provided tools for that assignment; OpenWorker dispatches the calls to its scoped Board MCP endpoint on the host. The Board credential stays on the host. The native SSH path and the separate ACP integration are available for teams that explicitly select them. [NVIDIA's Codex example for 0.1.11](https://github.com/NVIDIA/OpenShell/tree/v0.1.11/examples/codex-app-server)

For a Claude Code worker using `--team-protocol acp`, select `--approval-mode auto-approve` to request Claude’s own Auto mode. OpenWorker checks the mode returned by the ACP adapter before sending the assignment. A client permission request in this mode is declined and surfaced as a worker failure. In the Spark image, set `CLAUDE_CODE_EXECUTABLE` at sandbox creation to the Claude executable authorized by the provider profile.

### Native OpenWorker Lead over ACP

For a Git team using OpenShell, add `--harness-protocol=acp` to the team's normal launch, for example `owteams-cli mode=team --sandbox=openshell --harness-protocol=acp --approval-mode=ask`. Use an image with Node.js 20+ and a matching Linux OpenWorker harness. Configure the model provider on the OpenShell gateway. Local teams use the native protocol by default. The separate `--team-protocol` option controls supported vendor agents.

The host starts the bundled ACP adapter in the Lead sandbox. The adapter creates or reloads a Rust harness session there. The host sends prompts over ACP and gives each turn a scoped Board MCP endpoint. The host applies Board policy to actual tool invocations. ACP activity notifications update the transcript. The first implementation supports text turns and Board tools. Resume the same project with `mode=team -c`. Pending integration approvals are scoped to a ticket revision and SHA and survive reconnecting.

### Board access, chat and models

Run `owteams-cli serve` in the project directory to start or resume its team and keep the loopback Board running in the foreground. In the TUI, `/board` opens the private operator Board. Use `/board view-only` to open a read-only Board and print its address. Use `/board-links` (also `/board links`) to print them without opening a browser. In a Lead message, type `@` and part of a ticket ID or title, then use the arrow keys and Tab or Enter to insert a reference such as `@work-5`. When output is redirected the host prints the path of a private links file. The operator link enables messages and approval decisions. A viewer link always opens in View mode. After this browser opens the private CLI link, any tab for the same Board can explicitly select Operator mode. Each tab keeps its own mode. In `/worker`, choose **+ Add worker…** to pick a role, runtime, model and name. Press **D** on a managed worker to duplicate its configuration. Confirm the suggested name with Enter or edit it first. Copies start idle with a fresh conversation. For an invited worker, D creates a separate invitation. New native workers start with **LLM reviewer**, including duplicates of a Manual worker. Press Tab on a local native worker to cycle approvals or Enter to view activity. The worker composer offers the same control. The setting applies to future calls by that local native worker on this Board, including its next assignment.

Operator chat supports one UTF-8 text file (64 KiB) or one PNG, JPEG or WebP image (1 MiB) per message on compatible agents. The composer checks the recipient's capabilities. The message links to the saved file and the receiving agent can use `work.read_attachment` with its message ID. Worker chat retains assignments and reports and provides the same activity filters as Lead chat.

Under Settings, test a provider connection, save a key, check a local vendor login, or select a role model for future assignments. On Linux, keys entered here last for the current host process. An individual worker model takes precedence over its role default. Already assigned tickets retain their model. An editable managed Lead model takes effect on its next turn.

In the TUI, press Ctrl+O to expand or collapse recent tool activity. Use `/activity` for the full list and `/status` for the session model and approval mode.

### Configure a provider from the terminal

Built-in providers select their protocol automatically when you enter a key. OpenAI uses Responses, Anthropic uses Messages, Gemini uses native generateContent, and OpenRouter, Fireworks AI and Together AI use Chat Completions. Onboarding and `owteams-cli providers setup` show models from the provider catalog. Choose **Type a model name…** to enter an exact provider model ID, including one missing from the catalog. In `/providers`, **Add custom provider** also lets you choose the protocol. Custom connections accept a versioned HTTPS base URL or a loopback HTTP endpoint for development. Gemini uses the Google `models` catalog and `streamGenerateContent` transport. The Board and TUI use the same project connections. On Linux, re-enter credentials supplied through the picker after the host restarts or supply them through the configured environment.

- **Amazon Bedrock** uses Responses with a Bedrock API key. Choose an AWS region and an inference profile such as `us.amazon.ergo-1.0` or `global.amazon.ergo-1.0`. For environment setup, supply `AWS_BEARER_TOKEN_BEDROCK` and `AWS_REGION`, then choose `-m bedrock/PROFILE`.
- **Azure / Microsoft Foundry** lets you choose **Responses API** or **Chat Completions** during setup. Supply the Foundry resource URL or the endpoint shown on the deployment page, the resource API key, and the exact deployment name. For environment setup, use `AZURE_OPENAI_API_KEY` and `AZURE_OPENAI_ENDPOINT`. Select `-m azure/DEPLOYMENT` for Responses or `-m azure-chat/DEPLOYMENT` for Chat Completions.
- **NVIDIA Nemotron** uses the NVIDIA-hosted Chat Completions API. Enter an NVIDIA API key in setup or set `NVIDIA_API_KEY`. Run `owteams-cli models nvidia` to list available Nemotron chat models and use `-m nvidia/MODEL_ID` with the full ID from the catalog, including its NVIDIA namespace.
  - For hosted **Nemotron 3.5 Super VL** (`nvidia/nemotron-3.5-super-vl-120b-a12b`), NVIDIA Build lists a **262K-token context window**, **124B parameters**, text, image, and video input, and text output. It also lists reasoning, function calling, and structured output. [NVIDIA Build specifications](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b/build)
  - NVIDIA's NVFP4 model reference lists a configurable context window of up to **1M tokens** and **120B total parameters (12B active)**. Use the NVIDIA Build context figure when planning requests to the hosted trial endpoint. The Agent Teams solo smoke test verified a short text reply. [NVFP4 model reference](https://docs.api.nvidia.com/nim/reference/nvidia-nemotron-3_5-super-vl-120b-a12b)
- **Hugging Face** uses the Hugging Face Inference Providers Chat Completions API. Supply an `HF_TOKEN` with **Make calls to Inference Providers** permission. Run `owteams-cli models huggingface` to list hosted models and use `-m huggingface/ORG/MODEL`. You can append a routing suffix such as `:novita` when that host serves the model. Both catalogs can be listed before adding a key.

**OpenRouter account** starts OpenRouter’s PKCE authorization flow. In the TUI or Board Settings, open the authorization URL. The browser returns to a loopback callback after consent. This connection has its own provider ID, `openrouter-account`. A separately entered OpenRouter API key uses `openrouter`. Managed Claude Code and managed Codex agents use their respective CLI logins. Native local agents can independently use the ChatGPT plan connection described above.

In **Settings → Models & keys → Agent defaults**, select a role and runtime to set the model for future assignments. **Team → Change model** overrides one worker. The last step accepts a context window in tokens and a compaction percentage. Empty fields inherit runtime defaults. OpenWorker uses the session’s compaction policy and runtime cap. Local Codex applies its model context window and token threshold. For local Claude Code the window is the auto-compact window and has a minimum of 100,000 tokens. Models and vendor policies can impose lower limits. The existing native Lead retains its session model.
