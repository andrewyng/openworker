export interface IntegrationOptions {
  enabled?: boolean;
  [option: string]: Json | undefined;
}
import type { SafetyOptions } from "./safety.js";
export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export type Provider = "openai" | "anthropic";
export interface WorkspaceDefaults {
  repository:string;
  /** Pinned local commit SHA, not HEAD. */
  base:string;
  agentTypes:string[];
}
export interface ChildSpawnOptions {
  /** Select the pinned initial source or an exact same-team published submission. */
  source?: {kind:"initial"} | {kind:"submission";id:string};
  /** Selection is bounded by the type/app envelope. Unqualified adapters reject. */
  sandbox?: SandboxChoice;
  /** Working model only; must be in the app-delegated model choices. */
  model?: { provider: string; name: string };
  /** A directory/worktree is a working location, not a security boundary. */
  workspace?: { mode: "team" } | { mode: "directory"; path: string }
    | { mode: "worktree"; path: string; repository: string; branch: string; base?: string };
  title?: string;
  background?: string;
  /** Fresh conversation state. Inherited snapshots are not yet supported. */
  context?: { mode: "fresh" };
}
export type SandboxChoice = {mode:"team"}|{mode:"member";agentId:string}|{
  mode:"new";profile:string;files?:string[];network?:string[];credentials?:string[];cpu?:number;memoryMB?:number;
};
export interface AccessToken {
  accessToken: string;
  /** Unix timestamp in seconds, supplied by the issuer (not milliseconds). */
  expiresAt: number;
}
export interface ProviderAuth {
  /** Optional when the app only pushes tokens proactively. Runs in the app. */
  getToken?: (context: {
    provider: string;
    reason: "missing" | "expiring" | "rejected";
    signal: AbortSignal;
  }) => Promise<AccessToken>;
}
export interface InferenceOptions {
  headers?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, Json>;
  timeouts?: { requestMs?: number; generationMs?: number };
}
export interface ModelProvider {
  integrations?: Record<string, IntegrationOptions>;
  inferenceOptions?: InferenceOptions;

  name: string;
  api: "responses" | "chat-completions" | "anthropic" | "gemini" | "chatgpt-plan";
  baseUrl?: string;
  /** Chat Completions only. Request streaming usage by default; false omits
   * stream_options for servers that do not support it. Omit to preserve an
   * existing provider setting. Missing provider usage remains unknown. */
  streamUsage?: boolean;
  /** Anthropic automatic prompt caching, enabled by default. False omits cache_control. */
  promptCaching?: boolean;
  /** Anthropic generation mode. Choose a mode supported by the configured model.
   * Display requires per-turn output.reasoning; omission preserves existing settings. */
  thinking?: { type: "disabled" } | { type: "adaptive" } | { type: "enabled"; budgetTokens: number };
  /** Memory-only bearer access tokens; mutually exclusive with credentials. */
  auth?: ProviderAuth;
  credentials?: (
    | { apiKey: string; apiKeyEnv?: never }
    | { apiKeyEnv: string; apiKey?: never }
  ) & {
    /** Secure platform storage is the default; memory must be resupplied after restart. */
    storage?: "secure" | "memory";
  };
}
export interface ToolContext {
  sessionId: string;
  turnId: string;
  /** Scope with sessionId and turnId; callbacks may arrive before event consumption. */
  callId: string;
  /** Exact registered application tool name. */
  qualifiedName: string;
  /** Model-facing alias when supplied by the host. */
  modelAlias?: string;
  workspace: string;
  signal: AbortSignal;
  progress(message: string, data?: Json): Promise<void>;
}
export interface ApplicationTool {
  description: string;
  inputSchema: Json;
  version?: string;
  execute(
    arguments_: Record<string, Json>,
    context: ToolContext,
  ): Promise<Json | ToolImageResult> | Json | ToolImageResult;
  /**
   * Marks the tool as one whose access is granted outside the engine, such as a
   * screen on the user's machine, and answers the engine's questions about it.
   * The engine then sends this tool's images to the model only while the
   * application reports access as on (`reportToolAccess`), and asks once more
   * just before each send. Return whether sharing is still on for an
   * `imageCheck`; no answer within two seconds counts as "no".
   */
  lease?(event: LeaseEvent): Promise<boolean | void> | boolean | void;
}
/** What the engine tells the application about a leased tool. */
export type LeaseEvent =
  | { kind: "imageCheck"; sessionId: string }
  | { kind: "turnFinished"; sessionId: string; completed: boolean }
  | { kind: "revoked"; sessionId: string };
