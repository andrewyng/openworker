import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, posix, win32 } from "node:path";
import { promisify } from "node:util";
import { HarnessError } from "./types.js";

const exec = promisify(execFile);
const RUNTIME = "/sandbox/openworker-harness";
const PROJECT_LABEL = "openworker-project";
const PROVISION_LABEL = "openworker-provision";

export type OpenShellTargetOptions = {
  name: string;
  workspace: string;
  project: string;
  executable?: string;
};
export type OpenShellSetupOptions = OpenShellTargetOptions & {
  image: string;
  linuxExecutable: string;
  codexAppServer?: boolean;
  provider?: string;
};
/** Saved connection settings. SSH configuration is fetched again for every connection. */
export type OpenShellSandboxRef = {
  id: string;
  name: string;
  gateway: string;
  gatewayWorkspace: string;
  workspace: string;
  executable: string;
  managed: boolean;
};
export type OpenShellTarget = OpenShellSandboxRef & {
  stateDir: string;
  transport?: "mxc";
  sshConfig: string;
  host: string;
};
/** A managed sandbox identity or a claim recorded before its creation. */
export type OpenShellSandboxClaim = Pick<OpenShellSandboxRef, "name" | "gateway" | "gatewayWorkspace">
  & ({ id: string } | { provision: string });

type Gateway = { name?: string; active?: boolean; endpoint?: string; type?: string; is_remote?: boolean };
type Sandbox = { id: string; phase: string; labels?: Record<string, string> };
export type OpenShellProvider = { name: string; modelProvider: "anthropic" | "openai" };
const PROVIDERS = {
  anthropic: { env: "ANTHROPIC_API_KEY", host: "api.anthropic.com", path: "/v1/messages", auth: "header", header: "x-api-key" },
  openai: { env: "OPENAI_API_KEY", host: "api.openai.com", path: "/v1/responses", auth: "bearer", header: "authorization" },
} as const;
type ProviderProfile = {
  id: string; binaries?: string[]; endpoints?: { host?: string; path?: string }[];
  credentials?: { env_vars?: string[] }[];
};
const providerKinds = ["anthropic", "openai"] as const;

function compatibleProvider(profile: ProviderProfile): OpenShellProvider["modelProvider"] | undefined {
  return profile.binaries?.includes(RUNTIME) ? providerKinds.find((kind) =>
    profile.credentials?.some((credential) => credential.env_vars?.includes(PROVIDERS[kind].env))
    && profile.endpoints?.some((endpoint) => endpoint.host === PROVIDERS[kind].host
      && (!endpoint.path || endpoint.path === PROVIDERS[kind].path))) : undefined;
}

function inputError(message: string): HarnessError {
  return new HarnessError("InvalidInput", message);
}
function setupError(message: string): HarnessError {
  return new HarnessError("Setup", message);
}
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sandboxPath(value: string): string {
  if (!posix.isAbsolute(value) || value.length > 3000 || /[\x00-\x1f\x7f]/.test(value))
    throw inputError("OpenShell paths must be absolute Linux paths.");
  return posix.normalize(value).replace(/\/$/, "") || "/";
}

function validateName(name: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,18}$/.test(name))
    throw inputError("Give an OpenShell sandbox name of up to 19 lowercase letters, digits or hyphens.");
}

function validateTarget(options: OpenShellTargetOptions) {
  validateName(options.name);
  if (process.platform === "win32") {
    const local = (path: string | undefined): string => {
      if (!path || !/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(":") || path.split(/[\\/]/).some(c => c === ".." || /[. ]$/.test(c) || /[\x00-\x1f]/.test(c)))
        throw inputError("Give an absolute local drive path granted to the MXC sandbox.");
      return win32.normalize(path);
    };
    const workspace = local(options.workspace), executable = local(options.executable);
    const relativeExecutable = win32.relative(workspace, executable);
    const insideWorkspace = !relativeExecutable.startsWith(".." + win32.sep) && !win32.isAbsolute(relativeExecutable);
    if (win32.parse(workspace).root === workspace || insideWorkspace || win32.extname(executable).toLowerCase() !== ".exe")
      throw inputError("Use a dedicated MXC workspace and stage its executable outside that writable tree.");
    return {workspace, executable, stateDir:win32.join(workspace, ".ow-state-"+digest(options.project+"\0"+options.name).slice(0,16))};
  }
  const workspace = sandboxPath(options.workspace);
  const executable = sandboxPath(options.executable ?? RUNTIME);
  const stateDir = posix.join("/sandbox/.openworker-rust", digest(options.project + "\0" + workspace).slice(0, 20));
  if (!workspace.startsWith("/sandbox/") || workspace === stateDir || stateDir.startsWith(workspace + "/")
    || workspace.startsWith(stateDir + "/") || executable === workspace || executable.startsWith(workspace + "/"))
    throw inputError("Choose a dedicated sandbox workspace separate from the runtime and its state directory.");
  return { workspace, executable, stateDir };
}

