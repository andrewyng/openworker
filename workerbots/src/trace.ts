import { readFileSync } from "node:fs";
import type { ApprovalDecision, Json, MailroomSnapshot, MailroomTraceEvent, RunEvent, RunResult } from "@openworkerai/harness-sdk";
import { writeJsonAtomic } from "./config.js";
import type { WorkSnapshot } from "./work-board.js";

export type ActivityEdit = { path: string; before: string; after: string };
export type ActivityDetails = {
  command?: string;
  exitCode?: number;
  output?: string;
  patch?: string;
  edits?: ActivityEdit[];
};
export type TraceEvent = MailroomTraceEvent & { toolDetails?: ActivityDetails; finalReply?: boolean; callId?: string; cardId?: string; fileName?: string; workerName?:string; failureReason?:string; commandName?:string; compoundCommand?:boolean; commentary?: string };
export type TraceStatus = "running" | "waiting" | RunResult["status"];
type PublicMessage = { time:string; text:string };
export type TraceTurn = {
  messages?: PublicMessage[];
  draft?: PublicMessage;
  id: string;
  time: string;
  model: string;
  request?: string;
  submissionId?: string;
  status: TraceStatus;
  result?: string;
  finishedAt?: string;
  events: TraceEvent[];
};
export type TraceSnapshot = { runtime?: string; turns: TraceTurn[]; error?: string };
export type BoardDecision = "once" | "deny" | "session";
export type PendingApprovalView = { reviewReason?:string; sessionLabel?:string; justification?:string; timedScope?:string; timedTicket?:string; agent: string; tool: string; taskId?: string; turnId?: string; requestKey?: string; summary?: string; arguments?: Json };
export type BoardQuestion={id:string;agent:string;text:string;options:string[];custom?:boolean};
export interface LeadApprovalSettings {
  mode: import("./config.js").ApprovalMode;
  editable: boolean;
  busy?: boolean;
  duringTurn?: boolean;
}

/**
 * An agent that has screen access, as the Board shows it. `agent` is "lead" or "worker:NAME".
 * Several agents may have access; `using` marks the one on the screen now, `waiting` one whose
 * call waits for it. `others` lists the rest, on the first one only.
 */
export interface ScreenAccessView { agent: string; name: string; input: boolean; forSession: boolean; expiresAt: number; using?: boolean; waiting?: boolean; others?: ScreenAccessView[] }
/** Screen access a worker was given ahead of its next task. `expiresAt` is when the offer lapses. */
export interface ScreenWaitingView { name: string; input: boolean; forSession: boolean; expiresAt: number }

/** A program an agent waits to be allowed. The agent is paused until the person answers. */
export interface ScreenQuestionView {
  agent: string; program: string;
  /** The program's full path. Sent only to a Board that may answer: a path can hold the person's name. */
  path?: string;
}

export type SessionViewSnapshot = MailroomSnapshot & { leadMemoryAvailable?: boolean; screenAccess?: ScreenAccessView; screenQuestion?: ScreenQuestionView; screenBack?: string; screenRequests?: string[]; screenWaiting?: ScreenWaitingView[]; approvalGrants?:import("./timed-approvals.js").ApprovalGrant[]; question?:BoardQuestion;modelSettings?:import("./board-models.js").BoardModels; approvalSettings?:LeadApprovalSettings; approvals?: PendingApprovalView[]; sessionTrace: TraceSnapshot; workBoard?: WorkSnapshot };
type TraceFile = { version: 1; cursor: number; turns: TraceTurn[] };

const verdictLabel: Record<ApprovalDecision["verdict"], string> = {
  allow: "Allowed", deny: "Denied", unsure: "Unsure",
};
const MAX_TURNS = 24;
const MAX_EVENTS = 192;