/** Access as the application last saw it. */
export interface ToolAccess {
  /** Counts up with every report for this session. An older report is ignored. */
  number: number;
  enabled: boolean;
  /** The engine ends the access by its own clock after this long. */
  remainingSeconds: number;
  /** Short facts for the model: is access on, how long is left. No screen content. */
  status?: Record<string, Json>;
  /** The person agreed once to every call, so the engine asks for no approval per call. */
  consentCoversCalls?: boolean;
  /** The access is as it was (a pause): an image the model has not seen may still be sent. */
  keepsImages?: boolean;
  /** What was granted or how it ended, for the session journal: a few short words and numbers. */
  record?: Record<string, string | number | boolean>;
}
const toolImageResult: unique symbol = Symbol.for("openworker.toolImageResult");
/** Explicit image output. Pixels are ephemeral model context, not journal data. */
export class ToolImageResult {
  /** Lets code that cannot import this class recognise a result that carries an image. */
  readonly [toolImageResult] = true;
  constructor(
    public readonly data: Json,
    public readonly image: {
      mimeType: "image/jpeg" | "image/png";
      base64: string;
    },
  ) {}
}
/**
 * Throw this from an application tool when the tool ran and could not do what was asked,
 * and the model should be told why: `throw new ToolFailure("Folder not found")`.
 *
 * The model receives the message as the error result of the call and the run goes on. The
 * engine cuts the message to 500 characters and masks common credential shapes. Any other
 * error thrown by a tool stays hidden from the model and ends the run, because nobody can
 * say whether the action happened.
 */
export class ToolFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolFailure";
  }
}
export interface ApplicationTools {
  namespace: string;
  tools: Record<string, ApplicationTool>;
}
export type ConnectionState = "ready" | "recovering" | "closed" | "unavailable";
export type Approvals = { allowWorkspaceReads?: string[] } & (
  | { mode: "auto"; reviewerModel: Model }
  | { mode: "always" | "reviewer" | "never" }
  | { mode: "only"; tools: string[] });

export interface CompactionReport {
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  summary: string | null;
}
export type SessionApprovalMode =
  | { mode: "always" }
  | { mode: "auto"; reviewerModel: Model };

/** Definitions are fixed at host startup. Tools are qualified registered names. */
export interface TurnLimits {
  /** Per working-model call; default 8192. Still bounded by maxOutputTokens. */
  maxOutputTokensPerCall?: number;
  maxModelCalls: number;
  maxOutputTokens: number;
  /** Reserved inside maxOutputTokens for one additional tool-free summary. Default 512. */
  summaryTokens?: number;
}
/** Application guidance. For agent and turn configuration, omission inherits and an empty string clears inherited guidance. */
export interface CompactionOptions {
  additionalInstructions?: string;
}
export interface HarnessCompactionOptions extends CompactionOptions {
  triggerAtContextFraction?: number;
  contextWindow?: number;
  /** Maximum automatic trigger (512–1,000,000, default 250,000). */
  maxTriggerTokens?: number;
  /** Recent history target (0–1,000,000, default one quarter of the trigger). */
  keepRecentTokens?: number;
}
export interface ManualCompactionOptions extends CompactionOptions {
  /** Override the recent history target for this compaction only. */
  keepRecentTokens?: number;
}
export interface EffectiveCompactionPolicy {
  enabled: boolean;
  triggerTokens: number;
  keepRecentTokens: number;
}
export interface ApplicationGuidance {
  /** Facts/guidance for the action reviewer; does not grant tool permissions. */
  autoApproverContext?: string;
  compaction?: CompactionOptions;
}
export interface AutoRecall {
  /** Up to 20 matches. Default 5. */
  limit?: number;
  /** Default 1500 ms. */
  timeoutMs?: number;
  /** Cumulative estimated token budget. Default 2000. */
  maxTokens?: number;
}
export interface MemoryConfig {
  autoRecall?: AutoRecall;
  provider: string;
  /** Nonsecret, adapter-validated settings. Use references for credentials. */
  providerOptions?: Record<string, unknown>;
}
export interface ConversationSinkConfig extends Omit<MemoryConfig, "autoRecall"> {
  id?: string;
  include?: ("userText" | "assistantText" | "toolNames" | "approvalDecisions")[];
  samplingRate?: number;
}
export interface MemoryAndCaptureOptions {
  memory?: boolean | MemoryConfig | {autoRecall: AutoRecall; provider?: never};
  memoryScope?: string;
  /** Replaces the inherited list. An empty list disables optional sinks. */
  conversationSinks?: ConversationSinkConfig[];
}

