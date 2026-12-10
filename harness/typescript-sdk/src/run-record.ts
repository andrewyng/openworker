/**
 * One object describing a finished turn, for evals.
 *
 * Reads only what the SDK already records: `evidence()` for the request, replies and tool
 * calls, `timeline()` for span IDs (and tool names when evidence is off), `summary()` for
 * usage and time. Approval decisions and the limit flag exist only in the live run, so they
 * are passed in from a `RunObserver` and the `RunResult`.
 *
 * Every part carries a coverage label. Missing data is reported as missing, never as
 * "nothing happened".
 */
import { createHash } from "node:crypto";
import type { ApprovalDecision, RunEvent, RunResult } from "./types.js";
import type { Summary, Timeline, TraceQuery, TraceStep, Usage } from "./observability.js";

export type RunCoverage = "complete" | "partial" | "unavailable";
/**
 * The parts of a record that carry a coverage label.
 * `toolCalls` is tool names, order and outcomes; `toolContent` is arguments and results.
 */
export type RunPart = "messages" | "toolCalls" | "toolContent" | "approvals" | "usage" | "limit";
/** `denied`: an approval decision stopped it. `not_run`: something else stopped it, such as a turn limit. */
export type RunStepOutcome = "ok" | "error" | "denied" | "not_run" | "unknown";

/** One tool call. `arguments` and `result` are absent when they were not captured. */
export interface RunStep {
  /** Stable within the record; scorers cite it as evidence. */
  id: string;
  callId: string | null;
  /** Null only for a denied call seen in the timeline alone, which carries no tool name. */
  tool: string | null;
  arguments?: unknown;
  result?: unknown;
  outcome: RunStepOutcome;
  executed: boolean | null;
  /** Timeline span of the tool step, for attaching a score to it. */
  spanId: string | null;
}
export interface RunTokens { calls: number; input: number | null; output: number | null }
export interface RunLimit { reached: boolean; reason: string | null }
export interface RunRecord {
  schemaVersion: 1;
  sessionId: string;
  turnId: string;
  status: string | null;
  /** Null when not known. `status: "completed"` with `limit.reached` is a cut-off run. */
  limit: RunLimit | null;
  input: string | null;
  finalOutput: string | null;
  steps: RunStep[];
  approvals: ApprovalDecision[];
  usage: { agent: RunTokens; reviewer: RunTokens; other: RunTokens };
  wallMs: number | null;
  config: { agent: string; model: string; bundleDigest: string; toolSchemaDigest: string } | null;
  /** How much of each part was really recorded. */
  coverage: Record<RunPart, RunCoverage>;
  /** For each part that is not complete, why, in plain words. Empty for a complete part. */
  coverageReasons: Record<RunPart, string[]>;
}

/** The three reads a record is built from. `harness.observability` satisfies this. */
export interface RunRecordSource {
  evidence(q: { sessionId: string; turnId: string; afterEventId?: number }): Promise<Record<string, unknown>>;
  timeline(q: TraceQuery): Promise<Timeline>;
  summary(q: TraceQuery): Promise<Summary>;
}

/**
 * Collects what only the live run shows. Call `observe` for every item of `events()`.
 *
 * ```ts
 * const seen = new RunObserver();
 * const stream = (await session.send(text)).events();
 * for await (const event of stream) seen.observe(event);
 * const record = await buildRunRecord(harness.observability, { sessionId, turnId }, { result: await stream.result(), observer: seen });
 * ```
 */
export class RunObserver {
  readonly approvals: ApprovalDecision[] = [];
  limit: RunLimit | null = null;
  /** False when the observer was attached after the turn began, so early decisions may be missing. */
  sawStart = false;
  observe(event: RunEvent): void {
    if (event.event?.type === "turn_accepted" || event.event?.type === "turn_started") this.sawStart = true;
    const decision = event.approvalDecision;
    if (decision && !this.approvals.some(a => a.interactionId === decision.interactionId && a.origin === decision.origin && a.verdict === decision.verdict))
      this.approvals.push(decision);
    if (event.event?.type === "turn_completed") {
      const data = obj(event.event.data);
      this.limit = { reached: data.limited === true, reason: typeof data.stop_reason === "string" ? data.stop_reason : null };
    }
  }
}

