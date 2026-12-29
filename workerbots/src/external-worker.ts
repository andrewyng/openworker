import { codexLimits, type ModelLimits } from "./model-limits.js";
import { counts, type TokenCounts } from "./attempt-journal.js";
import { spawn } from "node:child_process";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { OpenShellSession } from "./openshell.js";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { MailroomWorkerControl } from "@openworkerai/harness-sdk";
import { VendorSessionMissing, UsageError } from "./config.js";
import { activityEdit, activityPreview, commandDetails, commandTarget, failureReason, toolTarget, type TraceEvent } from "./trace.js";

import { localWorkerExecutable, type WorkerRuntime } from "./worker-runtime.js";

export class WorkerDisconnected extends Error {}

export function workerEnv(runtime: WorkerRuntime, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const platform = /^(?:HOME|PATH|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LC_\w+|TERM|SystemRoot|WINDIR|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_\w+|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS)$/i;
  const provider = runtime === "claude" ? /^(?:ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$)/
    : runtime === "codex" ? /^(?:OPENAI_|CODEX_HOME$)/
      : runtime === "agy" ? /^(?:GEMINI_API_KEY$|GOOGLE_API_KEY$|GOOGLE_CLOUD_PROJECT$|GOOGLE_CLOUD_LOCATION$|GOOGLE_APPLICATION_CREDENTIALS$)/
      : /^(?:OPENCODE_|OPENAI_|ANTHROPIC_|OPENROUTER_|GEMINI_|GOOGLE_GENERATIVE_AI_)/;
  return Object.fromEntries(Object.entries(source).filter(([key]) => platform.test(key) || provider.test(key)));
}

export interface ManagedLeadTurn {
  instructions: string;
  resume?: string;
  onSession(id: string): void;
  onReady(): void;
  onReply(text: string): void;
}

type WorkerConversation = { resume?:string; onSession(id:string):void };

function invocation(runtime: WorkerRuntime, url: string, prompt: string, source: NodeJS.ProcessEnv, model?: string, lead?: ManagedLeadTurn, autoReview=false, limits?:ModelLimits, worker?:WorkerConversation) {
  const config = { type: "http", url };
  const env = workerEnv(runtime, source);
  const args: string[] = [];
  switch (runtime) {
    case "claude":
      if(limits){
        env.CLAUDE_CODE_AUTO_COMPACT_WINDOW=String(limits.contextWindow);
        env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=String(limits.compactAtPercent);
      }
      if (lead) {
        args.push("--tools", "", "--disable-slash-commands", "--setting-sources", "user",
          "--append-system-prompt", lead.instructions);
        if (lead.resume) args.push("--resume", lead.resume);
      }
      if(worker?.resume)args.push("--resume",worker.resume);
      if (model) args.push("--model", model);
      if (source.OPENWORKER_CLAUDE_SETTINGS) args.push("--settings", resolve(source.OPENWORKER_CLAUDE_SETTINGS));
      args.push("-p", "--permission-mode", autoReview ? "auto" : "dontAsk", "--verbose", "--output-format", "stream-json", "--strict-mcp-config",
        "--mcp-config", JSON.stringify({ mcpServers: { openworker: config } }),
        ...(!autoReview ? ["--allowedTools", "mcp__openworker__*"] : []), "--", prompt);
      break;
    case "codex":
      args.push("exec", ...(autoReview ? ["--approve-for-me"] : ["--sandbox", "workspace-write"]));
      if(worker?.resume)args.push("resume");
      args.push("--json","-c", `mcp_servers.openworker.url=${JSON.stringify(url)}`);
      for(const [key,value] of Object.entries(codexLimits(limits)))args.push("-c",key+"="+value);
      if (model ?? source.OPENWORKER_CODEX_MODEL) args.push("--model", (model ?? source.OPENWORKER_CODEX_MODEL)!);
      if(worker?.resume)args.push(worker.resume);
      args.push("--", prompt);
      break;
    case "opencode": {
      const settings = JSON.parse(env.OPENCODE_CONFIG_CONTENT || "{}");
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...settings,
        mcp: { ...settings.mcp, openworker: { type: "remote", url, oauth: false } } });
      args.push("run", "--format", "json");
      if(worker?.resume)args.push("--session",worker.resume);
      if (model) args.push("--model", model);
      args.push("--", prompt);
      break;
    }
  }
  return { args, env };
}

/** Each wrapper launches a fresh vendor invocation for one assignment. Use exactly one reporting level. */
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const claudeTools = new Map(Object.entries({
  Read: "coding.read_file", Write: "coding.write_file", Edit: "coding.edit_file",
  MultiEdit: "coding.edit_file", Bash: "coding.run_shell", Glob: "coding.list_files",
  Grep: "coding.search_files", WebFetch: "browser.fetch", WebSearch: "browser.search",
}));