async function trustedLinuxRuntime(localPath: string): Promise<{ path: string; sha: string }> {
  if (!isAbsolute(localPath)) throw inputError("Give an absolute path to the matching Linux openworker-harness executable.");
  const path = await realpath(localPath);
  const info = await stat(path);
  if (!info.isFile() || info.size < 64 || info.size > 256 * 1024 * 1024)
    throw inputError("The OpenShell runtime must be a Linux ELF executable of at most 256 MiB.");
  const file = await open(path, "r");
  try {
    const signature = Buffer.alloc(4);
    await file.read(signature, 0, signature.length, 0);
    if (!signature.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])))
      throw inputError("The OpenShell runtime must be a Linux ELF executable.");
  } finally {
    await file.close();
  }
  const hash = createHash("sha256");
  for await (const data of createReadStream(path)) hash.update(data);
  return { path, sha: hash.digest("hex") };
}

/** OpenShell lifecycle commands scoped to a named Docker gateway on the current machine. */
export class LocalOpenShell {
  private constructor(readonly gateway: string, readonly workspace: string, private readonly env: NodeJS.ProcessEnv) {}

  static async connect(name?: string, workspace?: string): Promise<LocalOpenShell> {
    if (!["darwin", "linux", "win32"].includes(process.platform))
      throw inputError("The OpenShell CLI preview is available on Windows, macOS and Linux.");
    const env = { ...process.env };
    delete env.OPENSHELL_GATEWAY;
    delete env.OPENSHELL_GATEWAY_ENDPOINT;
    delete env.OPENSHELL_GATEWAY_INSECURE;
    for (const spec of Object.values(PROVIDERS)) delete env[spec.env];
    const scope = workspace ?? env.OPENSHELL_WORKSPACE ?? "default";
    env.OPENSHELL_WORKSPACE = scope;
    let gateways: Gateway[];
    try {
      const response = await exec("openshell", ["gateway", "list", "-o", "json"], { env, timeout: 15_000, maxBuffer: 256_000 });
      gateways = JSON.parse(response.stdout) as Gateway[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw setupError("Install OpenShell and start its local gateway.");
      throw setupError("OpenShell gateway lookup failed.");
    }
    const local = gateways.filter((gateway) => {
      try {
        const url = new URL(gateway.endpoint ?? "");
        return gateway.type === "local" && gateway.is_remote !== true && ["http:", "https:"].includes(url.protocol)
          && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      } catch { return false; }
    });
    const selected = name ? local.find((gateway) => gateway.name === name)
      : local.find((gateway) => gateway.active) ?? (local.length === 1 ? local[0] : undefined);
    if (!local.length) throw setupError("Start the local OpenShell gateway and try again.");
    if (!selected?.name) throw inputError("Select a local OpenShell gateway with --openshell-gateway NAME.");
    return new LocalOpenShell(selected.name, scope, env);
  }

  static async dockerArchitecture(): Promise<"arm64" | "x64"> {
    try {
      const result = await exec("docker", ["info", "--format", "{{.Architecture}}"], { timeout: 8000, maxBuffer: 4096 });
      const architecture = result.stdout.trim();
      if (["arm64", "aarch64"].includes(architecture)) return "arm64";
      if (["amd64", "x86_64"].includes(architecture)) return "x64";
      throw inputError("This Docker CPU architecture has no packaged OpenWorker runtime.");
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      throw setupError("Start Docker, then run openworker-rust --sandbox openshell again.");
    }
  }

  private async providerCommand(args: string[], env = this.env): Promise<string> {
    try {
      const pending = exec("openshell", ["--gateway", this.gateway, "provider", ...args], {
        env, timeout: 30000, maxBuffer: 1024 * 1024,
      });
      pending.child.stdin?.end();
      return (await pending).stdout;
    } catch {
      // A provider error can include request data. Keep the credential out of diagnostics.
      throw setupError(`OpenShell provider ${args[0]} failed on local gateway "${this.gateway}".`);
    }
  }

  private async profiles(): Promise<ProviderProfile[]> {
    return JSON.parse(await this.providerCommand(["list-profiles", "-o", "json"])) as ProviderProfile[];
  }

  async providers(): Promise<OpenShellProvider[]> {
    const [response, profiles] = await Promise.all([this.providerCommand(["list", "-o", "json"]), this.profiles()]);
    const result = JSON.parse(response) as { providers: { name: string; type: string }[] };
    return result.providers.flatMap((provider) => {
      const profile = profiles.find(({ id }) => id === provider.type);
      const modelProvider = profile && compatibleProvider(profile);
      return modelProvider ? [{ name: provider.name, modelProvider }] : [];
    });
  }

  /** Create a local inference provider limited to the packaged runtime and one API endpoint. */
  async createProvider(kind: OpenShellProvider["modelProvider"], key: string): Promise<OpenShellProvider> {
    const spec = PROVIDERS[kind];
    if (!spec || !key.trim() || Buffer.byteLength(key) > 4096 || /[\r\n\0]/.test(key))
      throw inputError("Provide a single API key of up to 4096 bytes.");
    const name = "ow-rust-" + kind;
    const profiles = await this.profiles();
    const current = profiles.find(({ id }) => id === name);
    // Avoid reusing a profile with a broader binary, route, or credential grant.
    if (current) throw setupError(`OpenShell profile "${name}" already exists. Select its configured provider, or manage that profile in OpenShell.`);
    const directory = await mkdtemp(join(tmpdir(), "openworker-provider-"));
    const profile = join(directory, "provider.json");
    try {
      await writeFile(profile, JSON.stringify({
        id: name, display_name: "OpenWorker Rust " + kind, category: "inference", inference_capable: true,
        credentials: [{ name: "api_key", env_vars: [spec.env], required: true, auth_style: spec.auth, header_name: spec.header }],
        discovery: { credentials: ["api_key"] },
        endpoints: [{ host: spec.host, port: 443, path: spec.path, protocol: "rest", enforcement: "enforce",
          rules: [{ allow: { method: "POST", path: spec.path } }] }],
        binaries: [RUNTIME],
      }), { mode: 0o600 });
      await this.providerCommand(["profile", "import", "--file", profile]);
      try {
        await this.providerCommand(["create", "--name", name, "--type", name, "--credential", spec.env],
          { ...this.env, [spec.env]: key });
      } catch (error) {
        // If the call committed before the reply was lost, keep the profile and reuse the provider.
        try {
          if ((await this.providers()).some((entry) => entry.name === name)) return { name, modelProvider: kind };
          await this.providerCommand(["profile", "delete", name]);
        } catch { /* Keep externally managed state when we cannot confirm it. */ }
        throw error;
      }
      return { name, modelProvider: kind };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async command(args: string[], what: string, timeout = 30_000, group = "sandbox"): Promise<string> {
    try {
      const pending = exec("openshell", ["--gateway", this.gateway, group, ...args], {
        env: this.env, timeout, maxBuffer: 256_000,
      });
      pending.child.stdin?.end();
      return (await pending).stdout;
    } catch (error) {
      const cause = error as Error & { stderr?: string };
      if (args[0] === "get" && /message:\s*"sandbox not found"/i.test(cause.stderr ?? "")) return "";
      throw setupError(`OpenShell ${what} failed.`);
    }
  }

  private async get(name: string): Promise<Sandbox | undefined> {
    const stdout = await this.command(["get", name, "-o", "json"], "sandbox lookup");
    if (!stdout) return undefined;
    const result = JSON.parse(stdout) as Sandbox;
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(result.id ?? "")) throw setupError("Invalid OpenShell sandbox identity.");
    return result;
  }

  private execute(name: string, args: string[], what: string): Promise<string> {
    return this.command(["exec", "--name", name, "--no-tty", "--no-login-shell", "--", ...args], what);
  }

  private async checkTarget(ref: OpenShellSandboxRef): Promise<void> {
    if (!this.matchesGateway(ref) || (await this.get(ref.name))?.id !== ref.id)
      throw setupError("The OpenShell sandbox identity changed.");
  }

  /** Attach an operator-selected provider to this specific sandbox before starting a credentialed process. */
  async attachProvider(ref:OpenShellSandboxRef, name:string):Promise<void> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(name)) throw inputError("Give an existing OpenShell provider name.");
    await this.checkTarget(ref);
    await this.command(["provider","attach",ref.name,name,"--wait","--timeout","30"],"provider attachment",45000);
  }

