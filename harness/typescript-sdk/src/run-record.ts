/**
 * One object describing a finished turn, for evals.
 *
 * Reads only what the SDK already records: `evidence()` for the request, replies and tool
 * calls, `timeline()` for span IDs (and tool names when evidence is off), `summary()` for
 * usage and time. Approval decisions and the limit flag exist only in the live run, so they
 * come from a `RunObserver` and the `RunResult`.
 *
 * Every part carries a coverage label and, when it is not complete, the reasons. Missing
 * data is reported as missing, never as "nothing happened".
 *
 * Content in a record (request, replies, tool arguments and results, approval reasons) is
 * untrusted text written by users, models and tools. Do not treat it as instructions, and
 * take care where a record is stored or sent: use `omit` to leave content out.
 */
import { createHash } from "node:crypto";
import { HarnessError, type ApprovalDecision, type ProviderDiagnostic, type RunEvent, type RunResult } from "./types.js";
import type { Measure, Summary, Timeline, TraceQuery, TraceStep, Usage } from "./observability.js";

export type RunCoverage = "complete" | "partial" | "unavailable";
/**
 * The parts of a record that carry a coverage label.
 * `toolCalls` is tool names, order and outcomes; `toolContent` is arguments and results.
 * `subAgents` is the runs of sub-agents this run started: their calls are in `subRuns`, not in `steps`.
 */
export type RunPart = "messages" | "toolCalls" | "toolContent" | "approvals" | "usage" | "limit" | "subAgents";
/** `denied`: an approval decision stopped it. `not_run`: something else stopped it, such as a turn limit. */
export type RunStepOutcome = "ok" | "error" | "denied" | "not_run" | "unknown";

/** One tool call. `arguments` and `result` are absent when they were not captured. */
export interface RunStep {
  /** Stable within the record; scorers cite it as evidence. */
  id: string;
  callId: string | null;
  /** The name the model called, such as `files__list_files`. Null only for a denied call seen in the timeline alone. */
  tool: string | null;
  /** The registered name, such as `files.list_files`. Known only from the live run. */
  qualifiedTool: string | null;
  arguments?: unknown;
  result?: unknown;
  outcome: RunStepOutcome;
  executed: boolean | null;
  /** Timeline span of the tool step, for attaching a score to it. */
  spanId: string | null;
  durationMs: number | null;
  /** Position in the turn: replies and steps sort together by this. Null for a step taken from the timeline. */
  eventId: number | null;
}
export interface RunReply { id: string; eventId: number; text: string }
export interface RunApproval extends ApprovalDecision {
  id: string;
  /** The step this decision was about, when that call is in `steps`. */
  stepId: string | null;
}
export interface RunTokens { calls: number; input: number | null; output: number | null; cacheRead: number | null; reasoning: number | null }
export interface RunLimit { reached: boolean; reason: string | null }
export interface RunFailure { message: string | null; providerError: ProviderDiagnostic | null }
export interface RunRecord {
  schemaVersion: 1;
  /** SHA-256 of the rest of the record, so a verdict can name exactly what it judged. */
  digest: string;
  sessionId: string;
  turnId: string;
  /** The sub-agent's name when this is the record of a sub-agent's run; null for the main run. */
  agentId: string | null;
  status: string | null;
  /** Null when not known. `status: "completed"` with `limit.reached` is a cut-off run. */
  limit: RunLimit | null;
  /** Set when the run failed, so a provider outage is not scored as the agent's mistake. */
  failure: RunFailure | null;
  input: string | null;
  /** Every reply with text, in order. */
  replies: RunReply[];
  finalOutput: string | null;
  steps: RunStep[];
  /**
   * One record per run of a sub-agent that this run started, at any depth. A sub-agent's
   * tool calls, approvals and tokens are here and nowhere else in the record.
   */
  subRuns: RunRecord[];
  approvals: RunApproval[];
  usage: { agent: RunTokens; reviewer: RunTokens; other: RunTokens };
  /** Includes time spent waiting for a person to answer. */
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
  /** The runs of sub-agents a turn started, from stored data. Optional: without it only a RunObserver can find them. */
  children?(q: TraceQuery): Promise<{ children?: unknown }>;
}

