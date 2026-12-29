import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Json, MailroomTask, MailroomWorker, MailroomWorkerControl } from "@openworkerai/harness-sdk";
import type { WorkerPersona } from "./team-personas.js";
import type { WorkerRequest } from "./work-mcp.js";

export const workerAccessMs = 15_000;
const digest = (token: string): Buffer => createHash("sha256").update(token).digest();
const secret = (): string => randomBytes(32).toString("base64url");

export type WorkerOutcome = Awaited<ReturnType<MailroomWorker["run"]>>;
export interface WorkerAssignment {
  task: MailroomTask;
  workspace: string;
  base: string;
  verifies: boolean;
  resolution?:{session:string;feature:string};
  github?: {repository:string;branch?:string};
}

type Action = (tool: string, args: Record<string, Json>, actionId: string, authorized: () => boolean) => Promise<Json>;
type Active = {
  id: string;
  assignment: WorkerAssignment;
  claimed: boolean;
  onClaim?: () => void;
  control: MailroomWorkerControl;
  resolve(outcome: WorkerOutcome): void;
  action: Action;
  verify(outcome: WorkerOutcome): Promise<WorkerOutcome>;
  finishing?: Promise<WorkerOutcome>;
};

export class InvitedWorker {
  generation = 0;
  reported?: { runtime: string; model: string };
  permits(bearer?: string): boolean {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(bearer ?? "")?.[1];
    return !!(token && this.grant && this.grant.deadline > Date.now() && timingSafeEqual(this.grant.hash, digest(token)));
  }
  private grant?: { hash: Buffer; deadline: number };
  private readonly access = new Map<string, number>();
  private client?: string;
  private expiry?: NodeJS.Timeout;
  private active?: Active;
  private lastFinished?: { claim: string; outcome: WorkerOutcome };

  constructor(
    readonly name: string,
    private readonly persona: WorkerPersona,
    private readonly onAvailable: () => void,
  ) {}

  get membership(): "Invited" | "Disconnected" | "Connected" | "Revoked" | "Expired" {
    if (!this.grant) return this.generation ? "Revoked" : "Disconnected";
    if (this.grant.deadline <= Date.now()) return "Expired";
    if (this.online) return "Connected";
    return this.client ? "Disconnected" : "Invited";
  }

  get online(): boolean {
    const now = Date.now();
    return !!this.grant && this.grant.deadline > now && [...this.access.values()].some((expiry) => expiry > now);
  }

  issue(url: string, seconds: number): { token: string; expiresAt: string } {
    const original = secret();
    const deadline = Date.now() + seconds * 1000;
    this.revoke();
    this.grant = { hash: digest(original), deadline };
    return { token: url + "#" + original, expiresAt: new Date(deadline).toISOString() };
  }

  revoke(): void {
    this.generation++;
    this.reported = undefined;
    this.grant = undefined;
    this.access.clear();
    if (this.expiry) clearTimeout(this.expiry);
    if (this.active?.claimed) this.active.control.waiting("Waiting for the invited worker to reconnect");
    if (!this.active) this.client = undefined;
  }

  async run(
    assignment: WorkerAssignment,
    control: MailroomWorkerControl,
    action: Action,
    verify: Active["verify"],
    onClaim?: () => void,
  ): Promise<WorkerOutcome> {
    if (control.signal.aborted) return { status: "cancelled", text: "The worker was stopped before claiming the assignment." };
    if (this.active) return { status: "needs_check", text: "The invited worker already has an active claim." };
    return new Promise((resolve) => {
      const active: Active = { id: randomUUID(), assignment, control, action, verify, onClaim, claimed: false, resolve };
      const stop = () => this.settle(active, active.claimed
        ? { status: "needs_check", text: "The separate worker was asked to stop. Check its outcome before reassigning." }
        : { status: "cancelled", text: "The worker was stopped before claiming the assignment." });
      active.resolve = (outcome) => {
        control.signal.removeEventListener("abort", stop);
        resolve(outcome);
      };
      this.active = active;
      control.waiting("Waiting for the invited worker to claim this assignment");
      control.signal.addEventListener("abort", stop, { once: true });
    });
  }

  private settle(active: Active, outcome: WorkerOutcome): void {
    if (this.active !== active) return;
    this.active = undefined;
    this.lastFinished = { claim: active.id, outcome };
    active.resolve(outcome);
  }

