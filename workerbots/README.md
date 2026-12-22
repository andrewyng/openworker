# OpenWorker Agent Teams CLI

Run a team of coding agents from your terminal. Tell the **Lead** what you want to build. It can split the work into tickets, assign agents to work in parallel, and bring their changes together on a local Git branch.

Open the **Work board** to see who’s working on each ticket, what’s ready for review, and where the team needs a decision.

![Orbit Arcade sample Work board with 16 tasks across Backlog, Active, Blocked, In review and Closed](docs/images/orbit-arcade-board.png)

*In this sample project, Meteor Drift is finished, Gravity Run is in development, and Signal Match is in review.*

[Quickstart](#quickstart) · [Try Orbit Arcade](#try-orbit-arcade) · [Meet the team](#meet-the-team) · [CLI reference](docs/cli-reference.md)

## Quickstart

You’ll need [Node.js](https://nodejs.org/) 20 or newer and [Git](https://git-scm.com/). Start in a new folder or run `owteams` from an existing project.

```sh
npm install -g @openworkerai/agent-teams-cli@beta
mkdir orbit-arcade
cd orbit-arcade
owteams
```

`owteams` is short for `owteams-cli`. If you haven’t configured a model, choose a connection on first launch.

- **Continue with ChatGPT** to use an eligible plan for the local Lead and native workers with one sign-in.
- **Enter an API key** to choose a provider and model. Options include OpenAI, Anthropic, Gemini, OpenRouter, Amazon Bedrock, Azure, NVIDIA and Hugging Face.
- **Connect Ollama**, **Connect llama.cpp** or **Connect vLLM** to use a tool-capable model you already serve locally.

You can start chatting in an empty folder. The Lead prepares Git when coding begins.

> Local agents run commands with your permissions. Use a folder you trust. In an existing project, commit the files you want workers to see in their separate checkouts.

Want to keep the team working when you close your laptop? Run [`owteams serve` on a remote host](docs/cli-reference.md#headless-board-on-a-remote-host) and use the Board from your browser.

## Try Orbit Arcade

Paste this into the Lead chat. To start from the browser instead, press **F2** or type `/board`, select **New task**, enter the request and choose **Let Lead assign**.

> Build Orbit Arcade, a browser arcade with a neon lobby and three games. In Meteor Drift, dodge asteroids and collect fuel. In Signal Match, flip cards to pair constellations. In Gravity Run, slingshot a ship around planets.
>
> Split the games into separate tickets. Use plain HTML, CSS and JavaScript in `public/`. Give the games a shared high score table and a way back to the lobby. Ask a Verifier to test the controls and check that switching games resets the score. Integrate the changes locally and send me a preview URL. Don’t push or deploy anything.

**Steer the work.** In the sample Board above, the team is waiting for a decision on ties. Type `@` in Lead chat to find the relevant ticket and send a short answer.

```text
@work-10 Give tied scores the same rank. Keep both players on the leaderboard.
```

**Discuss the design.** For a bigger project, ask the Lead to outline a user journey or technical approach before building. It can suggest choices, explain its assumptions and revise a draft. Choose **Just build it** to skip a proposal. A question on a ticket can be answered right in chat.

**Try the result.** Open the preview URL the Lead shares. Play a round, switch games, and check the leaderboard. The team’s built-in browser checks need Chrome installed locally. Ask the Lead to stop the preview when you’re done.

**Find the code.** The team integrates work on its own branch. Your original checkout can look unchanged. Ask the Lead for the branch and checkout path, or run `git worktree list` in another terminal. [Inspect the result](docs/cli-reference.md#inspect-the-result)

## Meet the team

A fresh local team starts with a Lead and three Implementers. Workers wait for assignments. Add a specialist through **Team → Add agent**, or ask the Lead to bring in an independent Verifier.

The example below uses a custom roster. While `pixel` tunes Gravity Run, `nova` draws the cabinet art, `echo` playtests the first level, and `atlas` verifies Signal Match.

![Team page in Canvas view with the Lead, four specialists and pixel’s current and completed tickets](docs/images/orbit-arcade-team.png)

| To do this | Go here |
| --- | --- |
| See a worker’s tasks or send guidance | Select the worker on **Team** or open its chat in the sidebar. |
| Duplicate a worker | Type `/worker`, highlight a managed worker and press **D**. |
| Take a task yourself | Choose **New task → You**. Use **For you** on the Board to find your tasks and answer questions or review a mock. |
| Keep a long task with one worker | In **New task**, choose **Single agent** and pick a worker. Follow its progress in [Milestones](docs/cli-reference.md#keep-one-worker-on-a-long-task). |
| Choose who builds, verifies and integrates | Open **Settings → Operating procedure**. |
| Remember a preference across sessions | Tell the Lead “Remember to show me a mock before changing a screen.” Review it in **Team → Lead → Lead memory**. |
| Give a role skills or connected tools | Select an agent in **Team → Role skills**. Manage tools under **Settings → Models & keys → Agent defaults**. |

### Decide when to be asked

New local native Leads and workers start in **Approve for me** mode. Use **Shift+Tab** to switch to **Ask me**. AI reviews the agent’s proposed tool calls and can approve them, deny them, or ask you when unsure.

In the terminal, type `/worker`, select a worker and press **Tab** to switch its mode. Pending requests still need a decision.

In the browser, **Settings → Approvals** lets you set the default for new workers. **Apply default to all** updates existing local native workers after confirmation.

## Back in the terminal

| Command | What it does |
| --- | --- |
| **Esc** | Dismiss an open menu or stop the running turn. Ctrl+C still works. |
| **F2** or `/board` | Opens the operator Board. Keep this link private. |
| `/board view-only` | Opens View mode and prints the local viewer link. |
| `/worker` | Shows assignments, status and approvals. Press **Enter** for activity. |
| `/providers` | Connects another provider or model server. |
| `/skill` | Browses installed skills and assigns them to roles. |
| `/status` or `/usage` | Shows session details or token usage. |
| `/help` or `/exit` | Lists commands or leaves the session. |

Run `owteams` again in the same folder to return to your team. For a single agent, use `owteams solo`. For a script, use `owteams run "Summarize this project without editing files."`

This guide follows the source branch. If your installed beta has different controls, check `owteams --version` and `/help`.

**[CLI reference](docs/cli-reference.md)** · [JSON output and exit codes](docs/cli-reference.md#automation) · [Models and keys](docs/cli-reference.md#providers-and-models) · [Skills and MCP](docs/cli-reference.md#skills-memory-and-tools) · [External agents](docs/cli-reference.md#external-agents) · [OpenShell](docs/cli-reference.md#openshell)