export interface RunRecordLive { result?: RunResult; observer?: RunObserver; maxPages?: number }

type Dict = Record<string, unknown>;
const obj = (v: unknown): Dict => (v !== null && typeof v === "object" && !Array.isArray(v) ? v as Dict : {});
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const actionHash = (callId: string): string => createHash("sha256").update(callId).digest("hex");

/** Build the record of one finished turn. Never throws for missing recordings; see `coverage`. */
export async function buildRunRecord(source: RunRecordSource, query: { sessionId: string; turnId: string }, live: RunRecordLive = {}): Promise<RunRecord> {
  const maxPages = live.maxPages ?? 50;
  const q = { sessionId: query.sessionId, turnId: query.turnId };
  const coverage: Record<RunPart, RunCoverage> = { messages: "complete", toolCalls: "complete", toolContent: "complete", approvals: "complete", usage: "complete", limit: "complete" };
  const coverageReasons: Record<RunPart, string[]> = { messages: [], toolCalls: [], toolContent: [], approvals: [], usage: [], limit: [] };
  /** Lowers a part and records why. `unavailable` is never raised back to `partial`. */
  const lower = (part: RunPart, to: "partial" | "unavailable", reason: string): void => {
    if (coverage[part] !== "unavailable") coverage[part] = to;
    if (!coverageReasons[part].includes(reason)) coverageReasons[part].push(reason);
  };

  // 1. Evidence: request, replies, tool calls with content. Paged by event ID.
  const events: { event_id: number; kind: string; data: Dict }[] = [];
  let first: Dict | null = null;
  let omitted = 0;
  let evidenceCut = false;
  try {
    let after = 0;
    for (let page = 0; ; page++) {
      if (page === maxPages) { evidenceCut = true; break; }
      const body = await source.evidence({ ...q, afterEventId: after });
      first ??= body;
      omitted += Number(obj(body.coverage).omitted_for_size ?? 0) || 0;
      for (const e of Array.isArray(body.events) ? body.events : []) {
        const event = obj(e);
        if (typeof event.event_id === "number" && typeof event.kind === "string") events.push({ event_id: event.event_id, kind: event.kind, data: obj(event.data) });
      }
      const next = body.next_event_id;
      if (typeof next !== "number" || next <= after) break;
      after = next;
    }
  } catch {
    first = null;
  }
  const captured = obj(obj(first?.coverage).captured_fields);
  const has = (field: string): boolean => first !== null && captured[field] === true;
  const NO_EVIDENCE = "Evidence could not be read: recording or its evidence option is off, or the turn is unknown.";
  const contentParts: RunPart[] = ["messages", "toolCalls", "toolContent"];
  if (omitted > 0) for (const part of contentParts)
    lower(part, "partial", `${omitted} recorded item(s) were left out because they exceeded the size limit (evidence.maxBytes). The engine does not say which kind.`);
  if (evidenceCut) for (const part of contentParts)
    lower(part, "partial", `Reading stopped after ${maxPages} pages of evidence; later events are missing.`);

  // 2. Timeline: span IDs, and tool names and outcomes when evidence is off. Paged by cursor.
  const trace: TraceStep[] = [];
  let timelineOk = true;
  let timelineCut = false;
  try {
    let after = 0;
    for (let page = 0; ; page++) {
      if (page === maxPages) { timelineCut = true; break; }
      const body = await source.timeline({ ...q, after, limit: 200 });
      for (const item of body.page.steps) trace.push(item.step);
      const next = body.page.next;
      if (next === null || next <= after) break;
      after = next;
    }
  } catch {
    timelineOk = false;
  }
  const toolSpans = new Map<string, TraceStep>();
  for (const step of trace) {
    const hash = text((step as unknown as Dict).action_hash);
    if (step.operation === "tool.execute" && hash) toolSpans.set(hash, step);
  }

  // 3. Steps. One per call ID, in the order the calls first appear.
  const steps: RunStep[] = [];
  if (has("tool_arguments") || has("tool_results")) {
    const byCall = new Map<string, RunStep>();
    for (const event of events) {
      if (event.kind !== "tool_started" && event.kind !== "tool_finished") continue;
      const callId = text(event.data.call_id);
      if (!callId) continue;
      let step = byCall.get(callId);
      if (!step) {
        const span = toolSpans.get(actionHash(callId));
        step = { id: `tool:${callId}`, callId, tool: text(event.data.name), outcome: "unknown", executed: null, spanId: span?.span_id ?? null };
        if (span) { step.outcome = span.outcome === "ok" ? "ok" : "error"; step.executed = true; }
        byCall.set(callId, step);
        steps.push(step);
      }
      if (event.kind === "tool_started") step.arguments = event.data.arguments;
      else {
        const result = obj(event.data.result);
        step.result = event.data.result;
        step.executed = typeof event.data.executed === "boolean" ? event.data.executed : null;
        step.outcome = result.denied === true ? "denied"
          : step.executed === false ? "not_run"
          : result.outcome === "unknown" ? "unknown"
          : result.isError === true ? "error" : "ok";
      }
    }
    // A call that did not run has a finished event and no started event. Without results it is invisible.
    if (!has("tool_results")) {
      lower("toolCalls", "partial", "Tool results are not recorded (evidence.toolResults is off), so a denied call cannot be listed.");
      lower("toolContent", "partial", "Tool results are not recorded (evidence.toolResults is off).");
    }
    if (!has("tool_arguments")) lower("toolContent", "partial", "Tool arguments are not recorded (evidence.toolArguments is off).");
    const noOutcome = steps.filter(s => s.outcome === "unknown").length;
    if (noOutcome) lower("toolCalls", "partial", `${noOutcome} call(s) have no recorded outcome.`);
    if (has("tool_results")) {
      const noResult = steps.filter(s => !("result" in s)).length;
      if (noResult) lower("toolContent", "partial", `${noResult} call(s) have no recorded result. The engine withholds a result it blocked.`);
    }
    if (has("tool_arguments")) {
      const notRun = steps.filter(s => !("arguments" in s) && (s.outcome === "denied" || s.outcome === "not_run")).length;
      const other = steps.filter(s => !("arguments" in s)).length - notRun;
      if (notRun) lower("toolContent", "partial", `${notRun} call(s) that did not run have no recorded arguments. The engine does not keep the arguments of a call it denied or stopped.`);
      if (other) lower("toolContent", "partial", `${other} call(s) have no recorded arguments.`);
    }
  } else {
    const why = first === null ? NO_EVIDENCE : "Neither tool arguments nor tool results are recorded (evidence.toolArguments and evidence.toolResults are off).";
    lower("toolContent", "unavailable", why);
    if (timelineOk && trace.length > 0) {
      for (const step of trace) {
        if (step.operation === "tool.execute")
          steps.push({ id: `span:${step.span_id}`, callId: null, tool: step.tool, outcome: step.outcome === "ok" ? "ok" : "error", executed: true, spanId: step.span_id });
        else if (step.operation === "policy.review" && step.outcome === "denied")
          steps.push({ id: `span:${step.span_id}`, callId: null, tool: null, outcome: "denied", executed: false, spanId: null });
      }
      lower("toolCalls", "partial", why);
      lower("toolCalls", "partial", "Tool calls are taken from the timeline instead: names and outcomes only, no call IDs, and no tool name for a denied call.");
      if (timelineCut) lower("toolCalls", "partial", `Reading stopped after ${maxPages} pages of the timeline; later steps are missing.`);
    } else {
      lower("toolCalls", "unavailable", why);
      lower("toolCalls", "unavailable", timelineOk ? "The timeline has no steps for this turn." : "The timeline could not be read either: recording is off or the turn is unknown.");
    }
  }

  // 4. Messages.
  let lastReply: string | null = null;
  for (const event of events) {
    if (event.kind !== "assistant_message") continue;
    const parts: string[] = [];
    for (const message of Array.isArray(event.data.messages) ? event.data.messages : [])
      for (const part of Array.isArray(obj(message).content) ? obj(message).content as unknown[] : []) {
        const value = text(obj(part).text);
        if (value) parts.push(value);
      }
    if (parts.length) lastReply = parts.join("");
  }
  const input = has("user_input") ? text(first?.input) : null;
  const finalOutput = live.result ? live.result.finalOutput : lastReply;
  if (first === null) {
    if (live.result) lower("messages", "partial", `${NO_EVIDENCE} Only the final reply from the run result is known.`);
    else lower("messages", "unavailable", NO_EVIDENCE);
  } else {
    const nothing = !has("user_input") && !has("assistant_output") && !live.result;
    if (!has("user_input")) lower("messages", nothing ? "unavailable" : "partial", "The request text is not recorded (evidence.userInput is off).");
    else if (input === null) lower("messages", "partial", "The request text was not returned; it may have exceeded the size limit.");
    if (!has("assistant_output")) lower("messages", nothing ? "unavailable" : "partial", "The agent's replies are not recorded (evidence.assistantOutput is off).");
  }

  // 5. Usage and time. Reviewer calls are kept apart: they share the agent's call limit.
  const usage = { agent: tokens(), reviewer: tokens(), other: tokens() };
  let wallMs: number | null = null;
  try {
    const body = (await source.summary(q)).summary;
    wallMs = body.wall_elapsed_us === null ? null : Math.round(body.wall_elapsed_us / 1000);
    let unknown = false;
    for (const group of body.models) {
      const bucket = group.purpose === "main" ? usage.agent : group.purpose === "auto_approver" ? usage.reviewer : usage.other;
      bucket.calls += group.calls;
      unknown = add(bucket, group.usage) || unknown;
    }
    if (unknown) lower("usage", "partial", "Some model calls did not report token usage, so the totals are a lower bound.");
    if (body.coverage.scan_truncated || body.coverage.group_truncated) lower("usage", "partial", "The engine truncated the usage summary for this turn.");
  } catch {
    lower("usage", "unavailable", "The usage summary could not be read: recording is off or the turn is unknown.");
  }

  // 6. What only the live run shows.
  const limit: RunLimit | null = live.result?.limitReached ? { reached: true, reason: live.result.limitReached.reason }
    : live.observer?.limit ?? (live.result ? { reached: false, reason: null } : null);
  if (!limit) lower("limit", "unavailable", "Stored evidence does not say whether a limit stopped the run. Pass the run result or a RunObserver that watched it.");
  if (!live.observer) lower("approvals", "unavailable", "Approval decisions exist only in the live run and are not stored. Pass a RunObserver that watched it.");
  else if (!live.observer.sawStart) lower("approvals", "partial", "The observer did not see the start of the turn, so earlier decisions may be missing.");

  const configuration = obj(first?.configuration);
  const digest = text(configuration.bundle_digest);
  return {
    schemaVersion: 1,
    sessionId: q.sessionId,
    turnId: q.turnId,
    status: live.result?.status ?? text(first?.turn_status),
    limit,
    input,
    finalOutput,
    steps,
    approvals: live.observer ? [...live.observer.approvals] : [],
    usage,
    wallMs,
    config: digest === null ? null : { agent: text(configuration.agent) ?? "", model: text(configuration.model) ?? "", bundleDigest: digest, toolSchemaDigest: text(configuration.tool_schema_digest) ?? "" },
    coverage,
    coverageReasons,
  };
}

function tokens(): RunTokens { return { calls: 0, input: null, output: null }; }
/** Adds a group's totals; returns true when some calls reported no usage. */
function add(bucket: RunTokens, usage: Usage | null): boolean {
  if (!usage) return true;
  if (usage.input.total !== null) bucket.input = (bucket.input ?? 0) + usage.input.total;
  if (usage.output.total !== null) bucket.output = (bucket.output ?? 0) + usage.output.total;
  return usage.input.unknown > 0 || usage.output.unknown > 0;
}
