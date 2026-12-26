import {roleCatalog, type RoleCard} from "./role-catalog.js";
import type { Json } from "@openworkerai/harness-sdk";
import { UsageError } from "./config.js";

export const teamPersonas = {
  implementer: "On implementation cards, implement the change, run tests and submit the committed revision. On verification cards, follow the Lead’s review instructions and report the evidence.",
  verifier: "Inspect the revision you were assigned, reproduce the requested checks independently, and report observed results with concrete evidence. Follow the Lead’s instructions about the workspace.",
  designer: "Design the requested interaction, explain your choices, and attach the design for review.",
  researcher: "Investigate the assigned question and report findings with specific evidence and relevant file references.",
} as const;

/** `computerUse` is the operator's choice for this one agent on Add agent. Unset, the role switch decides. */
export type WorkerPersona = { computerUse?: boolean; model?: string; runtime?: import("./worker-runtime.js").WorkerRuntime; role: string; instructions?: string; preset?: keyof typeof teamPersonas };
export const validWorkerName = /^[a-z][a-z0-9-]{0,39}$/;

export function supportsWorkerReviewer(runtime = "openworker"): boolean {
  return ["openworker","claude","codex"].includes(runtime);
}

export function presetWorker(role: string): WorkerPersona {
  const name = role.toLowerCase();
  if (!Object.hasOwn(teamPersonas, name)) return Object.hasOwn(roleCatalog,name) ? {role,instructions:roleCatalog[name]!.summary+" Record your findings and checks on the assigned ticket."} : { role };
  const preset = name as keyof typeof teamPersonas;
  return { role, preset, instructions: teamPersonas[preset] };
}

export function workerPersona(args: Record<string, Json>): WorkerPersona {
  const preset = args.preset;
  const prompt = args.system_prompt;
  if (typeof preset === "string" && Object.hasOwn(teamPersonas, preset) && prompt === undefined)
    return presetWorker(preset);
  if (preset === undefined && typeof prompt === "string" && prompt.trim() && Buffer.byteLength(prompt.trim()) <= 4000) {
    const role = typeof args.role === "string" && args.role.trim() ? args.role.trim() : "Custom worker";
    if (role.length <= 120 && !/[\x00-\x1f\x7f]/.test(role)) return { role, instructions: prompt.trim() };
  }
  throw new UsageError("Choose a predefined persona or provide a custom system prompt up to 4,000 bytes.");
}

export const capabilityTags = ["Coding", "Design", "QA", "Research", "AI"] as const;
export type CustomRole = { label: string; summary: string; tags: string[]; skills: string[]; prompt: string };
export type TeamStaffing = {
  defaultWorkerApproval?:import("./work-board.js").WorkerApprovalMode;
  managed: Record<string, {runtime:string; model?:string; defaultModel?:string; approvalMode?:import("./config.js").ApprovalMode; editableApprovals?:boolean}>;
  types: Record<string, Omit<CustomRole,"prompt">>;
  routes: Record<string,{runtime:string;model:string}>;
  catalog?: Record<string,RoleCard>;
  presets: string[];
  tags: readonly string[];
  runtimes: string[];
  localRuntimes?: readonly import("./worker-runtime.js").WorkerRuntime[];
  canAdd: boolean;
  /** Present when workers on this engine can be given the screen. `roles` is the role switch; no list means every role. */
  computerUse?: {roles?: string[]};
  /**
   * What the Lead reads about the screen, in words: `computerUse` alone is an empty object when
   * every role is covered, and a model reads that as "nobody has access".
   */
  screen?: {rule: string; workers: Record<string,string>};
};

export function customRole(args: Record<string,Json>): CustomRole {
  const text = (key:string) => typeof args[key] === "string" ? (args[key] as string).trim() : "";
  const label = text("typeName"), summary = text("summary"), prompt = text("system_prompt");
  const values = (key:string) => [...new Set(text(key).split(",").map(s => s.trim()).filter(Boolean))];
  const tags = values("tags"), skills = values("skills");
  if (!label || label.length > 48 || /[\x00-\x1f]/.test(label)) throw new UsageError("Enter a type name up to 48 characters.");
  if (!summary || summary.length > 360 || summary.split(/\r?\n/).length > 3) throw new UsageError("Use one to three short lines for the Lead.");
  if (!prompt || Buffer.byteLength(prompt)>4000) throw new UsageError("Enter a system prompt up to 4,000 bytes.");
  if (!tags.length || tags.some(tag => !capabilityTags.some(t => t === tag))) throw new UsageError("Select one or more capability tags.");
  if (skills.length > 16 || skills.some(s => !/^[a-zA-Z0-9][\w.:/-]{0,79}$/.test(s.replace(/^(project|personal|bundled):/, "")))) throw new UsageError("Enter up to 16 installed skill names.");
  return {label,summary,prompt,tags,skills};
}