export interface Agent extends ApplicationGuidance, MemoryAndCaptureOptions {
  builtinTools?: { askUser?: boolean; readHistory?: boolean };
  limits?: TurnLimits;
  integrations?: Record<string, IntegrationOptions>;
  id: string;
  name?: string;
  description?: string;
  instructions: string;
  tools: string[];
  model?: { connection: string; model: string; notify_on_session_state?: boolean };
  provider?: Provider;
  fallbackModel?: string;
  planning?: boolean;
  /** Application-owned scope, never a model-selected learner/workspace ID. */
  memoryScope?: string;
  scheduling?: boolean;
  approvals?: Approvals;
  /** Skip structured ask_user calls without changing tool approvals. */
  autoSkipQuestions?: boolean;
  /** Reject outside-workspace first-party file operations before review. Defaults to false. */
  neverAllowReadWriteOutsideWorkspace?: boolean;
  /** Existing arrays configure board workers; an object enables standalone children. */
  subagents?: Agent[] | SubagentOptions;
  servers?: string;
  toolPolicy?: string;
  runtimePolicy?: string;
}
/** Reusable desktop agent definition. Credentials are never part of a definition. */
export interface AgentDefinition extends Omit<Agent, "id" | "name" | "model"> {
  /** Called for each action that reaches the LLM reviewer. */
  reviewContextProvider?: ReviewContextProvider;
  name: string;
  defaultModel?: Model;
  /**
   * The label names this agent's turns may carry (1 to 40 lowercase letters, digits or `_`). A label or a
   * rule's `when` with a name not declared here is refused, so a typo cannot match nothing in silence.
   */
  labelKeys?: string[];
  /** Labels every turn of this agent carries, such as `{ channel: "web" }`. */
  labels?: Record<string, string>;
}
export interface ReviewEvidence {
  source: "operator_request" | "collaborator" | "application_fact";
  reference: string;
  text: string;
}
export interface ReviewRequest {
  sessionId: string;
  turnId: string;
  submissionId: string;
  callId: string;
  tool: string;
  arguments: Json;
  signal: AbortSignal;
}
export type ReviewContextProvider = (request: ReviewRequest) => readonly ReviewEvidence[] | Promise<readonly ReviewEvidence[]>;
export interface Model {
  notifyOnSessionState?: boolean;
  provider: string;
  name: string;
}
export interface ComplianceOptions { retentionDays?: number; maxPendingEvents?:number }
export interface ComplianceQuery { after?: number; limit?: number; kind?: string; outcome?: string }
export interface SubagentOptions {
  enabled: boolean;
  maxConcurrent?: number;
  maxChildren?: number;
  limits?: TurnLimits;
  childLimits?: TurnLimits;
  creationGrant?: { maxCreations: number; tools: string[]; workspace?: { read?: string[]; write?: string[] } };
}