  /** Locate the default app-server service on this sandbox's local gateway. */
  async codexAppServerUrl(ref: OpenShellSandboxRef): Promise<string> {
    await this.checkTarget(ref);
    const json = await this.command(["list",ref.name,"-o","json"],"Codex service lookup",30000,"service");
    const entries = JSON.parse(json).services as {sandbox:string;workspace:string;service:string;target_port:number;gateway_url:string}[];
    const service = entries?.find(s => s.sandbox===ref.name && s.workspace===ref.gatewayWorkspace &&
      s.service==="" && s.target_port===4500);
    if (!service?.gateway_url) throw setupError("Expose the sandbox's Codex app server on port 4500 or create a fresh app-server sandbox.");
    const url = new URL(service.gateway_url);
    if (!["http:","https:"].includes(url.protocol) || url.hostname!==ref.gatewayWorkspace+"--"+ref.name+".openshell.localhost" ||
        url.username || url.password || url.pathname!=="/" || url.search || url.hash) throw setupError("Unexpected Codex gateway service address.");
    url.protocol = url.protocol==="https:" ? "wss:" : "ws:";
    return url.href;
  }

  async workspaceExec(ref: OpenShellSandboxRef, args: string[]): Promise<string> {
    await this.checkTarget(ref);
    if (process.platform === "win32")
      return this.command(["exec",ref.name,"--no-tty","--workdir",ref.workspace,"--",...args],"MXC workspace operation");
    return this.execute(ref.name, args, "workspace operation");
  }

