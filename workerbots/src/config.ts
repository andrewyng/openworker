import { isWorkerRuntime, type WorkerRuntime } from "./worker-runtime.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkerPersona } from "./team-personas.js";
import { computerUseRoles } from "./computer-use.js";

export const APPROVAL_MODES = ["ask", "auto-approve", "bypass-approvals"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export { approvalLabels, approvalHelp } from "./approval-modes.js";

export class UsageError extends Error {}
export class VendorSessionMissing extends UsageError {}

export interface CustomProvider {
  /** Short id used in `provider/model`. */
  id: string;
  api: "responses" | "chat-completions" | "anthropic" | "gemini";
  baseUrl?: string;
  /** Name of the environment variable that holds the key. Never the key. */
  apiKeyEnv?: string;
}
type WorkerConcurrencyKey = NonNullable<WorkerPersona["preset"]> | "custom";
export type WorkerConcurrency = Partial<Record<WorkerConcurrencyKey, number>>;
const concurrencyKeys: Record<WorkerConcurrencyKey, true> = {
  implementer: true, verifier: true, researcher: true, designer: true, custom: true,
};

export type WorkerRoute = { runtime: "openworker" | WorkerRuntime; model: string; openshellProvider?: string; openshellImage?: string };
export type WorkerRoles = Record<string, WorkerRoute>;

export interface CliConfig {
  modelOutputLimits?: Record<string, number>;
  leadRuntime?: "openworker"|"claude"|"codex";
  workerRoles?: WorkerRoles;
  model?: string;
  approvalMode?: ApprovalMode;
  reviewerModel?: string;
  providers?: CustomProvider[];
  workerConcurrency?: WorkerConcurrency;
  /** The Lead and its workers may be given the screen with /computer-use. Off unless set here or with --computer-use. */
  computerUse?: boolean;
  /** Only these roles may be given the screen: "lead", "worker" or a role name. Without it, every role may. */
  computerUseRoles?: string[];
}

/** Everything the CLI stores lives under this folder. */
export function cliHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.OW_HOME || env.OPENWORKER_CLI_HOME || join(homedir(), ".openworker", "cli"));
}

export function loadConfig(home: string): CliConfig {
  const file = join(home, "config.json");
  if (!existsSync(file)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new UsageError(`Could not read ${file}: ${(e as Error).message}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new UsageError(`${file} must contain a JSON object`);
  const config = value as CliConfig;
  if (config.computerUse !== undefined && typeof config.computerUse !== "boolean") throw new UsageError(`${file}: computerUse must be true or false.`);
  if (config.computerUseRoles !== undefined) config.computerUseRoles = computerUseRoles(config.computerUseRoles, `${file}: computerUseRoles`);
  if (config.leadRuntime !== undefined && !["openworker","claude","codex"].includes(config.leadRuntime)) throw new UsageError("Unknown configured Lead runtime.");
  if (config.approvalMode !== undefined && !APPROVAL_MODES.includes(config.approvalMode))
    throw new UsageError(`${file}: approvalMode must be one of ${APPROVAL_MODES.join(", ")}`);
  if (config.workerRoles !== undefined && (!config.workerRoles || typeof config.workerRoles !== "object" || Array.isArray(config.workerRoles)
    || !Object.entries(config.workerRoles).every(([role, route]) => /^[a-z][a-z0-9-]{0,39}$/.test(role) && !Object.hasOwn(Object.prototype, role)
      && route && (route.runtime === "openworker" || isWorkerRuntime(route.runtime))
      && (route.openshellProvider === undefined || (typeof route.openshellProvider === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(route.openshellProvider)))
      && (route.openshellImage === undefined || (typeof route.openshellImage === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,254}$/.test(route.openshellImage)))
      && typeof route.model === "string" && /^[^\s\x00-\x1f-][^\s\x00-\x1f]{0,199}$/.test(route.model)
      && (route.runtime !== "openworker" || /^[^/]+\/.+/.test(route.model)))))
    throw new UsageError(`${file}: workerRoles needs a role name, supported runtime and model for every entry.`);
  const concurrency = config.workerConcurrency;
  if (concurrency !== undefined && (!concurrency || typeof concurrency !== "object" || Array.isArray(concurrency)
    || !Object.entries(concurrency).every(([key, limit]) =>
      Object.hasOwn(concurrencyKeys, key) && Number.isSafeInteger(limit) && limit > 0)))
    throw new UsageError(`${file}: workerConcurrency must map implementer, verifier, researcher, designer, or custom to positive integers.`);
  return config;
}

/**
 * Read KEY=VALUE lines into `env`. Values already set in the environment win.
 * Returns the names that were set, never the values.
 */
export function loadEnvFile(path: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const set: string[] = [];
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1]!;
    let value = match[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2)
      value = value.slice(1, -1);
    if (env[name] === undefined || env[name] === "") {
      env[name] = value;
      set.push(name);
    }
  }
  return set;
}

export interface ProjectPaths {
  workspace: string;
  dir: string;
  stateDir: string;
  indexFile: string;
  historyFile: string;
  pidFile: string;
}

/** One state folder per project folder, because the runtime locks its state folder. */
export function projectPaths(home: string, workspace: string, scope?: string): ProjectPaths {
  const real = realpathSync(workspace);
  const label = basename(real).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40) || "project";
  const hash = createHash("sha256").update(scope ? real + "\0" + scope : real).digest("hex").slice(0, 12);
  const dir = join(home, "projects", `${label}-${hash}`);
  mkdirSync(dir, { recursive: true });
  return {
    workspace: real,
    dir,
    stateDir: join(dir, "state"),
    indexFile: join(dir, "sessions.json"),
    historyFile: join(dir, "prompt-history.json"),
    pidFile: join(dir, "cli.pid"),
  };
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/**
 * Where the Rust runtime is. An explicit OPENWORKER_EXECUTABLE wins. Otherwise the SDK finds the
 * packaged one, and a source checkout falls back to its own release build.
 */
export function runtimeExecutable(env: NodeJS.ProcessEnv, packaged: () => string): string | undefined {
  if (env.OPENWORKER_EXECUTABLE) return env.OPENWORKER_EXECUTABLE;
  try {
    packaged();
    return undefined;
  } catch {
    const name = process.platform === "win32" ? "openworker-harness.exe" : "openworker-harness";
    const built = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "harness", "target", "release", name);
    return existsSync(built) ? built : undefined;
  }
}
