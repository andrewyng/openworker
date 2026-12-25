#!/usr/bin/env node
import { ConnectedBoard } from "./connected-board.js";
import { ModelOutputLimits } from "./output-limits.js";
import { BoardModelSettings } from "./board-models.js";
import { ChatGPTPlan } from "./chatgpt-plan.js";
import { connectLlamaProvider, connectLocalProvider, pickProviderModel, providerPicker } from "./provider-picker.js";
import { loadProjectEndpoints } from "./providers.js";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { delimiter, join, posix, win32, resolve } from "node:path";
import { acpExecutable } from "./acp.js";
import { isWorkerRuntime } from "./worker-runtime.js";
import { PassThrough, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { Attachment, LocalOpenShell, resolveRuntimeExecutable } from "@openworkerai/harness-sdk";
import {
  APPROVAL_MODES, approvalLabels, approvalHelp,
  UsageError,
  cliHome,
  loadConfig,
  readJson,
  writeJsonAtomic,
  loadEnvFile,
  projectPaths,
  runtimeExecutable,
  type ApprovalMode,
} from "./config.js";
import { Engine, type Conversation, type SessionChoice } from "./engine.js";
import { GitTeam, gitRepository } from "./git-team.js";
import { loadMcp, mcpCommand } from "./mcp.js";
import { connectOpenShell, openShellModelUrl, sandboxRef, validSandboxRef, type SetupOptions } from "./openshell.js";
import { OpenShellRun, openShellSessions, rememberSandbox, sandboxPaths } from "./openshell-state.js";
import { loadTemplates } from "./procedure-store.js";
import { guideOpenShell, projectSandboxName } from "./openshell-setup.js";
import { interactive, tildePath } from "./interactive.js";
import { EXIT, oneshot } from "./oneshot.js";
import { Prompter } from "./prompter.js";
import { pairLocalWorker, runInvitedWorker, workerInvite } from "./worker-client.js";
import { connectChatGPT, environmentKey, registerProvider, listModels, parseModel, providerSpecs, resolveModel, savedProviderNames, saveProviderKey, usable, type ProviderSpec } from "./providers.js";
import { blinkStartupEyes, makeStyle, startupHeader } from "./render.js";
import { computerUseRoles } from "./computer-use.js";
import { SessionIndex, ago, findSession, matchSession, shortId, type SessionEntry } from "./sessions.js";

const VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

const HELP = `OpenWorker Agent Teams CLI — a coding agent and team Board in your terminal.

Usage (also available as owteams)
  owteams-cli serve [--port PORT]                Run a headless team on 127.0.0.1 (default: random port)
  owteams-cli [options] [message]                Start or resume this project’s team Board
  owteams-cli team [--sandbox=openshell]         Explicit team launch (also mode=team)
  owteams-cli solo [options] [message]           Chat directly with one coding agent
  owteams-cli run [options] [message]            Do one task and exit
  owteams-cli session list                       List this folder's saved sessions
  owteams-cli models [provider]                  List the models a provider offers
  owteams-cli providers                          Show which model providers have a key
  owteams-cli providers setup                    Connect OpenRouter, Ollama, llama.cpp, vLLM or an API provider
  owteams-cli providers chatgpt                  Connect your ChatGPT plan for local native agents
  owteams-cli providers add NAME                 Save a key for this project using OS credential storage
  owteams-cli providers remove NAME              Remove a saved provider key
  owteams-cli mcp list                           List this project’s MCP servers
  owteams-cli worker pair URL NAME               Show a pairing code and join a local team
  owteams-cli worker join                        Join a running local Work board with an invitation

Sessions
  -c, --continue            Continue the last session in this folder
  -s, --session <id>        Continue a session by id (any unique start of it)
      --fork                With -c or -s: continue in a copy and keep the original

Choices
  -m, --model <provider/model>   For example anthropic/claude-sonnet-5-5
      --approval-mode <mode>     ask, auto-approve (supported Leads) or bypass-approvals
      --reviewer-model <p/m>     Model that reviews proposed agent actions
      --dir <path>               Work in this folder instead of the current one
      --sandbox off              Run locally with your own permissions
      --sandbox openshell        Set up a project sandbox on the local Docker OpenShell gateway
      --env-file <path>          Read model keys from a KEY=VALUE file
      --thinking                 Show the model's reasoning when it provides it
      --subagents                Allow a task sub-agent in the same workspace
      --computer-use             Let the Lead or a worker use this screen after you agree with /computer-use (Windows)
      --computer-use-roles <a,b>  The same, for these roles only: lead, worker or a role name
      --harness-protocol <name>  native (default) or acp for the native OpenShell Lead
      --team-protocol <name>     app-server (new OpenShell Codex teams), native or acp
      --connect <url>            Headless Board via Standalone Serve (OW_APP_TOKEN, --model serve/ID)
      --lead-runtime <name>      Choose openworker (default), claude or codex for a local Board
      --worker-runtime <name>    Enable claude, codex, opencode or agy for Board workers (repeatable)
      mode=team                  Start the lead, Work board and role-routed workers
      --board                    Start a Work board team for this project

For OpenShell
      --openshell-sandbox <name>   Attach to a ready sandbox, or use this name for explicit setup
      --openshell-gateway <name>   Local gateway (default: active gateway)
      --openshell-workspace <path> Existing folder in the sandbox (default: /sandbox/work)
      --openshell-runtime <path>   Runtime path inside the sandbox (required for Windows MXC)
      --openshell-model-url <url>  API address as seen from the sandbox
      --openshell-keyless         Use a model server on the sandbox's loopback without a key
      --openshell-worker <name>    Ready worker sandbox on the same local gateway (repeatable)
      --openshell-worker-workspace <path>  Folder in the worker sandbox (default: lead's path)
      --board-role <name=role>     Describe a named board worker's role (repeatable)
      --openshell-image <image>    Prepare a sandbox from this OCI image
      --openshell-install-runtime <path>  Linux executable to install during setup
      --openshell-provider <name>  Attach an existing OpenShell provider during setup

For "run"
      --prompt <text>            The message, instead of writing it after "run"
      --prompt-file <path>       Read the message from a file ("-" or a pipe reads standard input)
      --format <default|json>    json prints one event per line
  -f, --file <path>          Attach an image, PDF or UTF-8 file (repeatable)
      --auto-answer              Answer the agent's questions by rule, never ask

Other
      --no-color                 Plain text
  -v, --version
  -h, --help

Approval modes
${APPROVAL_MODES.map(mode => '  ' + mode.padEnd(18) + approvalLabels[mode] + ' · ' + approvalHelp[mode]).join("\n")}

For local native teams, the Lead uses “Ask me” and new workers use “Approve for me”
by default. Use Settings → Approvals on the Board or press Tab on a worker in /worker.

New sessions default to --sandbox off. Continuing restores the saved sandbox settings.
OpenShell is available on macOS and Linux.
`;

interface Flags {
  continue?: boolean;
  session?: string;
  fork?: boolean;
  model?: string;
  "approval-mode"?: string;
  "reviewer-model"?: string;
  dir?: string;
  port?: string;
  sandbox?: string;
  "openshell-sandbox"?: string;
  "openshell-gateway"?: string;
  "openshell-workspace"?: string;
  "openshell-runtime"?: string;
  "openshell-model-url"?: string;
  "openshell-keyless"?: boolean;
  "openshell-worker"?: string[];
  "openshell-worker-workspace"?: string;
  board?: boolean;
  "board-role"?: string[];
  connect?:string;
  "lead-runtime"?: string;
  "harness-protocol"?: string;
  "team-protocol"?: string;
  "worker-runtime"?: string[];
  "openshell-image"?: string;
  "openshell-install-runtime"?: string;
  "openshell-provider"?: string;
  "env-file"?: string[];
  thinking?: boolean;
  subagents?: boolean;
  "computer-use"?: boolean;
  "computer-use-roles"?: string;
  prompt?: string;
  "prompt-file"?: string;
  file?: string[];
  tool?: string[];
  format?: string;
  "auto-answer"?: boolean;
  "no-color"?: boolean;
  version?: boolean;
  help?: boolean;
}

function parse(argv: string[]): { flags: Flags; words: string[] } {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        continue: { type: "boolean", short: "c" },
        session: { type: "string", short: "s" },
        fork: { type: "boolean" },
        model: { type: "string", short: "m" },
        "approval-mode": { type: "string" },
        "reviewer-model": { type: "string" },
        dir: { type: "string" },
        port: { type: "string" },
        sandbox: { type: "string" },
        "openshell-sandbox": { type: "string" },
        "openshell-gateway": { type: "string" },
        "openshell-workspace": { type: "string" },
        "openshell-runtime": { type: "string" },
        "openshell-model-url": { type: "string" },
        "openshell-keyless": { type: "boolean" },
        "openshell-worker": { type: "string", multiple: true },
        "openshell-worker-workspace": { type: "string" },
        board: { type: "boolean" },
        connect:{type:"string"},
        "lead-runtime": { type: "string" },
        "harness-protocol": { type: "string" },
        "team-protocol": { type: "string" },
        "worker-runtime": { type: "string", multiple: true },
        "board-role": { type: "string", multiple: true },
        "openshell-image": { type: "string" },
        "openshell-install-runtime": { type: "string" },
        "openshell-provider": { type: "string" },
        "env-file": { type: "string", multiple: true },
        thinking: { type: "boolean" },
        subagents: { type: "boolean" },
        "computer-use": { type: "boolean" },
        "computer-use-roles": { type: "string" },
        prompt: { type: "string" },
        "prompt-file": { type: "string" },
        file: { type: "string", short: "f", multiple: true },
        tool: { type: "string", multiple: true },
        format: { type: "string" },
        "auto-answer": { type: "boolean" },
        "no-color": { type: "boolean" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    });
    return { flags: values as Flags, words: positionals };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

async function readAll(stream: NodeJS.ReadStream, maxBytes?: number): Promise<string> {
  let text = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) {
    text += chunk;
    if (maxBytes && Buffer.byteLength(text) > maxBytes) throw new UsageError("Input exceeds the size limit.");
  }
  return text;
}