  async uploadWorkspaceFile(ref: OpenShellSandboxRef, local: string, destination: string): Promise<void> {
    await this.checkTarget(ref);
    await this.command(["upload", ref.name, local, destination], "workspace upload", 120_000);
  }

  async downloadWorkspaceFile(ref: OpenShellSandboxRef, source: string, local: string): Promise<void> {
    await this.checkTarget(ref);
    await this.command(["download", ref.name, source, local], "workspace download", 120_000);
  }

  private async connection(ref: OpenShellSandboxRef, stateDir: string): Promise<OpenShellTarget> {
    if (process.platform === "win32") return { ...ref, stateDir, transport:"mxc", sshConfig:"", host:"" };
    const sshConfig = await this.command(["ssh-config", ref.name], "SSH setup");
    const host = /^Host[ \t]+([a-zA-Z0-9][a-zA-Z0-9_.-]{0,119})[ \t]*$/m.exec(sshConfig)?.[1];
    if (!host) throw setupError("OpenShell did not return an SSH alias for this sandbox.");
    return { ...ref, stateDir, sshConfig, host };
  }

  private reference(sandbox: Sandbox, name: string, paths: ReturnType<typeof validateTarget>, managed: boolean): OpenShellSandboxRef {
    return {
      id: sandbox.id, name, gateway: this.gateway, gatewayWorkspace: this.workspace,
      workspace: paths.workspace, executable: paths.executable, managed,
    };
  }

  private matchesGateway(ref: Pick<OpenShellSandboxRef, "gateway" | "gatewayWorkspace">): boolean {
    return ref.gateway === this.gateway && ref.gatewayWorkspace === this.workspace;
  }

  async attach(options: OpenShellTargetOptions): Promise<OpenShellTarget> {
    const paths = validateTarget(options);
    const sandbox = await this.get(options.name);
    if (sandbox?.phase !== "Ready") throw setupError(`Start the local OpenShell sandbox "${options.name}" first.`);
    return this.connection(this.reference(sandbox, options.name, paths, false), paths.stateDir);
  }

  /** Reconnect using the saved immutable sandbox identity. Managed sandboxes may be restarted. */
  async reopen(ref: OpenShellSandboxRef, project: string, track?: (claim: OpenShellSandboxClaim) => void): Promise<OpenShellTarget> {
    const { stateDir } = validateTarget({ ...ref, project });
    const sandbox = this.matchesGateway(ref) ? await this.get(ref.name) : undefined;
    if (sandbox?.id !== ref.id)
      throw setupError(`OpenShell sandbox "${ref.name}" is missing or has been replaced.`);
    if (ref.managed) {
      if (sandbox.labels?.[PROJECT_LABEL] !== digest(project).slice(0, 24))
        throw setupError(`OpenShell sandbox "${ref.name}" is no longer managed by this project.`);
      track?.({ id: ref.id, name: ref.name, gateway: this.gateway, gatewayWorkspace: this.workspace });
      if (sandbox.phase === "Stopped") await this.command(["start", ref.name], "sandbox start", 90_000);
      else if (sandbox.phase !== "Ready") throw setupError(`OpenShell sandbox "${ref.name}" is ${sandbox.phase}.`);
    } else if (sandbox.phase !== "Ready") {
      throw setupError(`Start the local OpenShell sandbox "${ref.name}" first.`);
    }
    return this.connection(ref, stateDir);
  }

