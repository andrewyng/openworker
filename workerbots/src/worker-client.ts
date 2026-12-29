import { counts } from "./attempt-journal.js";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Mailroom, type ApplicationTools, type Json } from "@openworkerai/harness-sdk";
import { ModelOutputLimits } from "./output-limits.js";
import { loadConfig, projectPaths, UsageError, writeJsonAtomic } from "./config.js";
import { Engine, type SessionChoice, type TurnResult } from "./engine.js";
import { GitTeam, gitRepository } from "./git-team.js";
import type { WorkerOutcome } from "./invited-worker.js";
import { EXIT, oneshot } from "./oneshot.js";
import { formatModel, type ProviderSpec } from "./providers.js";
import { validWorkerName, type WorkerPersona } from "./team-personas.js";
import { boardToolNames, workTools } from "./work-board.js";
import { readEvidenceFile } from "./ticket-artifacts.js";

export function workerInvite(value: string): { endpoint: string; original: string } {
  const match = /^(http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[a-f0-9-]{36}\/worker)#([A-Za-z0-9_-]{43})$/.exec(value.trim());
  if (!match) throw new UsageError("Paste a local OpenWorker invitation from /board invite.");
  const endpoint = new URL(match[1]!).href;
  return { endpoint, original: match[2]! };
}

