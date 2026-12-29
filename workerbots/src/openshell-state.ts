import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { LocalOpenShell, OpenShellSandboxClaim, OpenShellSandboxRef } from "@openworkerai/harness-sdk";
import { projectPaths, readJson, UsageError, writeJsonAtomic, type ProjectPaths } from "./config.js";
import { SessionIndex, type SessionEntry } from "./sessions.js";

export function sandboxPaths(home: string, project: ProjectPaths, sandbox: Pick<OpenShellSandboxRef, "id" | "workspace">): ProjectPaths {
  return projectPaths(home, project.workspace, `${sandbox.id}\0${sandbox.workspace}`);
}

export function rememberSandbox(project: ProjectPaths, paths: ProjectPaths, ref: OpenShellSandboxRef): void {
  const directory = join(project.dir, "openshell-sessions");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(directory, basename(paths.dir) + ".json"), { id: ref.id, workspace: ref.workspace });
}

function entries(directory: string): string[] {
  try { return readdirSync(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function openShellSessions(home: string, project: ProjectPaths): SessionEntry[] {
  const directory = join(project.dir, "openshell-sessions");
  return entries(directory).filter((name) => name.endsWith(".json")).flatMap((name) => {
    const ref = readJson<Pick<OpenShellSandboxRef, "id" | "workspace"> | null>(join(directory, name), null);
    if (!ref || typeof ref.id !== "string" || typeof ref.workspace !== "string") return [];
    const paths = sandboxPaths(home, project, ref);
    return new SessionIndex(paths.indexFile).list().filter((entry) =>
      entry.openshell?.lead?.id === ref.id && entry.openshell.lead.workspace === ref.workspace);
  });
}

type ManagedSandbox = { claim: OpenShellSandboxClaim; worker: boolean };

function validClaim(value: unknown): value is OpenShellSandboxClaim {
  if (!value || typeof value !== "object") return false;
  const claim = value as Partial<OpenShellSandboxClaim>;
  return [claim.name, claim.gateway, claim.gatewayWorkspace].every((entry) => typeof entry === "string" && entry.length > 0)
    && ("id" in claim ? typeof claim.id === "string" && /^[\w.-]{1,128}$/.test(claim.id)
      : "provision" in claim && typeof claim.provision === "string" && /^[a-f0-9-]{36}$/.test(claim.provision));
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** One OpenShell invocation per project. A dead process leaves its managed sandbox identities for recovery. */
export class OpenShellRun {
  private readonly directory: string;
  private readonly file: string;
  private readonly managed: ManagedSandbox[] = [];

  constructor(private readonly project: ProjectPaths, private readonly gateway: LocalOpenShell) {
    this.directory = join(project.dir, "openshell-runs");
    this.file = join(this.directory, process.pid + ".json");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writeFileSync(this.file, "[]\n", { flag: "wx", mode: 0o600 });
  }

  track(claim: OpenShellSandboxClaim, worker = false): void {
    const index = this.managed.findIndex((item) => item.claim.name === claim.name);
    if (index < 0) this.managed.push({ claim, worker });
    else this.managed[index] = { claim, worker };
    writeJsonAtomic(this.file, this.managed);
  }

  async recover(): Promise<void> {
    const stale = entries(this.directory).flatMap((name) => {
      const pid = Number(/^(\d+)\.json$/.exec(name)?.[1]);
      return Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid ? [{ pid, name }] : [];
    });
    if (stale.some(({ pid }) => isAlive(pid)))
      throw new UsageError("OpenWorker is already using OpenShell in this project. Close that session first.");
    for (const { name } of stale) {
      const file = join(this.directory, name);
      // A process can be killed between creating its lock file and writing the initial empty journal.
      const journal = statSync(file).size === 0 ? [] : readJson<ManagedSandbox[] | null>(file, null);
      if (!Array.isArray(journal) || !journal.every((item) =>
        item && validClaim(item.claim) && typeof item.worker === "boolean"))
        throw new UsageError("Could not recover a previous OpenShell run. Its sandbox journal has been preserved.");
      const mine = (item: ManagedSandbox) => item.claim.gateway === this.gateway.gateway && item.claim.gatewayWorkspace === this.gateway.workspace;
      await this.stop(journal.filter(mine));
      const remaining = journal.filter((item) => !mine(item));
      if (remaining.length) writeJsonAtomic(file, remaining);
      else rmSync(file, { force: true });
    }
  }

  private async stop(items: ManagedSandbox[]): Promise<void> {
    const results = await Promise.allSettled(items.map(({ claim, worker }) =>
      this.gateway.stopOwned(claim, this.project.workspace + (worker ? "\0worker" : ""))));
    const failed = items.filter((_, index) => results[index]?.status === "rejected");
    if (failed.length) throw new UsageError(
      `Could not stop managed OpenShell sandboxes ${failed.map(({ claim }) => claim.name).join(", ")}. OpenWorker will retry when you reopen this project.`,
    );
  }

  async close(): Promise<void> {
    await this.stop(this.managed);
    rmSync(this.file, { force: true });
  }
}