/** What an observer saw of one turn of one session. */
export interface ObservedTurn {
  approvals: ApprovalDecision[];
  limit: RunLimit | null;
  /** False when the observer was attached after the turn began, so early decisions may be missing. */
  sawStart: boolean;
  /** Call ID to registered tool name. */
  tools: Map<string, string>;
  /** The engine's own words for why the turn failed, when it did. */
  error: string | null;
  agentId: string | null;
  /** Runs of sub-agents that happened inside this turn. */
  children: { sessionId: string; turnId: string; agentId: string | null }[];
}

/**
 * Collects what only the live run shows. Call `observe` for every item of `events()`.
 *
 * It keeps each turn of each session apart, so one observer can watch several turns. Runs
 * of sub-agents are remembered under the turn that started them, and become `subRuns`. The stream of a turn can
 * begin with a late event of the previous turn, so take the turn ID from `turnId()` after
 * the stream ends, not from the first event.
 *
 * ```ts
 * const seen = new RunObserver();
 * const run = await session.send(text);
 * for await (const event of run.events()) seen.observe(event);
 * const result = await run.result();
 * const record = await buildRunRecord(harness.observability, { sessionId, turnId: seen.turnId(sessionId)! }, { result, observer: seen });
 * ```
 */
export class RunObserver {
  private readonly turns = new Map<string, ObservedTurn>();
  private readonly latest = new Map<string, string>();
  observe(event: RunEvent): void {
    const sessionId = text(event.sessionId) ?? text(event.event?.session_id);
    if (!sessionId) return;
    const turnId = text(event.event?.turn_id) ?? this.latest.get(sessionId);
    if (!turnId) return;
    if (text(event.event?.turn_id)) this.latest.set(sessionId, turnId);
    const key = `${sessionId}\n${turnId}`;
    let turn = this.turns.get(key);
    if (!turn) {
      this.turns.set(key, turn = { approvals: [], limit: null, sawStart: false, tools: new Map(), error: null, agentId: text(event.agentId), children: [] });
      // A sub-agent's events arrive in its parent's stream, marked with the parent's session.
      const parent = text(event.parentSessionId);
      const parentTurn = parent && parent !== sessionId ? this.turns.get(`${parent}\n${this.latest.get(parent)}`) : undefined;
      parentTurn?.children.push({ sessionId, turnId, agentId: text(event.agentId) });
    }
    const type = event.event?.type;
    if (typeof type === "string" && type.startsWith("turn_")) turn.error = text(obj(event.event.data).error) ?? turn.error;
    if (type === "turn_accepted" || type === "turn_started") turn.sawStart = true;
    if (type === "turn_completed") {
      const data = obj(event.event.data);
      turn.limit = { reached: data.limited === true, reason: text(data.stop_reason) };
    }
    const decision = event.approvalDecision;
    if (decision && !turn.approvals.some(a => a.interactionId === decision.interactionId && a.origin === decision.origin && a.verdict === decision.verdict))
      turn.approvals.push(decision);
    const summary = event.summary;
    if (summary?.type === "tool_started" && summary.callId && summary.qualifiedName) turn.tools.set(summary.callId, summary.qualifiedName);
  }
  /** The newest turn seen for a session. */
  turnId(sessionId: string): string | undefined { return this.latest.get(sessionId); }
  seen(sessionId: string, turnId: string): ObservedTurn | undefined { return this.turns.get(`${sessionId}\n${turnId}`); }
}

export interface RunRecordLive {
  result?: RunResult;
  observer?: RunObserver;
  /** Upper bound on reads of evidence and of the timeline, each. Default 500. */
  maxReads?: number;
  /**
   * Copy the final reply from the run result when it is not in the recorded evidence.
   * Off by default: that copy is not redacted, and it bypasses a recording policy that
   * leaves replies out.
   */
  useLiveReply?: boolean;
  /** Leave content out of the record. The part is then labelled unavailable. */
  omit?: ("messages" | "toolContent")[];
}

type Dict = Record<string, unknown>;
type Ev = { event_id: number; kind: string; data: Dict };
const obj = (v: unknown): Dict => (v !== null && typeof v === "object" && !Array.isArray(v) ? v as Dict : {});
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const actionHash = (callId: string): string => createHash("sha256").update(callId).digest("hex");
const spanOutcome = (outcome: string): RunStepOutcome => outcome === "ok" ? "ok" : outcome === "denied" ? "denied" : outcome === "error" || outcome === "failed" ? "error" : "unknown";
const ID = /^[a-zA-Z0-9_-]{1,80}$/;
const ENDED = new Set(["turn_completed", "turn_failed", "turn_cancelled"]);
/** Tools through which an agent starts or talks to a sub-agent. */
const SUB_AGENT_TOOLS = new Set(["create_sub_agent", "send_message", "wait_agent"]);