  request: WorkerRequest = async (method, args, authorization): ReturnType<WorkerRequest> => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? "")?.[1];
    const grant = this.grant;
    const now = Date.now();
    if (!token || !grant || grant.deadline <= now) return { status: 403, error: "Worker invitation expired or was revoked." };
    if (method === "worker.renew") {
      if (!timingSafeEqual(grant.hash, digest(token))) return { status: 403, error: "Invalid worker invitation." };
      const client = args.client;
      if (typeof client !== "string" || !/^[a-f0-9-]{36}$/.test(client))
        return { status: 400, error: "Invalid worker client identity." };
      if (this.client && this.client !== client && (this.online || this.active?.claimed))
        return { status: 409, error: "A different client already owns this worker connection or assignment." };
      const reconnecting = !!this.client && !this.online;
      this.client = client;
      for (const [key, expiry] of this.access) if (expiry <= now) this.access.delete(key);
      // Keep the immediately preceding access token valid while its requests drain.
      if (this.access.size >= 2) this.access.delete(this.access.keys().next().value!);
      const access = secret();
      const expiresAt = Math.min(now + workerAccessMs, grant.deadline);
      this.access.set(access, expiresAt);
      if (this.expiry) clearTimeout(this.expiry);
      const markExpired = () => {
        const remaining = expiresAt - Date.now();
        if (remaining > 0) this.expiry = setTimeout(markExpired, remaining).unref();
        else if (!this.online && this.active?.claimed) this.active.control.waiting("Waiting for the invited worker to reconnect");
      };
      this.expiry = setTimeout(markExpired, expiresAt - now).unref();
      if (reconnecting && this.active?.claimed) {
        this.active.control.waiting();
        this.active.control.record({ kind: "tool", time: new Date().toISOString(),
          label: "Worker connection renewed", detail: "Resumed the current claim" });
      }
      if (typeof args.runtime === "string" && typeof args.model === "string" && [args.runtime,args.model].every(value => /^[^\x00-\x1f\x7f]{1,200}$/.test(value)))
        this.reported = {runtime: args.runtime, model: args.model};
      this.onAvailable();
      return { result: { name: this.name, persona: { ...this.persona }, access, expiresAt, deadline: grant.deadline, reportsUsage:true,reportsSessions:true } };
    }

    if ((this.access.get(token) ?? 0) <= now) return { status: 401, error: "Renew the worker connection." };
    const active = this.active;
    if (method === "worker.claim") {
      if (!active) return { result: null };
      if (active.finishing) return { status: 409, error: "This worker's result is still being checked." };
      if(args.conversation!==undefined){
        if(typeof args.conversation!=="string" || !/^[A-Za-z0-9_-]{1,160}$/.test(args.conversation))
          return {status:400,error:"Invalid worker conversation."};
        if(active.assignment.resolution && active.assignment.resolution.session!==args.conversation)
          return {status:409,error:"Resume the original conversation "+active.assignment.resolution.session+" to resolve this assignment."};
      }
      if (!active.claimed) {
        if(args.conversation && !active.assignment.verifies)
          await active.action("workspace.bind_session",{session:args.conversation},"bind-"+active.id,()=>this.active===active && !active.control.signal.aborted);
        active.onClaim?.();
        active.claimed = true;
        active.control.waiting();
      }
      const { task, workspace, base, verifies, github, resolution } = active.assignment;
      return { result: { claim: active.id, taskId: task.id, text: task.text, workspace, base, verifies,...(resolution?{resolution}:{}),...(github?{github}:{}) } };
    }
    if (method === "worker.check") return { result: !!active?.claimed && args.claim === active.id };
    if (method === "worker.finish" && this.lastFinished && args.claim === this.lastFinished.claim) {
      return { result: { status: this.lastFinished.outcome.status } };
    }
    if (!active || !active.claimed || args.claim !== active.id)
      return { status: 409, error: "This assignment is no longer active." };

    switch (method) {
      case "worker.tool": {
        if (typeof args.name !== "string" || typeof args.id !== "string" || !args.id || args.id.length > 160
          || !args.args || typeof args.args !== "object" || Array.isArray(args.args))
          return { status: 400, error: "Invalid worker tool call." };
        if (active.finishing) return { status: 409, error: "This worker's result is still being checked." };
        const authorized = () => this.grant === grant && grant.deadline > Date.now()
          && this.active === active && !active.control.signal.aborted;
        return { result: await active.action(args.name, args.args, args.id, authorized) };
      }
      case "worker.finish": {
        const { status, text } = args;
        if ((status !== "completed" && status !== "failed" && status !== "needs_check")
          || typeof text !== "string" || text.length > 8000)
          return { status: 400, error: "Invalid worker outcome." };
        active.finishing ??= active.verify({ status, text }).catch(() => ({
          status: "needs_check", text: "OpenWorker could not confirm the invited worker's result.",
        }));
        const result = await active.finishing;
        if (this.grant !== grant || grant.deadline <= Date.now()) {
          if (this.active === active) active.finishing = undefined;
          return { status: 403, error: "Renew the invitation before saving the worker's outcome." };
        }
        this.settle(active, result);
        return { result: { status: this.lastFinished?.claim === args.claim ? this.lastFinished.outcome.status : result.status } };
      }
      default:
        return { status: 400, error: "Unknown worker operation." };
    }
  };
}