export interface SessionOptions extends SafetyOptions, ApplicationGuidance, MemoryAndCaptureOptions {
  /** Labels every turn of this session carries, such as `{ feature: "billing" }`. Names must be declared on the agent. */
  labels?: Record<string, string>;
  /** Token budget and automatic compaction threshold for this new session. */
  contextLimits?: { contextWindow: number; compactAtPercent: number };
  integrations?: Record<string, IntegrationOptions>;
  /** Completed portable transcript only. Imported calls never execute. */
  initialHistory?: HistoryItem[];
  compliance?: ComplianceOptions;
  /** Overrides the agent default for this new session. */
  autoSkipQuestions?: boolean;
  workspace?: string;
  scratch?: boolean;
  name?: string;
  model?: Model;
}
export type Storage =
  | { type: "sqlite" }
  | {
      type: "postgres";
      connectionEnv: string;
      schema: string;
      caFile?: string;
      /** Test-only opt-in. Never use plaintext for remote databases. */
      loopbackPlaintext?: boolean;
    };
export interface Telemetry {
  /** Receiver protocol; direct Langfuse v4 requires its explicit receipt dialect. */
  acknowledgement?: "otlp" | "langfuse_v4";
  endpoint: string;
  deployment?: string;
  headers?: (
    { name: string; value: string } | { name: string; value_env: string }
  )[];
  signals?: ("traces" | "metrics" | "logs")[];
  content?: {
    capture: "off" | "metadata" | "full";
    max_bytes?: number;
    redact_secrets?: boolean;
  };
}
export interface ComplianceSink { name:string; endpoint:string; credentialEnv:string; allowLoopbackHttp?:boolean }
export type IntegrationPolicy = "on-by-default" | "off-by-default" | "required" | "forbidden";
export interface HarnessOptions extends SafetyOptions, MemoryAndCaptureOptions {
  integrations?: Record<string, IntegrationOptions>;
  integrationPolicies?: Record<string, IntegrationPolicy>;
  complianceSinks?:ComplianceSink[];
  compliance?: ComplianceOptions;
  /** App-owned immutable coworker bundles; same host policy as dynamically defined agents. */
  coworkers?: {
    bundle: string;
    model: string;
    provider?: Provider;
    servers?: string;
    toolPolicy?: string;
    runtimePolicy?: string;
  }[];
  executable?: string;
  stateDir?: string;
  /** Local development only. Set false to permit app tool edits across restarts. */
  toolFingerprinting?: boolean;
  appId?: string;
  sessions?: { persist?: boolean; directory?: string };
  scratch?: { directory: string };
  compaction?: HarnessCompactionOptions;
  modelProviders?: ModelProvider[];
  runner?: string;
  agents?: Agent[];
  storage?: Storage;
  sandbox?: "openshell" | "off" | { provider: "openshell" };
  /** Run the Linux host over a trusted SSH config generated by a local OpenShell gateway.
   * executable, runner, workspace and stateDir refer to paths inside the sandbox. */
  /** Start the Linux child from an adapter already inside its OpenShell sandbox. */
  insideOpenShell?: boolean;
  openshellSsh?: { configPath: string; host: string };
  mcpServers?: McpServer[];
  telemetry?: Telemetry;
  recording?: RecordingOptions;
  /** Eval settings that work with recording off. Checks and run records are read from the working journal. */
  evals?: EvalsOptions;
  /**
   * Delete sessions whose last journal entry is older than this many days (1 to 3650), once an hour:
   * their messages, replies and tool results, with the helpers (sub-agents) each started. Sessions that are
   * running (or whose helper is), in a team, or under compliance capture are kept. Local journal only.
   */
  sessionRetentionDays?: number;
  restart?: { maxRestarts?: number; delayMs?: number };
  requestTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  /** Names only; values are read at launch, never included in configuration. */
  inheritEnv?: string[];
  /** Only with a development harness compiled with test-support. */
  scripted?: boolean;
}
export type McpServer =
  | { name: string; transport: "streamable-http"; url: string }
  | { name: string; transport: "stdio"; program: string; args?: string[] };
