import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export const workerRuntimes = ["claude", "codex", "opencode", "agy"] as const;
export type WorkerRuntime = typeof workerRuntimes[number];

export function isWorkerRuntime(value: unknown): value is WorkerRuntime {
  return workerRuntimes.some(runtime => runtime === value);
}

export function localWorkerExecutable(runtime: WorkerRuntime, env: NodeJS.ProcessEnv): string | undefined {
  const searchPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1];
  const directories = (searchPath ?? "").split(delimiter).filter(isAbsolute);
  const windows = process.platform === "win32";
  if (!windows) directories.push(join(homedir(), ".local", "bin"));
  if (windows && runtime === "agy" && env.LOCALAPPDATA)
    directories.push(join(env.LOCALAPPDATA, "agy", "bin"));
  for (const directory of new Set(directories)) {
    const candidate = join(directory, windows ? runtime + ".exe" : runtime);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* Try the next directory. */ }
  }
}
