import { readJson, writeJsonAtomic, UsageError, type ApprovalMode } from "./config.js";
import type { OpenShellSessionSettings } from "./openshell.js";
import type { GitTeamRef } from "./git-team.js";

/** What the CLI remembers about a session. The conversation itself lives in the runtime's store. */
export interface SessionEntry {
  id: string;
  selectedSkills?: string[];
  retainedWorkerSkills?: boolean;
  leadMemoryScope?: string;
  agent: string;
  title: string;
  model: string;
  mode: ApprovalMode;
  leadModel?:string;
  leadLimits?:import("./model-limits.js").ModelLimits;
  leadApprovalMode?: ApprovalMode;
  reviewer?: string;
  /** Created for a run with nobody there: the agent's questions are not put to a person. */
  autoAnswer?: boolean;
  createdAt: string;
  updatedAt: string;
  turns: number;
  mcpFingerprint?: string;
  openshell?: OpenShellSessionSettings;
  workerSandbox?: string;
  workerSandboxes?: string[];
  boardRoles?: Record<string, string>;
  managedRoles?: boolean;
  leadRuntime?: "claude" | "codex";
  harnessProtocol?: "acp";
  teamProtocol?: "acp" | "app-server";
  vendorSessionId?: string;
  vendorModel?: string;
  gitTeam?: GitTeamRef;
  subagents?: boolean;
  forkedFrom?: string;
}

export class SessionIndex {
  constructor(private readonly file: string) {}

  /** Newest first. */
  list(): SessionEntry[] {
    const all = readJson<SessionEntry[]>(this.file, []);
    return (Array.isArray(all) ? all : []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  latest(): SessionEntry | undefined {
    return this.list()[0];
  }
  /** A full id, or any unique start of one (with or without the `s_` prefix). */
  find(idOrPrefix: string): SessionEntry {
    return findSession(this.list(), idOrPrefix);
  }
  save(entry: SessionEntry): void {
    const all = this.list().filter((s) => s.id !== entry.id);
    all.push(entry);
    writeJsonAtomic(this.file, all);
  }
}

export function findSession(all: SessionEntry[], idOrPrefix: string): SessionEntry {
  const entry = matchSession(all, idOrPrefix);
  if (entry) return entry;
  throw new UsageError(`No session "${idOrPrefix.trim()}" in this project. Run \`owteams-cli session list\`.`);
}

export function matchSession(all: SessionEntry[], idOrPrefix: string): SessionEntry | undefined {
  const wanted = idOrPrefix.trim();
  const matches = all.filter(
    (s) => s.id === wanted || s.id.startsWith(wanted) || s.id.replace(/^s_/, "").startsWith(wanted),
  );
  if (matches.length <= 1) return matches[0];
  throw new UsageError(`"${wanted}" matches ${matches.length} sessions. Give more of the id.`);
}

export function shortId(id: string): string {
  return id.replace(/^s_/, "").slice(0, 8);
}

export function titleFrom(prompt: string): string {
  const line = prompt.replace(/\s+/g, " ").trim();
  return line.length > 60 ? line.slice(0, 59) + "…" : line || "Untitled";
}

/** "5 minutes ago". */
export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return "just now";
  const steps: [number, string][] = [
    [60, "minute"],
    [60, "hour"],
    [24, "day"],
  ];
  let value = seconds;
  let unit = "second";
  for (const [size, name] of steps) {
    if (value < size) break;
    value = Math.floor(value / size);
    unit = name;
  }
  return `${value} ${unit}${value === 1 ? "" : "s"} ago`;
}
