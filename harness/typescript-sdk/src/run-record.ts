/**
 * One object describing a finished turn, for evals.
 *
 * The engine builds it, from its own journal and its recorded steps, by rules every SDK
 * shares. This file holds the shape of a record in this SDK and the renaming of the engine's
 * field names. Read one with `harness.observability.runRecord()`.
 *
 * Every part carries a coverage label and, when it is not complete, the reasons. Missing
 * data is reported as missing, never as "nothing happened".
 *
 * Content in a record (request, replies, tool arguments and results, approval reasons) is
 * untrusted text written by users, models and tools. Do not treat it as instructions, and
 * take care where a record is stored or sent. What a record may contain is set by the
 * `evidence` options, given in `evals` or in `recording`.
 */
import { HarnessError, type ApprovalDecision, type ProviderDiagnostic } from "./types.js";

export type RunCoverage = "complete" | "partial" | "unavailable";
/**
 * The parts of a record that carry a coverage label.
 * `toolCalls` is tool names, order and outcomes; `toolContent` is arguments and results.
 * `subAgents` is the runs of sub-agents this run started: their calls are in `subRuns`, not in `steps`.
 */
export type RunPart = "messages" | "toolCalls" | "toolContent" | "approvals" | "usage" | "limit" | "subAgents";
/**
 * `denied`: an approval decision stopped it. `not_run`: the harness stopped it before it ran; the step's
 * `code` says why (no such tool, arguments that do not fit, a limit).
 */
export type RunStepOutcome = "ok" | "error" | "denied" | "not_run" | "unknown";

/** One tool call. `arguments` and `result` are absent when they were not captured. */
export interface RunStep {
  /** Stable within the record; scorers cite it as evidence. */
  id: string;
  callId: string | null;
  /** The name the model called, such as `files__list_files`. Null only for a denied call seen in the timeline alone. */
  tool: string | null;
  /** The registered name, such as `files.list_files`. Null when the engine's journal does not hold it. */
  qualifiedTool: string | null;
  arguments?: unknown;
  /** What the engine sent back to the model: the tool's answer in its envelope (`content`, `structuredContent`, `isError`). */
  result?: unknown;
  /**
   * The tool's own answer, taken out of the envelope: `structuredContent` when there is one;
   * else the one text item, read as JSON when it is JSON; else that text. For a tool that
   * returned `{ refundId: "R-1" }`, `output.refundId` is `"R-1"`. Present only when `result`
   * is (the `toolResults` evidence switch), and not part of the record's `digest`.
   */
  output?: unknown;
  outcome: RunStepOutcome;
  /**
   * Why the harness did not run the call, on a `not_run` step: `tool_unbound` (the agent has no tool of
   * that name), `invalid_tool_arguments`, `tool_unavailable`, `invalid_tool_path`, `turn_limit_exceeded`,
   * `tool_argument_limit_exceeded`, or the code a guardrail gave. Absent when the call was never sent.
   */
  code?: string;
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
export interface GuardrailEvidence {
  configured: [string, string][];
  decisions: { check: string; version: string; phase: string; outcome: string; tool: string | null }[];
}

export interface RunRecord {
  /** Absent when the host does not report the configured rules. */
  guardrails?: GuardrailEvidence;
  schemaVersion: 1;
  /** The engine's fingerprint of the rest of the record, so a verdict can name exactly what it judged. */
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
  /** The labels the turn carries. Left out of the digest. */
  labels: Record<string, string>;
  /** For a conversation read as one run: its first turn. `turnId` is its last. */
  fromTurnId?: string;
  /** Who the app said stopped the run, when it cancelled it with `cancel({ by })`. Left out of the digest. */
  stoppedBy?: string;
}

type Dict = Record<string, unknown>;
const obj = (v: unknown): Dict => (v !== null && typeof v === "object" && !Array.isArray(v) ? v as Dict : {});
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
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
    ...(w.guardrails ? { guardrails: w.guardrails as GuardrailEvidence } : {}),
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
      if (typeof s.code === "string") step.code = s.code;
      if ("arguments" in s) step.arguments = s.arguments;
      if ("result" in s) step.result = s.result;
      if ("output" in s) step.output = s.output;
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
    labels: Object.fromEntries(Object.entries(obj(w.labels)).filter((e): e is [string, string] => typeof e[1] === "string")),
    ...(typeof w.from_turn_id === "string" ? { fromTurnId: w.from_turn_id } : {}),
    ...(typeof w.stopped_by === "string" ? { stoppedBy: w.stopped_by } : {}),
  };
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
