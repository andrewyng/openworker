import { installedRuntime } from "./runtime-package.js";
import { isAbsolute, dirname, join, posix, resolve } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import {
  Agent,
  EvidenceOptions,
  HarnessError,
  HarnessOptions,
  ResolvedHarnessOptions,
} from "./types.js";

/** Resolve only trusted bundled locations, never an executable from PATH. */
export function resolveOptions(
  options: HarnessOptions = {},
): ResolvedHarnessOptions {
  if (options.evals?.evidence && options.recording?.evidence) {
    throw new HarnessError("InvalidInput","Give the evidence policy once: in evals or in recording, not both");
  }
  if (options.insideOpenShell && (process.platform !== "linux" || !process.env.OPENSHELL_SANDBOX ||
      options.openshellSsh || options.sandbox !== "off" || !options.executable || !isAbsolute(options.executable) ||
      !options.stateDir || !isAbsolute(options.stateDir))) {
    throw new HarnessError("InvalidInput","The contained adapter requires an OpenShell sandbox and explicit native runtime paths.");
  }
  if (options.openshellSsh) {
    if (
      process.platform === "win32" || options.sandbox !== "off"
      || !options.executable || !posix.isAbsolute(options.executable)
      || !options.stateDir || !posix.isAbsolute(options.stateDir)
      || !isAbsolute(options.openshellSsh.configPath)
      || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(options.openshellSsh.host)
      || options.modelProviders?.length || options.inheritEnv?.length
    ) throw new HarnessError("InvalidInput", "OpenShell SSH requires trusted local configuration and absolute sandbox runtime paths. Register models through the running sandbox.");
    return { ...options, executable: options.executable, stateDir: options.stateDir };
  }
  const entryPoint = resolve(process.argv[1] ?? process.cwd());
  let entry = dirname(entryPoint);
  try {
    // Electron development launch accepts an application directory, unlike node file.js.
    if (statSync(entryPoint).isDirectory()) entry = entryPoint;
  } catch {
    /* File-based entry resolution still works before startup. */
  }
  const resources = (process as NodeJS.Process & { resourcesPath?: string })
    .resourcesPath;
  const filename =
    process.platform === "win32"
      ? "openworker-harness.exe"
      : "openworker-harness";
  let packaged = false;
  const executable =
    options.executable ??
    process.env.OPENWORKER_EXECUTABLE ??
    [
      resources && join(resources, filename),
      join(entry, filename),
      join(entry, "bin", filename),
      join(entry, "..", "bin", filename),
    ].find((p): p is string => !!p && existsSync(p)) ??
    (() => { const path = installedRuntime(); packaged = !!path; return path; })();
  if (!executable)
    throw new HarnessError(
      "InvalidInput",
      "Bundled harness not found; use a desktop starter or specify executable",
    );
  let appId = options.appId ?? process.env.OPENWORKER_APP_ID;
  if (!appId && !options.stateDir) {
    let dir = entry;
    for (let i = 0; i < 12; i++) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
        if (typeof pkg.name === "string" && pkg.name.length) {
          appId =
            pkg.name.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40) +
            "-" +
            createHash("sha256").update(pkg.name).digest("hex").slice(0, 10);
          break;
        }
      } catch {
        /* Keep looking for the owning application package. */
      }
      if (dirname(dir) === dir) break;
      dir = dirname(dir);
    }
  }
  if (!options.stateDir && (!appId || !/^[a-zA-Z0-9_-]{1,80}$/.test(appId)))
    throw new HarnessError(
      "InvalidInput",
      "Specify appId or stateDir outside a desktop starter/package",
    );
  return {
    ...options,
    executable,
    packagedRuntime: packaged,
    stateDir:
      options.stateDir ?? join(homedir(), ".openworker", appId!, "state"),
  };
}

export function dataOptions(o: import("./types.js").MemoryAndCaptureOptions, agent = false) {
  const memory = agent && o.memory === true && o.memoryScope === undefined ? undefined : o.memory;
  const memoryScope = agent ? undefined : o.memoryScope;
  const conversationSinks = o.conversationSinks;
  if (memory === undefined && memoryScope === undefined && conversationSinks === undefined) return undefined;
  if (memory !== undefined && typeof memory !== "boolean" &&
    (!memory || (typeof memory.provider !== "string" && !memory.autoRecall)))
    throw new HarnessError("InvalidInput", "Specify a memory provider");
  const ids = new Set<string>();
  for (const sink of conversationSinks ?? []) {
    const id = sink.id ?? sink.provider;
    if (!id || ids.has(id) || (sink.samplingRate !== undefined &&
      (!Number.isFinite(sink.samplingRate) || sink.samplingRate < 0 || sink.samplingRate > 1)))
      throw new HarnessError("InvalidInput", "Invalid sink ID or sampling rate");
    ids.add(id);
  }
  return { memory, memoryScope, conversationSinks };
}