export type ResolvedHarnessOptions = HarnessOptions & {
  packagedRuntime?: boolean;
  executable: string;
  stateDir: string;
};
export interface SessionRef {
  session_id: string;
  agent: string;
  team?: { team_id: string; workers: { session_id: string; agent: string }[] };
}
export type Interruption = {
  id: string;
  session_id: string;
  agent: string;
} & (
  | { kind: "approval"; tool: string; qualified_name?: string; model_alias?: string; arguments: Json; category?: string }
  | { kind: "question"; question: string; options: string[] }
  | { kind: "safety"; code: string }
);
export type Response =
  | { decision: "once" | "session"; reason?: never }
  | { decision: "deny"; reason?: string }
  | { answer: string; customAnswer?: boolean }
  | { defer: true };
export type RunStatus = "completed" | "interrupted" | "cancelled" | "failed";
export interface LimitReached {
  reason: string;
  limits: TurnLimits;
  modelCalls: number;
  chargedOutputTokens: number;
}
export interface RunResult {
  status: RunStatus;
  finalOutput: string | null;
  limitReached?: LimitReached;
  interruptions: Interruption[];
  submissionId: string | null;
  /** The engine's turn ID for observability reads. Null if unreported, absent on older results. */
  turnId?: string | null;
  failure?: string;
  providerError?: ProviderDiagnostic;
  cursor: number;
  board: Json | null;
}
export type Cursors = Record<string, number>;
export interface RunOptions extends SafetyOptions, ApplicationGuidance {
  /** @internal WorkerBots compatibility. */
  retainedContext?: Record<string, { label: string; text: string }>;
  /** Trusted application instructions for this turn only, separate from user text. */
  instructionAddendum?: string;
  output?: OutputOptions;
  limits?: TurnLimits;
  /** Persist before sending if the application must survive a crash. */
  submissionId?: string;
  /** Labels this turn carries, over the session's and the agent's, such as `{ action: "refund-button" }`. */
  labels?: Record<string, string>;
  /** Stops waiting only. Call session.cancel() to cancel agent execution. */
  signal?: AbortSignal;
}
export type MessageInput = string | { type?: "message"; text: string } | import("./attachments.js").UserInput;
export interface OutputOptions {
  reasoning?: boolean;
  bufferAttempts?: boolean;
}
export type HistoryItem =
  | { type: "user" | "assistant"; text: string }
  | { type: "tool_call"; callId: string; name: string; arguments: Record<string, Json> }
  | { type: "tool_result"; callId: string; output: string };
export type ControlInput =
  | {
      type: "approval";
      interactionId: string;
      targetSessionId?: string;
      decision: "once" | "session" | "deny";
      reason?: string;
    }
  | {
      type: "answer";
      interactionId: string;
      targetSessionId?: string;
      text: string;
    };
export interface SessionState {
  status: "idle" | "running" | "waiting" | "closed";
  runId: string | null;
  active: Json[];
  pending: Interruption[];
  timers: { id: string; nextRunAt: number; remainingRuns: number }[] | null;
  capabilities: { steering: boolean; timers: boolean };
  compaction?: EffectiveCompactionPolicy;
  canAcceptMessage: boolean;
  lastOutcome: string | null;
  cursor: number;
}
export interface ResumeOptions extends RunOptions {
  /** Last successfully consumed journal positions, for streaming replay. */
  cursors?: Cursors;
}
export interface JournalEvent {
  event_id: number;
  session_id: string;
  turn_id: string | null;
  type: string;
  data: Json;
}
/** A persisted approval decision, not permission to execute a new action. */
export interface ApprovalDecision {
  interactionId: string;
  callId: string;
  tool: string;
  origin: "reviewer" | "human" | "app_policy" | "session_grant" | "subagent_creation_grant" | "workspace_read_grant" | "workspace_write_grant" | "hard_policy" | "bypass";
  verdict: "allow" | "deny" | "unsure";
  /** Bounded released display context; may be unavailable or withheld. */
  reason?: string;
}