function approvalMode(text: string | undefined, fallback: ApprovalMode): ApprovalMode {
  if (text === undefined) return fallback;
  if (!APPROVAL_MODES.includes(text as ApprovalMode))
    throw new UsageError(`Unknown approval mode "${text}". Modes: ${APPROVAL_MODES.join(", ")}`);
  return text as ApprovalMode;
}

function printProviders(specs: ProviderSpec[], env: NodeJS.ProcessEnv, out: NodeJS.WriteStream): void {
  for (const s of specs) {
    const state = s.cloud && !s.baseUrl ? "no address (run providers setup)" : s.savedKey && !environmentKey(s, env) ? "ready (saved key)" : usable(s, env) ? "ready" : s.keyEnv ? `no key (set ${s.keyEnv})` : "no address";
    out.write(`  ${s.id.padEnd(12)} ${state}${s.baseUrl ? `  ${s.baseUrl}` : ""}\n`);
  }
  out.write("\nEnvironment keys take precedence over keys saved for this project.\n");
}

function requireLeadExecutable(name: string, path: string): void {
  const files = process.platform === "win32" ? [name + ".exe", name + ".cmd"] : [name];
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    for (const file of files) {
      const candidate = join(directory, file);
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return;
      } catch { /* Try the next PATH entry. */ }
    }
  }
  throw new UsageError(`Install ${name} and make it available on PATH before starting this Lead.`);
}

function printSessions(entries: SessionEntry[], json: boolean, out: NodeJS.WriteStream): void {
  if (json) {
    out.write(JSON.stringify(entries, null, 2) + "\n");
    return;
  }
  if (!entries.length) {
    out.write("No saved sessions in this folder.\n");
    return;
  }
  for (const s of entries)
    out.write(`${shortId(s.id)}  ${s.title.padEnd(60).slice(0, 60)}  ${s.leadRuntime ?? s.model}  ${s.mode}  ${s.turns} turn${s.turns === 1 ? "" : "s"}  ${ago(s.updatedAt)}${s.openshell ? "  OpenShell · " + s.openshell.lead.name : ""}\n`);
}