export function hostConfig(options: ResolvedHarnessOptions): object {
  for (const p of [
    options.executable,
    options.runner ?? options.executable,
    options.stateDir,
    ...(options.sessions?.directory ? [options.sessions.directory] : []),
    ...(options.scratch?.directory ? [options.scratch.directory] : []),
    ...(options.coworkers ?? []).flatMap((c) =>
      [c.bundle, c.servers, c.toolPolicy, c.runtimePolicy].filter(
        (p): p is string => p !== undefined,
      ),
    ),
  ]) {
    if (!isAbsolute(p))
      throw new HarnessError(
        "InvalidInput",
        "Executable, runner, storage and coworker configuration paths must be absolute",
      );
  }
  const storage = options.storage;
  if (options.toolFingerprinting === false && (options.sandbox !== "off" || storage?.type === "postgres" || options.openshellSsh || options.insideOpenShell))
    throw new HarnessError("InvalidInput", 'toolFingerprinting: false requires local SQLite storage and sandbox: "off"');
  const compaction = options.compaction;
  validateCompactionTokenCount("maxTriggerTokens", compaction?.maxTriggerTokens, 512);
  validateCompactionTokenCount("keepRecentTokens", compaction?.keepRecentTokens, 0);
  return {
    state_dir: options.stateDir,
    desktop: {
      data_options: dataOptions(options),
      integrations: options.integrations,
      integration_policies: options.integrationPolicies,
      compliance: options.compliance ?? (options.complianceSinks?.length ? {} : undefined),
      compliance_sinks: options.complianceSinks ?? [],
      inherit_env: options.inheritEnv ?? [],
      mcp_servers: options.mcpServers ?? [],
      persist_sessions: options.sessions?.persist ?? true,
      tool_fingerprinting: options.toolFingerprinting === false ? false : undefined,
      ...(options.openshellSsh || options.insideOpenShell ? { sandbox_owned_runner: true } : {}),
      session_dir: options.sessions?.directory,
      scratch_dir: options.scratch?.directory,
      compaction: {
        threshold_pct: compaction?.triggerAtContextFraction ?? 0.8,
        context_window: compaction?.contextWindow ?? 128000,
        additional_instructions: compaction?.additionalInstructions,
        ...(compaction?.maxTriggerTokens === undefined ? {} : { cap_tokens: compaction.maxTriggerTokens }),
        ...(compaction?.keepRecentTokens === undefined ? {} : { keep_recent_tokens: compaction.keepRecentTokens }),
      },
    },
    runner: options.runner ?? options.executable,
    coworkers: (options.coworkers ?? []).map((c) => ({
      bundle: c.bundle,
      model: c.model,
      provider: c.provider ?? "openai",
      servers: c.servers,
      tool_policy: c.toolPolicy,
      runtime_policy: c.runtimePolicy,
    })),
    agents: (options.agents ?? []).map((a) => agentWire(a)),
    storage:
      storage?.type === "postgres"
        ? {
            kind: "postgres",
            connection_env: storage.connectionEnv,
            schema: storage.schema,
            ca_file: storage.caFile ?? null,
            loopback_plaintext: storage.loopbackPlaintext ?? false,
          }
        : { kind: "sqlite" },
    sandbox:
      typeof options.sandbox === "object"
        ? options.sandbox.provider
        : (options.sandbox ?? "openshell"),
    scripted: options.scripted ?? false,
    telemetry: options.telemetry ?? null,
    ...(options.sessionRetentionDays !== undefined ? { session_retention_days: options.sessionRetentionDays } : {}),
    ...(options.evals?.evidence || options.evals?.judge ? { evals: {
      ...(options.evals.evidence ? { evidence: evidenceWire(options.evals.evidence) } : {}),
      ...(options.evals.judge ? { judge: given({
        model: options.evals.judge.model ? { connection: options.evals.judge.model.connection, model: options.evals.judge.model.model } : undefined,
        calls_per_day: options.evals.judge.callsPerDay, tokens_per_day: options.evals.judge.tokensPerDay,
        max_input_bytes: options.evals.judge.maxInputBytes, max_output_tokens: options.evals.judge.maxOutputTokens,
      }) } : {}),
    } } : {}),
    ...(options.recording ? { recording: {
      evaluations: options.recording.evaluations ?? false,
      max_pending_evaluations:options.recording.maxPendingEvaluations??10000,
      evaluation_retention_days:options.recording.evaluationRetentionDays??30,
      evaluation_sinks:(options.recording.evaluationSinks??[]).map(s=>({name:s.name,url:s.url,authorization_env:s.authorizationEnv,include_explanation:s.includeExplanation??false})),
      evidence: options.recording.evidence ? evidenceWire(options.recording.evidence) : null,
      database: options.recording.database.type === "sqlite"
        ? {kind:"sqlite",path:resolve(options.recording.database.path)}
        : {kind:"postgres",connection_env:options.recording.database.connectionEnv,schema:options.recording.database.schema,ca_file:options.recording.database.caFile ?? null,loopback_plaintext:options.recording.database.loopbackPlaintext ?? false},
      deployment:options.recording.deployment ?? "sdk",
      retention_days:options.recording.retentionDays ?? 30,
      queue_capacity:options.recording.queueCapacity ?? 1024,
    }} : {}),
  };
}
/** The fields that are set. */
function given(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}
function evidenceWire(e: EvidenceOptions) {
  return {user_input:e.userInput??false,assistant_output:e.assistantOutput??false,tool_arguments:e.toolArguments??false,tool_results:e.toolResults??false,max_bytes:e.maxBytes};
}
export function validateCompactionTokenCount(name: string, value: number | undefined, minimum: number): void {
  if (value !== undefined && (!Number.isInteger(value) || value < minimum || value > 1_000_000)) {
    throw new HarnessError("InvalidInput", `compaction.${name} must be an integer from ${minimum} to 1000000`);
  }
}
export function agentWire(a: Agent, depth = 0): object {
  if (a.approvals?.allowWorkspaceReads?.length) throw new Error("Directory approval grants require a cluster runtime profile");
  if (depth > 1)
    throw new HarnessError(
      "InvalidInput",
      "Only one level of subagents is supported",
    );
  if (a.subagents && !Array.isArray(a.subagents)) {
    const {maxChildren = 32, maxConcurrent = 4, limits, childLimits} = a.subagents;
    const inRange = (value: number, min: number, max: number) =>
      Number.isInteger(value) && value >= min && value <= max;
    if (!inRange(maxChildren, 1, 32)) throw new HarnessError("InvalidInput", "subagents.maxChildren must be 1..32");
    if (!inRange(maxConcurrent, 1, maxChildren)) throw new HarnessError("InvalidInput", "subagents.maxConcurrent must be 1..maxChildren");
    for (const [path, cap] of [["subagents.limits", limits], ["subagents.childLimits", childLimits]] as const) {
      if (!cap) continue;
      if (!inRange(cap.maxModelCalls, 1, 10000)) throw new HarnessError("InvalidInput", `${path}.maxModelCalls must be 1..10000`);
      const summary = cap.summaryTokens ?? 512;
      if (!inRange(summary, 128, 2048)) throw new HarnessError("InvalidInput", `${path}.summaryTokens must be 128..2048`);
      if (!inRange(cap.maxOutputTokens, summary + 128, 100_000_000)) throw new HarnessError("InvalidInput", `${path}.maxOutputTokens must be summaryTokens + 128 through 100000000`);
      if (!inRange(cap.maxOutputTokensPerCall ?? 8192, 1, 1_000_000)) throw new HarnessError("InvalidInput", `${path}.maxOutputTokensPerCall must be 1..1000000`);
    }
  }
  // Policy and full definition validation remain authoritative in Rust.
  return {
    id: a.id,
    name: a.name,
    description: a.description,
    instructions: a.instructions,
    integrations: a.integrations,
    limits: a.limits,
    builtin_tools: a.builtinTools,
    tools: a.tools,
    model: a.model,
    provider: a.provider,
    fallback_model: a.fallbackModel,
    planning: a.planning,
    memory: typeof a.memory === "object" ? true : a.memory ?? (a.memoryScope !== undefined ? true : undefined),
    memory_scope: a.memory === false ? undefined : a.memoryScope,
    data_options: dataOptions(a, true),
    scheduling: a.scheduling,
    auto_skip_questions: a.autoSkipQuestions,
    never_allow_read_write_outside_workspace: a.neverAllowReadWriteOutsideWorkspace,
    auto_approver_context: a.autoApproverContext,
    compaction: a.compaction === undefined ? undefined : { additional_instructions: a.compaction.additionalInstructions },
    approvals:
      a.approvals?.mode === "auto"
        ? {
            mode: "auto",
            tools: {
              connection: a.approvals.reviewerModel.provider,
              model: a.approvals.reviewerModel.name,
            },
          }
        : a.approvals,
    subagents: Array.isArray(a.subagents) ? a.subagents.map((child) => agentWire(child, depth + 1)) : undefined,
    standalone_subagents: a.subagents && !Array.isArray(a.subagents) ? a.subagents : undefined,
    servers: a.servers,
    tool_policy: a.toolPolicy,
    runtime_policy: a.runtimePolicy,
  };
}
export function environment(options: HarnessOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const explicit = [...(options.inheritEnv ?? []), ...(options.complianceSinks ?? []).map(s=>s.credentialEnv)];
  if (options.storage?.type === "postgres")
    explicit.push(options.storage.connectionEnv);
  if(options.recording?.database.type === "postgres") explicit.push(options.recording.database.connectionEnv);
  for (const sink of options.recording?.evaluationSinks ?? []) explicit.push(sink.authorizationEnv);
  for (const header of options.telemetry?.headers ?? [])
    if ("value_env" in header) explicit.push(header.value_env);
  for (const key of explicit) {
    if (
      !/^[A-Z_][A-Z0-9_]{0,99}$/.test(key) ||
      process.env[key] === undefined
    ) {
      throw new HarnessError(
        "InvalidInput",
        "Missing or invalid explicitly inherited environment variable",
      );
    }
  }
  for (const key of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "USERPROFILE",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LOCALAPPDATA",
    "LANG",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "OPENSHELL_GATEWAY",
    ...explicit,
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}