export interface RunEvent {
  approvalDecision?: ApprovalDecision;
  agentId?: string;
  teamId?: string;
  /** Original parent session for standalone child events. */
  parentSessionId?: string;
  agent: string;
  sessionId: string;
  event: JournalEvent;
  summary:
    | (
        | { type: "message"; text: string }
        | { type: "model_attempt_started"; attemptId: string; attempt: number }
        | { type: "model_attempt_finished"; attemptId: string; status: "completed" | "failed" | "interrupted"; failure?: ProviderFailure }
        | { type: "assistant_delta"; attemptId: string; text: string }
        | { type: "reasoning_delta"; attemptId: string; kind: "summary" | "thinking"; text: string; blockIndex: number }
        | { type: "model_activity"; attemptId: string; elapsedMs: number }
        | { type: "model_route"; attemptId: string; requestId?: string; routeLocus?: string; responseModel?: string }
        | { type: "model_usage"; inputTokens: number; outputTokens: number; cachedInputTokens: number; purpose?: "compaction" }
        | { type: "provider_error"; attemptId: string; diagnostic: ProviderDiagnostic }
        | {
            type: "tool_started";
            tool: string;
            qualifiedName?: string;
            modelAlias?: string;
            /** Released start-event content; absent on older hosts, null if withheld. */
            arguments?: Json;
            /** Same as ToolContext.callId; scope with sessionId and event.turn_id. */
            callId: string;
          }
        | {
            type: "tool_finished";
            tool: string;
            qualifiedName?: string;
            modelAlias?: string;
            /** Same as ToolContext.callId; scope with sessionId and event.turn_id. */
            callId: string;
          }
        | {
            type: "auto_approved";
            tool: string;
          }
        | { type: "plan_updated"; plan: Json }
      )
    | null;
}
export interface Connection {
  coworker: string;
  id: string;
  label: string;
  provider: Provider;
  apiKey: string;
  persistence?: "memory" | "secure";
}
export type ItemStatus =
  "open" | "in_progress" | "review" | "done" | "blocked" | "cancelled";
export interface ItemSpec {
  title: string;
  criteria: string;
  description?: string;
  dependencies?: string[];
}
export interface TeamItem {
  id: string;
  revision: number;
  title: string;
  status: ItemStatus;
  [key: string]: unknown;
}
export interface TeamBoard {
  id: string;
  name: string;
  lead: string;
  cancelled: boolean;
  deliveries: number;
  members: Record<
    string,
    { session_id: string; name: string; role: "lead" | "worker" }
  >;
  items: Record<string, TeamItem>;
}

export type ErrorCode =
  | "InvalidInput"
  | "Setup"
  | "Remote"
  | "SessionExecutionMismatch"
  | "Unavailable"
  | "OutcomeUnknown"
  | "Closed"
  | "Aborted"
  | "Protocol"
  /** Another program uses the state folder: one harness at a time can. */
  | "StateInUse";
export class HarnessError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly context?: {
      method?: string;
      sessionId?: string;
      submissionId?: string;
      requestId?: string;
      providerError?: ProviderDiagnostic;
      reason?: "agent_definition_conflict";
      agentId?: string;
      conflictingFields?: string[];
      /** With `StateInUse`: the state folder, and the process that holds it when it said. */
      stateDir?: string;
      pid?: number;
    },
  ) {
    super(message);
    this.name = "HarnessError";
  }
}

/**
 * The engine's answer when another program holds the state folder, as an error that says
 * which folder and which process. Only the folder and a process number are read from it.
 */
export function stateInUse(value: unknown): HarnessError | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.dir !== "string" || v.dir.length === 0 || v.dir.length > 4096) return undefined;
  const pid = typeof v.pid === "number" && Number.isInteger(v.pid) && v.pid > 0 ? v.pid : undefined;
  const held = pid === undefined ? "" : ` (process ${pid})`;
  return new HarnessError(
    "StateInUse",
    `The state folder ${v.dir} is in use by another program${held}: one harness at a time can use a state folder. Close that program, or start this one with another state folder.`,
    { stateDir: v.dir, ...(pid === undefined ? {} : { pid }) },
  );
}

