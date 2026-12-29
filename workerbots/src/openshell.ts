import { HarnessError, LocalOpenShell, type OpenShellSandboxClaim, type OpenShellSandboxRef, type OpenShellSetupOptions, type OpenShellTarget, type OpenShellTargetOptions } from "@openworkerai/harness-sdk";
import { UsageError } from "./config.js";

export type OpenShellSession = OpenShellTarget & { keyless: boolean; appServerUrl?:string };
export type SetupOptions = Pick<OpenShellSetupOptions, "image" | "linuxExecutable" | "provider" | "codexAppServer">;
export type OpenShellSessionSettings = {
  lead: OpenShellSandboxRef;
  workers: OpenShellSandboxRef[];
  keyless: boolean;
  modelUrl?: string;
  setup?: SetupOptions;
};

export function sandboxRef(target: OpenShellTarget): OpenShellSandboxRef {
  const { id, name, gateway, gatewayWorkspace, workspace, executable, managed } = target;
  return { id, name, gateway, gatewayWorkspace, workspace, executable, managed };
}

export function validSandboxRef(value: unknown): value is OpenShellSandboxRef {
  if (!value || typeof value !== "object") return false;
  const ref = value as Partial<OpenShellSandboxRef>;
  return [ref.id, ref.name, ref.gateway, ref.gatewayWorkspace, ref.workspace, ref.executable]
    .every((entry) => typeof entry === "string" && entry.length > 0) && typeof ref.managed === "boolean";
}

export function openShellModelUrl(value: string | undefined, keyless: boolean): string | undefined {
  if (value === undefined && !keyless) return undefined;
  let url: URL;
  try { url = new URL(value ?? ""); }
  catch { throw new UsageError("Give a valid OpenShell model API URL."); }
  const loopback = ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash
    || (keyless && !loopback) || (url.protocol !== "https:" && !(loopback && url.protocol === "http:")))
    throw new UsageError("Use an HTTPS model URL or loopback HTTP, without credentials, queries or fragments. Keyless models require loopback.");
  return url.href;
}

export async function connectOpenShell(
  gateway: LocalOpenShell,
  input: OpenShellTargetOptions & { keyless: boolean; codexAppServer?:boolean },
  setup?: SetupOptions,
  track?: (claim: OpenShellSandboxClaim) => void,
  saved?: OpenShellSandboxRef,
): Promise<OpenShellSession> {
  try {
    const target = saved ? await gateway.reopen(saved, input.project, track)
      : setup ? await gateway.prepare({ ...input, ...setup }, track)
        : await gateway.attach(input);
    return { ...target, keyless: input.keyless, ...(input.codexAppServer ? {appServerUrl:await gateway.codexAppServerUrl(target)} : {}) };
  } catch (error) {
    if (error instanceof HarnessError) throw new UsageError(error.message);
    throw error;
  }
}
