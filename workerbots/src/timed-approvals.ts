import { randomUUID } from "node:crypto";
import type { Approval } from "./engine.js";

export type GrantRange = "ticket" | "board";
export type ApprovalGrant = {id:string; range:GrantRange; ticket?:string; action:string; minutes:number; expiresAt:number};
type Scope = {key:string; boardKey:string; ticket:string; action:string; label:string};

const labels:Record<string,string> = {
  "work.verify":"Request verification",
  "work.comment":"Post comments",
  "work.get":"Read ticket",
  "work.assign":"Assign ticket",
};

export function isApprovalDuration(value:unknown):value is number {
  return typeof value === "number" && [30,60,120,240].includes(value);
}

// Only structured Board tools have stable ticket identities. Free-form command
// names and messages from external runtimes cannot establish a grant.
export function ticketApprovalScope(approval:Approval):Scope|undefined {
  const tool = approval.tool.replace("__", ".");
  const args = approval.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  if (!Object.hasOwn(labels,tool)) return;
  const ticket = tool === "work.verify" ? args.source : args.id;
  if (typeof ticket !== "string" || !/^work-[1-9]\d*$/.test(ticket)) return;
  const target = tool === "work.assign" || tool === "work.verify" ? [args.worker, args.role] : [];
  const label = [labels[tool], ticket, ...target].filter(Boolean).join(" · ");
  const identity = [approval.session_id,approval.agent,tool,...target];
  return {key:JSON.stringify([...identity,ticket]), boardKey:JSON.stringify(identity),
    action:[labels[tool],...target].filter(Boolean).join(" · "), ticket, label};
}

export class TimedApprovals {
  private readonly grants = new Map<string,ApprovalGrant>();
  constructor(private readonly now = Date.now) {}

  allow(scope:Scope, minutes:number, range:GrantRange = "ticket"):void {
    if (!isApprovalDuration(minutes) || (range !== "ticket" && range !== "board")) throw new RangeError("Invalid approval grant");
    this.list();
    this.grants.set(range === "ticket" ? scope.key : scope.boardKey, {
      id:randomUUID(), range, ticket:range === "ticket" ? scope.ticket : undefined,
      action:scope.action, minutes, expiresAt:this.now() + minutes * 60_000,
    });
  }

  allows(scope:Scope):boolean {
    const now = this.now();
    return [scope.key,scope.boardKey].some(key=>(this.grants.get(key)?.expiresAt ?? 0) > now);
  }

  list():ApprovalGrant[] {
    const now = this.now();
    for (const [key,grant] of this.grants) if (grant.expiresAt <= now) this.grants.delete(key);
    return [...this.grants.values()];
  }

  revoke(id:string):boolean {
    for (const [key,grant] of this.grants) if (grant.id === id) return this.grants.delete(key);
    return false;
  }
}