export async function pairLocalWorker(endpoint:string, name:string, showCode:(code:string)=>void) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[a-f0-9-]{36}\/worker$/.test(endpoint) || !validWorkerName.test(name))
    throw new UsageError("Use the local pairing address and a lowercase worker name.");
  const rpc = async (method:string, params:Record<string,Json>, key?:string) => {
    const res = await fetch(endpoint,{method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{"content-type":"application/json",...(key?{Authorization:"Bearer "+key}:{})},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
    if (!res.ok) throw new UsageError("The pairing request expired, was declined, or the worker name is unavailable.");
    return (await res.json()).result;
  };
  const request = await rpc("pair.request",{name,runtime:"OpenWorker"});
  if (!/^\d{6}$/.test(request?.code) || !/^[A-Za-z0-9_-]{43}$/.test(request?.key)) throw new UsageError("Invalid pairing response.");
  showCode(request.code);
  const until = Math.min(Number(request.expiresAt), Date.now()+300000);
  while (Date.now()<until) {
    const result = await rpc("pair.redeem",{code:request.code},request.key);
    if (typeof result?.token === "string") return result.token as string;
    if (result?.pending !== true) throw new UsageError("Unexpected pairing response.");
    await delay(1000);
  }
  throw new UsageError("The pairing window expired.");
}

function clientId(path: string): string {
  try { writeFileSync(path, randomUUID(), { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const id = readFileSync(path, "utf8").trim();
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new UsageError("Could not read this worker's local connection identity.");
  return id;
}

class BoardError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Credential = { reportsSessions?:boolean; reportsUsage?: boolean; name: string; persona: WorkerPersona; access: string; expiresAt: number; deadline: number };
type Claim = { resolution?:{session:string;feature:string}; claim: string; taskId: string; text: string; workspace: string; base: string; verifies: boolean; github?:{repository:string;branch?:string} };
type Checkpoint = { claim: string; outcome?: WorkerOutcome };
const workerSkill = new URL("../skills/work-board-worker/SKILL.md", import.meta.url);

class BoardConnection {
  private current?: Credential;
  private refreshing?: Promise<Credential>;
  private counter = 0;

  constructor(private readonly endpoint: string, private readonly original: string, private readonly client: string, private readonly model: string) {}

  private async request<T>(method: string, args: Record<string, Json>, token: string): Promise<T> {
    const response = await fetch(this.endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.counter, method, params: args }),
    });
    const body = await response.json().catch(() => ({})) as { error?: { message: string }; result?: T };
    if (!response.ok || body.error)
      throw new BoardError(response.status, body.error?.message ?? "The Board rejected the worker request.");
    if (!Object.hasOwn(body, "result")) throw new Error("The Board returned an invalid response.");
    return body.result as T;
  }

  async credential(): Promise<Credential> {
    if (this.current && this.current.expiresAt - Date.now() > (this.current.expiresAt === this.current.deadline ? 0 : 5000)) return this.current;
    this.refreshing ??= this.request<Credential>("worker.renew", { client: this.client, runtime: "openworker", model: this.model }, this.original)
      .then((value) => {
        if (!value || typeof value.name !== "string" || !validWorkerName.test(value.name) || typeof value.persona?.role !== "string"
          || typeof value.access !== "string" || !Number.isFinite(value.expiresAt) || !Number.isFinite(value.deadline))
          throw new Error("The Board returned an invalid worker credential.");
        this.current = value;
        return value;
      }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  async call<T>(method: string, args: Record<string, Json> = {}): Promise<T> {
    const access = (await this.credential()).access;
    try { return await this.request<T>(method, args, access); }
    catch (error) {
      if (!(error instanceof BoardError) || error.status !== 401) throw error;
      if (this.current?.access === access) this.current = undefined;
      return this.request<T>(method, args, (await this.credential()).access);
    }
  }

  /** These operations can be repeated after a response is lost. */
  async repeat<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const retryUntil = Date.now() + 22_000;
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      try { return await operation(); }
      catch (error) {
        if (error instanceof BoardError && error.status < 500) throw error;
        if (this.current && this.current.deadline <= Date.now()) throw new UsageError("The worker invitation expired.");
        if (Date.now() >= retryUntil) throw new UsageError("Could not reach the Board. Check the team address and the SSH tunnel for a remote worker.");
        await delay(500, undefined, { signal });
      }
    }
  }
}

function workerTools(call: (tool: string, args: Record<string, Json>, id: string, sessionId: string) => Promise<Json>): ApplicationTools[] {
  const work: ApplicationTools = { namespace: "work", tools: Object.fromEntries(boardToolNames("worker").map((name) => {
    const { description, properties, required } = workTools[name];
    return [name, {
      description, inputSchema: { type: "object", properties, required, additionalProperties: false },
      execute: (args, ctx) => call("work." + name, args, ctx.callId, ctx.sessionId),
    }] as const satisfies readonly [string, ApplicationTools["tools"][string]];
  })) };
  const mail = Mailroom.tools("worker", () => undefined);
  mail.tools = Object.fromEntries(Object.entries(mail.tools).map(([name, tool]) => [name, {
    ...tool, execute: (args, ctx) => call("mailroom." + name, args, ctx.callId, ctx.sessionId),
  }]));
  const workspace: ApplicationTools = { namespace: "workspace", tools: { finish_merge: {
    description:"Complete your assigned merge of the verified revision.",
    inputSchema:{type:"object",properties:{},additionalProperties:false},
    execute:(args,ctx)=>call("workspace.finish_merge",args,ctx.callId,ctx.sessionId),
  }, submit: {
    description: "Submit the current clean, committed assignment revision to its card.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: (args, ctx) => call("workspace.submit", args, ctx.callId, ctx.sessionId),
  } } };
  const evidence:ApplicationTools={namespace:"evidence",tools:{attach:{
    description:"Attach a screenshot or document from this assignment's evidence folder to its ticket. Returns an artifact ID for your report.",
    inputSchema:{type:"object",properties:{id:{type:"string"},filename:{type:"string"},caption:{type:"string"}},required:["id","filename"],additionalProperties:false},
    execute:(args,ctx)=>call("evidence.attach",args,ctx.callId,ctx.sessionId),
  }}};
  return [work, mail, workspace, evidence];
}

async function checkWorkspace(project: string, task: Claim): Promise<void> {
  const parent = join(project, ".openworker", "worktrees");
  const within = relative(parent, task.workspace);
  if (!isAbsolute(task.workspace) || !within || isAbsolute(within) || within.split(sep).length !== 1
    || !/^[0-9a-f]{32}-[0-9a-f]{16}$/.test(within) || await realpath(task.workspace) !== task.workspace)
    throw new UsageError("The assignment is outside this project's OpenWorker worktrees.");
  const repo = await gitRepository(task.workspace);
  if (repo?.root !== task.workspace || (!task.verifies && repo.head !== (task.resolution?.feature ?? task.base)))
    throw new UsageError("The assigned checkout does not match the pinned Git revision.");
}

function checkpoint(path: string): Checkpoint | undefined {
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as Checkpoint;
    if (!saved || typeof saved.claim !== "string" || !/^[a-f0-9-]{36}$/.test(saved.claim)
      || (saved.outcome && (!["completed", "failed", "needs_check"].includes(saved.outcome.status)
        || typeof saved.outcome.text !== "string" || saved.outcome.text.length > 8000))) throw Error("Invalid checkpoint");
    return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new UsageError("Could not read the worker checkpoint. Check the current assignment before retrying.");
  }
}