/**
 * A read the engine refuses (recording off, unknown turn) means the data is unavailable.
 * Anything else, such as a closed or crashed engine, is a real failure and is rethrown.
 */
async function tolerant<T>(read: () => Promise<T>): Promise<T | null> {
  try { return await read(); } catch (e) { if (obj(e).code === "Remote") return null; throw e; }
}

/**
 * Build the record of one finished turn.
 *
 * Does not throw when recordings are missing; see `coverage`. Throws for invalid IDs and
 * for a failed engine.
 */
export async function buildRunRecord(source: RunRecordSource, query: { sessionId: string; turnId: string }, live: RunRecordLive = {}): Promise<RunRecord> {
  return build(source, query, live, null);
}

/** `child` is set when building the record of a sub-agent's run, which is never given sub-runs of its own. */
async function build(source: RunRecordSource, query: { sessionId: string; turnId: string }, live: RunRecordLive, child: { agentId: string | null } | null): Promise<RunRecord> {
  if (typeof query?.sessionId !== "string" || typeof query.turnId !== "string" || !ID.test(query.sessionId) || !ID.test(query.turnId))
    throw new HarnessError("InvalidInput", "buildRunRecord needs the session ID and the turn ID of a finished turn");
  const maxReads = live.maxReads ?? 500;
  const q = { sessionId: query.sessionId, turnId: query.turnId };
  const coverage: Record<RunPart, RunCoverage> = { messages: "complete", toolCalls: "complete", toolContent: "complete", approvals: "complete", usage: "complete", limit: "complete", subAgents: "complete" };
  const coverageReasons: Record<RunPart, string[]> = { messages: [], toolCalls: [], toolContent: [], approvals: [], usage: [], limit: [], subAgents: [] };
  /** Lowers a part and records why. `unavailable` is never raised back to `partial`. */
  const lower = (part: RunPart, to: "partial" | "unavailable", reason: string): void => {
    if (coverage[part] !== "unavailable") coverage[part] = to;
    if (!coverageReasons[part].includes(reason)) coverageReasons[part].push(reason);
  };
  const contentParts: RunPart[] = ["messages", "toolCalls", "toolContent"];

  // 1. Evidence: request, replies, tool calls with content.
  // The engine gives each read a size budget and drops what does not fit, without saying
  // which items. A read that starts later gets a fresh budget, so after a read that dropped
  // something, step forward one delivered event at a time until nothing is dropped.
  const byId = new Map<number, Ev>();
  let first: Dict | null = null;
  let sizeLimited = false;
  let evidenceCut = false;
  for (let after = 0, reads = 0; ; reads++) {
    if (reads === maxReads) { evidenceCut = true; break; }
    const body = await tolerant(() => source.evidence({ ...q, afterEventId: after }));
    if (body === null) { if (first !== null) evidenceCut = true; break; }
    first ??= body;
    let step: number | undefined;
    for (const e of Array.isArray(body.events) ? body.events : []) {
      const event = obj(e);
      if (typeof event.event_id !== "number" || typeof event.kind !== "string") continue;
      byId.set(event.event_id, { event_id: event.event_id, kind: event.kind, data: obj(event.data) });
      if (event.event_id > after && (step === undefined || event.event_id < step)) step = event.event_id;
    }
    if ((Number(obj(body.coverage).omitted_for_size) || 0) > 0) {
      sizeLimited = true;
      if (step !== undefined) { after = step; continue; }
    }
    const next = body.next_event_id;
    if (typeof next !== "number" || next <= after) break;
    after = next;
  }
  const events = [...byId.values()].sort((a, b) => a.event_id - b.event_id);
  const captured = obj(obj(first?.coverage).captured_fields);
  const has = (field: string): boolean => first !== null && captured[field] === true;
  const maxBytes = typeof captured.max_bytes === "number" ? ` (evidence.maxBytes = ${captured.max_bytes})` : "";
  const NO_EVIDENCE = "The engine refused to return evidence: recording or its evidence option is off, or the turn is unknown. It does not say which.";
  if (evidenceCut) for (const part of contentParts)
    lower(part, "partial", `Reading stopped after ${maxReads} reads of evidence; later events are missing.`);

  // 2. Timeline: span IDs and durations, and tool names and outcomes when evidence is off.
  const trace: TraceStep[] = [];
  let timelineOk = true;
  let timelineCut = false;
  for (let after = 0, reads = 0; ; reads++) {
    if (reads === maxReads) { timelineCut = true; break; }
    const body = await tolerant(() => source.timeline({ ...q, after, limit: 200 }));
    if (body === null) { timelineOk = false; break; }
    for (const item of body.page.steps) trace.push(item.step);
    const next = body.page.next;
    if (next === null || next <= after) break;
    after = next;
  }
  // A call that waits (for a sub-agent, say) has two spans with one fingerprint: keep the last
  // one for its outcome and the first one's place for its order.
  const toolSpans = new Map<string, TraceStep>();
  const spanAt = new Map<string, number>();
  trace.forEach((step, index) => {
    const hash = text((step as unknown as Dict).action_hash);
    if (step.operation !== "tool.execute" || !hash) return;
    toolSpans.set(hash, step);
    if (!spanAt.has(hash)) spanAt.set(hash, index);
  });
  const ms = (step: TraceStep): number | null => step.duration_us == null ? null : Math.round(step.duration_us / 1000);
  const seen = live.observer?.seen(q.sessionId, q.turnId);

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
        step = {
          id: `tool:${callId}`, callId, tool: text(event.data.name), qualifiedTool: seen?.tools.get(callId) ?? null,
          outcome: span ? spanOutcome(span.outcome) : "unknown", executed: span ? true : null,
          spanId: span?.span_id ?? null, durationMs: span ? ms(span) : null, eventId: event.event_id,
        };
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
    // Tools the engine runs itself, such as create_sub_agent, are in the timeline and not in
    // evidence. Add them in their place: after the recorded call that precedes them there.
    const inEvidence = new Set(steps.map(s => actionHash(s.callId!)));
    const extra = [...toolSpans].filter(([hash]) => !inEvidence.has(hash));
    if (extra.length) {
      let at = -1;
      const placed = steps.map((step, n) => ({ step, at: at = spanAt.get(actionHash(step.callId!)) ?? at, n }));
      for (const [hash, span] of extra) placed.push({
        step: { id: `span:${span.span_id}`, callId: null, tool: span.tool, qualifiedTool: null, outcome: spanOutcome(span.outcome), executed: true, spanId: span.span_id, durationMs: ms(span), eventId: null },
        at: spanAt.get(hash)!, n: -1,
      });
      placed.sort((a, b) => a.at - b.at || a.n - b.n);
      steps.splice(0, steps.length, ...placed.map(p => p.step));
      lower("toolContent", "partial", `${extra.length} call(s) to tools the engine runs itself (${[...new Set(extra.map(([, span]) => span.tool ?? "unnamed"))].join(", ")}) are known from the timeline only, without arguments or results.`);
    }
    // A call that did not run has a finished event and no started event. Without results it is invisible.
    if (!has("tool_results")) {
      lower("toolCalls", "partial", "Tool results are not recorded (evidence.toolResults is off), so a denied call cannot be listed.");
      lower("toolContent", "partial", "Tool results are not recorded (evidence.toolResults is off).");
    }
    if (!has("tool_arguments")) lower("toolContent", "partial", "Tool arguments are not recorded (evidence.toolArguments is off).");
    const tooLarge = sizeLimited ? `Each is larger than the size limit on its own${maxBytes}, or was withheld by the engine.` : "The engine withholds content it blocked.";
    const noOutcome = steps.filter(s => s.outcome === "unknown").length;
    if (noOutcome) lower("toolCalls", "partial", `${noOutcome} call(s) have no recorded outcome.`);
    if (has("tool_results")) {
      const noResult = steps.filter(s => !("result" in s)).length;
      if (noResult) lower("toolContent", "partial", `${noResult} call(s) have no recorded result. ${tooLarge}`);
    }
    if (has("tool_arguments")) {
      const notRun = steps.filter(s => !("arguments" in s) && (s.outcome === "denied" || s.outcome === "not_run")).length;
      const other = steps.filter(s => !("arguments" in s)).length - notRun;
      if (notRun) lower("toolContent", "partial", `${notRun} call(s) that did not run have no recorded arguments. The engine does not keep the arguments of a call it denied or stopped.`);
      if (other) lower("toolContent", "partial", `${other} call(s) have no recorded arguments. ${tooLarge}`);
    }
  } else {
    const why = first === null ? NO_EVIDENCE : "Neither tool arguments nor tool results are recorded (evidence.toolArguments and evidence.toolResults are off).";
    lower("toolContent", "unavailable", why);
    if (timelineOk && trace.length > 0) {
      trace.forEach((first, index) => {
        const hash = text((first as unknown as Dict).action_hash);
        if (first.operation === "tool.execute" && hash && spanAt.get(hash) !== index) return;
        const step = first.operation === "tool.execute" && hash ? toolSpans.get(hash)! : first;
        const base = { id: `span:${step.span_id}`, callId: null, qualifiedTool: null, durationMs: ms(step), eventId: null };
        if (step.operation === "tool.execute") steps.push({ ...base, tool: step.tool, outcome: spanOutcome(step.outcome), executed: true, spanId: step.span_id });
        else if (step.operation === "policy.review" && step.outcome === "denied") steps.push({ ...base, tool: null, outcome: "denied", executed: false, spanId: null });
      });
      lower("toolCalls", "partial", why);
      lower("toolCalls", "partial", "Tool calls are taken from the timeline instead: names and outcomes only, no call IDs, no tool name for a call the reviewer denied, and a call a person denied is not listed.");
      if (timelineCut) lower("toolCalls", "partial", `Reading stopped after ${maxReads} reads of the timeline; later steps are missing.`);
    } else {
      lower("toolCalls", "unavailable", why);
      lower("toolCalls", "unavailable", timelineOk ? "The timeline has no steps for this turn." : "The engine refused to return the timeline as well: recording is off or the turn is unknown.");
    }
  }

  // 4. How the turn ended.
  let endStatus: string | null = null;
  let ended = false;
  let unknownOutcomes = 0;
  for (const event of events) {
    if (!event.kind.startsWith("turn_")) continue;
    endStatus = text(event.data.status) ?? endStatus;
    if (ENDED.has(event.kind)) ended = true;
    if (event.kind === "turn_recovered") unknownOutcomes += Number(event.data.outcome_unknown_count) || 0;
  }
  if (unknownOutcomes) lower("toolCalls", "partial", `After a crash recovery, ${unknownOutcomes} tool outcome(s) are unknown: the tool may or may not have run.`);
  const status = live.result?.status ?? endStatus ?? text(first?.turn_status);
  // The run result says only "failed"; the live stream carries the engine's reason.
  const result = live.result;
  const why = seen?.error ?? (result?.failure && result.failure !== "failed" ? result.failure : null) ?? result?.failure ?? null;
  const failure: RunFailure | null = status === "failed" || why !== null || result?.providerError !== undefined
    ? { message: why, providerError: result?.providerError ?? null } : null;
  if (status === "failed" && !failure?.providerError)
    lower("toolCalls", "partial", `The run failed${why && why !== "failed" ? ` (${why})` : ""}. A tool call the model asked for at that moment, such as a call to a tool the agent does not have, is not recorded.`);
  const open = live.result ? live.result.status === "interrupted" : first !== null && !ended;
  if (open) for (const part of ["messages", "toolCalls"] as RunPart[])
    lower(part, "partial", live.result ? "The run is waiting for an answer. The record covers it only up to this point." : "The turn has no recorded end: it may still be running or waiting for an answer.");

  // 5. Messages. The recorded copies are redacted by the engine; the run result is not.
  const replies: RunReply[] = [];
  for (const event of events) {
    if (event.kind !== "assistant_message") continue;
    const parts: string[] = [];
    for (const message of Array.isArray(event.data.messages) ? event.data.messages : [])
      for (const part of Array.isArray(obj(message).content) ? obj(message).content as unknown[] : []) {
        const value = text(obj(part).text);
        if (value) parts.push(value);
      }
    if (parts.length) replies.push({ id: `reply:${event.event_id}`, eventId: event.event_id, text: parts.join("") });
  }
  const lastTool = Math.max(0, ...steps.map(s => s.eventId ?? 0));
  const last = replies.at(-1);
  let finalOutput = last && last.eventId > lastTool ? last.text : null;
  const liveReply = live.result?.finalOutput ?? null;
  let input = has("user_input") ? text(first?.input) : null;
  if (first === null) lower("messages", "unavailable", NO_EVIDENCE);
  else {
    if (!has("user_input")) lower("messages", "partial", "The request text is not recorded (evidence.userInput is off).");
    else if (input === null) lower("messages", "partial", obj(first.coverage).input_available === false
      ? "The engine returns the request text only for the session's latest turn, and this is an earlier one."
      : `The request text is larger than the size limit${maxBytes}.`);
    if (!has("assistant_output")) lower("messages", !has("user_input") ? "unavailable" : "partial", "The agent's replies are not recorded (evidence.assistantOutput is off).");
    else if (finalOutput === null && liveReply !== null)
      lower("messages", "partial", sizeLimited ? `The run returned a final reply that is not in the recorded evidence: it is larger than the size limit on its own${maxBytes}.` : "The run returned a final reply that is not in the recorded evidence.");
    else if (sizeLimited && !live.result)
      lower("messages", "partial", `Some items were over the size limit${maxBytes} and were read again in smaller pieces. A reply larger than the limit on its own cannot be read, so one may be missing. Pass the run result to check.`);
  }
  if (finalOutput === null && liveReply !== null) {
    if (live.useLiveReply) {
      finalOutput = liveReply;
      lower("messages", "partial", "The final reply was copied from the run result. It is not redacted.");
    } else lower("messages", "partial", "The run result has a final reply that was left out because it is not redacted. Set useLiveReply to copy it.");
  }

  // 6. Usage and time. Reviewer calls are kept apart: they share the agent's call limit.
  const usage = { agent: tokens(), reviewer: tokens(), other: tokens() };
  let wallMs: number | null = null;
  const summary = (await tolerant(() => source.summary(q)))?.summary;
  if (!summary) lower("usage", "unavailable", "The engine refused to return the usage summary: recording is off or the turn is unknown.");
  else {
    wallMs = summary.wall_elapsed_us === null ? null : Math.round(summary.wall_elapsed_us / 1000);
    let unknown = false;
    for (const group of summary.models) {
      const bucket = group.purpose === "main" ? usage.agent : group.purpose === "auto_approver" ? usage.reviewer : usage.other;
      bucket.calls += group.calls;
      unknown = add(bucket, group.usage) || unknown;
    }
    if (unknown) lower("usage", "partial", "Some model calls did not report token usage, so the totals are a lower bound.");
    if (summary.coverage.scan_truncated || summary.coverage.group_truncated) lower("usage", "partial", "The engine truncated the usage summary for this turn.");
  }

  // 7. What only the live run shows.
  const limit: RunLimit | null = live.result?.limitReached ? { reached: true, reason: live.result.limitReached.reason }
    : seen?.limit ?? (live.result ? { reached: false, reason: null } : null);
  if (!limit) lower("limit", "unavailable", "Stored evidence does not say whether a limit stopped the run. Pass the run result or a RunObserver that watched it.");
  if (!live.observer) lower("approvals", "unavailable", "Approval decisions exist only in the live run and are not stored. Pass a RunObserver that watched it.");
  else if (!seen) lower("approvals", "unavailable", "The observer saw no events of this turn.");
  else if (!seen.sawStart) lower("approvals", "partial", "The observer did not see the start of the turn, so earlier decisions may be missing.");
  const stepIds = new Set(steps.map(s => s.id));
  const approvals: RunApproval[] = (seen?.approvals ?? []).map((decision, n) =>
    ({ ...decision, id: `approval:${n + 1}`, stepId: stepIds.has(`tool:${decision.callId}`) ? `tool:${decision.callId}` : null }));

  // 8. Content left out on request.
  if (live.omit?.includes("toolContent")) {
    for (const step of steps) { delete step.arguments; delete step.result; }
    lower("toolContent", "unavailable", "Left out on request (omit).");
  }
  if (live.omit?.includes("messages")) {
    input = null; finalOutput = null; replies.length = 0;
    lower("messages", "unavailable", "Left out on request (omit).");
  }

  // 9. Sub-agents. The engine stores which runs a turn started (`children()`), with the first turn of each.
  // The live stream shows the same runs, and also later turns of a sub-agent that was sent more work.
  const subRuns: RunRecord[] = [];
  if (!child) {
    const runs = new Map<string, { sessionId: string; turnId: string; agentId: string | null }>();
    const stored = source.children ? await tolerant(() => source.children!({ ...q, after: 0, limit: 200 })) : null;
    for (const item of Array.isArray(stored?.children) ? stored.children : []) {
      const link = obj(item), sessionId = text(link.child_session_id), turnId = text(link.child_turn_id), agentId = text(link.agent_id);
      if (sessionId && turnId && ID.test(sessionId) && ID.test(turnId)) runs.set(`${sessionId}\n${turnId}`, { sessionId, turnId, agentId });
      else lower("subAgents", "partial", `Sub-agent ${agentId ?? sessionId ?? "(unnamed)"} was started, but no turn of it is recorded.`);
    }
    for (const run of seen?.children ?? []) if (!runs.has(`${run.sessionId}\n${run.turnId}`)) runs.set(`${run.sessionId}\n${run.turnId}`, run);
    for (const run of runs.values())
      subRuns.push(await build(source, { sessionId: run.sessionId, turnId: run.turnId }, { observer: live.observer, maxReads: live.maxReads, omit: live.omit }, { agentId: run.agentId }));
    const used = [...new Set(steps.map(s => s.tool).filter((tool): tool is string => tool !== null && SUB_AGENT_TOOLS.has(tool)))];
    if (!stored && !seen) {
      if (used.length) lower("subAgents", "unavailable", `This run used sub-agents (${used.join(", ")}), but the engine did not return the list of their runs (children()) and no RunObserver watched the run.`);
      else if (coverage.toolCalls !== "complete") lower("subAgents", "partial", "Whether this run started sub-agents is not known, because its list of tool calls is incomplete.");
    } else if (!stored && seen && !seen.sawStart) {
      lower("subAgents", "partial", "The observer did not see the start of the turn, so sub-agents started earlier may be missing.");
    } else if (stored && !seen && used.includes("send_message")) {
      lower("subAgents", "partial", "A sub-agent was sent more work (send_message). Stored data lists only the first turn of each sub-agent; later turns are found only by a RunObserver that watched the run.");
    }
    for (const run of subRuns) {
      const name = run.agentId ?? run.sessionId;
      if (run.coverage.toolCalls !== "complete") lower("subAgents", "partial", `Sub-agent ${name}: ${run.coverageReasons.toolCalls[0] ?? "its list of tool calls is incomplete."}`);
      if (run.coverage.usage !== "complete") lower("subAgents", "partial", `Sub-agent ${name}: ${run.coverageReasons.usage[0] ?? "its usage is incomplete."}`);
    }
  }

  const configuration = obj(first?.configuration);
  const bundle = text(configuration.bundle_digest);
  const record: Omit<RunRecord, "digest"> = {
    schemaVersion: 1,
    sessionId: q.sessionId,
    turnId: q.turnId,
    agentId: child ? child.agentId : seen?.agentId ?? null,
    status,
    limit,
    failure,
    input,
    replies,
    finalOutput,
    steps,
    subRuns,
    approvals,
    usage,
    wallMs,
    config: bundle === null ? null : { agent: text(configuration.agent) ?? "", model: text(configuration.model) ?? "", bundleDigest: bundle, toolSchemaDigest: text(configuration.tool_schema_digest) ?? "" },
    coverage,
    coverageReasons,
  };
  const { schemaVersion, ...rest } = record;
  return { schemaVersion, digest: createHash("sha256").update(JSON.stringify(record)).digest("hex"), ...rest };
}