/** Accept only identity/field metadata, never arbitrary remote error messages or values. */
export function agentDefinitionConflict(value: unknown): {reason: "agent_definition_conflict"; agentId: string; conflictingFields: string[]} | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const fields = ["name","description","instructions","limits","builtin_tools","tools","model","provider","fallback_model","planning","memory","memory_scope","data_options","scheduling","approvals","auto_skip_questions","never_allow_read_write_outside_workspace","auto_approver_context","compaction","subagents","standalone_subagents","servers","tool_policy","runtime_policy"];
  if (typeof v.agent_id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(v.agent_id) || !Array.isArray(v.conflicting_fields) || v.conflicting_fields.length === 0 || v.conflicting_fields.length > fields.length || v.conflicting_fields.some(f => typeof f !== "string" || !fields.includes(f))) return undefined;
  return {reason: "agent_definition_conflict", agentId: v.agent_id, conflictingFields: [...v.conflicting_fields] as string[]};
}

export type ProviderFailure = "rate_limit" | "transient" | "transport" | "incomplete_stream" | "invalid_response" | "context_overflow" | "truncated" | "authentication" | "configuration" | "safety_blocked";
export interface ProviderDiagnostic {
  category: ProviderFailure;
  retryable: boolean;
  httpStatus?: number;
  requestId?: string;
  api?: ModelProvider["api"];
  /** Fixed parser code or allowlisted upstream code, not upstream message text. */
  code?: string;
}
/** Parse only the structured safe fields; never reflect arbitrary remote text. */
export function providerDiagnostic(value: unknown): ProviderDiagnostic | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const categories = ["rate_limit", "transient", "transport", "incomplete_stream", "invalid_response", "context_overflow", "truncated", "authentication", "configuration", "safety_blocked"];
  if (!categories.includes(String(v.category)) || typeof v.retryable !== "boolean") return undefined;
  return {
    category: v.category as ProviderFailure, retryable: v.retryable,
    ...(Number.isInteger(v.http_status) && Number(v.http_status) >= 100 && Number(v.http_status) <= 599 ? { httpStatus: Number(v.http_status) } : {}),
    ...(typeof v.request_id === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(v.request_id) && !v.request_id.startsWith("sk-") ? { requestId: v.request_id } : {}),
    ...(["responses", "chat-completions", "anthropic", "gemini"].includes(String(v.api)) ? { api: v.api as ProviderDiagnostic["api"] } : {}),
    ...(["request_with_tool_image_rejected","thinking_block_prefix_mismatch","invalid_api_key","authentication_error","permission_error","invalid_request_error","rate_limit_exceeded","rate_limit_error","insufficient_quota","context_length_exceeded","server_error","api_error","overloaded_error","misalignment_policy_violation","RESOURCE_EXHAUSTED","INVALID_ARGUMENT","UNAUTHENTICATED","PERMISSION_DENIED","http_error_body_unavailable","invalid_response","incomplete_stream","invalid_stream_json","invalid_anthropic_message","invalid_anthropic_request","invalid_chat_completion","invalid_chat_request_history","invalid_tool_call_index","adapter_invalid_receipt","adapter_outcome_unknown","connection_refused"].includes(String(v.code)) ? {code:String(v.code)} : {}),
  };
}

export function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new HarnessError("Protocol", "Expected a protocol object");
  return v as Record<string, unknown>;
}
export function checkMemberErrors(v: unknown): void {
  const errors = record(v).errors;
  if (errors && Object.keys(record(errors)).length) {
    throw new HarnessError(
      "Remote",
      "Some member operations failed; inspect session snapshots before retrying",
    );
  }
}

export interface SecurityAdapterConfig {
  endpoint: string;
  protocol: {kind:"selectedContext"} | {kind:"prismaAirs";profile:string};
  credentialEnv: string;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
}

