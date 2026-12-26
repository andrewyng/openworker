import { randomUUID } from "node:crypto";
import { Mailroom, type Json } from "@openworkerai/harness-sdk";
import { InvitedWorker } from "./invited-worker.js";
import { boardToolNames, workTools } from "./work-board.js";

type Args = Record<string, Json>;
const string = { type: "string" };
function tool(name: string, description: string, properties: Args, required: string[]) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

const workerTools = new Map<string, string>();
const tools = [
  tool("join_request", "Register this session with the named worker invitation. Supply a stable client UUID and the vendor conversation ID to resume it on conflict.", {
    name: string, client_id: string, runtime: string, model: string, conversation_id: string,
  }, ["name", "client_id", "runtime", "model"]),
  tool("claim", "Poll for a task assigned to your identity. Repeat to recover the existing claim.", {}, []),
  tool("finish", "Finish the claimed task after reporting evidence or a blocker.", { claim: string, status: { enum: ["completed", "failed", "needs_check"] }, text: string }, ["claim", "status", "text"]),
];
for (const key of boardToolNames("worker")) {
  const { description, properties, required } = workTools[key];
  const name = "work_" + key;
  tools.push(tool(name, description, { ...properties, claim: string }, [...required, "claim"]));
  workerTools.set(name, "work." + key);
}
for (const [key, value] of Object.entries(Mailroom.tools("worker", () => undefined).tools)) {
  if (key !== "send" && key !== "inbox") continue;
  const schema = value.inputSchema as { properties: Args; required?: string[] };
  tools.push(tool("mailroom_" + key, value.description, { ...schema.properties, claim: string }, [...schema.required ?? [], "claim"]));
  workerTools.set("mailroom_" + key, "mailroom." + key);
}
tools.push(tool("workspace_submit", "Submit the clean, committed assignment checkout.", { claim: string }, ["claim"]));
workerTools.set("workspace_submit", "workspace.submit");

export class DirectWorkerMcp {
  private readonly sessions = new Map<string, { generation: number; client?: string; conversation?:string; access?: string; expiresAt?: number }>();
  constructor(readonly worker: InvitedWorker) {}
  initialize(): string {
    const id = randomUUID();
    // Unjoined clients may disconnect without DELETE. Bound their state per invitation.
    if (this.sessions.size >= 64) {
      const idle = [...this.sessions].find(([, s]) => !s.expiresAt || s.expiresAt <= Date.now());
      if (!idle) throw new Error("Too many connected clients.");
      this.sessions.delete(idle[0]);
    }
    this.sessions.set(id, { generation: this.worker.generation });
    return id;
  }
  close(id: string) { return this.sessions.delete(id); }
  has(id: string) { return this.sessions.get(id)?.generation === this.worker.generation; }
  list() { return tools; }
  async call(id: string, bearer: string, name: string, args: Args, requestId: string): Promise<Json> {
    const session = this.sessions.get(id);
    if (!session || !this.worker.permits(bearer)) return { error: "Worker invitation expired or was revoked." };
    if (name === "join_request") {
      if (args.name !== this.worker.name || typeof args.client_id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(args.client_id))
        return { error: "Use the invited worker name and a stable UUID." };
      if (![args.runtime, args.model].every(value => typeof value === "string" && /^[^\x00-\x1f\x7f]{1,200}$/.test(value) && value.trim()))
        return { error: "Supply the runtime and model used by this client." };
      if(args.conversation_id!==undefined && (typeof args.conversation_id!=="string" || !/^[A-Za-z0-9_-]{1,160}$/.test(args.conversation_id)))return {error:"Use a valid conversation ID."};
      const identity=String(args.conversation_id ?? args.client_id);
      if(session.conversation && session.conversation!==identity)return {error:"Open a new connection for a different conversation."};
      session.conversation=identity;
      if (session.client && session.client !== args.client_id) return { error: "This MCP session is already bound to another client." };
    } else if (!session.client) return { error: "Call join_request first." };
    const client = session.client ?? args.client_id!;
    if (name === "join_request" || !session.access || (session.expiresAt ?? 0) - Date.now() < 5000) {
      const renewal = await this.worker.request("worker.renew", { client, ...(name === "join_request" ? {runtime:args.runtime!, model:args.model!} : {}) }, bearer);
      if (renewal.error) return { error: renewal.error };
      const credential = renewal.result as { access: string; expiresAt: number; deadline: number };
      Object.assign(session, { client, access: credential.access, expiresAt: credential.expiresAt });
      if (name === "join_request") {
        return { name: this.worker.name, deadline: credential.deadline };
      }
    }
    const { claim, ...input } = args;
    let reply;
    const authorization = "Bearer " + session.access;
    if (name === "claim") reply = await this.worker.request("worker.claim", {conversation:session.conversation!}, authorization);
    else if (name === "finish") reply = await this.worker.request("worker.finish", args, authorization);
    else {
      const action = workerTools.get(name);
      if (!action) return { error: "Unknown worker tool." };
      reply = await this.worker.request("worker.tool", { claim: claim ?? null, name: action, args: input, id: id + ":" + requestId }, authorization);
    }
    return reply.error ? { error: reply.error } : reply.result ?? null;
  }
}
