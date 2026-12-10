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
  coverage: {
    messages: RunCoverage;
    /** Tool names, order and outcomes. */
    toolCalls: RunCoverage;
    /** Tool arguments and results. */
    toolContent: RunCoverage;
    approvals: RunCoverage;
    usage: RunCoverage;
    limit: RunCoverage;
  };
  /** Why a part is partial or unavailable, in plain words. */
  notes: string[];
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
  observe(event: RunEvent): void {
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
  const notes: string[] = [];
  const q = { sessionId: query.sessionId, turnId: query.turnId };

  // 1. Evidence: request, replies, tool calls with content. Paged by event ID.
  const events: { event_id: number; kind: string; data: Dict }[] = [];
  let first: Dict | null = null;
  let omitted = 0;
  let evidenceCut = false;
  try {
    let after = 0;
    for (let page = 0; ; page++) {
      if (page === maxPages) { evidenceCut = true; notes.push(`Evidence stopped after ${maxPages} pages.`); break; }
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
    notes.push("Evidence is not available: recording or its evidence option is off, or the turn is unknown.");
  }
  const captured = obj(obj(first?.coverage).captured_fields);
  const has = (field: string): boolean => first !== null && captured[field] === true;
  if (omitted > 0) notes.push(`${omitted} evidence item(s) were left out because they exceeded the size limit.`);

  // 2. Timeline: span IDs, and tool names and outcomes when evidence is off. Paged by cursor.
  const trace: TraceStep[] = [];
  let timelineOk = true;
  try {
    let after = 0;
    for (let page = 0; ; page++) {
      if (page === maxPages) { timelineOk = false; notes.push(`Timeline stopped after ${maxPages} pages.`); break; }
      const body = await source.timeline({ ...q, after, limit: 200 });
      for (const item of body.page.steps) trace.push(item.step);
      const next = body.page.next;
      if (next === null || next <= after) break;
      after = next;
    }
  } catch {
    timelineOk = false;
    notes.push("Timeline is not available: recording is off or the turn is unknown.");
  }
  const toolSpans = new Map<string, TraceStep>();
  for (const step of trace) {
    const hash = text((step as unknown as Dict).action_hash);
    if (step.operation === "tool.execute" && hash) toolSpans.set(hash, step);
  }

  // 3. Steps. One per call ID, in the order the calls first appear.
  const steps: RunStep[] = [];
  let toolCalls: RunCoverage;
  if (first !== null && (has("tool_arguments") || has("tool_results"))) {
    const byCall = new Map<string, RunStep>();
    for (const event of events) {
      if (event.kind !== "tool_started" && event.kind !== "tool_finished") continue;
      const callId = text(event.data.call_id);
      if (!callId) continue;
      let step = byCall.get(callId);
      if (!step) {
        const span = toolSpans.get(actionHash(callId));
        step = { id: `tool:${callId}`, callId, tool: text(event.data.name), outcome: "unknown", executed: null, spanId: span?.span_id ?? null };
        if (span && span.outcome !== "ok") step.outcome = "error";
        if (span && span.outcome === "ok") { step.outcome = "ok"; step.executed = true; }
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
    // Finished events carry the outcome of every call, denied ones included. Without them a
    // denied call is invisible here, because it has no started event.
    toolCalls = has("tool_results") && omitted === 0 && !evidenceCut ? "complete" : "partial";
    if (!has("tool_results")) notes.push("Tool results are not captured, so a denied call cannot be listed.");
  } else if (timelineOk && trace.length > 0) {
    let n = 0;
    for (const step of trace) {
      if (step.operation === "tool.execute")
        steps.push({ id: `span:${step.span_id}`, callId: null, tool: step.tool, outcome: step.outcome === "ok" ? "ok" : "error", executed: true, spanId: step.span_id });
      else if (step.operation === "policy.review" && step.outcome === "denied")
        steps.push({ id: `span:${step.span_id}`, callId: null, tool: null, outcome: "denied", executed: false, spanId: null });
      else continue;
      n++;
    }
    toolCalls = "partial";
    notes.push(`Tool calls come from the timeline (${n} found): names and outcomes only, no call IDs, no tool name for a denied call.`);
  } else {
    toolCalls = "unavailable";
  }
  const toolContent: RunCoverage = !has("tool_arguments") && !has("tool_results") ? "unavailable"
    : has("tool_arguments") && has("tool_results") && omitted === 0 && !evidenceCut ? "complete" : "partial";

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
  const messages: RunCoverage = has("user_input") && has("assistant_output") && omitted === 0 && input !== null ? "complete"
    : input !== null || finalOutput !== null || has("assistant_output") ? "partial" : "unavailable";

  // 5. Usage and time. Reviewer calls are kept apart: they share the agent's call limit.
  const usage = { agent: tokens(), reviewer: tokens(), other: tokens() };
  let wallMs: number | null = null;
  let usageCoverage: RunCoverage = "unavailable";
  try {
    const body = (await source.summary(q)).summary;
    wallMs = body.wall_elapsed_us === null ? null : Math.round(body.wall_elapsed_us / 1000);
    let unknown = false;
    for (const group of body.models) {
      const bucket = group.purpose === "main" ? usage.agent : group.purpose === "auto_approver" ? usage.reviewer : usage.other;
      bucket.calls += group.calls;
      unknown = add(bucket, group.usage) || unknown;
    }
    usageCoverage = unknown || body.coverage.scan_truncated || body.coverage.group_truncated ? "partial" : "complete";
    if (usageCoverage === "partial") notes.push("Some model calls did not report token usage, or the summary was truncated.");
  } catch {
    notes.push("Usage is not available: recording is off or the turn is unknown.");
  }

  // 6. What only the live run shows.
  const limit: RunLimit | null = live.result?.limitReached ? { reached: true, reason: live.result.limitReached.reason }
    : live.observer?.limit ?? (live.result ? { reached: false, reason: null } : null);
  if (!limit) notes.push("Whether the run was cut off by a limit is not known: pass the run result or a RunObserver.");
  if (!live.observer) notes.push("Approval decisions are not known: they are only in the live run. Pass a RunObserver.");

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
    coverage: { messages, toolCalls, toolContent, approvals: live.observer ? "complete" : "unavailable", usage: usageCoverage, limit: limit ? "complete" : "unavailable" },
    notes,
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
