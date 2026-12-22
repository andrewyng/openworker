import { maxArtifactBytes } from "./ticket-artifacts.js";
import { DirectWorkerMcp } from "./direct-worker-mcp.js";
import type { InvitedWorker } from "./invited-worker.js";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ToolImageResult, type ApplicationTools, type Json, type ToolContext } from "@openworkerai/harness-sdk";
import { boardToolNames, workTools, type WorkActor, type WorkBoard, type WorkTool } from "./work-board.js";

const protocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
type Binding = { board: WorkBoard; actor: WorkActor; context?: ToolContext; tool?: WorkTool };
type RecordJson = Record<string, Json>;
export type WorkerRequest = (method: string, args: RecordJson, authorization?: string) => Promise<{
  status?: number; result?: Json; error?: string;
}>;

function object(value: unknown): RecordJson | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordJson : undefined;
}

function descriptor(tool: WorkTool) {
  const { description, properties, required } = workTools[tool];
  return {
    name: `work.${tool}`, description,
    inputSchema: { type: "object" as const, properties, required, additionalProperties: false },
  };
}

async function body(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Request too large.");
    buffers.push(chunk);
  }
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}

export class WorkMcp {
  nativeImages=false;
  private readonly bindings = new Map<string, Binding>();
  private readonly viewers = new Map<WorkBoard, string>();
  private readonly direct = new Map<string, DirectWorkerMcp>();
  private readonly workerEndpoints = new Map<string, WorkerRequest>();
  private readonly assignments = new Map<string, {
    tools: { name: string; description: string; inputSchema: Json }[];
    call(name: string, args: RecordJson, requestId:string,signal:AbortSignal): Promise<Json>;
  }>();
  async assignmentUrl(tools: { name: string; description: string; inputSchema: Json }[], call: (name: string, args: RecordJson, requestId:string,signal:AbortSignal) => Promise<Json>) {
    const base = await this.start();
    const path = `/${randomUUID()}/assignment`;
    this.assignments.set(path, { tools, call });
    return { url: base + path, close: () => this.assignments.delete(path) };
  }