/** Project only released status and timing metadata from the runtime journal. */
export function journalTrace(model: string): (item: RunEvent) => TraceEvent[] {
  const starts = new Map<string, number>();
  const elapsed = new Map<string, number>();
  return (item) => {
    const time = new Date().toISOString();
    const events: TraceEvent[] = [];
    const summary = item.summary;
    const approval = item.approvalDecision;
    const data = item.event.data as {
      context_changes?: string[]; kind?: string; call?: { name?: string; call_id?: string; arguments?: unknown }; executed?: boolean; result?: { isError?: boolean };
    } | null;
    if (item.event.type === "turn_accepted" && Array.isArray(data?.context_changes)) {
      for (const label of data.context_changes) events.push({ kind: "tool", label, time });
    }
    if (approval) events.push({
      kind: "approval", time, label: approval.tool, callId: approval.callId,
      detail: `${verdictLabel[approval.verdict]} · ${approval.origin.replaceAll("_", " ")}`,
    });
    if (item.event.type === "interaction_required" && data?.kind === "approval") events.push({
      kind: "approval", time, label: data.call?.name ?? "Tool approval",
      callId: data.call?.call_id, ...toolTarget(data.call?.name ?? "", data.call?.arguments),
      detail: "Waiting for human decision",
    });
    if (summary?.type === "model_attempt_started") {
      starts.set(summary.attemptId, performance.now());
      events.push({ kind: "model", time, label: model, detail: `Attempt ${summary.attempt} started` });
    } else if (summary?.type === "model_activity") {
      elapsed.set(summary.attemptId, summary.elapsedMs);
    } else if (summary?.type === "model_attempt_finished") {
      const from = starts.get(summary.attemptId);
      const duration = Math.max(elapsed.get(summary.attemptId) ?? 0, from === undefined ? 0 : Math.round(performance.now() - from));
      events.push({
        kind: "model", time, label: model, detail: "Attempt " + summary.status,
        ...(duration > 0 ? { durationMs: duration } : {}),
      });
      starts.delete(summary.attemptId);
      elapsed.delete(summary.attemptId);
    } else if (summary?.type === "tool_started" || summary?.type === "tool_finished") {
      const tool = summary.qualifiedName ?? summary.tool;
      events.push({
        kind: "tool", time, label: tool, callId: summary.callId,
        ...(summary.type === "tool_started"
          ? toolTarget(tool, summary.arguments)
          : {}),
        detail: summary.type === "tool_started" ? "Started"
          : data?.executed === false ? "Did not run" : data?.result?.isError ? "Failed" : "Finished",
      });
    }
    return events;
  };
}