function claudeTool(name: unknown): string {
  if (typeof name !== "string") return "runtime.tool";
  const owned = /^mcp__openworker__(work|workspace|mailroom|browser)_([a-z_]+)$/.exec(name);
  return owned ? owned[1] + "." + owned[2] : claudeTools.get(name) ?? "runtime.tool";
}

export function codexActivity(record:(event:TraceEvent)=>void, details = false){
  let reply: string | undefined;
  function message(finalReply = false) {
    if (reply) record({kind:"tool",label:"Worker update",time:new Date().toISOString(),commentary:reply,finalReply});
    reply = undefined;
  }
  return (event:Record<string,unknown>)=>{
    const item=object(event.item),time=new Date().toISOString();
    if (details && event.type === "turn.completed") { message(true); return; }
    if(event.type!=="item.started" && event.type!=="item.completed")return;
    if(item.type==="agent_message" && event.type==="item.completed" && typeof item.text==="string"){
      if (details) { message(); reply = activityPreview(item.text); }
      else record({kind:"tool",label:"Worker update",time,commentary:item.text.slice(0,8192)});
      return;
    }
    if(typeof item.id!=="string")return;
    const name=item.type==="mcp_tool_call" && item.server==="openworker" && typeof item.tool==="string"
      ? /^(work|workspace|team|browser|mailroom)_([a-z_]+)$/.exec(item.tool) : undefined;
    const label=name ? name[1]+"."+name[2] : item.type==="command_execution" ? "coding.run_shell"
      : item.type==="file_change" ? "coding.apply_patch" : item.type==="mcp_tool_call" ? "runtime.tool" : undefined;
    if(!label)return;
    if (details) message();
    const input=object(item.arguments);
    const changes=Array.isArray(item.changes)?item.changes:[];
    const target=item.type==="command_execution"?commandTarget(item.command):
      changes.length===1?toolTarget("coding.edit_file",changes[0]):toolTarget(label,input);
    const result=object(item.result);
    const content=Array.isArray(result.content)?object(result.content[0]).text:undefined;
    const failed=item.status==="failed" || item.error!=null || object(item.result).isError===true || (typeof item.exit_code==="number" && item.exit_code!==0);
    const patch = details && item.type === "file_change" && event.type === "item.completed"
      ? activityPreview(changes.map(change => object(change).diff).filter(patch => typeof patch === "string").join("\n"))
      : undefined;
    record({kind:"tool",label,time,callId:item.id,...target,
      ...(details && item.type === "command_execution" ? {toolDetails: commandDetails(item.command, item.aggregated_output, item.exit_code)}
        : patch ? {toolDetails: {patch}} : {}),
      ...(failed?{failureReason:failureReason(item.aggregated_output ?? object(item.error).message ?? content,item.exit_code)}:{}),
      detail:event.type==="item.started"?"Started":failed?"Failed":"Finished"});
  };
}

/** Project Claude Code’s public messages and selected tool details into Chat. */
export function claudeActivity(record: (event: TraceEvent) => void, details = false) {
  const calls = new Map<string, TraceEvent>();
  const seenMessages = new Set<string>();
  const edits = new Map<string, NonNullable<ReturnType<typeof activityEdit>>>();
  return (event: Record<string, unknown>) => {
    if (details && event.type === "result" && !event.is_error && event.subtype === "success") {
      const reply = activityPreview(event.result);
      if (reply) record({kind:"tool",label:"Worker update",time:new Date().toISOString(),commentary:reply,finalReply:true});
    }
    if (event.type !== "assistant" && event.type !== "user") return;
    const message = object(event.message);
    if (!Array.isArray(message.content)) return;
    const time = new Date().toISOString();
    for (const value of message.content) {
      const part = object(value);
      if (event.type === "assistant" && part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        const text = part.text.slice(0,8192);
        const key = typeof message.id === "string" ? message.id + "\n" + text : undefined;
        if (key && seenMessages.has(key)) continue;
        if (key) seenMessages.add(key);
        record({kind:"tool",label:"Worker update",time,commentary:text});
      } else if (event.type === "assistant" && part.type === "tool_use" && typeof part.id === "string" && !calls.has(part.id)) {
        const label = claudeTool(part.name);
        const input = object(part.input);
        const command = details && label === "coding.run_shell" ? activityPreview(input.command) : undefined;
        const call: TraceEvent = {kind:"tool",label,time,callId:part.id,detail:"Started",...toolTarget(label,part.input),
          ...(command ? {toolDetails:{command}} : {})};
        if (details && label === "coding.edit_file") {
          const edit = activityEdit(input.file_path, input.old_string, input.new_string);
          if (edit) edits.set(part.id, edit);
        }
        calls.set(part.id,call);
        record(call);
      } else if (event.type === "user" && part.type === "tool_result" && typeof part.tool_use_id === "string") {
        const call = calls.get(part.tool_use_id);
        if (call?.detail !== "Started") continue;
        const output = typeof part.content === "string" ? part.content
          : Array.isArray(part.content) ? part.content.map(block => object(block).text).filter(text => typeof text === "string").join("\n") : undefined;
        const edit = edits.get(part.tool_use_id);
        edits.delete(part.tool_use_id);
        const toolDetails = details && call.label === "coding.run_shell" ? commandDetails(call.toolDetails?.command, output)
          : edit && !part.is_error ? { edits: [edit] } : undefined;
        const finished = {...call,time,...(toolDetails ? {toolDetails} : {}),
          ...(part.is_error===true?{failureReason:failureReason(output)}:{}),detail:part.is_error === true ? "Failed" : "Finished"};
        calls.set(part.tool_use_id,finished);
        record(finished);
      }
    }
  };
}