export async function runInvitedWorker(options: {
  invite: ReturnType<typeof workerInvite>;
  directory: string;
  home: string;
  env: NodeJS.ProcessEnv;
  specs: ProviderSpec[];
  choice: () => SessionChoice;
  executable?: string;
  thinking: boolean;
  color: boolean;
}): Promise<number> {
  const repo = await gitRepository(options.directory);
  if (!repo) throw new UsageError("Open the same local Git project as the lead with --dir.");
  const paths = projectPaths(options.home, repo.root, "board-worker\0" + options.invite.endpoint);
  const choice = options.choice();
  const connection = new BoardConnection(options.invite.endpoint, options.invite.original, clientId(join(paths.dir, "client-id")), formatModel(choice.model));
  const pending = join(paths.dir, "assignment.json");
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let engine: Engine | undefined;
  let running: { task: Claim; sessionId: string; evidenceDir:string } | undefined;
  try {
    const { name, persona, reportsUsage, reportsSessions } = await connection.repeat(() => connection.credential(), shutdown.signal);
    engine = await Engine.open({
      outputLimits: new ModelOutputLimits(paths.dir, loadConfig(options.home).modelOutputLimits),
      paths, specs: options.specs, env: options.env, executable: options.executable, thinking: options.thinking,
      scripted: options.env.OPENWORKER_CLI_SCRIPTED === "1", workerRole: true, gitWorker: true, invitedWorkerEvidence:true,
      boardWorkerRole: persona.role, workerPersona: { ...persona, instructions: [persona.instructions,
        readFileSync(workerSkill, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim(),
      ].filter(Boolean).join("\n\n") },
      worktreeProject: await new GitTeam(repo, paths.dir).localMetadataProject(),
    });
    for (const tools of workerTools(async (tool, args, id, sessionId) => {
      if (running?.sessionId !== sessionId) return { error: "This session has no active assignment." };
      if(tool==="evidence.attach"){
        try {
          const bytes = await readEvidenceFile(running.evidenceDir, args.filename);
          args = {...args, data_base64: bytes.toString("base64")};
          tool = "work.upload_artifact";
        } catch {
          return {error:"Choose a regular file up to 1 MiB directly inside this assignment's evidence folder."};
        }
      }
      try {
        return await connection.call<Json>("worker.tool", { claim: running.task.claim, name: tool, args, id });
      } catch {
        return { error: "The worker tool request did not complete. Check the current card before repeating a change." };
      }
    })) await engine.harness.registerTools(tools);
    process.stdout.write(`Connected as ${name}. Waiting for an assignment.\n`);
    const finish = async (claim: string, outcome: WorkerOutcome) => {
      writeJsonAtomic(pending, { claim, outcome });
      const receipt = await connection.repeat(() => connection.call<{ status: string }>("worker.finish", { claim, ...outcome }));
      await rm(pending, { force: true });
      return receipt;
    };
    while (!shutdown.signal.aborted) {
      const task = await connection.repeat(() => connection.call<Claim | null>("worker.claim"), shutdown.signal);
      if (!task) {
        await delay(650, undefined, { signal: shutdown.signal });
        continue;
      }
      const saved = checkpoint(pending);
      if (saved?.claim === task.claim) {
        const receipt = await finish(task.claim, saved.outcome ?? {
          status: "needs_check", text: "The worker process stopped before its outcome was saved. The assignment was not rerun.",
        });
        process.stdout.write(`Assignment ${task.taskId} · ${receipt.status}\n`);
        continue;
      }
      writeJsonAtomic(pending, { claim: task.claim });
      let outcome: WorkerOutcome;
      try {
        if(task.github){
          task.workspace=await new GitTeam(repo,paths.dir).joinedGithubCheckout(task.github.repository,task.base,task.github.branch);
        }else await checkWorkspace(repo.root, task);
      } catch (error) {
        await finish(task.claim, { status: "needs_check", text: error instanceof UsageError ? error.message : "Could not inspect the assigned checkout." });
        throw error;
      }
      const active = new AbortController();
      const signal = AbortSignal.any([shutdown.signal, active.signal]);
      const heartbeat = (async () => {
        try {
          while (!signal.aborted) {
            await delay(1250, undefined, { signal });
            const current = await connection.repeat(() => connection.call<boolean>("worker.check", { claim: task.claim }), signal);
            if (!current) throw new Error("The Board ended this assignment.");
          }
        } catch (error) {
          if (!signal.aborted) {
            active.abort();
            throw error;
          }
        }
      })().then(() => undefined, (error: unknown) => error);
      process.stdout.write(`Working on ${task.taskId} · ${task.base.slice(0, 12)}\n`);
      let result: TurnResult | undefined;
      let evidenceDir: string | undefined;
      try {
        evidenceDir = await mkdtemp(join(await realpath(tmpdir()), "openworker-evidence-"));
        const conversation=task.resolution
          ? await engine.resumeWorker(task.resolution.session,choice,task.workspace)
          : engine.start(choice,task.workspace,task.verifies);
        const session = await conversation.ensureWorkerSession(`Invited worker ${name} · ${task.taskId}`);
        if(reportsSessions && !task.verifies){
          const receipt=await connection.call<{bound?:boolean}>("worker.tool",{claim:task.claim,name:"workspace.bind_session",id:"bind-"+session.id,args:{session:session.id}});
          if(!receipt.bound)throw new UsageError("Could not bind this worker conversation.");
        }
        running = { task, sessionId: session.id, evidenceDir };
        await oneshot({
          conversation, prompt: task.text+"\n\nYour temporary evidence folder is "+evidenceDir+". Save screenshots or documents there, then call evidence.attach with the ticket ID and filename. The CLI reads the file for you. Use the returned artifact ID in your report.", format: "default", autoAnswer: false, reasoning: options.thinking,
          stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
          attended: process.stdin.isTTY === true && process.stderr.isTTY === true, color: options.color,
          onJournal: async item => {
            const d=item.event.data;
            if (!reportsUsage || item.sessionId!==session.id || item.event.type!=="model_usage" || !d || typeof d!=="object" || Array.isArray(d)) return;
            const usage=counts(d.input_tokens,d.output_tokens,d.cached_input_tokens);
            if (!usage) return;
            const event=String(item.event.event_id);
            const receipt=await connection.repeat(()=>connection.call<{recorded?:boolean}>("worker.tool",{claim:task.claim,name:"work.report_usage",id:"usage-"+event,
              args:{...usage,event,session:session.id,turn:item.event.turn_id}}),signal);
            if (!receipt.recorded) throw new UsageError("The facilitator could not record the usage receipt.");
          },
          signal, onResult: (value) => { result = value; },
        });
        outcome = result?.status === "completed" ? { status: "completed", text: (result.finalOutput ?? "Worker finished.").slice(0, 1900) }
          : result?.status === "failed" ? { status: "failed", text: "The worker turn failed." }
            : { status: "needs_check", text: "The worker stopped before confirming an outcome." };
      } catch {
        outcome = { status: "needs_check", text: "The worker could not confirm the assignment outcome." };
      } finally {
        active.abort();
        running = undefined;
        if (evidenceDir) await rm(evidenceDir, {recursive:true, force:true}).catch(()=>{});
      }
      const disconnected = await heartbeat;
      if (disconnected && outcome.status === "completed")
        outcome = { status: "needs_check", text: "The worker connection stopped before confirming the assignment outcome." };
      const receipt = await finish(task.claim, outcome);
      process.stdout.write(`Assignment ${task.taskId} · ${receipt.status}\n`);
    }
    return EXIT.interrupted;
  } catch (error) {
    if (shutdown.signal.aborted) return EXIT.interrupted;
    if (error instanceof BoardError) throw new UsageError(error.message);
    throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await engine?.close();
  }
}