// Keep a recognizable action and basename. Command lines and vendor output can contain credentials.
export function commandTarget(input:unknown):Pick<TraceEvent,"commandName"|"fileName"|"compoundCommand"> {
  if(typeof input!=="string")return {};
  const wrapper=/^(?:\S*\/)?(?:bash|zsh|sh) -[a-z]*c (['"])([\s\S]*)\1$/.exec(input);
  // Windows workers invoke the granted Git executable with PowerShell's call operator.
  const command=(wrapper?.[2] ?? input).trim().replace(/^&\s+(?:'[^']*[\\/]git\.exe'|"[^"]*[\\/]git\.exe"|git(?:\.exe)?)\s+/i,"git ");
  const words=command.split(/\s+/);
  const program=words[0]?.split("/").at(-1);
  if(!program || !["git","cat","head","tail","ls","pwd","rg","grep","sed","node","python3","npm","npx","pnpm","bun","chromium","google-chrome","open","find","test","mkdir","cp"].includes(program))return {};
  const sub=words[1];
  const name=program==="git" && sub && ["status","show","diff","log","rev-parse","add","commit","push","fetch","merge","ls-files","branch","worktree"].includes(sub) ? "git "+sub : program;
  // Show a file only for a single simple command with a literal filename operand.
  const last=words.at(-1)?.replace(/^(['"])(.*)\1$/,"$2");
  const simple=!/[;&|`$<>\n]/.test(command);
  const target=simple && last && /^(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_-]+\.(?:html|css|js|mjs|ts|tsx|json|md|txt|png|webp|jpe?g)$/i.test(last)
    ? {fileName:last.split("/").at(-1)} : {};
  return {commandName:name,...(simple?{}:{compoundCommand:true}),...target};
}

/** Keep previews small enough for the persisted worker trace and Board polling. */
export function activityPreview(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  return value.length > 6000 ? value.slice(0, 6000) + "\n… (preview truncated)" : value;
}

export function commandDetails(command?: unknown, output?: unknown, exitCode?: unknown): ActivityDetails {
  return {
    command: activityPreview(command),
    output: activityPreview(output),
    exitCode: typeof exitCode === "number" && Number.isSafeInteger(exitCode) ? exitCode : undefined,
  };
}

export function activityEdit(path: unknown, before: unknown, after: unknown): ActivityEdit | undefined {
  if (typeof path !== "string" || typeof before !== "string" || typeof after !== "string" ||
    before === after || before.length + after.length > 8000) return;
  return {path: path.split(/[\\/]/).at(-1)!.slice(0, 240), before, after};
}

export function failureReason(output:unknown,exit?:unknown):string {
  const diagnostic=typeof output==="string" ? output.slice(0,6000) : "";
  const code=Number.isSafeInteger(exit) && Number(exit)!==0 ? "Exit code "+exit+"." : "";
  const known:[RegExp,string][]=[
    [/submit the committed checkout with workspace\.submit/i,"The report cited a commit outside this assignment’s submission. For a no-code follow-up, cite the verified SHA in details."],
    [/card changed|revision (?:changed|mismatch)|stale revision/i,"The ticket revision changed. Read it again before retrying."],
    [/no such file or directory|file not found/i,"The requested file or directory was missing."],
    [/command not found|not recognized as an internal/i,"The executable was unavailable."],
    [/permission denied|not permitted|not authorized/i,"Permission was denied."],
    [/timed? ?out/i,"The operation timed out."],
    [/invalid (?:arguments|params)|required (?:field|property)/i,"The tool rejected the supplied arguments."],
  ];
  const reason=known.find(([pattern])=>pattern.test(diagnostic))?.[1];
  return [reason,code].filter(Boolean).join(" ") || "The runtime reported a failure without a recognized diagnostic.";
}

export function toolTarget(tool: string, args: unknown): Pick<TraceEvent,"cardId" | "fileName" | "workerName" | "commandName"> {
  if (typeof args === "string") {
    try { args = JSON.parse(args); }
    catch { return {}; }
  }
  if (!args || typeof args !== "object") return {};
  const input = args as Record<string, unknown>;
  if (/^team[._]+spawn$/.test(tool) && typeof input.name==="string" && /^[a-z][a-z0-9-]{0,39}$/.test(input.name))
    return {workerName:input.name};
  if (/^(?:coding[._]+)?(?:run_shell|process_start)$/.test(tool))return commandTarget(input.command);
  const target:Pick<TraceEvent,"cardId" | "fileName">={};
  if (/^(work[._]|workspace[._])/.test(tool)) {
    for (const key of ["id", "source", "ticket"] as const) {
      const value = input[key];
      if (typeof value === "string" && /^work-[1-9]\d*$/.test(value)){target.cardId=value;break;}
    }
  }
  if (/^coding[._]+(?:read|edit|write)_file$|^workspace[._]+(?:read_file|git_diff)$|^work[._]+upload_artifact$|^browser[._]+play$/.test(tool)) {
    const path = input.file_path ?? input.path ?? input.filename ?? input.entry;
    if (typeof path === "string") {
      const fileName = path.split(/[\\/]/).at(-1);
      if (fileName && /^[a-zA-Z0-9_.-]{1,96}$/.test(fileName) && fileName !== "." && fileName !== "..") target.fileName=fileName;
    }
  }
  return target;
}

export function publicAssistantText(item: RunEvent): string {
  if (item.event.type !== "assistant_message") return "";
  const data = item.event.data;
  const messages = data && typeof data === "object" && !Array.isArray(data) ? data.messages : undefined;
  return Array.isArray(messages) ? messages.flatMap(message => {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.role !== "assistant" || !Array.isArray(message.content)) return [];
    return message.content.flatMap(part => part && typeof part === "object" && !Array.isArray(part) && part.type === "output_text" && typeof part.text === "string" ? [part.text] : []);
  }).join("") : "";
}

function validTime(time: unknown): boolean {
  return typeof time === "string" && Number.isFinite(Date.parse(time));
}

/** Local journal for the lead's recent turns. Worker events remain in the Mailroom journal. */
export class SessionTrace {
  runtime?: string;
  private path?: string;
  private error?: string;
  private cursor = 0;
  private turns: TraceTurn[] = [];

  bind(path: string): void {
    this.path = path;
    try {
      const saved = JSON.parse(readFileSync(path, "utf8")) as TraceFile;
      if (saved.version !== 1 || !Number.isSafeInteger(saved.cursor) || saved.cursor < 0
        || !Array.isArray(saved.turns) || !saved.turns.every((turn) =>
          turn && typeof turn.id === "string" && validTime(turn.time) && typeof turn.model === "string"
          && ["running", "waiting", "completed", "failed", "cancelled", "interrupted"].includes(turn.status)
          && (turn.request === undefined || typeof turn.request === "string")
          && (turn.result === undefined || typeof turn.result === "string")
          && (turn.finishedAt === undefined || validTime(turn.finishedAt))
          && Array.isArray(turn.events) && turn.events.every((event) => event && validTime(event.time) && typeof event.label === "string")))
        throw Error("Invalid session trace");
      this.cursor = saved.cursor;
      this.turns = saved.turns.map((turn) =>
        turn.status === "running" || turn.status === "waiting" ? { ...turn, status: "interrupted" } : turn);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.error = "Could not load the saved session trace. The trace file has been preserved.";
    }
  }

  snapshot(): TraceSnapshot {
    return { turns: this.turns, ...(this.runtime ? { runtime: this.runtime } : {}), ...(this.error ? { error: this.error } : {}) };
  }

  unfinished(): { id: string; cursor: number } | undefined {
    const turn = this.turns.at(-1);
    if (turn && ["running", "waiting", "interrupted"].includes(turn.status))
      return { id: turn.id, cursor: this.cursor };
    return undefined;
  }

  observe(item: RunEvent, events: TraceEvent[], model: string, request?: string, submissionId?: string): string | undefined {
    const { turn_id: id, event_id: cursor, type } = item.event;
    if (!id || cursor <= this.cursor) return undefined;
    let turn = this.turns.find((entry) => entry.id === id);
    const time = events[0]?.time ?? new Date().toISOString();
    const started = !turn;
    if (!turn) {
      turn = { id, time, model, submissionId, ...(request ? { request } : {}), status: "running", events: [] };
      this.turns.push(turn);
      if (this.turns.length > MAX_TURNS) this.turns.shift();
    }
    this.cursor = cursor;
    const summary=item.summary;
    if (summary?.type === "model_attempt_started" || (summary?.type === "model_attempt_finished" && summary.status==="failed")) delete turn.draft;
    if (summary?.type === "assistant_delta" && summary.text) {
      turn.draft ??= {time,text:""};
      turn.draft.text=(turn.draft.text+summary.text).slice(0,65536);
    }
    if (type === "assistant_message") {
      const reply=publicAssistantText(item) || turn.draft?.text;
      if(reply){
        turn.messages ??= [];
        turn.messages.push({time:turn.draft?.time ?? time,text:reply.slice(0,65536)});
        if(turn.messages.length>48)turn.messages.shift();
      }
      delete turn.draft;
    }
    if (type === "interaction_required") turn.status = "waiting";
    else if (type === "turn_started" || type === "interaction_resolved" || item.summary?.type === "model_attempt_started")
      turn.status = "running";
    if (events.length) {
      turn.events.push(...events);
      if (turn.events.length > MAX_EVENTS) turn.events.splice(0, turn.events.length - MAX_EVENTS);
    }
    if (started || events.length || ["interaction_required", "turn_started", "interaction_resolved", "assistant_message"].includes(type))
      this.save();
    return id;
  }

  startManaged(id: string, model: string, request: string, submissionId?: string): void {
    this.turns.push({ id, model, request, submissionId, status: "running", time: new Date().toISOString(), events: [] });
    if (this.turns.length > MAX_TURNS) this.turns.shift();
    this.save();
  }

  managedActivity(id: string, event: TraceEvent): void {
    const turn = this.turns.at(-1);
    if (turn?.id !== id) return;
    if (event.kind === "approval") turn.status = event.detail === "Waiting for human decision" ? "waiting" : "running";
    if (event.commentary) {
      turn.messages ??= [];
      turn.messages.push({ time: event.time, text: event.commentary });
      if (turn.messages.length > 48) turn.messages.shift();
    } else turn.events.push(event);
    if (turn.events.length > MAX_EVENTS) turn.events.shift();
    this.save();
  }

  settle(id: string | undefined, result: Pick<RunResult, "status" | "interruptions" | "finalOutput">): void {
    const turn = this.turns.find((entry) => entry.id === id);
    if (!turn) return;
    turn.status = result.status === "interrupted" && result.interruptions.length ? "waiting" : result.status;
    if (turn.status !== "waiting") { turn.finishedAt = new Date().toISOString(); delete turn.draft; }
    if (result.finalOutput) turn.result = result.finalOutput;
    this.save();
  }

  private save(): void {
    if (!this.path || this.error) return;
    try {
      writeJsonAtomic(this.path, { version: 1, cursor: this.cursor, turns: this.turns } satisfies TraceFile);
    } catch {
      this.error = "Could not save the session trace. Live activity is available in this window.";
    }
  }
}
