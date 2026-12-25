/** Registration companion for the connected Agent harness SDK. */
type Awaitable<T> = T | Promise<T>;
type Arguments = Record<string, unknown>;
export interface ToolContext {
  sessionId: string;
  turnId: string;
  callId: string;
  signal: AbortSignal;
}
/** What the server tells the application about a leased tool. */
export type LeaseEvent =
  | { kind: 'imageCheck'; sessionId: string }
  | { kind: 'turnFinished'; sessionId: string; completed: boolean }
  | { kind: 'revoked'; sessionId: string };
/** Access as the application last saw it. */
export interface ToolAccess {
  /** Counts up with every report for this session. An older report is ignored. */
  number: number;
  enabled: boolean;
  /** The server ends the access by its own clock after this long. */
  remainingSeconds: number;
  /** Short facts for the model: is access on, how long is left. No screen content. */
  status?: Record<string, unknown>;
  /** The person agreed once to every call, so no approval is asked per call. */
  consentCoversCalls?: boolean;
  /** The access is as it was (a pause): an image the model has not seen may still be sent. */
  keepsImages?: boolean;
  /** What was granted or how it ended, for the session journal: a few short words and numbers. */
  record?: Record<string, string | number | boolean>;
}
export interface Tool {
  requireDecision?: boolean;
  description: string;
  inputSchema: Arguments & { type: 'object' };
  version?: string;
  /** Return the SDK's `ToolImageResult` to show the model one image, for example a screenshot. */
  execute(args: Arguments, context: ToolContext): Awaitable<unknown>;
  /**
   * Marks a tool whose access is granted where the server cannot see it, such as
   * a screen on the user's machine. Its image reaches the model only while
   * `reportToolAccess` has said the access is on, and the server asks once more
   * just before each send: return true for an `imageCheck` while sharing is
   * still on. No answer within two seconds counts as "no".
   */
  lease?(event: LeaseEvent): Awaitable<boolean | void>;
  guard?: {
    name: string;
    method?: 'Code' | 'Regex' | 'LLM';
    description: string;
    check(args: Arguments, context: ToolContext): Awaitable<{ allow: boolean; reason?: string }>;
  };
}
export interface Turn {
  sessionId: string;
  turnId: string;
  input: string;
  reply: string;
  effects: Arguments[];
}
export interface Definition {
  name: string;
  title?: string;
  variation?: string;
  model: string;
  instructions: string;
  /** Ask before the model request. Independent of per-tool decisions. */
  requireApproval?: boolean;
  /** Pause on the actual tool arguments before invoking the handler. */
  toolApprovals?: boolean;
  /** Optional reviewer on the configured endpoint. Requires toolApprovals. */
  reviewerModel?: string;
  askUser?: boolean;
  workflow?: boolean;
  tools?: Record<string, Tool>;
  checks?: Record<string, (turn: Turn, signal: AbortSignal) => Awaitable<{ pass: boolean; reason?: string }>>;
}
interface ConnectedService<Agent> {
  capabilities: Record<string, unknown>;
  agent(pin: string): Promise<Agent>;
  json(method: string, path: string, body?: unknown): Promise<unknown>;
}
export function registerAgent<Agent>(
  service: ConnectedService<Agent>,
  definition: Definition,
): Promise<{
  agent: Agent;
  close(): Promise<void>;
  done: Promise<void>;
  signal: AbortSignal;
  /** Report every change of a leased tool's access. False: the server holds a report as new. */
  reportToolAccess(tool: string, sessionId: string, access: ToolAccess): Promise<boolean>;
}>;