export async function main(argv: string[]): Promise<number> {
  const { flags, words } = parse(argv);
  const serving=words[0]==="serve";
  const explicitTeam = serving || words[0] === "team" || words[0] === "mode=team";
  const solo = words[0] === "solo";
  if (explicitTeam || solo) words.shift();
  if (solo && flags.board) throw new UsageError("Choose owteams-cli solo or --board.");
  const commands = ["run", "session", "sessions", "models", "providers", "mcp", "worker"];
  const command = !solo && commands.includes(words[0] ?? "") ? words[0]! : "chat";
  // With -s or -c, the saved session determines the experience. --board also
  // retains its lower-level fixed/explicit roster behavior for existing callers.
  const teamMode = explicitTeam || (command === "chat" && !solo && !flags.board && !flags.continue && !flags.session);
  if (teamMode) flags.board = true;
  if (flags.help || words[0] === "help") {
    process.stdout.write(HELP);
    return EXIT.done;
  }
  if (flags.version || words[0] === "version") {
    process.stdout.write(`owteams-cli ${VERSION}\n`);
    return EXIT.done;
  }
  if (serving && words.length) throw new UsageError("owteams-cli serve starts the Board without a prompt.");
  if (flags.port!==undefined && (!serving || !/^[1-9][0-9]{0,4}$/.test(flags.port) || Number(flags.port)>65535))
    throw new UsageError("Use --port with owteams-cli serve and choose a port from 1 to 65535.");
  if (["join", "up", "machine", "auth", "tui"].includes(words[0] ?? ""))
    throw new UsageError(`Use the Python command \`openworker ${words[0]}\` for this action.`);
  if (command === "chat" && (flags.prompt !== undefined || flags["prompt-file"] !== undefined || flags.file || flags["auto-answer"] || flags.format !== undefined))
    throw new UsageError("--prompt, --prompt-file, --file, --format and --auto-answer belong to `owteams-cli run`.");
  if (flags.sandbox !== undefined && !["off", "openshell"].includes(flags.sandbox))
    throw new UsageError("Use --sandbox off or --sandbox openshell.");
  if(flags.board && !flags.sandbox && !flags.continue && !flags.session){
    const dir=resolve(flags.dir??process.cwd());
    if(existsSync(dir)){
      const project=projectPaths(cliHome(process.env),dir);
      if(loadTemplates(join(project.dir,"operating-procedures.json")).defaultMode>0)flags.sandbox="openshell";
    }
  }
  const requestingOpenShell = flags.sandbox === "openshell";
  if (!requestingOpenShell && Object.keys(flags).some((key) => key.startsWith("openshell-")))
    throw new UsageError("The --openshell-* flags require --sandbox openshell.");
  if (command !== "chat") words.shift();
  const listing = command === "session" || command === "sessions";
  const selectingSession = (command === "run" || command === "chat") && (flags.continue === true || flags.session !== undefined);
  const guided = requestingOpenShell && !flags["openshell-sandbox"] && !selectingSession && (command === "chat" || command === "run");
  if (flags.continue && flags.session) throw new UsageError("Use -c or -s, not both");
  if (flags.fork && !selectingSession) throw new UsageError("--fork needs -c or -s");
  if (flags["openshell-worker-workspace"] !== undefined && flags["openshell-worker"] === undefined)
    throw new UsageError("--openshell-worker-workspace needs --openshell-worker.");
  if (flags["openshell-worker"] !== undefined && command !== "chat")
    throw new UsageError("The OpenShell worker preview is available in interactive sessions.");
  if ((flags.board || flags["board-role"]) && command !== "chat")
    throw new UsageError("The Work board is available in interactive sessions.");
  const workerRuntimes = flags["worker-runtime"] ?? [];
  if (workerRuntimes.length && (command !== "chat" || !workerRuntimes.every(isWorkerRuntime) || (requestingOpenShell && workerRuntimes.some(r=>r!=="codex"))))
    throw new UsageError("--worker-runtime accepts claude, codex, opencode or agy locally, or codex for an OpenShell app-server team.");
  const image = flags["openshell-image"];
  const install = flags["openshell-install-runtime"];
  const provider = flags["openshell-provider"];
  if (!guided && ((image === undefined) !== (install === undefined) || (provider !== undefined && image === undefined)))
    throw new UsageError("Managed setup needs both --openshell-image and --openshell-install-runtime. --openshell-provider is optional.");
  if (image !== undefined && !["chat", "run"].includes(command))
    throw new UsageError("Start a chat or run to prepare an OpenShell sandbox.");
  let setup: SetupOptions | undefined = image !== undefined && install !== undefined
    ? { image, linuxExecutable: resolve(install), provider }
    : undefined;
  if (requestingOpenShell && ["models", "providers", "mcp"].includes(command))
    throw new UsageError("Use OpenShell to configure the sandbox's providers. The OpenWorker models, providers and mcp commands apply to local mode.");
  let connected:ConnectedBoard|undefined;
  const bearer=flags.connect!==undefined?process.env.OW_APP_TOKEN:undefined;
  if(flags.connect!==undefined){
    if(!serving || !flags.model?.startsWith("serve/") || !flags.model.slice(6) || !bearer || !flags.connect)
      throw new UsageError("Use serve --connect URL --model serve/MODEL with OW_APP_TOKEN.");
    if(requestingOpenShell || flags["lead-runtime"] || flags["worker-runtime"] || flags.subagents)
      throw new UsageError("Connected Boards require native local roles and local worktrees.");
    delete process.env.OW_APP_TOKEN;
  }
  const externalWorkerEnv = { ...process.env };
  const env = process.env;
  const home = cliHome(env);
  const homeEnv = join(home, "env");
  if (existsSync(homeEnv)) loadEnvFile(homeEnv, env);
  for (const file of flags["env-file"] ?? []) {
    if (!existsSync(file)) throw new UsageError(`No env file at ${file}`);
    loadEnvFile(file, env);
  }
  const config = loadConfig(home);
  let specs = providerSpecs(config, requestingOpenShell ? {} : env, !requestingOpenShell);

  const plan = new ChatGPTPlan(home);
  if (!requestingOpenShell && plan.model) {
    specs.push(connectChatGPT(plan));

  }
  const loginPlan = () => plan.signIn(url => process.stderr.write("Open this link on this computer to authorize WorkerBots:\n" + url + "\n"));
  if (command === "providers" && words.length === 1 && words[0] === "chatgpt") {
    const model = await loginPlan();
    process.stdout.write("Connected to ChatGPT. Eligible Lead and Implementer requests use your plan. Model: " + model + "\n");
    return EXIT.done;
  }

  if (command === "models") {
    const {dir} = projectPaths(home,resolve(flags.dir ?? process.cwd()));
    loadProjectEndpoints(dir,specs);
    const wanted = words[0] ? specs.filter((s) => s.id === words[0]) : specs.filter((s) => usable(s, env));
    if (words[0] && !wanted.length) throw new UsageError(`Unknown provider "${words[0]}". Known providers: ${specs.map((s) => s.id).join(", ")}`);
    if (!wanted.length) throw new UsageError("Model listing requires a key from the environment or an env file. Use -m provider/model with a saved project key.");
    for (const spec of wanted) {
      const models = spec.cloud === "azure"
        ? readJson<Record<string,string[]>>(join(dir,"model-catalogs.json"),{})[spec.id] ?? []
        : await listModels(spec, env);
      if (spec.cloud === "azure" && words[0] && !models.length)
        throw new UsageError(`Use your Azure deployment name with -m ${spec.id}/DEPLOYMENT, or run providers setup.`);
      for (const id of models) process.stdout.write(`${spec.id}/${id}\n`);
    }
    return EXIT.done;
  }

  const workspace = resolve(flags.dir ?? process.cwd());
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new UsageError(`${workspace} is not a folder`);
  if (command === "worker") {
    const allowed = ["dir", "model", "approval-mode", "reviewer-model", "sandbox", "env-file", "no-color", "thinking"];
    const pair = words[0] === "pair" && words.length === 3;
    if ((!pair && (words.length !== 1 || words[0] !== "join")) || requestingOpenShell || Object.keys(flags).some((key) => !allowed.includes(key)))
      throw new UsageError("Use owteams-cli worker join --dir PROJECT for the lead's local Git project.");
    let token: string;
    if (pair) {
      token = await pairLocalWorker(words[1]!,words[2]!,code => process.stderr.write("Team pairing code · " + code + "\nWaiting for the team owner…\n"));
    } else if (process.stdin.isTTY && process.stderr.isTTY) {
      const prompt = new Prompter({ input: process.stdin, output: process.stderr, isTTY: true, color: false });
      try {
        const pasted = await prompt.ask("Paste the worker invite: ", { secret: true });
        if (typeof pasted !== "string") return EXIT.interrupted;
        token = pasted;
      } finally { prompt.close(); }
    } else token = await readAll(process.stdin, 4096);
    const invite = workerInvite(token);
    return runInvitedWorker({
      invite, directory: workspace, home, env, specs, executable: runtimeExecutable(env, resolveRuntimeExecutable),
      thinking: flags.thinking === true, color: !flags["no-color"] && !env.NO_COLOR && process.stderr.isTTY === true,
      choice: () => {
        const model = resolveModel(flags.model, config, specs, env);
        const mode = approvalMode(flags["approval-mode"], config.approvalMode ?? "ask");
        const reviewer = flags["reviewer-model"] ?? config.reviewerModel;
        return { model, mode, ...(mode === "auto-approve" ? { reviewer: reviewer ? resolveModel(reviewer, config, specs, env) : model } : {}) };
      },
    });
  }
  const basePaths = projectPaths(home, workspace);
  if(!requestingOpenShell) loadProjectEndpoints(basePaths.dir,specs);
  const localIndex = new SessionIndex(basePaths.indexFile);
  const explicitLeadName = flags["openshell-sandbox"];
  const leadName = explicitLeadName ?? (guided ? projectSandboxName(basePaths.workspace) : undefined);
  const comparablePath = (value: string) => process.platform === "win32"
    ? win32.normalize(value).toLowerCase().replace(/[\\/]$/, "") : posix.normalize(value).replace(/\/$/, "");
  const leadWorkspace = flags["openshell-workspace"];
  const gatewayName = flags["openshell-gateway"];
  const remote = (listing || selectingSession || (teamMode && requestingOpenShell)) && flags.sandbox !== "off"
    ? openShellSessions(home, basePaths).filter(({ openshell }) => openshell
      && (leadName === undefined || leadName === openshell.lead.name)
      && (leadWorkspace === undefined || comparablePath(leadWorkspace) === comparablePath(openshell.lead.workspace))
      && (gatewayName === undefined || gatewayName === openshell.lead.gateway)) : [];
  const available = (requestingOpenShell ? remote : [...localIndex.list(), ...remote])
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const legacyLookup = requestingOpenShell && explicitLeadName !== undefined;
  if (listing) {
    if (words[0] && words[0] !== "list") throw new UsageError("Unknown session command " + JSON.stringify(words[0]) + ". Run owteams-cli session list.");
    if (remote.length || !legacyLookup) {
      printSessions(available, flags.format === "json", process.stdout);
      return EXIT.done;
    }
  }
  const teamEntries = available.filter(candidate => candidate.boardRoles &&
    (flags.continue && !flags.sandbox || Boolean(candidate.openshell) === requestingOpenShell));
  let entry = flags.session ? matchSession(available, flags.session)
    : teamMode ? teamEntries[0] : flags.continue ? available.find(candidate => !solo || !candidate.boardRoles) : undefined;
  if (solo && entry?.boardRoles) throw new UsageError("This is a team session. Resume it with owteams-cli team -s " + shortId(entry.id) + ".");
  if (flags.fork && (flags.board || entry?.boardRoles))
    throw new UsageError("A Board keeps its Lead session. Use /compact, or start a separate team in a fresh project folder.");
  if (!entry && selectingSession && !legacyLookup) {
    if (flags.session) findSession(available, flags.session);
    throw new UsageError("There is no session to continue in this folder yet.");
  }
  const leadRuntime = flags["lead-runtime"] ?? (entry ? entry.leadRuntime : teamMode ? config.leadRuntime : undefined) ?? "openworker";
  if (leadRuntime !== "claude" && leadRuntime !== "codex" && leadRuntime !== "openworker") throw new UsageError("Choose openworker, claude or codex for --lead-runtime.");
  if (entry && leadRuntime !== (entry.leadRuntime ?? "openworker")) throw new UsageError("This team already has a Lead. Choose its runtime when starting a fresh team.");
  if (flags["lead-runtime"] && !flags.board && !entry?.boardRoles) throw new UsageError("--lead-runtime requires a Work board.");
  const windowsMxc = process.platform==="win32" && (requestingOpenShell || !!entry?.openshell);
  const harnessProtocol = flags["harness-protocol"] ?? entry?.harnessProtocol ?? (windowsMxc?"acp":"native");
  if (harnessProtocol !== "native" && harnessProtocol !== "acp") throw new UsageError("Choose native or acp for --harness-protocol.");
  if (entry && harnessProtocol !== (entry.harnessProtocol ?? "native")) throw new UsageError("Resume with the saved harness protocol.");
  if (harnessProtocol === "acp" && (leadRuntime !== "openworker" || !(requestingOpenShell || entry?.openshell) || !(flags.board || entry?.boardRoles)))
    throw new UsageError("--harness-protocol=acp requires a native OpenWorker Lead on an OpenShell team.");
  const newCodexSandbox = !entry && requestingOpenShell && flags.board &&
    (leadRuntime==="codex" || workerRuntimes.includes("codex") || Object.values(config.workerRoles??{}).some(r=>r.runtime==="codex"));
  const protocol = flags["team-protocol"] ?? entry?.teamProtocol ?? (windowsMxc ? "acp" : newCodexSandbox ? "app-server" : "native");
  if (protocol !== "native" && protocol !== "acp" && protocol !== "app-server") throw new UsageError("Choose native, acp or app-server for --team-protocol.");
  if (protocol==="app-server" && !requestingOpenShell && !entry?.openshell) throw new UsageError("App-server teams require an OpenShell gateway.");
  if (flags["team-protocol"] && !flags.board && !entry?.boardRoles) throw new UsageError("--team-protocol requires a team.");
  if (entry && protocol !== (entry.teamProtocol ?? "native")) throw new UsageError("Resume with the team's saved protocol.");
  if (leadRuntime !== "openworker" && !requestingOpenShell && !entry?.openshell) requireLeadExecutable(protocol === "acp" ? acpExecutable(leadRuntime) : leadRuntime,process.env.PATH ?? "");
  const saved = entry?.openshell;
  const requestedWorkers = flags["openshell-worker"];
  if (saved && (!validSandboxRef(saved.lead) || !Array.isArray(saved.workers)
    || !saved.workers.every(validSandboxRef) || typeof saved.keyless !== "boolean"))
    throw new UsageError("The session's saved OpenShell settings could not be read.");
  const workerNames = requestedWorkers ?? saved?.workers.map((worker) => worker.name) ?? [];
  const deferLocalGit=((!entry && flags.board) || !!entry?.gitTeam?.deferred) && !requestingOpenShell && !saved;
  const repository = entry?.gitTeam || (flags.board && (!entry || flags.fork))
    ? await gitRepository(basePaths.workspace,false,deferLocalGit) ?? (deferLocalGit
        ? {root:basePaths.workspace,head:""} : undefined) : undefined;
  if ((entry?.gitTeam || (flags.board && !requestingOpenShell && !saved)) && !repository)
    throw new UsageError("Open a Git checkout with an initial commit to use the local Work board team, or start owteams-cli solo in this folder.");
  let boardRoles: Record<string, string> | undefined;
  if (flags.board || entry?.boardRoles) {
    if ((requestingOpenShell || saved) && !workerNames.length && (!repository || !(guided || setup || saved?.setup)))
      throw new UsageError("Use guided or managed OpenShell setup for a Git team that can spawn workers, or name existing worker sandboxes.");
    boardRoles = Object.fromEntries(workerNames.map((name) => [
      name, entry?.boardRoles && Object.hasOwn(entry.boardRoles, name) ? entry.boardRoles[name]! : "Worker",
    ]));
    const seen = new Set<string>();
    for (const value of flags["board-role"] ?? []) {
      const equal = value.indexOf("=");
      const name = value.slice(0, equal);
      const role = value.slice(equal + 1).trim();
      if (equal <= 0 || !workerNames.includes(name) || seen.has(name) || !role || role.length > 120 || /[\x00-\x1f\x7f]/.test(role))
        throw new UsageError("--board-role expects a distinct named worker and role, for example implementer=Implement changes.");
      seen.add(name);
      boardRoles[name] = role;
    }
    if (entry && !flags.fork && (!entry.boardRoles || workerNames.some((name) => boardRoles?.[name] !== entry?.boardRoles?.[name])))
      throw new UsageError("Add --fork to enable the Work board or change its roles in this session.");
  } else if (flags["board-role"]) {
    throw new UsageError("--board-role needs --board.");
  }
  if (command === "run" && entry?.boardRoles)
    throw new UsageError("Continue this team interactively with owteams-cli -c.");
  if (requestedWorkers && (new Set(requestedWorkers).size !== requestedWorkers.length
    || requestedWorkers.includes(leadName ?? saved?.lead?.name ?? "")))
    throw new UsageError("Choose a separate OpenShell sandbox for each worker.");
  if (saved) {
    if ((flags["openshell-runtime"] !== undefined && comparablePath(flags["openshell-runtime"]) !== comparablePath(saved.lead.executable))
      || (flags["openshell-keyless"] && !saved.keyless))
      throw new UsageError("Continue with the saved OpenShell runtime and provider settings.");
    if (requestedWorkers && !flags.fork
      && [...requestedWorkers].sort().join("\0") !== saved.workers.map((worker) => worker.name).sort().join("\0"))
      throw new UsageError("Add --fork to change this session's workers.");
    if (command === "run" && saved.workers.length)
      throw new UsageError("Continue this OpenShell team interactively with owteams-cli -c.");
  }
  if(windowsMxc && !listing){
    if(leadRuntime!=="openworker" || harnessProtocol!=="acp" || protocol!=="acp" || guided || setup || saved?.setup || workerRuntimes.length)
      throw new UsageError("For Windows MXC, attach a native Lead and native workers to named ready sandboxes with --openshell-sandbox and --openshell-worker.");
    if (!saved && (!flags["openshell-runtime"] || !leadWorkspace))
      throw new UsageError("Give the staged Windows harness .exe with --openshell-runtime and the Lead grant with --openshell-workspace.");
    if (!repository) throw new UsageError("Open the host Git checkout with the team's GitHub origin to start Mode 3.");
    if(loadTemplates(join(basePaths.dir,"operating-procedures.json")).defaultMode!==2 && !entry)
      throw new UsageError("Select Mode 3 (GitHub branches) as the project procedure for this Windows MXC team.");
  }
  const gateway = requestingOpenShell || saved ? await LocalOpenShell.connect(saved?.lead.gateway ?? gatewayName, saved?.lead.gatewayWorkspace).catch((error) => {
    throw new UsageError((error as Error).message);
  }) : undefined;
  if (gateway) specs = providerSpecs(config, {}, false);
  else {
    const selected=readJson<string | null>(join(basePaths.dir,"default-model.json"),null);
    if (selected) config.model=selected;
    else if (plan.model) config.model ??= "chatgpt/" + plan.model;
  }
  const lifecycle = gateway && !listing ? new OpenShellRun(basePaths, gateway) : undefined;
  let startupAnimation: Promise<void> | undefined;
  let operationFailed = false;
  try {
    await lifecycle?.recover();
    if (!setup && saved?.setup) setup = saved.setup;
    if (gateway && guided && !saved) {
      const prepared = await guideOpenShell(gateway, {
        name: leadName!, model: flags.model ?? env.OPENWORKER_MODEL ?? config.model,
        image: image ?? (boardRoles && repository ? "node:24-bookworm" : undefined),
        linuxExecutable: install === undefined ? undefined : resolve(install), provider,
        keyless: flags["openshell-keyless"] === true, interactive: command === "chat", env,
      });
      setup = prepared.setup;
      flags.model = prepared.model;
    }
    const codexLeadService = protocol==="app-server" && leadRuntime==="codex";
    const openshell = gateway ? await connectOpenShell(gateway, {
      name: leadName ?? saved?.lead.name ?? "",
      codexAppServer:codexLeadService,
      workspace: leadWorkspace ?? saved?.lead.workspace ?? "/sandbox/work",
      executable: flags["openshell-runtime"] ?? saved?.lead.executable ?? "/sandbox/openworker-harness",
      project: basePaths.workspace,
      keyless: saved?.keyless ?? flags["openshell-keyless"] === true,
    }, setup && {...setup,codexAppServer:codexLeadService}, (ref) => lifecycle?.track(ref), saved?.lead) : undefined;
    const paths = openshell ? sandboxPaths(home, basePaths, openshell) : basePaths;
    if (command === "mcp") {
      mcpCommand(paths, words, flags.tool ?? [], process.stdout);
      return EXIT.done;
    }
    if (flags.tool) throw new UsageError("--tool belongs to `owteams-cli mcp add`.");
    if (command === "providers") {
      const [action = "list", provider] = words;
      if (action === "setup" && words.length === 1) {
        if (!process.stdin.isTTY || !process.stderr.isTTY) throw new UsageError("Open providers setup in a local terminal.");
        const engine = await Engine.open({paths,specs,env,providerManagement:true,executable:runtimeExecutable(env,resolveRuntimeExecutable)});
        const prompt = new Prompter({input:process.stdin,output:process.stderr,isTTY:true,color:false,interactiveChoices:true});
        try {
          const manager = new BoardModelSettings(engine);
          const say = (value:string)=>process.stderr.write(value+"\n");
          const provider = await providerPicker(manager,prompt,say);
          if (!provider) return EXIT.interrupted;
          const { id, model } = provider;
          const catalog=manager.read().providers.find(p=>p.id===id);
          if (!model) say("Choose a model for new teams in this project");
          const selected = model ?? await pickProviderModel(id, catalog?.models ?? [], prompt, catalog?.defaultModel);
          if (!selected) return EXIT.interrupted;
          manager.rememberModel(id,selected);
          writeJsonAtomic(join(paths.dir,"default-model.json"),id+"/"+selected);
          say("Saved "+id+"/"+selected);
        } finally {prompt.close(); await engine.close();}
        return EXIT.done;
      }
      if (action === "list" && words.length <= 1 && !existsSync(paths.stateDir)) {
        printProviders(specs, env, process.stdout);
        return EXIT.done;
      }
      if (action === "list" ? words.length > 1 : !["add", "remove"].includes(action) || words.length !== 2)
        throw new UsageError("Use providers list, providers add NAME, or providers remove NAME.");
      const spec = specs.find((item) => item.id === provider);
      if (action === "add" && !spec?.keyEnv) throw new UsageError("Choose a configured provider that takes an API key.");
      if (action === "add" && !["darwin", "win32"].includes(process.platform))
        throw new UsageError("Secure provider storage is available on macOS and Windows. Supply a key through the environment on this platform.");
      let key: string | undefined;
      if (action === "add") {
        key = environmentKey(spec!, env);
        if (!key && !process.stdin.isTTY) key = (await readAll(process.stdin, 4100)).trim();
        if (!key) throw new UsageError(`Set ${spec!.keyEnv!} or pipe the key to standard input.`);
      }
      const engine = await Engine.open({ paths, specs, env, providerManagement: true, executable: runtimeExecutable(env, resolveRuntimeExecutable) });
      try {
        if (action === "list") {
          printProviders(specs, env, process.stdout);
          for (const name of await savedProviderNames(engine.harness)) {
            if (!specs.some((spec) => spec.id === name))
              process.stdout.write(`  ${name}  saved key (provider is absent from config)\n`);
          }
        } else if (action === "add") {
          await saveProviderKey(engine.harness, spec!, key!);
          process.stdout.write(`Saved the ${provider} key for this project.\n`);
        } else {
          if (!(await savedProviderNames(engine.harness)).has(provider!)) throw new UsageError("That provider has no saved key for this project.");
          await engine.harness.request("provider/remove", { id: provider });
          process.stdout.write(`Removed the saved ${provider} key.\n`);
        }
      } finally { await engine.close(); }
      return EXIT.done;
    }
    const index = new SessionIndex(paths.indexFile);

    if (listing) {
      printSessions(index.list(), flags.format === "json", process.stdout);
      return EXIT.done;
    }

    if (flags.format !== undefined && !["default", "json"].includes(flags.format)) throw new UsageError('--format must be "default" or "json"');
    if (!entry && flags.session) entry = index.find(flags.session);
    if (!entry && flags.continue && !teamMode) entry = index.list().find(candidate => !solo || !candidate.boardRoles);
    if (solo && entry?.boardRoles) throw new UsageError("This is a team session. Resume it with owteams-cli team -s " + shortId(entry.id) + ".");
    if (teamMode && !entry) entry = index.list().find(candidate => candidate.boardRoles);
    if (flags.continue && !entry) throw new UsageError("There is no session to continue in this folder yet.");
    const localCodexReview = leadRuntime==="codex" && !openshell && protocol!=="acp";
    // Only default to review on transports that actually run a reviewer.
    const reviewedLead = !!boardRoles && !flags.connect &&
      (localCodexReview || (leadRuntime==="openworker" && harnessProtocol!=="acp"));
    const initialMode = approvalMode(flags["approval-mode"],
      entry?.mode ?? config.approvalMode ?? (reviewedLead ? "auto-approve" : "ask"));
    const editableNativeBoard = !!entry?.boardRoles && !entry.subagents && !entry.leadRuntime && !entry.harnessProtocol;
    if (entry && !flags.fork) {
      if (entry.boardRoles && ((flags.model && flags.model !== entry.model) ||
          (!localCodexReview && !editableNativeBoard && flags["approval-mode"] && flags["approval-mode"] !== entry.mode)))
        throw new UsageError(`This Board resumes its Lead with ${entry.model} and approval mode ${entry.mode}. Start a team in a fresh folder for different settings.`);
      if (flags.model && flags.model !== entry.model)
        throw new UsageError(`This session uses ${entry.model}. Add --fork to continue in a copy with ${flags.model}.`);
      if (!localCodexReview && !editableNativeBoard && flags["approval-mode"] && flags["approval-mode"] !== entry.mode)
        throw new UsageError(`This session uses approval mode ${entry.mode}. Add --fork to continue in a copy with ${flags["approval-mode"]}.`);
    }
    if(entry?.model.startsWith("serve/") && !flags.connect) throw new UsageError("Resume this connected Board with serve --connect URL and its original model.");
    if(flags.connect && bearer){
      if(openshell || leadRuntime!=="openworker" || protocol!=="native" || !boardRoles)throw new UsageError("Connect requires a native local Board.");
      connected=new ConnectedBoard(flags.connect,bearer,paths.dir);
      await connected.check();
      specs=[{id:"serve",api:"chat-completions",label:"Standalone Serve",baseUrl:flags.connect,defaultModel:parseModel(flags.model!).name}];
    }
    const workerProviderSpecs = specs;
    if (openshell) {
      const requested = flags.model ?? entry?.model ?? env.OPENWORKER_MODEL ?? config.model;
      if (!requested) throw new UsageError("Choose the sandbox's model with -m provider/model.");
      const { provider } = parseModel(requested);
      const spec = specs.find((candidate) => candidate.id === provider);
      if (!spec) throw new UsageError(`Unknown provider "${provider}". Configure it in config.json.`);
      const reviewer = flags["reviewer-model"] ?? entry?.reviewer ?? config.reviewerModel;
      if (reviewer && initialMode === "auto-approve" && parseModel(reviewer).provider !== provider)
        throw new UsageError("Choose a reviewer from the same provider for this OpenShell session.");
      const baseUrl = openShellModelUrl(flags["openshell-model-url"] ?? saved?.modelUrl ?? spec.baseUrl, openshell.keyless || !spec.keyEnv);
      specs = [{ ...spec, baseUrl }];
    }

    // A person can be asked only when the message came from the command line and both ends are a terminal.
    const piped = command === "run" && flags.prompt === undefined && (flags["prompt-file"] === "-" || (flags["prompt-file"] === undefined && !words.length));
    const attended = process.stdin.isTTY === true && process.stderr.isTTY === true && !piped;

    if (attended && command==="chat" && !serving && process.stdout.isTTY && env.TERM!=="dumb") {
      const folder = openshell?.workspace ?? tildePath(workspace);
      const color = !flags["no-color"] && !env.NO_COLOR;
      const header = startupHeader(VERSION, folder, process.stdout.columns || 80, color);
      process.stdout.write("\x1b[2J\x1b[H" + header + "\n\n");
      startupAnimation = blinkStartupEyes(process.stdout, color);
    }

    // What a new or forked conversation uses. A plain continue keeps what the session has.
    const choice = (): SessionChoice => {
      // Managed Leads authenticate through the vendor CLI. The native worker model is only needed on delegation.
      const requested = flags.model ?? entry?.model ?? env.OPENWORKER_MODEL ?? config.model;
      const model = leadRuntime !== "openworker" && !specs.some(spec => usable(spec, env))
        ? parseModel(requested ?? "anthropic/" + specs.find(spec => spec.id === "anthropic")!.defaultModel)
        : resolveModel(requested, config, specs, env);
      const mode = initialMode;
      const reviewerText = flags["reviewer-model"] ?? entry?.reviewer ?? config.reviewerModel;
      const reviewer = !localCodexReview && mode === "auto-approve" ? (reviewerText ? resolveModel(reviewerText, config, specs, env) : model) : undefined;
      // A run with nobody there, or one told not to ask, never waits on a question.
      const autoAnswer = command === "run" && (flags["auto-answer"] === true || !attended);
      return { model, mode, ...(reviewer ? { reviewer } : {}), autoAnswer };
    };

    // The message for "run": words after the command, --prompt, a file, or a pipe.
    let prompt: string | undefined;
    if (command === "run") {
      if (flags.prompt !== undefined) prompt = flags.prompt;
      else if (flags["prompt-file"] !== undefined)
        prompt = flags["prompt-file"] === "-" ? await readAll(process.stdin) : readFileSync(flags["prompt-file"], "utf8");
      else if (words.length) prompt = words.join(" ");
      else if (!process.stdin.isTTY) prompt = await readAll(process.stdin);
      if (prompt !== undefined && !prompt.trim()) throw new UsageError("The message is empty.");
      if (prompt === undefined && !entry) throw new UsageError('Give a message: owteams-cli run "fix the failing test"');
    }

    const attachments: Attachment[] = [];
    if (flags.file?.length && prompt === undefined)
      throw new UsageError("--file needs a new message.");
    if ((flags.file?.length ?? 0) > 8) throw new UsageError("Attach at most eight files per message.");
    for (const file of flags.file ?? []) {
      try {
        const path = resolve(file);
        if (!existsSync(path) || !statSync(path).isFile()) throw new Error("Expected a regular file");
        attachments.push(await Attachment.fromFile(path));
      } catch (error) {
        throw new UsageError(`Could not attach ${file}. ${(error as Error).message}`);
      }
    }
    const executable = openshell ? undefined : runtimeExecutable(env, resolveRuntimeExecutable);
    const workers: { openshell: Awaited<ReturnType<typeof connectOpenShell>>; paths: typeof paths }[] = [];
    if (gateway && openshell && workerNames.length) {
      const ids = new Set([openshell.id]);
      for (const name of workerNames) {
        const previous = saved?.workers.find((item) => item.name === name);
        const workerWorkspace = flags["openshell-worker-workspace"];
        if (previous && workerWorkspace !== undefined && comparablePath(workerWorkspace) !== comparablePath(previous.workspace))
          throw new UsageError("Continue worker " + name + " with its saved OpenShell workspace.");
        const mappedRole=boardRoles?.[name]?.toLowerCase();
        const codexAppServer=protocol==="app-server" && (mappedRole && config.workerRoles?.[mappedRole]?.runtime==="codex" ||
          (!config.workerRoles?.[mappedRole??""] && workerRuntimes.includes("codex")));
        const selected = await connectOpenShell(gateway, {
          name,
          codexAppServer:!!codexAppServer,
          workspace: workerWorkspace ?? previous?.workspace ?? (windowsMxc ? join(openshell.workspace,"..",name) : openshell.workspace),
          executable: openshell.executable,
          project: basePaths.workspace + "\0worker",
          keyless: openshell.keyless,
        }, setup && {...setup,codexAppServer:!!codexAppServer}, (ref) => lifecycle?.track(ref, true), previous);
        if (ids.has(selected.id)) throw new UsageError("Choose a separate OpenShell sandbox for each worker.");
        if (windowsMxc) {
          const root = comparablePath(selected.workspace) + win32.sep;
          const overlaps = [openshell, ...workers.map(worker => worker.openshell)].some(other => {
            const otherRoot = comparablePath(other.workspace) + win32.sep;
            return root.startsWith(otherRoot) || otherRoot.startsWith(root);
          });
          if (overlaps) throw new UsageError("Give each Windows MXC sandbox a separate workspace directory.");
        }
        ids.add(selected.id);
        workers.push({
          openshell: selected,
          paths: projectPaths(home, workspace, `${selected.id}\0${selected.workspace}\0worker`),
        });
      }
    }
    const explicitModelUrl = flags["openshell-model-url"] ?? saved?.modelUrl;
    if (workerRuntimes.length && (!boardRoles || !repository || (openshell && !(protocol==="app-server" && workerRuntimes.every(r=>r==="codex"))))) throw new UsageError("--worker-runtime needs a Git Work board. OpenShell supports explicit Codex selection with --team-protocol app-server.");
    const git = boardRoles && repository ? new GitTeam(teamMode && !entry && !openshell ? {...repository,head:""} : repository, paths.dir, gateway, env.OPENWORKER_GITHUB_PROVIDER) : undefined;
    const worktreeProject = git?.repository.head && !openshell ? await git.localMetadataProject() : undefined;
    const openshellSettings = openshell ? {
      lead: sandboxRef(openshell),
      workers: workers.map((worker) => sandboxRef(worker.openshell)),
      keyless: openshell.keyless,
      ...(explicitModelUrl !== undefined ? { modelUrl: explicitModelUrl } : {}),
      ...(git && setup ? { setup } : {}),
    } : undefined;
    if (openshellSettings) rememberSandbox(basePaths, paths, openshellSettings.lead);
    const teamSetup = setup;
    const engine = await Engine.open({
      paths, connected,
      procedureDirectory:basePaths.dir,
      outputLimits: new ModelOutputLimits(basePaths.dir, config.modelOutputLimits),
      resumeLocalAppTools:!!entry?.boardRoles && !flags.fork && !entry.subagents && !entry.leadRuntime
        && !entry.harnessProtocol && !openshell && !openshellSettings && !workers.length,
      ...(leadRuntime !== "openworker" ? { leadRuntime } : {}),
      ...(harnessProtocol === "acp" ? {harnessProtocol} : {}),
      ...(protocol !== "native" ? {teamProtocol:protocol} : {}),
      specs,
      ...(openshell ? { openshell } : { mcp: loadMcp(paths) }),
      ...(openshellSettings ? { openshellSettings } : {}),
      ...(workers.length ? { workers } : {}),
      ...(boardRoles ? { boardRoles, workerRuntimes: [...new Set([...workerRuntimes, ...Object.values(config.workerRoles ?? {}).map(r => r.runtime)].filter(isWorkerRuntime))], workerRoles: config.workerRoles, managedRoles: teamMode || entry?.managedRoles || !!config.workerRoles, defaultWorkerModel: flags.model ?? env.OPENWORKER_MODEL ?? config.model, externalWorkerEnv } : {}),
      ...(boardRoles && config.workerConcurrency ? { workerConcurrency: config.workerConcurrency } : {}),
      ...(git ? { git } : {}),
      ...(worktreeProject ? { worktreeProject } : {}),
      ...(git && !openshell ? {
        localWorkerPaths: (name, ref) => projectPaths(home, workspace, `local-worker\0${ref.scope}\0${name}`),
      } : {}),
      ...(git && gateway && openshell && teamSetup ? {
        sandboxProviderSpecs: workerProviderSpecs.map(spec => specs.find(lead => lead.id === spec.id) ?? spec),
        provisionWorker: async (name, ref, savedWorker, persona) => {
          const route = persona && config.workerRoles && Object.hasOwn(config.workerRoles, persona.role) ? config.workerRoles[persona.role] : undefined;
          const codexAppServer = protocol==="app-server" && (persona?.runtime ?? route?.runtime)==="codex";
          const workerSetup = { ...teamSetup, codexAppServer, image: route?.openshellImage ?? teamSetup.image, provider: route?.openshellProvider ?? teamSetup.provider };
          const workerId = createHash("sha256").update(ref.scope + "/" + name).digest("hex").slice(0, 9);
          const target = await connectOpenShell(gateway, {
            name: `ow-${ref.scope.slice(0, 6)}-${workerId}`,
            codexAppServer,
            workspace: openshell.workspace,
            executable: openshell.executable,
            project: basePaths.workspace + "\0worker",
            keyless: openshell.keyless,
          }, workerSetup, (claim) => lifecycle?.track(claim, true), savedWorker);
          return { openshell: target, paths: projectPaths(home, workspace, `${target.id}\0${target.workspace}\0worker`) };
        },
      } : {}),
      env,
      ...(executable ? { executable } : {}),
      scripted: !openshell && env.OPENWORKER_CLI_SCRIPTED === "1",
      thinking: flags.thinking === true,
      subagents: flags.subagents === true || !!(saved && entry?.subagents),
      // Nobody is at the screen under serve, so nobody could agree.
      computerUse: !serving && (flags["computer-use"] === true || flags["computer-use-roles"] !== undefined
        || config.computerUse === true || (config.computerUse === undefined && !!config.computerUseRoles)),
      // --computer-use alone means every role, whatever the config file lists.
      computerUseRoles: flags["computer-use-roles"] !== undefined ? computerUseRoles(flags["computer-use-roles"], "--computer-use-roles")
        : flags["computer-use"] === true ? undefined : config.computerUseRoles,
    });
    try {
      await startupAnimation;
      if(command==="chat" && attended && !openshell && !serving && !entry && leadRuntime==="openworker" && !specs.some(s=>usable(s,env))){
        const manager=new BoardModelSettings(engine);
        const prompt=new Prompter({input:process.stdin,output:process.stderr,isTTY:true,color:false,interactiveChoices:true});
        try{
          process.stderr.write("Set up a token provider\n");
          const method = await prompt.choose(["Enter an API key", "Continue with ChatGPT", "Connect vLLM", "Connect Ollama", "Connect llama.cpp"], 0);
          if (method === undefined || method < 0) return EXIT.interrupted;
          process.stderr.write("\n");
          const say=(line:string)=>process.stderr.write(line+"\n");
          let id: string | undefined;
          let verifiedModel: string | undefined;
          if (method === 1) {
            const model = await loginPlan();
            const connection = connectChatGPT(plan);
            specs.push(connection);
            await registerProvider(engine.harness, connection);
            flags.model = "chatgpt/" + model;
            process.stderr.write("Using your ChatGPT plan for the Lead and Implementers.\n");
            id = connection.id;
          } else if(method===4){
            const provider=await connectLlamaProvider(manager,prompt,say);
            id=provider?.id;
            verifiedModel=provider?.model;
          } else if(method===2 || method===3){
            id=await connectLocalProvider(method===2?"vllm":"ollama",manager,prompt,say);
          } else {
            const provider = await providerPicker(manager,prompt,say,true);
            id = provider?.id;
            verifiedModel = provider?.model;
          }
          if(!id)return EXIT.interrupted;
          if(!flags.model && !config.model && !env.OPENWORKER_MODEL){
            const catalog=manager.read().providers.find(p=>p.id===id);
            if (!verifiedModel) process.stderr.write("\nChoose your first model\n");
            const selected = verifiedModel ?? await pickProviderModel(id, catalog?.models ?? [], prompt, catalog?.defaultModel);
            if (!selected) return EXIT.interrupted;
            manager.rememberModel(id,selected);
            flags.model=id+"/"+selected;
            writeJsonAtomic(join(paths.dir,"default-model.json"),flags.model);
          }
        }finally{prompt.close();}
      }
      const chosen = choice();
      if (!localCodexReview && (leadRuntime !== "openworker" || harnessProtocol === "acp") && chosen.mode !== "ask") throw new UsageError("Start this managed Lead with --approval-mode ask.");
      if (entry && !flags.fork && !entry.leadRuntime) {
        const resumedProvider = parseModel(entry.model).provider;
        const spec = specs.find((s) => s.id === resumedProvider);
        if (!spec || !usable(spec, env)) throw new UsageError(`This session uses ${entry.model}, and there is no key for that provider. Run \`owteams-cli providers\`.`);
      }
      let conversation: Conversation;
      if (localCodexReview && flags["reviewer-model"]) throw new UsageError("The managed Codex Lead uses its built-in reviewer.");
      if (!entry) conversation = engine.start(localCodexReview ? {...chosen,mode:"ask",reviewer:undefined} : chosen);
      else if (flags.fork) conversation = await engine.fork(entry, chosen);
      else conversation = await engine.resume(entry);

      if((localCodexReview && !entry) || ((editableNativeBoard || localCodexReview) && !flags.fork && flags["approval-mode"])) {
        await conversation.ensureCreated("Team lead");
        if(conversation.approvalMode!==chosen.mode) await conversation.setLeadApprovalMode(chosen.mode);
      }
      if (teamMode && !conversation.id) await conversation.ensureCreated("Team lead");
      const color = !flags["no-color"] && !env.NO_COLOR;
      if (command === "run")
        return await oneshot({
          conversation,
          attachments,
          ...(prompt !== undefined ? { prompt } : {}),
          format: flags.format === "json" ? "json" : "default",
          autoAnswer: flags["auto-answer"] === true,
          reasoning: flags.thinking === true,
          stdin: process.stdin,
          stdout: process.stdout,
          stderr: process.stderr,
          attended,
          color: color && process.stderr.isTTY === true,
        });
      if(serving){
        const input=new PassThrough(),output=new Writable({write(_chunk,_encoding,done){done();}});
        const stop=()=>{input.end();if(conversation.busy)void conversation.cancel();};
        process.once("SIGTERM",stop);process.once("SIGINT",stop);
        try{return await interactive({engine,conversation,io:{input,output,isTTY:false,color:false},config,specs,env,
          version:VERSION,reasoning:false,resumed:!!entry,serving:true,boardPort:flags.port ? Number(flags.port) : undefined});}
        finally{process.off("SIGTERM",stop);process.off("SIGINT",stop);input.destroy();output.end();}
      }
      return await interactive({
        engine,
        conversation,
        io: { input: process.stdin, output: process.stdout, isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true, color: color && process.stdout.isTTY === true },
        config,
        specs,
        env,
        version: VERSION,
        reasoning: flags.thinking === true,
        resumed: !!entry,
        ...(words.length ? { prompt: words.join(" ") } : {}),
      });
    } finally {
      await engine.close();
    }
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    await startupAnimation;
    try { await lifecycle?.close(); }
    catch (error) {
      if (!operationFailed) throw error;
      process.stderr.write("Warning: " + (error as Error).message + "\n");
    }
  }
}

const style = makeStyle(process.stderr.isTTY === true && !process.env.NO_COLOR);
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const usage = error instanceof UsageError;
    process.stderr.write(`${style.red(usage ? "owteams-cli:" : "owteams-cli failed:")} ${(error as Error).message ?? String(error)}\n`);
    if (usage) process.stderr.write("Run `owteams-cli --help` for the options.\n");
    process.exitCode = usage ? EXIT.usage : EXIT.crashed;
  },
);