  /** Create or start a project-owned sandbox, install a matching helper and prepare the workspace. */
  async prepare(options: OpenShellSetupOptions, track?: (claim: OpenShellSandboxClaim) => void): Promise<OpenShellTarget> {
    if (process.platform === "win32") throw inputError("Attach a ready MXC sandbox on Windows.");
    const paths = validateTarget(options);
    if (paths.executable !== RUNTIME) throw inputError(`Managed OpenShell setup installs the runner at ${RUNTIME}.`);
    if (!options.image || options.image.length > 255 || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/.test(options.image))
      throw inputError("Give an explicit OCI image reference for OpenShell.");
    if (options.provider !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(options.provider))
      throw inputError("Give the name of an existing OpenShell provider.");
    const local = await trustedLinuxRuntime(options.linuxExecutable);
    const owner = digest(options.project).slice(0, 24);
    const address = { name: options.name, gateway: this.gateway, gatewayWorkspace: this.workspace };
    let sandbox = await this.get(options.name);
    let provision: string | undefined;
    if (!sandbox) {
      provision = randomUUID();
      track?.({ ...address, provision });
      await this.command(["create", "--name", options.name, "--from", options.image,
        "--label", `${PROJECT_LABEL}=${owner}`, "--label", `${PROVISION_LABEL}=${provision}`,
        "--detach", "--no-auto-providers",
        ...(options.codexAppServer ? [
          ...(options.provider ? ["--provider",options.provider] : []),
          "--no-tty","--expose","4500","--","codex","app-server","--listen","ws://127.0.0.1:4500",
        ] : ["--","/bin/sleep","infinity"])], "sandbox creation", 180_000);
      sandbox = await this.get(options.name);
    }
    if (sandbox?.labels?.[PROJECT_LABEL] !== owner || (provision && sandbox.labels[PROVISION_LABEL] !== provision))
      throw setupError("The sandbox name is already in use. Choose a new name for managed setup or attach to the prepared sandbox.");
    const ref = this.reference(sandbox, options.name, paths, true);
    track?.({ ...address, id: ref.id });
    if (sandbox.phase === "Stopped") await this.command(["start", options.name], "sandbox start", 90_000);
    else if (sandbox.phase !== "Ready") throw setupError(`OpenShell sandbox "${options.name}" is ${sandbox.phase}.`);

    const current = () => this.execute(options.name, ["sh", "-c", 'if test -f "$1"; then sha256sum "$1"; else printf missing; fi', "runtime", RUNTIME], "runtime verification");
    const installed = (await current()).trim().split(/\s+/, 1)[0];
    if (installed === "missing") {
      const directory = await mkdtemp(join(tmpdir(), "openworker-linux-"));
      try {
        const stage = join(directory, basename(RUNTIME));
        await copyFile(local.path, stage);
        await chmod(stage, 0o755);
        await this.command(["upload", options.name, stage, "/sandbox"], "runtime upload", 90_000);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    } else if (installed !== local.sha) {
      throw setupError("This sandbox has a different runtime. Choose a new sandbox name for this build.");
    }
    if ((await current()).trim().split(/\s+/, 1)[0] !== local.sha)
      throw setupError("The installed Linux runtime did not match the requested executable.");
    await this.execute(options.name, ["mkdir", "-p", "--", paths.workspace], "workspace preparation");
    if (options.provider)
      await this.command(["provider", "attach", options.name, options.provider, "--wait", "--timeout", "30"], "provider attachment", 45_000);
    return this.connection(ref, paths.stateDir);
  }

  /** Release compute owned by this project. Missing, stopped, or replaced sandboxes need no action. */
  async stopOwned(claim: OpenShellSandboxClaim, project: string): Promise<void> {
    if (!this.matchesGateway(claim)) return;
    validateName(claim.name);
    const sandbox = await this.get(claim.name);
    if (!sandbox || sandbox.phase === "Stopped" || sandbox.labels?.[PROJECT_LABEL] !== digest(project).slice(0, 24))
      return;
    if ("id" in claim ? sandbox.id !== claim.id : sandbox.labels[PROVISION_LABEL] !== claim.provision) return;
    await this.command(["stop", claim.name], "sandbox stop");
  }

  /** Stop compute and preserve its workspace. A replaced sandbox is never stopped by a stale target. */
  async stop(target: OpenShellTarget): Promise<void> {
    if (!this.matchesGateway(target) || (await this.get(target.name))?.id !== target.id)
      throw setupError("The OpenShell sandbox identity changed.");
    await this.command(["stop", target.name], "sandbox stop");
  }
}
