/** Registration companion for the connected Agent harness SDK. */
type Awaitable<T> = T | Promise<T>;
type Arguments = Record<string, unknown>;
export interface ToolContext {
  sessionId: string;
  turnId: string;
  callId: string;
  signal: AbortSignal;
}
export interface Tool {
  requireDecision?: boolean;
  description: string;
  inputSchema: Arguments & { type: 'object' };
  version?: string;
  /** Return the SDK's `ToolImageResult` to show the model one image, for example a screenshot. */
  execute(args: Arguments, context: ToolContext): Awaitable<unknown>;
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
): Promise<{ agent: Agent; close(): Promise<void>; done: Promise<void>; signal: AbortSignal }>;