  private listener?: Promise<string>;
  private readonly server: Server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000, keepAliveTimeout: 1_000 },
    (request, response) => {
      void this.receive(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    },
  );

  private start(): Promise<string> {
    this.listener ??= new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server.address();
        if (!address || typeof address === "string") return reject(new Error("Could not start Work MCP."));
        this.server.removeListener("error", reject);
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });
    return this.listener;
  }

  async viewerUrl(board: WorkBoard): Promise<string> {
    const base = await this.start();
    let path = this.viewers.get(board);
    if (!path) {
      path = `/${randomUUID()}/mcp`;
      this.viewers.set(board, path);
      this.bindings.set(path, { board, actor: { role: "viewer" } });
    }
    return base + path;
  }

  async workerUrl(handle: WorkerRequest, invited?: InvitedWorker): Promise<string> {
    const base = await this.start();
    const path = `/${randomUUID()}/worker`;
    this.workerEndpoints.set(path, handle);
    if (invited) this.direct.set(path + "/mcp", new DirectWorkerMcp(invited));
    return base + path;
  }

  tools(role: "lead" | "worker", lookup: (context: ToolContext) => Binding | undefined): ApplicationTools {
    return {
      namespace: "work",
      tools: Object.fromEntries(boardToolNames(role).map((name) => {
        const { description, inputSchema } = descriptor(name);
        return [name, {
          description, inputSchema,
          execute: async (args: RecordJson, context: ToolContext) => {
            const binding = lookup(context);
            if (!binding || context.signal.aborted) return { error: "This session has no active board for that role." };
            try {
              if (role === "lead" && name === "assign" && args.worker!=="You") {
                const item = binding.board.snapshot().items.find(card => card.id === args.id);
                if (item && !item.verifies && !item.owners && item.status === "backlog" && item.revision === args.revision &&
                    (args.role ?? item.role ?? "implementer") === "implementer") {
                  await binding.board.beforeCoding(context.signal);
                  context.signal.throwIfAborted();
                }
              }
              const output=await this.call(binding, name, args, context);
              const image=object(output);
              if(this.nativeImages && name==="read_attachment" && typeof args.message==="string" &&
                args.message.startsWith("feedback-") && typeof image?.imageData==="string" && image.mediaType==="image/png")
                return new ToolImageResult({filename:"feedback.png"},{mimeType:"image/png",base64:image.imageData});
              return output;
            } catch {
              return { error: "Could not reach the Work board. Read its current state before retrying a change." };
            }
          },
        }];
      })),
    };
  }

  private async call(binding: Binding, name: WorkTool, args: RecordJson, context: ToolContext): Promise<Json> {
    const base = await this.start();
    const path = `/${randomUUID()}/mcp`;
    this.bindings.set(path, { ...binding, context, tool: name });
    try {
      const response = await fetch(base + path, {
        method: "POST", redirect: "error",
        headers: {
          "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": protocolVersions[0]!,
        },
        signal: context.signal,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: `work.${name}`, arguments: args } }),
      });
      const result = object(object(await response.json())?.result)?.structuredContent;
      if (!response.ok || result === undefined) throw Error("Invalid response from Work MCP.");
      return result;
    } finally {
      this.bindings.delete(path);
    }
  }

  private async receive(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const base = await this.listener;
    const host = base && new URL(base).host;
    const stop = (status: number): void => { response.writeHead(status).end(); };
    const send = (value: unknown, status = 200): void => {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      response.end(JSON.stringify(value));
    };
    if (request.headers.host !== host || (request.headers.origin !== undefined && request.headers.origin !== base))
      return stop(403);
    const binding = this.bindings.get(request.url ?? "");
    const worker = this.workerEndpoints.get(request.url ?? "");
    const assignment = this.assignments.get(request.url ?? "");
    const direct = this.direct.get(request.url ?? "");
    const bearer = request.headers.authorization ?? "";
    const session = String(request.headers["mcp-session-id"] ?? "");
    if (direct && !direct.worker.permits(bearer)) return stop(403);
    if (direct && request.method === "DELETE") return stop(direct.close(session) ? 200 : 404);
    if (!binding && !worker && !assignment && !direct) return stop(404);
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      return stop(405);
    }
    if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") return stop(415);
    const version = request.headers["mcp-protocol-version"];
    if (version !== undefined && (typeof version !== "string" || !protocolVersions.includes(version))) return stop(400);
    let rpc: RecordJson | undefined;
    try {
      const workerUpload = assignment || (binding?.actor.role === "worker" || binding?.actor.role === "lead") ||
        (direct?.has(session) && direct.worker.permits(bearer)) || (worker && request.headers.authorization);
      rpc = object(await body(request, workerUpload ? Math.ceil(maxArtifactBytes / 3) * 4 + 8192 : 32_768));
    } catch {
      return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } }, 400);
    }
    const id = rpc?.id;
    const error = (code: number, message: string, status = 200): void => send({ jsonrpc: "2.0", id: typeof id === "string" || typeof id === "number" ? id : null, error: { code, message } }, status);
    const result = (value: unknown): void => send({ jsonrpc: "2.0", id, result: value });
    if (rpc?.jsonrpc !== "2.0") return error(-32600, "Invalid JSON-RPC message.", 400);
    if (id === undefined && (typeof rpc.method === "string" || "result" in rpc || "error" in rpc)) return stop(202);
    if ((typeof id !== "string" && typeof id !== "number") || typeof rpc.method !== "string")
      return error(-32600, "Invalid JSON-RPC request.", 400);

    const params = object(rpc.params);
    if (direct) {
      if (rpc.method === "initialize") {
        response.setHeader("Mcp-Session-Id", direct.initialize());
        const version = params?.protocolVersion;
        return result({ protocolVersion: typeof version === "string" && protocolVersions.includes(version) ? version : protocolVersions[0],
          capabilities: { tools: {} }, serverInfo: { name: "openworker-invited-worker", version: "1" } });
      }
      if (!direct.has(session)) return stop(404);
      if (rpc.method === "ping") return result({});
      if (rpc.method === "tools/list") return result({ tools: direct.list() });
      if (rpc.method !== "tools/call") return error(-32601, "Method not found.");
      const args = object(params?.arguments ?? {});
      if (!args || typeof params?.name !== "string") return error(-32602, "Invalid tool call.");
      const value = await direct.call(session, bearer, params.name, args, String(id));
      return result({ content: [{ type: "text", text: JSON.stringify(value) }], isError: !!object(value)?.error });
    }
    if (worker) {
      const reply = await worker(rpc.method, params ?? {}, request.headers.authorization);
      if (reply.error) return error(-32001, reply.error, reply.status);
      return result(reply.result);
    }

    if (!binding && !assignment) return stop(404);
    switch (rpc.method) {
      case "initialize": {
        if (assignment) response.setHeader("Mcp-Session-Id", randomUUID());
        const requested = params?.protocolVersion;
        return result({
          protocolVersion: typeof requested === "string" && protocolVersions.includes(requested) ? requested : protocolVersions[0],
          capabilities: { tools: {} }, serverInfo: { name: "openworker-work-board", version: "1.0.0" },
        });
      }
      case "ping": return result({});
      case "tools/list": return result({ tools: binding ? boardToolNames(binding.actor.role).map(descriptor) : assignment?.tools });
      case "tools/call": {
        if (assignment) {
          const tool = assignment.tools.find((entry) => entry.name === params?.name);
          const args = object(params?.arguments ?? {});
          if (!tool || !args) return error(-32602, "Unknown tool or invalid arguments.");
          const sessionId = request.headers["mcp-session-id"];
          const requestId = sessionId ? JSON.stringify([sessionId,rpc.id]) : randomUUID();
          const controller = new AbortController();
          const disconnect = () => controller.abort();
          response.once("close", disconnect);
          let output: Json;
          try { output = await assignment.call(tool.name, args, requestId, controller.signal); }
          finally { response.off("close", disconnect); }
          if (response.destroyed) return;
          const value=object(output);
          if(tool.name==="work_read_attachment" && value && typeof value.imageData==="string")
            return result({content:[{type:"text",text:value.filename},{type:"image",mimeType:value.mediaType,data:value.imageData}]});
          if(tool.name==="browser_play" && value && typeof value.previewPng==="string"){
            const {previewPng,...metadata}=value;
            return result({content:[{type:"text",text:JSON.stringify(metadata)},{type:"image",mimeType:"image/png",data:previewPng}]});
          }
          return result({ content: [{ type: "text", text: JSON.stringify(output) }], isError: !!object(output)?.error });
        }
        if (!binding) return stop(404);
        const name = boardToolNames(binding.actor.role).find((tool) => params?.name === `work.${tool}`);
        const args = object(params?.arguments ?? {});
        if (!name || !args || (binding.tool && binding.tool !== name))
          return error(-32602, "Unknown tool or invalid arguments.");
        if (binding.context?.signal.aborted) return error(-32603, "This tool call was cancelled.");
        const output = await binding.board.executeTool(binding.actor, name, args, binding.context);
        return result({
          content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output,
          ...(object(output)?.error !== undefined ? { isError: true } : {}),
        });
      }
      default: return error(-32601, "Method not found.");
    }
  }

  async close(): Promise<void> {
    this.assignments.clear();
    this.bindings.clear();
    this.viewers.clear();
    this.direct.clear();
    this.workerEndpoints.clear();
    if (!this.listener || !(await this.listener.catch(() => undefined))) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