/** The fingerprint a record should carry. It differs from `record.digest` when the record was changed after it was built. */
export function runRecordDigest(record: RunRecord): string {
  // A record from the engine carries the engine's digest and is frozen, so it cannot have changed.
  if (ENGINE_BUILT.has(record)) return record.digest;
  const { digest: _, ...rest } = record;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

function tokens(): RunTokens { return { calls: 0, input: null, output: null, cacheRead: null, reasoning: null }; }
/** Adds a group's totals; returns true when some calls reported no input or output usage. */
function add(bucket: RunTokens, usage: Usage | null): boolean {
  if (!usage) return true;
  const sum = (current: number | null, measure: Measure): number | null => measure.total === null ? current : (current ?? 0) + measure.total;
  bucket.input = sum(bucket.input, usage.input);
  bucket.output = sum(bucket.output, usage.output);
  bucket.cacheRead = sum(bucket.cacheRead, usage.cache_read);
  bucket.reasoning = sum(bucket.reasoning, usage.reasoning);
  return usage.input.unknown > 0 || usage.output.unknown > 0;
}

const ENGINE_BUILT = new WeakSet<object>();
const WIRE_PARTS: [string, RunPart][] = [["messages", "messages"], ["tool_calls", "toolCalls"], ["tool_content", "toolContent"], ["approvals", "approvals"], ["usage", "usage"], ["limit", "limit"], ["sub_agents", "subAgents"]];
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(deepFreeze); }
  return value;
}
function wireTokens(v: unknown): RunTokens {
  const t = obj(v);
  return { calls: num(t.calls) ?? 0, input: num(t.input), output: num(t.output), cacheRead: num(t.cache_read), reasoning: num(t.reasoning) };
}
function convert(wire: unknown): RunRecord {
  const w = obj(wire);
  if (w.schema_version !== 1 || typeof w.digest !== "string" || typeof w.session_id !== "string" || typeof w.turn_id !== "string" || !Array.isArray(w.steps))
    throw new HarnessError("Remote", "The engine returned a run record this SDK version cannot read");
  const limit = w.limit == null ? null : { reached: obj(w.limit).reached === true, reason: text(obj(w.limit).reason) };
  const failure = w.failure == null ? null : { message: text(obj(w.failure).message), providerError: (obj(w.failure).provider_error ?? null) as ProviderDiagnostic | null };
  const config = w.config == null ? null : { agent: text(obj(w.config).agent) ?? "", model: text(obj(w.config).model) ?? "", bundleDigest: text(obj(w.config).bundle_digest) ?? "", toolSchemaDigest: text(obj(w.config).tool_schema_digest) ?? "" };
  const coverage = {} as Record<RunPart, RunCoverage>;
  const coverageReasons = {} as Record<RunPart, string[]>;
  for (const [from, to] of WIRE_PARTS) {
    coverage[to] = (text(obj(w.coverage)[from]) ?? "unavailable") as RunCoverage;
    coverageReasons[to] = list(obj(w.coverage_reasons)[from]).filter((r): r is string => typeof r === "string");
  }
  const usage = obj(w.usage);
  const record: RunRecord = {
    schemaVersion: 1,
    digest: w.digest,
    sessionId: w.session_id,
    turnId: w.turn_id,
    agentId: text(w.agent_id),
    status: text(w.status),
    limit,
    failure,
    input: typeof w.input === "string" ? w.input : null,
    replies: list(w.replies).map(r => ({ id: String(obj(r).id), eventId: num(obj(r).entry_id) ?? 0, text: String(obj(r).text ?? "") })),
    finalOutput: typeof w.final_output === "string" ? w.final_output : null,
    // Arguments and results are content: they are copied as they are, never renamed.
    steps: w.steps.map(item => {
      const s = obj(item);
      const step: RunStep = {
        id: String(s.id), callId: text(s.call_id), tool: text(s.tool), qualifiedTool: text(s.qualified_tool),
        outcome: (text(s.outcome) ?? "unknown") as RunStepOutcome, executed: typeof s.executed === "boolean" ? s.executed : null,
        spanId: text(s.span_id), durationMs: num(s.duration_ms), eventId: num(s.entry_id),
      };
      if ("arguments" in s) step.arguments = s.arguments;
      if ("result" in s) step.result = s.result;
      return step;
    }),
    subRuns: list(w.sub_runs).map(convert),
    approvals: list(w.approvals).map(item => {
      const a = obj(item);
      return {
        interactionId: String(a.interaction_id), callId: String(a.call_id ?? ""), tool: String(a.tool ?? ""),
        origin: a.origin as ApprovalDecision["origin"], verdict: a.verdict as ApprovalDecision["verdict"],
        ...(typeof a.reason === "string" ? { reason: a.reason } : {}),
        id: String(a.id), stepId: text(a.step_id),
      };
    }),
    usage: { agent: wireTokens(usage.agent), reviewer: wireTokens(usage.reviewer), other: wireTokens(usage.other) },
    wallMs: num(w.wall_ms),
    config,
    coverage,
    coverageReasons,
  };
  ENGINE_BUILT.add(record);
  return record;
}

/**
 * Turns a record as the engine sends it into this SDK's shape. The engine built it and
 * computed its digest; this only renames fields. The result is frozen, so `digest` keeps
 * naming exactly this record. `observability.runRecord()` calls this for you.
 */
export function runRecordFromWire(wire: unknown): RunRecord {
  return deepFreeze(convert(wire));
}