function tokenSum(...parts: unknown[]): number | undefined {
  let total=0;
  for (const value of parts) {
    if (typeof value!=="number" || !Number.isSafeInteger(value) || value<0) return;
    total+=value;
  }
  return total;
}

export function externalUsage(runtime: WorkerRuntime, event: Record<string, unknown>) {
  const usage=object(event.usage);
  if (runtime==="codex" && event.type==="turn.completed") {
    return counts(usage.input_tokens,usage.output_tokens,usage.cached_input_tokens);
  }
  if (runtime==="claude" && event.type==="result") {
    const read=usage.cache_read_input_tokens ?? 0;
    return counts(tokenSum(usage.input_tokens,read,usage.cache_creation_input_tokens ?? 0),usage.output_tokens,read);
  }
  const part=object(event.part);
  if (runtime==="opencode" && event.type==="step_finish" && typeof part.id==="string") {
    const tokens=object(part.tokens), cache=object(tokens.cache);
    const input=tokenSum(tokens.input,cache.read ?? 0,cache.write ?? 0);
    const output=typeof tokens.total==="number" && input!==undefined ? tokens.total-input : tokenSum(tokens.output,tokens.reasoning ?? 0);
    return counts(input,output,cache.read);
  }
}

export async function runExternalWorker(runtime: WorkerRuntime, workspace: string, url: string,
  prompt: string, control: MailroomWorkerControl, source: NodeJS.ProcessEnv, model?: string, target?: OpenShellSession, onUsage?: (event: string, usage: TokenCounts) => void, lead?: ManagedLeadTurn, autoReview=false, limits?:ModelLimits, worker?:WorkerConversation): Promise<void> {
  control.signal.throwIfAborted();
  let directory: string | undefined;
  if (runtime === "agy") throw new UsageError("Antigravity workers use ACP.");
  let command: string = (target ? undefined : localWorkerExecutable(runtime, source)) ?? runtime;
  let launch = invocation(runtime, url, prompt, target ? {} : source, model, lead,autoReview,limits,worker);
  if (target) {
    directory = await mkdtemp(join(tmpdir(), "ow-worker-ssh-"));
    try {
      const config = join(directory, "ssh_config");
      await writeFile(config, target.sshConfig, { mode: 0o600 });
      const program = await readFile(new URL("./sandbox-worker.js", import.meta.url), "utf8");
      const quoted = "'" + program.replaceAll("'", "'\\''") + "'";
      command = "ssh";
      launch = { env: process.env, args: ["-F", config, "-T", "-o", "BatchMode=yes", "--", target.host, "exec node --input-type=module -e " + quoted] };
      control.signal.throwIfAborted();
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  }
  const child = spawn(command, launch.args, { cwd: target ? undefined : workspace, env: launch.env, shell: false,
    stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  child.stdin.on("error", () => {}); // Closing the SSH session can race an in-flight RPC reply.
  if (!target) child.stdin.end();
  let force: NodeJS.Timeout | undefined;
  const kill = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      if (process.platform === "win32") child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  const stop = () => { kill("SIGTERM"); force = setTimeout(() => kill("SIGKILL"), 2000).unref(); };
  control.signal.addEventListener("abort", stop, { once: true });
  const record = (label: string) => control.record({ kind: "tool", time: new Date().toISOString(), label });
  record(`Started ${runtime}`);
  const activity = runtime === "claude" ? claudeActivity(event => control.record(event), !!worker) : runtime==="codex" ? codexActivity(event=>control.record(event), !!worker) : undefined;
  // Persist a projection. Raw streams can contain file contents, credentials, and private setup.
  const output = createInterface({ input: child.stdout });
  let last = "";
  let accountingError: unknown;
  let runtimeFailed = false;
  let ready = false;
  let replied = false;
  let hint = "";
  let missingSession = false;
  const diagnose = (line: string) => {
    if (lead?.resume && !ready && /no conversation found with session ID|no session found with session ID/i.test(line)) missingSession=true;
    if (/unknown option|unexpected argument|unrecognized option/i.test(line)) hint = "Check the CLI version selected on PATH.";
    else if (/newer is required to use the free tier/i.test(line)) hint = "Update OpenCode to a version supported by its free provider.";
    else if (/model_not_found|model is not supported/i.test(line)) hint = "Choose a model supported by the worker's account.";
    else if (/not logged in|unauthorized|invalid api key/i.test(line)) hint = "Check the worker's local provider login.";
  };
  output.on("line", (line) => {
    try {
      let event = JSON.parse(line);
      if (target) {
        if (event.kind === "ready" && typeof event.url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36}$/.test(event.url)) {
          const remote = invocation(runtime, event.url, prompt, {}, model,lead,autoReview,limits,worker);
          child.stdin.write(JSON.stringify({ kind: "start", cwd: workspace, runtime, ...remote }) + "\n");
          return;
        }
        if (event.kind === "rpc") {
          const id = event.id;
          const reply = (status: number, body = "") => child.stdin.write(JSON.stringify({ kind: "reply", id, status, body }) + "\n");
          void fetch(url, { method: "POST", redirect: "error", signal: control.signal,
            headers: { "Content-Type": "application/json" }, body: JSON.stringify(event.body) })
            .then(async response => reply(response.status, await response.text())).catch(() => reply(503));
          return;
        }
        if (event.kind !== "event") return;
        event = JSON.parse(event.line);
      }
      if(worker && !ready){
        const identity=runtime==="claude" && event.type==="system" && event.subtype==="init" ? event.session_id
          : runtime==="codex" && event.type==="thread.started" ? event.thread_id
          : runtime==="opencode" ? event.sessionID : undefined;
        if(typeof identity==="string"){
          if(worker.resume && identity!==worker.resume)throw new UsageError("Worker resumed a different conversation.");
          worker.onSession(identity);
          ready=true;
        }
      }
      if (lead && !ready && event.type === "system" && event.subtype === "init") {
        const vendorId = event.session_id;
        if (typeof vendorId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(vendorId)
          || (lead.resume && vendorId !== lead.resume)) throw new Error("Unexpected Claude session identity.");
        lead.onSession(vendorId);
        lead.onReady();
        ready = true;
      }
      if (lead && ready && event.type === "result" && event.subtype === "success" && !event.is_error && typeof event.result === "string") {
        lead.onReply(event.result);
        replied = true;
      }
      const usage=externalUsage(runtime,event);
      if (usage && onUsage) {
        try { onUsage(runtime==="opencode" ? "step:"+event.part.id : "result",usage); }
        catch (error) { accountingError=error; }
      }
      if (event.is_error || event.type === "turn.failed" || event.type === "error") {
        runtimeFailed = true;
        diagnose(line);
      }
      if (runtime === "codex" && event.type === "turn.completed") runtimeFailed = false;
      if (activity) activity(event);
      else {
        const type = event.item?.type ?? event.type;
        if (typeof type === "string" && /^[a-z_.-]{1,45}$/.test(type) && type !== last) {
          record(runtime + " · " + type);
          last = type;
        }
      }
    } catch (error) {
      if ((lead || worker) && !(error instanceof SyntaxError)) { accountingError = error; stop(); }
    }
  });
  const errors = createInterface({ input: child.stderr });
  errors.on("line", diagnose);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    control.signal.throwIfAborted();
    if (accountingError) throw accountingError;
    if (worker?.resume && !ready)throw new UsageError("The original worker conversation could not be confirmed.");
    if (missingSession && !ready) throw new VendorSessionMissing("The saved Claude conversation is unavailable.");
    if (target && code === 255) throw new WorkerDisconnected("Lost the SSH session. Check the worker sandbox before retrying the assignment.");
    if (target && code === 127) throw new UsageError(`The sandbox image must contain Node and the ${runtime} executable on PATH.`);
    if (code !== 0 || runtimeFailed || (lead && !replied)) throw new UsageError(`${runtime} reported a failed run (exit ${code}). ${hint || "Check its local login and tool permissions."}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new UsageError(`Install ${runtime} and make it available on PATH.`);
    throw error;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
    errors.close();
    output.close();
    if (force) {
      clearTimeout(force);
      if (process.platform !== "win32") kill("SIGKILL");
    }
    control.signal.removeEventListener("abort", stop);
  }
}
