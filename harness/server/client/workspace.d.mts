import type { Tool, ToolContext } from './serve.mjs';
export interface Workspace {
  root: string;
  files: ReadonlyMap<string, 'read' | 'edit'>;
  checks?: ReadonlySet<string>;
  attachments?: ReadonlyMap<string, string>;
  mcpTools?: ReadonlySet<string>;
  mcp?: {
    callTool(
      request: { name: string; arguments: Record<string, unknown> },
      schema: undefined,
      options: { signal: AbortSignal },
    ): Promise<unknown>;
  };
}
export function workspaceTools(options: {
  resolveSession(id: string): Workspace | undefined | Promise<Workspace | undefined>;
  checks?: ReadonlyMap<string, (workspace: Workspace, context: ToolContext) => Promise<unknown>>;
  mcp?: Array<{ name: string; description: string; inputSchema: Tool['inputSchema'] }>;
}): Record<string, Tool>;