export interface ComplianceActivity {
  schemaVersion:number; id:string; sessionId:string; turnId:string|null;
  createdAtMs:number; kind:string; agent?:string; facts:Record<string,Json>;
}
export interface CompliancePage { activities:ComplianceActivity[]; nextAfter:number; hasMore:boolean }
export interface ComplianceDeliveryHealth { sinks:{sink:string;cursor:number;pending:number;failures:number;nextAtMs:number;lastSuccessMs:number|null}[] }

/** What content run records may include. Without it a record has names, order, outcomes and cost only, and checks on text answer `insufficient_evidence`. */
export interface EvidenceOptions {userInput?:boolean;assistantOutput?:boolean;toolArguments?:boolean;toolResults?:boolean;maxBytes:number}
/**
 * Eval settings that do not need recording. Run records, ready-made checks, your own checks
 * and `runEvals` read the working journal, so they work with recording off. Only a turn's
 * duration and saving scores need `recording`.
 */
export interface EvalsOptions {
  /** What content run records may include. Give it here or in `recording.evidence`, not both. */
  evidence?: EvidenceOptions;
  /** The model that answers `scorers.judge` checks, and what judging may spend. */
  judge?: JudgeOptions;
}
/**
 * Settings for judge checks. Limits are per day, UTC, and are counted in the harness's
 * state folder, so a restart does not reset them. A judge check past a limit gives `error`
 * without calling the model.
 */
export interface JudgeOptions {
  /** The judge model for every judge check that does not name its own: a connection set up with `setModelProvider`, and a model of it. */
  model?: { connection: string; model: string };
  /** Judge calls per day. */
  callsPerDay?: number;
  /** Judge tokens (input and output) per day. Checked before each call, so the last call of a day can go over by its own size. */
  tokensPerDay?: number;
  /** The most one judge call may read, as JSON text: 1,024 to 1,048,576 bytes; 65,536 by default. */
  maxInputBytes?: number;
  /** The most a judge may answer, in tokens: 64 to 4,096; 512 by default. */
  maxOutputTokens?: number;
}
/**
 * Recording: what the engine writes down about each turn (its steps, timings and tokens) and, with
 * `evaluations: true`, the scores your checks save. It is kept apart from the journal the sessions live in.
 * Values out of range are refused when the harness starts.
 */
export interface RecordingOptions {
  /** Where it is kept. SQLite: an absolute file path. PostgreSQL: the environment variable holding the connection, and a schema of its own. */
  database: { type: "sqlite"; path: string } | { type: "postgres"; connectionEnv: string; schema: string; caFile?: string; loopbackPlaintext?: boolean };
  /** Keep saved scores (a rule's `save`, the runner's `saveScores`, `recordEvaluation`). Off by default. */
  evaluations?: boolean;
  /**
   * What run records, checks and judges may read of the conversation: the user's messages, the agent's replies,
   * tool arguments and tool results. All off by default: checks then see names, outcomes and timings only.
   */
  evidence?: EvidenceOptions;
  /** Names this app's data in a shared store, so two apps' scores and steps stay apart. 1 to 64 characters; `sdk` by default. */
  deployment?: string;
  /** Days recorded steps are kept: 1 to 365; 30 by default. */
  retentionDays?: number;
  /** Days saved scores are kept: 1 to 3,650; 30 by default. */
  evaluationRetentionDays?: number;
  /** Steps waiting to be written before the oldest are dropped (and counted in health): 1 to 2,048; 1,024 by default. */
  queueCapacity?: number;
  /** Saved scores waiting for delivery to the sinks, before new ones are refused: 1 to 1,000,000; 10,000 by default. */
  maxPendingEvaluations?:number;
  /**
   * Where saved scores are sent, such as Langfuse: at most 8. `authorizationEnv` names the environment variable
   * holding the header value; the key itself is never in the options. A score's reason can quote the conversation,
   * so it is sent only with `includeExplanation: true`.
   */
  evaluationSinks?: {name:string;url:string;authorizationEnv:string;includeExplanation?:boolean}[];
}
