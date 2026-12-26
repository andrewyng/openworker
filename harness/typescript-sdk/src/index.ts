import { approvalDecisionOf } from "./approval-decision.js";
import { ownedApplicationServices } from "./application-services.js";
export type {
  ApplicationServiceConfig, ApplicationServices, OwnedApplicationServices, PiiClient,
  PiiCapabilities, PiiContext, PiiSpan, PiiTransform, SearchResult, WebSearchClient,
} from "./application-services.js";
import { validateIntegrationOptions } from "./integration-options.js";
import {Attachment,attachmentArgument,stageInput,userInput,type UserInput} from "./attachments.js";
export { Attachment } from "./attachments.js";
export type { UserInput, InputContent, AttachmentSource } from "./attachments.js";
import { Observability } from "./observability.js";
import { Evals } from "./easy-evals.js";
export { Evals, type Scored, type SnapshotOptions } from "./easy-evals.js";
import { LiveChecks, type EvalRule } from "./evaluate.js";
export * from "./evaluate.js";
import { SessionMemory } from "./memory.js";
export * from "./memory.js";
import { SessionComputerUse } from "./computer-use.js";
export * from "./computer-use.js";
export * from "./computer-helper.js";
export * from "./observability.js";
export * from "./run-record.js";
export * from "./scorers.js";
export * from "./dataset.js";
export * from "./evals.js";
import { normalizeSafety, type SafetyOptions, type SafetyHandler, type SafetyContext, type SafetyDecision } from "./safety.js";
export * from "./safety.js";
import { Service, type ServiceOptions } from "./service.js";
export * from "./service.js";
export * from "./variations.js";
export * from "./coding.js";
export * from "./attempt-output.js";
import { randomUUID } from "node:crypto";
import { isAbsolute, parse, toNamespacedPath } from "node:path";
import { Transport } from "./transport.js";
import { agentWire, dataOptions, validateCompactionTokenCount } from "./config.js";
import {sandboxWire} from "./team-placement.js";
import {
  ToolFailure,
  ToolImageResult,
  checkMemberErrors,
  record,
  providerDiagnostic,
  HarnessError,
  type HarnessOptions,
  type SessionRef,
  type Connection,
  type ModelProvider,
  type AccessToken,
  type ProviderAuth,
  type ApplicationTools,
  type ApplicationTool,
  type LeaseEvent,
  type ToolAccess,
  type McpServer,
  type MessageInput,
  type ControlInput,
  type SessionState,
  type Interruption,
  type Response,
  type RunOptions,
  type ResumeOptions,
  type RunResult,
  type RunEvent,
  type Cursors,
  type ItemSpec,
  type ItemStatus,
  type TeamItem,
  type Json,
  type TeamBoard,
  type ConnectionState,
  type AgentDefinition,
  type ReviewContextProvider,
  type ReviewRequest,
  type SessionOptions,
  type SessionApprovalMode,
  type CompactionReport,
  type ManualCompactionOptions,
  type ChildSpawnOptions,
} from "./types.js";
export * from "./types.js";

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new HarnessError(
      "Aborted",
      "Stopped waiting; agent execution was not cancelled",
    );
}
function resultOf(value: unknown): RunResult {
  const v = record(value);
  if (
    !["completed", "interrupted", "cancelled", "failed"].includes(
      String(v.status),
    ) ||
    !Array.isArray(v.interruptions) ||
    !Number.isSafeInteger(v.cursor) ||
    !(v.final_output === null || typeof v.final_output === "string") ||
    !(v.submission_id === null || typeof v.submission_id === "string")
  ) {
    throw new HarnessError("Protocol", "Invalid terminal run state");
  }
  return {
    status: v.status as RunResult["status"],
    finalOutput: v.final_output as string | null,
    limitReached: (v.limit_reached ?? undefined) as RunResult["limitReached"],
    interruptions: v.interruptions.map(interruptionOf),
    submissionId: v.submission_id as string | null,
    turnId: typeof v.turn_id === "string" ? v.turn_id : null,
    failure: typeof v.failure === "string" ? v.failure : undefined,
    providerError: providerDiagnostic(v.provider_error),
    cursor: Number(v.cursor),
    board: (v.board ?? null) as Json,
  };
}
function interruptionOf(value: unknown): Interruption {
  const v = record(value);
  if (
    typeof v.id !== "string" ||
    typeof v.session_id !== "string" ||
    typeof v.agent !== "string" ||
    !(
      (v.kind === "safety" && typeof v.code === "string") ||
      (v.kind === "approval" &&
        typeof v.tool === "string" &&
        v.arguments !== undefined) ||
      (v.kind === "question" &&
        typeof v.question === "string" &&
        Array.isArray(v.options) &&
        v.options.every((o) => typeof o === "string"))
    )
  ) {
    throw new HarnessError("Protocol", "Invalid interruption");
  }
  return v as unknown as Interruption;
}

/** Node.js host owner. Agent logic, storage and permission enforcement remain in Rust. */
export class Harness {
  /** Only the host owner can configure application endpoints. */
  readonly services = ownedApplicationServices(async (method, params) => {
    if (this.capabilities.application_services !== true)
      throw new HarnessError("Setup", "Update the host to use application services");
    return this.request(method, params);
  });
  get observability(): Observability { return new Observability((method,args)=>this.request(method,args as Json)); }
  /**
   * Where to start testing an agent: send a message and score it, score a turn that ran, read a
   * dataset, run it, benchmark setups, compare reports, and score turns as they end.
   */
  get evals(): Evals { return new Evals(this.observability,(agent,rules)=>this.evaluate(agent,rules)); }
  private readonly live = new LiveChecks((method,args)=>this.request(method,args as Json),(key,wire,method)=>this.transport.rememberSafetyRegistration(key,wire,method));
  /**
   * Checks on every future turn of `agent`, written once. When a turn of the agent ends
   * (completed, failed or cancelled), the engine scores it in the background with each rule
   * that covers it: ready-made checks and judges in the engine, `scorers.custom` code here.
   * It never slows or changes the turn.
   *
   * Turns of `runEvals` trials and of sub-agents are not scored: the runner scores its own,
   * and a sub-agent's run is part of its parent's turn. What each rule did is counted in
   * `observability.health()` under `evals`.
   *
   * The rules replace the agent's earlier rules; `[]` stops them. Throws `InvalidInput` for
   * a rule that cannot work: a file check, `save` without evaluation storage, a judge
   * without a model or without message text to read.
   */
  async evaluate(agent:string,rules:EvalRule[]):Promise<void> { await this.agentHandles.get(agent)?.ready(); await this.live.register(agent,rules); }
  static connect(options: ServiceOptions): Promise<Service> {
    return Service.connect(options);
  }
  private readonly callbackOwner = randomUUID();
  private readonly reviewProviders = new Map<string,ReviewContextProvider>();
  private readonly callbacks = new Map<string, ApplicationTool>();
  private readonly callbackRuns = new Map<string, AbortController>();
  private readonly providerAuth = new Map<string, ProviderAuth>();
  private readonly safetyHandlers = new Map<string,{callback:SafetyHandler;ready:Promise<void>}>();
  private constructor(
    private readonly transport: Transport,
    public readonly agents: readonly string[],
  ) {
    transport.onApplicationEvent((event) => {
      if(event.kind==="evals_turn"&&event.owner==="evals"){void this.live.turn(event).catch(()=>{});return;}
      if(event.kind==="review_context" || event.kind==="review_cancel"){
        void this.reviewEvent(event).catch(()=>{});
        return;
      }
      if(event.kind==="safety_call"||event.kind==="safety_cancel"){void this.safetyEvent(event).catch(()=>{});return;}
      if (
        event.kind === "provider_auth" ||
        event.kind === "provider_auth_cancel"
      ) {
        void this.providerAuthEvent(event).catch(() => {});
        return;
      }
      void this.applicationEvent(event).catch(() => {});
    });
    transport.onStateChange((state) => {
      if (state !== "ready")
        for (const controller of this.callbackRuns.values()) controller.abort();
    });
  }
  async safetyOptions(options:SafetyOptions):Promise<Json|undefined> {
    if((options.guardrails||options.hooks||options.blockedOutputOptions)&&this.capabilities.guardrails!==true)throw new HarnessError("Setup","This harness build does not support guardrails");
    return normalizeSafety(options,(ref,callback)=>this.registerSafetyHandler(ref,callback));
  }
  async registerSecurityAdapter(handler:{name:string;version:string},config:import("./types.js").SecurityAdapterConfig):Promise<void> {
    if(this.capabilities.security_adapters!==true)throw new HarnessError("Setup","Security adapters are not included in this harness build");
    const wire={handler,config};
    await this.request("safety/register-adapter",wire);
    this.transport.rememberSafetyRegistration("adapter:"+JSON.stringify(handler),wire,"safety/register-adapter");
  }
  async registerSafetyHandler(ref:{name:string;version:string},callback:SafetyHandler):Promise<void> {
    if(this.capabilities.guardrails!==true)throw new HarnessError("Setup","This harness build does not support guardrails");
    const key=JSON.stringify([ref.name,ref.version]);const old=this.safetyHandlers.get(key);
    if(old){if(old.callback!==callback)throw new HarnessError("InvalidInput","Safety handler identity already registered; use a new version");return old.ready;}
    const wire={handler:ref,owner:this.callbackOwner};
    const ready=this.request("safety/register",wire).then(()=>{this.transport.rememberSafetyRegistration(key,wire);}).catch(error=>{this.safetyHandlers.delete(key);throw error;});
    this.safetyHandlers.set(key,{callback,ready});return ready;
  }
  private async safetyEvent(event:Record<string,unknown>):Promise<void> {
    if(event.owner!==this.callbackOwner)return;
    const id=String(event.invocation_id);
    if(event.kind==="safety_cancel"){this.callbackRuns.get(id)?.abort();return;}
    if(this.callbackRuns.has(id)||this.callbackRuns.size>=64)return;
    const ref=record(event.handler),entry=this.safetyHandlers.get(JSON.stringify([ref.name,ref.version]));
    const controller=new AbortController();this.callbackRuns.set(id,controller);
    const timer=setTimeout(()=>controller.abort(),120000);
    let onAbort=()=>{};
    try {
      if(!entry)throw new Error("Safety callback unavailable");
      const context={...record(event.context),signal:controller.signal} as unknown as SafetyContext;
      const work=Promise.resolve().then(()=>entry.callback(context));
      const cancelled=new Promise<never>((_,reject)=>{onAbort=()=>reject(new Error("Safety check cancelled"));controller.signal.addEventListener("abort",onAbort,{once:true});if(controller.signal.aborted)onAbort();});
      const decision:SafetyDecision=await Promise.race([work,cancelled]);
      if(!controller.signal.aborted)await this.transport.callbackMessage("safety/result",{owner:this.callbackOwner,invocation_id:id,decision});
    } catch {
      if(!controller.signal.aborted)await this.transport.callbackMessage("safety/result",{owner:this.callbackOwner,invocation_id:id,error:true}).catch(()=>{});
    } finally {clearTimeout(timer);controller.signal.removeEventListener("abort",onAbort);this.callbackRuns.delete(id);}
  }
  /** @internal Register a callback on the control lane, outside model history. */
  async bindReviewContext(sessionId:string,provider:ReviewContextProvider):Promise<void>{
    if(this.capabilities.review_context_provider!==true)
      throw new HarnessError("Setup","Update the runtime to use a review context provider");
    if(typeof provider!=="function") throw new HarnessError("InvalidInput","Expected a review context provider");
    const params={session_id:sessionId,owner:this.callbackOwner};
    await this.request("session/review-context",params);
    this.transport.rememberSafetyRegistration("review/"+sessionId,params,"session/review-context");
    this.reviewProviders.set(sessionId,provider);
  }
  private async reviewEvent(event:Record<string,unknown>){
    if(event.owner!==this.callbackOwner || typeof event.invocation_id!=="string")return;
    const id=event.invocation_id;
    if(event.kind==="review_cancel"){this.callbackRuns.get(id)?.abort();return;}
    if(this.callbackRuns.has(id) || this.callbackRuns.size>=64)return;
    const controller=new AbortController();
    this.callbackRuns.set(id,controller);
    const {signal}=controller;
    const token={owner:this.callbackOwner,invocation_id:id};
    const timer=setTimeout(()=>controller.abort(),5000);
    try {
      const request=record(event.request);
      const handler=this.reviewProviders.get(String(request.sessionId));
      if(!handler)throw Error("Missing provider");
      const cancelled=new Promise<never>((_,reject)=>signal.addEventListener("abort",()=>reject(Error("Cancelled")),{once:true}));
      const entries=await Promise.race([handler({...request,signal} as unknown as ReviewRequest),cancelled]);
      if(!Array.isArray(entries)||entries.length>32||Buffer.byteLength(JSON.stringify(entries))>24000)
        throw Error("Invalid evidence");
      if(!signal.aborted)await this.transport.callbackMessage("review/context/result",{...token,entries});
    } catch {
      if(!signal.aborted)await this.transport.callbackMessage("review/context/result",{...token,error:true});
    } finally {clearTimeout(timer);this.callbackRuns.delete(id);}
  }
  async registerTools(registration: ApplicationTools): Promise<void> {
    if (this.capabilities.application_callbacks !== true)
      throw new HarnessError(
        "Setup",
        "Update the bundled runtime to use application callbacks",
      );
    const descriptors = [];
    for (const [name, tool] of Object.entries(registration.tools)) {
      const qualifiedName = `${registration.namespace}.${name}`;
      if (this.callbacks.has(qualifiedName))
        throw new HarnessError(
          "InvalidInput",
          "Application tool already registered on this handle",
        );
      if (typeof tool.execute !== "function")
        throw new HarnessError(
          "InvalidInput",
          "Application callback is required",
        );
      descriptors.push({
        qualified_name: qualifiedName,
        description: tool.description,
        input_schema: tool.inputSchema,
        version: tool.version ?? "1",
      });
    }
    // Install before registration can make the proxy available to an existing agent.
    for (const [name, tool] of Object.entries(registration.tools))
      this.callbacks.set(`${registration.namespace}.${name}`, tool);
    const leased = Object.entries(registration.tools)
      .filter(([, tool]) => typeof tool.lease === "function")
      .map(([name]) => `${registration.namespace}.${name}`);
    if (leased.length && this.capabilities.application_tool_leases !== true) {
      for (const descriptor of descriptors)
        this.callbacks.delete(descriptor.qualified_name);
      throw new HarnessError(
        "Setup",
        "Update the bundled runtime to use leased application tools",
      );
    }
    const wire = {
      owner: this.callbackOwner,
      tools: descriptors,
      ...(leased.length ? { leased } : {}),
    };
    try {
      await this.request("application/register", wire);
    } catch (error) {
      if (
        error instanceof HarnessError &&
        ["Remote", "InvalidInput"].includes(error.code)
      )
        for (const descriptor of descriptors)
          this.callbacks.delete(descriptor.qualified_name);
      throw error;
    }
    this.transport.rememberApplicationRegistration(wire);
  }
  /**
   * Reports what access one session of a leased tool has now. `tool` is the
   * name with its namespace, such as `app.computer_use`. Report every change,
   * with a higher `number` each time.
   */
  async reportToolAccess(
    tool: string,
    sessionId: string,
    access: ToolAccess,
  ): Promise<void> {
    if (typeof this.callbacks.get(tool)?.lease !== "function")
      throw new HarnessError(
        "InvalidInput",
        "Not a leased application tool on this handle",
      );
    await this.transport.callbackMessage("application/lease", {
      owner: this.callbackOwner,
      tool,
      session_id: sessionId,
      number: access.number,
      enabled: access.enabled,
      remaining_seconds: access.remainingSeconds,
      consent_covers_calls: access.consentCoversCalls === true,
      keeps_images: access.keepsImages === true,
      ...(access.status ? { status: access.status } : {}),
      ...(access.record ? { record: access.record } : {}),
    });
  }
  private async leaseEvent(event: Record<string, unknown>): Promise<void> {
    const tool = this.callbacks.get(String(event.tool));
    const sessionId = event.session_id;
    if (typeof tool?.lease !== "function" || typeof sessionId !== "string")
      return;
    const check = event.kind === "lease_check";
    const told: LeaseEvent | undefined = check
      ? { kind: "imageCheck", sessionId }
      : event.notice === "turn_finished"
        ? { kind: "turnFinished", sessionId, completed: event.completed === true }
        : event.notice === "revoke"
          ? { kind: "revoked", sessionId }
          : undefined;
    if (!told) return;
    // A handler that throws or takes too long is a "no".
    let allowed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      allowed =
        (await Promise.race([
          Promise.resolve().then(() => tool.lease!(told)),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), 2000);
          }),
        ])) === true;
    } catch {
      allowed = false;
    } finally {
      clearTimeout(timer);
    }
    if (check && typeof event.invocation_id === "string")
      await this.transport
        .callbackMessage("application/lease_check", {
          owner: this.callbackOwner,
          invocation_id: event.invocation_id,
          allowed,
        })
        .catch(() => {});
  }
  private async applicationEvent(
    event: Record<string, unknown>,
  ): Promise<void> {
    if (
      event.owner === this.callbackOwner &&
      (event.kind === "lease_check" || event.kind === "lease_notice")
    )
      return this.leaseEvent(event);
    if (
      event.owner !== this.callbackOwner ||
      typeof event.invocation_id !== "string"
    )
      return;
    const id = event.invocation_id;
    if (event.kind === "cancel") {
      this.callbackRuns.get(id)?.abort();
      return;
    }
    if (
      event.kind !== "call" ||
      this.callbackRuns.has(id) ||
      this.callbackRuns.size >= 64
    )
      return;
    const controller = new AbortController();
    this.callbackRuns.set(id, controller);
    const timeout = setTimeout(() => controller.abort(), 70_000);
    const context = record(event.context);
    try {
      const tool = this.callbacks.get(String(event.tool));
      if (!tool) throw new Error("Executor unavailable");
      const execution = Promise.resolve().then(() =>
        tool.execute(record(event.arguments) as Record<string, Json>, {
          sessionId: String(context.session_id),
          turnId: String(context.turn_id),
          callId: String(context.call_id),
          qualifiedName: String(event.tool),
          ...(typeof context.model_alias === "string" ? {modelAlias:context.model_alias} : {}),
          workspace: String(context.workspace),
          signal: controller.signal,
          progress: async (message, data = null) => {
            if (controller.signal.aborted)
              throw new Error("Invocation cancelled");
            await this.transport.callbackMessage("application/progress", {
              owner: this.callbackOwner,
              invocation_id: id,
              message,
              data,
            });
          },
        }),
      );
      // Release SDK bookkeeping even if application code ignores cancellation.
      // Aborting cannot undo external effects or forcibly stop a JS handler.
      let cancel: () => void = () => {};
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(new Error("Invocation cancelled"));
        controller.signal.addEventListener("abort", cancel, { once: true });
        if (controller.signal.aborted) cancel();
      });
      let output: Json | ToolImageResult;
      try {
        output = await Promise.race([execution, cancelled]);
      } finally {
        controller.signal.removeEventListener("abort", cancel);
      }
      if (
        output instanceof ToolImageResult &&
        this.capabilities.application_tool_images !== true
      )
        throw new Error("Update the runtime to use application tool images");
      if (!controller.signal.aborted)
        await this.transport.callbackMessage("application/result", {
          owner: this.callbackOwner,
          invocation_id: id,
          output: output instanceof ToolImageResult ? output.data : output,
          ...(output instanceof ToolImageResult
            ? {
                images: [
                  {
                    mime_type: output.image.mimeType,
                    base64: output.image.base64,
                  },
                ],
              }
            : {}),
        });
    } catch (error) {
      if (!controller.signal.aborted)
        await this.transport
          .callbackMessage("application/result", {
            owner: this.callbackOwner,
            invocation_id: id,
            // Only a failure the tool declared carries its message to the engine.
            error:
              error instanceof ToolFailure
                ? { kind: "failed", message: String(error.message).slice(0, 4000) }
                : { code: "application_error" },
          })
          .catch(() => {});
    } finally {
      clearTimeout(timeout);
      this.callbackRuns.delete(id);
    }
  }
  static async start(options: HarnessOptions = {}): Promise<Harness> {
    validateIntegrationOptions(options.integrations);
    const pending:{ref:{name:string;version:string};callback:SafetyHandler}[]=[];
    const safety=await normalizeSafety(options,async(ref,callback)=>{pending.push({ref,callback});});
    const {guardrails:_guards,hooks:_hooks,blockedOutputOptions:_blocked,...launchOptions}=options;
    const transport = await Transport.start(launchOptions,safety);
    if (options.agents?.some(a=>a.subagents && !Array.isArray(a.subagents) && a.subagents.enabled)
        && record(transport.info.capabilities).standalone_subagents !== true) {
      await transport.stop();
      throw new HarnessError("Setup","Update the runtime to enable standalone sub-agents");
    }
    try {
      const listed = record(await transport.request("agent/list", {}));
      if (!Array.isArray(listed.agents))
        throw new HarnessError("Protocol", "Invalid agent list");
      const harness = new Harness(
        transport,
        listed.agents.map((a) => String(record(a).id)),
      );
      for(const {ref,callback} of pending)await harness.registerSafetyHandler(ref,callback);
      for (const provider of options.modelProviders ?? [])
        await harness.setModelProvider(provider);
      return harness;
    } catch (e) {
      await transport.stop();
      throw e;
    }
  }
  get pid(): number | undefined {
    return this.transport.pid;
  }
  get state() {
    return this.transport.state;
  }
  get capabilities(): Readonly<Record<string, unknown>> {
    return { ...record(this.transport.info.capabilities) };
  }
  ready(): Promise<void> {
    return this.transport.ready();
  }
  onStateChange(listener: (state: ConnectionState) => void): () => void {
    return this.transport.onStateChange(listener);
  }
  /** Best-effort hints only: recover authoritative events with event/read and a durable cursor. */
  onJournalHint(
    listener: (method: string, params: unknown) => void,
  ): () => void {
    return this.transport.onJournalHint(listener);
  }
  /** Escape hatch. Requests are not retried after disconnect, including mutations. */
  request<T = unknown>(method: string, params: unknown): Promise<T> {
    return this.transport.request<T>(method, params);
  }
  async setConnection(connection: Connection): Promise<void> {
    if (!connection.apiKey)
      throw new HarnessError("InvalidInput", "A nonempty API key is required");
    await this.request("connection/set", {
      coworker: connection.coworker,
      id: connection.id,
      label: connection.label,
      provider: connection.provider,
      api_key: connection.apiKey,
      persistence: connection.persistence ?? "memory",
    });
  }
  async setModelProvider(provider: ModelProvider): Promise<void> {
    validateIntegrationOptions(provider.integrations);
    const credentials = provider.credentials;
    if (provider.auth && credentials)
      throw new HarnessError(
        "InvalidInput",
        "Use access-token auth or static credentials, not both",
      );
    if (provider.auth && this.capabilities.provider_access_tokens !== true)
      throw new HarnessError(
        "Setup",
        "Update the runtime for access-token authentication",
      );
    if (
      credentials &&
      (credentials.apiKey !== undefined) ===
        (credentials.apiKeyEnv !== undefined)
    )
      throw new HarnessError(
        "InvalidInput",
        "Supply either apiKey or apiKeyEnv",
      );
    let credentialWire;
    if (this.capabilities.sandbox_owned_runner === true) {
      if (provider.auth || (credentials && (!credentials.apiKeyEnv || credentials.storage === "secure")))
        throw new HarnessError("InvalidInput", "OpenShell providers use a sandbox environment variable in memory");
      if (credentials) credentialWire = { api_key_env: credentials.apiKeyEnv };
    } else if (credentials) {
      const apiKey = credentials.apiKeyEnv === undefined ? credentials.apiKey : process.env[credentials.apiKeyEnv];
      if (!apiKey) throw new HarnessError("InvalidInput", "Provider key is unavailable");
      credentialWire = { api_key: apiKey, storage: credentials.storage ?? "secure" };
    }
    await this.request("provider/set", {
      name: provider.name,
      inference_options: provider.inferenceOptions,
      integrations: provider.integrations,
      api: provider.api,
      base_url: provider.baseUrl,
      stream_usage: provider.streamUsage,
      prompt_caching: provider.promptCaching,
      thinking: provider.thinking,
      access_token_auth: provider.auth ? true : undefined,
      credentials: credentialWire,
    });
    if (provider.auth) {
      const binding = {
        name: provider.name,
        owner: this.callbackOwner,
        refresh: !!provider.auth.getToken,
      };
      this.providerAuth.set(provider.name, provider.auth);
      await this.request("provider/auth/register", binding);
      this.transport.rememberProviderAuth(provider.name, binding);
    }
  }
  /** Proactively replace a bearer access token without changing any session. */
  async updateProviderCredentials(
    provider: string,
    token: AccessToken,
  ): Promise<void> {
    await this.request("provider/auth/update", {
      name: provider,
      access_token: token.accessToken,
      expires_at: token.expiresAt,
    });
  }
  /** Explicit short model request. May incur provider usage; creates no agent session. */
  async testModelProvider(model: import("./types.js").Model): Promise<void> {
    if (this.capabilities.provider_probe !== true)
      throw new HarnessError(
        "Setup",
        "Update the runtime for provider connection tests",
      );
    await this.request("provider/test", {
      connection: model.provider,
      model: model.name,
    });
  }
  private async providerAuthEvent(
    event: Record<string, unknown>,
  ): Promise<void> {
    if (
      event.owner !== this.callbackOwner ||
      typeof event.invocation_id !== "string"
    )
      return;
    const id = event.invocation_id;
    if (event.kind === "provider_auth_cancel") {
      this.callbackRuns.get(id)?.abort();
      return;
    }
    if (this.callbackRuns.has(id) || this.callbackRuns.size >= 64) return;
    const controller = new AbortController();
    this.callbackRuns.set(id, controller);
    const timer = setTimeout(() => controller.abort(), 30_000);
    const response: Record<string, unknown> = {
      owner: this.callbackOwner,
      invocation_id: id,
    };
    try {
      const provider = String(event.provider);
      const callback = this.providerAuth.get(provider)?.getToken;
      if (
        !callback ||
        !["missing", "expiring", "rejected"].includes(String(event.reason))
      )
        throw new Error();
      const token = await Promise.race([
        callback({
          provider,
          reason: event.reason as "missing" | "expiring" | "rejected",
          signal: controller.signal,
        }),
        new Promise<never>((_, reject) =>
          controller.signal.addEventListener(
            "abort",
            () => reject(new Error()),
            { once: true },
          ),
        ),
      ]);
      response.access_token = token.accessToken;
      response.expires_at = token.expiresAt;
    } catch {
      response.error = true; // Never send app exception text or credentials in diagnostics.
    } finally {
      clearTimeout(timer);
      this.callbackRuns.delete(id);
    }
    if (!controller.signal.aborted)
      await this.transport.callbackMessage("provider/auth/result", response);
  }
  async connectMcpServer(
    server: Extract<McpServer, { transport: "streamable-http" }>,
  ): Promise<void> {
    if (server.transport !== "streamable-http")
      throw new HarnessError(
        "InvalidInput",
        "Use startMcpServer for executables",
      );
    await this.request("mcp/register", server);
  }
  async startMcpServer(
    server: Omit<Extract<McpServer, { transport: "stdio" }>, "transport">,
  ): Promise<void> {
    await this.request("mcp/register", { ...server, transport: "stdio" });
  }
  /** Creates a reusable handle. Await ready() or newSession() to confirm registration. */
  createAgent(definition: AgentDefinition): AgentHandle {
    validateIntegrationOptions(definition.integrations);
    if ((typeof definition.memory === "object" || definition.conversationSinks !== undefined) && this.capabilities.memory_providers !== true)
      throw new HarnessError("Setup", "Update the host to configure memory providers and conversation sinks");
    const {reviewContextProvider,...rest}=definition;
    const handle = new AgentHandle(this, structuredClone(rest), reviewContextProvider);
    this.agentHandles.set(definition.name, handle);
    return handle;
  }
  private readonly agentHandles = new Map<string, AgentHandle>();
  /** @internal Kept for a managed engine's restart. */
  rememberRegistration(key: string, wire: unknown, method: string): void {
    this.transport.rememberSafetyRegistration(key, wire, method);
  }
  async listAgents(): Promise<string[]> {
    const result = record(await this.request("agent/list", {}));
    if (!Array.isArray(result.agents))
      throw new HarnessError("Protocol", "Invalid agent list");
    return result.agents.map((a) => String(record(a).id));
  }
  async newTeam(
    lead: string,
    options: SessionOptions & AgentTeamOptions,
  ): Promise<AgentTeam> {
    const session = await this.session(lead, options);
    return this.attachTeam(session, options);
  }
  async attachTeam(
    lead: Session,
    options: AgentTeamOptions,
  ): Promise<AgentTeam> {
    const doc = record(
      await this.request("agent-team/create", {
        session_id: lead.id,
        agent_id: options.agentId ?? "lead",
        agent_types: options.agentTypes,
        ...(options.workspaceDefaults ? {workspace_defaults:{repository:options.workspaceDefaults.repository,base:options.workspaceDefaults.base,agent_types:options.workspaceDefaults.agentTypes}} : {}),
        policy: {
          communication: options.communication ?? {
            board: true,
            directMessages: false,
          },
          max_instances: options.maxInstances ?? 32,
        },
        ...(options.limits ? { limits: options.limits } : {}),
        ...(options.delegation ? { delegation: {
          tools: options.delegation.tools,
          models: (options.delegation.models ?? []).map(model => ({connection: model.provider, model: model.name})),
          placements: ["team"], profiles: {},
        }} : {}),
      }),
    );
    return new AgentTeam(this, lead, String(doc.id));
  }
  async resumeTeam(reference: AgentTeamRef): Promise<AgentTeam> {
    const lead = await this.resume(reference.lead);
    const team = new AgentTeam(this, lead, reference.teamId);
    if ((await team.snapshot()).id !== reference.teamId)
      throw new HarnessError("InvalidInput", "Team identity mismatch");
    return team;
  }
  async session(agent: string, options: SessionOptions = {}): Promise<Session> {
    if (dataOptions(options) && this.capabilities.memory_providers !== true)
      throw new HarnessError("Setup", "Update the host to configure memory providers and conversation sinks");
    if (options.contextLimits && !this.capabilities.session_context_limits)
      throw new HarnessError("InvalidInput", "Update the runtime to set per-session context limits");
    validateIntegrationOptions(options.integrations);
    if (options.integrations !== undefined && !this.capabilities.integrations)
      throw new HarnessError("Setup", "Update the host to configure session integrations");
    if ((options.autoApproverContext !== undefined || options.compaction !== undefined) && this.capabilities.application_guidance !== true)
      throw new HarnessError("Setup", "Update the host to configure application guidance");
    if (options.initialHistory !== undefined && this.capabilities.initial_history !== true)
      throw new HarnessError("Setup", "Update the host to import conversation history");
    if (
      options.autoSkipQuestions !== undefined &&
      this.capabilities.sdk_question_policy !== true
    )
      throw new HarnessError(
        "Setup",
        "Update the host to configure SDK question policy",
      );
    if (options.workspace !== undefined && !isAbsolute(options.workspace))
      throw new HarnessError(
        "InvalidInput",
        "Workspace must be an existing absolute directory",
      );
    const v = record(
      await this.request("agent/session", {
        agent,
        workspace: options.workspace,
        scratch: options.scratch,
        safety: await this.safetyOptions(options),
        compliance: options.compliance,
        auto_skip_questions: options.autoSkipQuestions,
        context_limits: options.contextLimits && {context_window: options.contextLimits.contextWindow, threshold_pct: options.contextLimits.compactAtPercent / 100},
        auto_approver_context: options.autoApproverContext,
        compaction: options.compaction === undefined ? undefined : { additional_instructions: options.compaction.additionalInstructions },
        data_options: dataOptions(options),
        integrations: options.integrations,
        initial_history: options.initialHistory,
        name: options.name,
        ...(options.model
          ? {
              model: {
                connection: options.model.provider,
                notify_on_session_state: options.model.notifyOnSessionState,
                model: options.model.name,
              },
            }
          : {}),
      }),
    );
    const session = await this.resume(v.session as SessionRef);
    if (options.labels !== undefined) {
      // A session whose labels are refused is closed, so no turn runs without them.
      try { await session.setLabels(options.labels); }
      catch (e) { await this.request("agent/close", { session_id: session.id }).catch(() => {}); throw e; }
    }
    return session;
  }
  async resume(reference: SessionRef): Promise<Session> {
    const session = new Session(this, structuredClone(reference));
    for (const id of session.memberIds()) {
      if (this.capabilities.session_validate_resume === true)
        await this.request("session/validate-resume", { session_id: id });
      await this.request("session/attach", { session_id: id });
    }
    return session;
  }
  shutdown(): Promise<void> {
    return this.transport.stop();
  }
  /** Read-only recovery: reconnect and repeat a journal/snapshot read, never a mutation. */
  async read<T = unknown>(
    method: "run/wait" | "session/attach",
    params: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!["run/wait", "session/attach"].includes(method)) {
      throw new HarnessError(
        "InvalidInput",
        "Automatic recovery is restricted to journal/snapshot reads",
      );
    }
    while (true) {
      aborted(signal);
      await this.ready();
      try {
        const v = await this.request<T>(method, params);
        aborted(signal);
        return v;
      } catch (e) {
        if (
          !(e instanceof HarnessError) ||
          !["OutcomeUnknown", "Unavailable"].includes(e.code)
        )
          throw e;
        // Queue backpressure is not a process failure. Do not spin a microtask
        // loop that would prevent the queued I/O from ever completing.
        if (e.code === "Unavailable" && this.state === "ready") throw e;
        await this.ready();
      }
    }
  }
}

/** A definition bound to one harness, not a mutable current-session pointer. */
export class AgentHandle {
  private readonly registration: Promise<void>;
  readonly name: string;
  constructor(
    private readonly harness: Harness,
    definition: AgentDefinition,
    private readonly reviewContextProvider?: ReviewContextProvider,
  ) {
    this.name = definition.name;
    this.registration = this.register(definition);
    // Callers may construct a handle before awaiting it; surface failure at ready/newSession.
    void this.registration.catch(() => {});
  }
  private async register(definition: AgentDefinition): Promise<void> {
    const definitions = [definition, ...(Array.isArray(definition.subagents) ? definition.subagents : [])];
    if (definitions.some(a => a.subagents && !Array.isArray(a.subagents) && a.subagents.enabled) && this.harness.capabilities.standalone_subagents !== true)
      throw new HarnessError("Setup", "Update the host to enable standalone sub-agents");
    if (definitions.some(a => a.builtinTools !== undefined) && this.harness.capabilities.builtin_tools !== true)
      throw new HarnessError("Setup", "Update the host to configure built-in tools");
    if (definitions.some(a => a.limits?.maxOutputTokensPerCall !== undefined) && this.harness.capabilities.per_call_output_limit !== true)
      throw new HarnessError("Setup", "Update the host to configure per-call output limits");
    if (this.harness.capabilities.dynamic_agents !== true)
      throw new HarnessError("Setup", "Host does not support dynamic agents");
    const { name, defaultModel, labelKeys, labels, ...rest } = definition;
    await this.harness.request("agent/register", {
      agent: agentWire({
        ...rest,
        id: name,
        name,
        ...(defaultModel
          ? {
              model: {
                connection: defaultModel.provider,
                notify_on_session_state: defaultModel.notifyOnSessionState,
                model: defaultModel.name,
              },
            }
          : {}),
      }),
    });
    if (labelKeys !== undefined || labels !== undefined) {
      const wire = { agent: name, keys: labelKeys ?? [], labels: labels ?? {} };
      const answer = await this.harness.request("observability/labels-agent", wire) as { invalid?: unknown } | null;
      if (typeof answer?.invalid === "string") throw new HarnessError("InvalidInput", answer.invalid);
      // Sent again when a managed engine is restarted.
      this.harness.rememberRegistration(`labels:${name}`, wire, "observability/labels-agent");
    }
  }
  ready(): Promise<void> {
    return this.registration;
  }
  async newSession(options: SessionOptions = {}): Promise<Session> {
    await this.ready();
    const session=await this.harness.session(this.name, options);
    if(this.reviewContextProvider)await session.setReviewContextProvider(this.reviewContextProvider);
    return session;
  }
  async resumeSession(reference: SessionRef): Promise<Session> {
    await this.ready();
    if (reference.agent !== this.name)
      throw new HarnessError(
        "InvalidInput",
        "Session belongs to a different agent",
      );
    const snapshot = record(
      await this.harness.read("session/attach", {
        session_id: reference.session_id,
      }),
    );
    if (record(snapshot.session).coworker !== this.name)
      throw new HarnessError(
        "InvalidInput",
        "Session identity does not match this agent",
      );
    const session=await this.harness.resume(reference);
    if(this.reviewContextProvider)await session.setReviewContextProvider(this.reviewContextProvider);
    return session;
  }
}

export class Session {
  /** Outbox state for the current session. Sent counts acknowledged destinations. */
  async conversationHealth(): Promise<{ pending: number; blocked: number; sent: number; gap?: number }> {
    return this.harness.request("session/conversation-health", {session_id:this.id}) as Promise<{ pending: number; blocked: number; sent: number; gap?: number }>;
  }
  /** Rebind after a raw resume. A missing required callback falls back to manual approval. */
  async setReviewContextProvider(provider:ReviewContextProvider):Promise<void>{
    await this.harness.bindReviewContext(this.id,provider);
  }
  /** Session-specific local application callbacks and cleanup of processes launched in this host. */
  async setLocalToolPolicy(callbacks: string[], ownProcesses = false): Promise<void> {
    if (this.harness.capabilities.local_tool_policy !== true)
      throw new HarnessError("Setup", "Update the host to set a local tool policy");
    await this.harness.request("session/local-tool-policy", { session_id: this.id, callbacks, own_processes: ownProcesses });
  }
  /** One-time upgrade for idle local sessions created without persistent memory. */
  async enableLocalMemory(scope: string): Promise<void> {
    if (this.harness.capabilities.memory_management !== true)
      throw new HarnessError("Setup", "Update the harness host to manage session memory");
    await this.harness.request("session/enable-local-memory", { session_id: this.id, scope });
  }
  /** Application access to the memory scope selected by the agent definition. */
  get memory(): SessionMemory {
    return new SessionMemory(async command => {
      if (this.harness.capabilities.memory_management !== true)
        throw new HarnessError("Setup", "Update the harness host to manage session memory");
      return this.harness.request("session/memory", { session_id: this.id, command });
    });
  }
  /**
   * Grant, read or end screen access for this session. The agent must list `computer.use` in its tools.
   * Only these three calls exist: there is no general way to send a tool its own control requests.
   */
  get computerUse(): SessionComputerUse {
    return new SessionComputerUse(
      () => this.harness.capabilities,
      ({ tool, request }: { tool?: string; request?: object }) =>
        this.harness.request("tool/control", { session_id: this.id, tool, request }),
    );
  }
  constructor(
    private readonly harness: Harness,
    private readonly ref: SessionRef,
  ) {
    if (
      !ref ||
      typeof ref.session_id !== "string" ||
      typeof ref.agent !== "string"
    ) {
      throw new HarnessError("InvalidInput", "Invalid saved session reference");
    }
  }
  get id(): string {
    return this.ref.session_id;
  }
  get agent(): string {
    return this.ref.agent;
  }
  reference(): SessionRef {
    return structuredClone(this.ref);
  }
  memberIds(): string[] {
    return [
      this.id,
      ...(this.ref.team?.workers.map((w) => w.session_id) ?? []),
    ];
  }
  team(): Team | undefined {
    return this.ref.team
      ? new Team(this.harness, this.ref.team.team_id)
      : undefined;
  }
  snapshot(): Promise<unknown> {
    return this.harness.read("session/attach", { session_id: this.id });
  }
  /** Replaces the labels every later turn of this session carries. Names must be declared on the agent (`labelKeys`). */
  async setLabels(labels: Record<string, string>): Promise<void> {
    const answer = await this.harness.request("observability/labels-session", { session_id: this.id, labels }) as { invalid?: unknown } | null;
    if (typeof answer?.invalid === "string") throw new HarnessError("InvalidInput", answer.invalid);
  }
  /**
   * Ends the session's conversation after its latest turn, for `evaluate`'s conversation checks: the next
   * turn starts a new one. Call it where the app knows a conversation is over, such as when a ticket is resolved.
   * A turn still running ends the conversation when it ends.
   */
  async endConversation(): Promise<void> {
    const answer = await this.harness.request("observability/conversation-end", { session_id: this.id }) as { invalid?: unknown } | null;
    if (typeof answer?.invalid === "string") throw new HarnessError("InvalidInput", answer.invalid);
  }
  /** Change a session’s approval policy between turns, or opt in to subsequent calls on a running local worker. */
  async setLocalApprovalMode(mode: "ask" | "auto-approve" | "bypass", futureCalls = false): Promise<void> {
    if (this.harness.capabilities.session_approval_mode !== true)
      throw new HarnessError("Setup", "Update the harness host to change approval mode in place");
    if (futureCalls && !this.harness.capabilities.future_call_approval_mode)
      throw new HarnessError("Setup", "Update the harness host to change approvals during a turn");
    await this.harness.request("session/approval-mode", { session_id: this.id, mode, future_calls:futureCalls });
  }
  /** Before starting local tools, register the base repository for built-in Git inspection of this linked worktree. */
  async registerLocalWorktree(projectRoot: string): Promise<void> {
    if (this.harness.capabilities.local_worktree_registration !== true)
      throw new HarnessError("Setup", "Update the host to register local Git worktrees");
    if (!isAbsolute(projectRoot) || (process.platform === "win32" && parse(projectRoot).root.length === 1))
      throw new HarnessError("InvalidInput", "The Git project root must be an absolute directory");
    await this.harness.request("session/worktree/register", {
      session_id: this.id,
      // Match the drive/UNC namespace used by the runtime's canonical session path.
      project_root: toNamespacedPath(projectRoot),
    });
  }
  /** Queue a collaborator update for the next model step of this exact active submission. */
  async steer(text: string, options: { submissionId: string; noticeId: string }): Promise<{ accepted: boolean; delivered: boolean }> {
    if (this.harness.capabilities.session_steering !== true) return { accepted: false, delivered: false };
    const result = record(await this.harness.request("session/steer", {
      session_id: this.id, submission_id: options.submissionId, notice_id: options.noticeId, text,
    }));
    return { accepted: result.accepted === true, delivered: result.delivered === true };
  }
  async state(): Promise<SessionState> {
    const value = record(
      await this.harness.request("session/state", { session_id: this.id }),
    );
    const compaction = record(value.compaction ?? {});
    return {
      status: value.status as SessionState["status"],
      runId: value.run_id as string | null,
      active: value.active as Json[],
      pending: (value.pending as unknown[]).map(interruptionOf),
      timers: Array.isArray(value.timers)
        ? value.timers.map((v) => {
            const t = record(v);
            return {
              id: String(t.id),
              nextRunAt: Number(t.next_run_at),
              remainingRuns: Number(t.remaining_runs),
            };
          })
        : null,
      capabilities: {
        steering: record(value.capabilities ?? {}).steering === true,
        timers: record(value.capabilities ?? {}).timers === true,
      },
      ...(typeof compaction.enabled === "boolean" &&
        typeof compaction.triggerTokens === "number" &&
        typeof compaction.keepRecentTokens === "number" ? {
          compaction: {
            enabled: compaction.enabled,
            triggerTokens: compaction.triggerTokens,
            keepRecentTokens: compaction.keepRecentTokens,
          },
        } : {}),
      canAcceptMessage: value.can_accept_message === true,
      lastOutcome: value.last_outcome as string | null,
      cursor: Number(value.cursor),
    };
  }
  /** Metadata-only compliance evidence; never returns prompts or tool payloads. */
  async complianceDeliveryHealth():Promise<import("./types.js").ComplianceDeliveryHealth>{return await this.harness.request("compliance/delivery-health",{session_id:this.id}) as unknown as import("./types.js").ComplianceDeliveryHealth;}
  async complianceActivity(query: import("./types.js").ComplianceQuery = {}): Promise<import("./types.js").CompliancePage> {
    return await this.harness.request("compliance/read", { ...query, session_id: this.id }) as unknown as import("./types.js").CompliancePage;
  }
  async resumeSafety():Promise<void>{await this.harness.request("safety/resume",{session_id:this.id});}
  async send(input: MessageInput, options?: RunOptions): Promise<Run>;
  async send(
    input: ControlInput,
    options?: RunOptions,
  ): Promise<{ accepted: true; runId: string | null }>;
  async send(
    input: MessageInput | ControlInput,
    options: RunOptions = {},
  ): Promise<Run | { accepted: true; runId: string | null }> {
    aborted(options.signal);
    if ((options.autoApproverContext !== undefined || options.compaction !== undefined) && this.harness.capabilities.application_guidance !== true)
      throw new HarnessError("Setup", "Update the host to configure application guidance");
    if (options.retainedContext !== undefined && this.harness.capabilities.retained_context !== true)
      throw new HarnessError("Setup", "Update the host to provide retained application context");
    if ((options.instructionAddendum !== undefined || options.output !== undefined) && this.harness.capabilities.turn_context !== true)
      throw new HarnessError("Setup", "Update the host to configure turn context");
    if (options.limits?.maxOutputTokensPerCall !== undefined && this.harness.capabilities.per_call_output_limit !== true)
      throw new HarnessError("Setup", "Update the host to configure per-call output limits");
    if (options.limits && this.harness.capabilities.turn_limits !== true) {
      throw new HarnessError("Setup", "Host does not support turn limits");
    }
    let value = typeof input === "string" ? { text: input } : input;
    if ("content" in value) {
      if(this.harness.capabilities.attachments!==true)throw new HarnessError("Setup","Host does not support attachments");
      value={content:await stageInput(value as UserInput,this.id,(m,p)=>this.harness.request(m,p),options.signal)} as unknown as typeof value;
    }
    const control = value.type === "approval" || value.type === "answer";
    if (control && (options.retainedContext !== undefined || options.autoApproverContext !== undefined||options.compaction !== undefined||options.limits !== undefined||options.guardrails||options.hooks||options.blockedOutputOptions||options.instructionAddendum !== undefined||options.output !== undefined)) {
      throw new HarnessError(
        "InvalidInput",
        "Limits apply only to new message turns",
      );
    }
    const allowed = control
      ? value.type === "approval"
        ? ["type", "interactionId", "targetSessionId", "decision", "reason"]
        : ["type", "interactionId", "targetSessionId", "text"]
      : ["type", "text", "content"];
    if (Object.keys(value).some((key) => !allowed.includes(key)))
      throw new HarnessError(
        "InvalidInput",
        "Mixed or unknown session input fields",
      );
    const submissionId = options.submissionId ?? randomUUID();
    const wire = (value.type === "approval" || value.type === "answer")
      ? {
          ...value,
          interaction_id: value.interactionId,
          target_session_id: value.targetSessionId,
        }
      : value;
    if (control) {
      delete (wire as Record<string, unknown>).interactionId;
      delete (wire as Record<string, unknown>).targetSessionId;
    }
    const result = record(
      await this.harness.request("session/send", {
        session_id: this.id,
        submission_id: submissionId,
        input: wire,
        limits: options.limits,
        retained_context: options.retainedContext,
        instruction_addendum: options.instructionAddendum,
        auto_approver_context: options.autoApproverContext,
        compaction: options.compaction === undefined ? undefined : { additional_instructions: options.compaction.additionalInstructions },
        output: options.output,
        safety: control?undefined:await this.harness.safetyOptions(options),
        labels: options.labels,
      }),
    );
    if (control)
      return { accepted: true, runId: result.run_id as string | null };
    return new Run(
      this.harness,
      this,
      submissionId,
      result.cursors as Cursors,
      options,
    );
  }
  async run(input:string|UserInput,options?:RunOptions):Promise<RunResult>;
  async run(input:string,attachments:Attachment|Attachment[],options?:RunOptions):Promise<RunResult>;
  async run(input: string|UserInput, second:RunOptions|Attachment|Attachment[] = {}, third:RunOptions = {}): Promise<RunResult> {
    const options=attachmentArgument(second)?third:second;
    if(attachmentArgument(second)){if(typeof input!=="string")throw new HarnessError("InvalidInput","Attachments convenience form requires text");input=userInput(input,second);}
    const submissionId = options.submissionId ?? randomUUID();
    try {
      await this.start(input, submissionId, options);
      return await this.resume({ ...options, submissionId });
    } catch (e) {
      if (e instanceof HarnessError) {
        throw new HarnessError(e.code, e.message, {
          ...e.context,
          sessionId: this.id,
          submissionId,
        });
      }
      throw e;
    }
  }
  async runWith(
    input: string|UserInput,
    handler: (i: Interruption) => Response | Promise<Response>,
    options: RunOptions = {},
  ): Promise<RunResult> {
    let result = await this.run(input, options);
    while (result.status === "interrupted") {
      let deferred = false;
      for (const i of result.interruptions) {
        const response = await handler(i);
        deferred ||= "defer" in response;
        await this.respond(i, response);
      }
      if (deferred) return result;
      result = await this.resume({
        ...options,
        submissionId: result.submissionId ?? undefined,
      });
    }
    return result;
  }
  async runStreamed(input:string|UserInput,options?:RunOptions):Promise<RunStream>;
  async runStreamed(input:string,attachments:Attachment|Attachment[],options?:RunOptions):Promise<RunStream>;
  async runStreamed(input:string|UserInput,second:RunOptions|Attachment|Attachment[]={},third:RunOptions={}):Promise<RunStream>{
    const options=attachmentArgument(second)?third:second;
    if(attachmentArgument(second)){if(typeof input!=="string")throw new HarnessError("InvalidInput","Attachments convenience form requires text");input=userInput(input,second);}
    const submissionId = options.submissionId ?? randomUUID();
    const started = await this.start(input, submissionId, options);
    return new RunStream(this.harness, this.id, started.cursors as Cursors, {
      ...options,
      submissionId,
    });
  }
  async resume(options: RunOptions = {}): Promise<RunResult> {
    while (true) {
      const v = record(
        await this.harness.read(
          "run/wait",
          {
            session_id: this.id,
            submission_id: options.submissionId,
            wait_ms: 1000,
          },
          options.signal,
        ),
      );
      if (v.status !== "running") return resultOf(v);
    }
  }
  async resumeStreamed(options: ResumeOptions = {}): Promise<RunStream> {
    const cursors: Cursors = options.cursors ? { ...options.cursors } : {};
    if (!options.cursors) {
      for (const id of this.memberIds()) {
        const snapshot = record(
          await this.harness.read(
            "session/attach",
            { session_id: id },
            options.signal,
          ),
        );
        cursors[id] = Number(snapshot.cursor);
      }
    }
    return new RunStream(this.harness, this.id, cursors, options);
  }
  private async start(
    input: string|UserInput,
    submissionId: string,
    options:RunOptions = {},
  ): Promise<Record<string, unknown>> {
    aborted(options.signal);
    if ((options.autoApproverContext !== undefined || options.compaction !== undefined) && this.harness.capabilities.application_guidance !== true)
      throw new HarnessError("Setup", "Update the host to configure application guidance");
    if (options.retainedContext !== undefined && this.harness.capabilities.retained_context !== true)
      throw new HarnessError("Setup", "Update the host to provide retained application context");
    let content:Record<string,unknown>[]|undefined;
    if(typeof input!=="string"){
      if(this.harness.capabilities.attachments!==true)throw new HarnessError("Setup","Host does not support attachments");
      content=await stageInput(input,this.id,(m,p)=>this.harness.request(m,p),options.signal);
    }
    aborted(options.signal);
    try {
      return record(
        await this.harness.request("run/start", {
          session_id: this.id,
          submission_id: submissionId,
          text: typeof input==="string"?input:undefined,
          content,
          limits:options.limits,
          retained_context: options.retainedContext,
          instruction_addendum:options.instructionAddendum,
          auto_approver_context:options.autoApproverContext,
          compaction: options.compaction === undefined ? undefined : { additional_instructions: options.compaction.additionalInstructions },
          output:options.output,
          safety:await this.harness.safetyOptions(options),
          labels:options.labels,
        }),
      );
    } catch (e) {
      if (e instanceof HarnessError)
        throw new HarnessError(e.code, e.message, {
          method: "run/start",
          sessionId: this.id,
          submissionId,
        });
      throw e;
    }
  }
  async respond(interruption: Interruption, response: Response): Promise<void> {
    if ("defer" in response) return;
    if (
      (interruption.kind === "approval" && !("decision" in response)) ||
      (interruption.kind === "question" && !("answer" in response))
    ) {
      throw new HarnessError(
        "InvalidInput",
        "Approve/deny approvals; answer questions",
      );
    }
    // Membership can grow while the run streams. The host validates the live
    // roster; a stale local SessionRef must not reject a newly spawned child.
    await this.harness.request("session/send", {
      session_id: this.id,
      submission_id: randomUUID(),
      input: {
        type: interruption.kind === "approval" ? "approval" : "answer",
        target_session_id: interruption.session_id,
        interaction_id: interruption.id,
        ...("decision" in response
          ? { decision: response.decision, ...(response.reason !== undefined ? { reason: response.reason } : {}) }
          : { text: response.answer, ...(response.customAnswer ? { custom_answer: true } : {}) }),
      },
    });
  }
  /**
   * Cancels every active turn in this session and its workers. `by` says who stopped the reply (`"user"`, `"timeout"`):
   * the journal keeps it with each turn stopped, and the `finished` check's reason names it. Up to 100 characters, with
   * no personal data (refused if it looks like an email address or a secret).
   */
  async cancel(options: { endTeam?: boolean; by?: string } = {}): Promise<void> {
    checkMemberErrors(
      await this.harness.request("run/cancel", {
        session_id: this.id,
        team: options.endTeam ?? false,
        ...(options.by !== undefined ? { by: options.by } : {}),
      }),
    );
  }
  /** Compact saved context between turns. Null means no eligible history. */
  async compact(options: ManualCompactionOptions = {}): Promise<CompactionReport | null> {
    validateCompactionTokenCount("keepRecentTokens", options.keepRecentTokens, 0);
    const result = record(await this.harness.request("session/compact", {
      session_id: this.id,
      options: {
        additional_instructions: options.additionalInstructions,
        keep_recent_tokens: options.keepRecentTokens,
      },
    }));
    if (result.error === "turn_active") throw new Error("Finish the current turn before compacting");
    if (result.error === "session_closed") throw new Error("Session is closed");
    if (result.error) throw new Error("Could not compact this session");
    return result.compaction as CompactionReport | null;
  }
  /** Set the approval mode for future turns of this session. */
  async setApprovalMode(approval: SessionApprovalMode): Promise<void> {
    const result = record(await this.harness.request("permissions/set-mode", {
      session_id: this.id,
      mode: approval.mode === "auto" ? "auto-approve" : "ask",
      ...(approval.mode === "auto" ? {
        reviewer_model: {
          connection: approval.reviewerModel.provider,
          model: approval.reviewerModel.name,
        },
      } : {}),
    }));
    if (result.updated === true) return;
    switch (result.reason) {
      case "turn_active": throw new Error("Finish or cancel the current turn before changing approval mode");
      case "session_closed": throw new Error("Session is closed");
      case "reviewer_unavailable": throw new Error("Configure an available reviewer model before switching to auto");
      default: throw new Error("Could not change session approval mode");
    }
  }
  async close(): Promise<void> {
    checkMemberErrors(
      await this.harness.request("agent/close", { session_id: this.id }),
    );
  }
}

/** Pull-based journal stream. Only one iterator may consume it at a time. */
/** Journal readers and result waits are independent; neither drives agent execution. */
export class Run {
  constructor(
    private harness: Harness,
    private session: Session,
    public readonly id: string,
    private cursors: Cursors,
    private options: RunOptions,
  ) {}
  events(): RunStream {
    return new RunStream(this.harness, this.session.id, this.cursors, {
      ...this.options,
      submissionId: this.id,
    });
  }
  result(): Promise<RunResult> {
    return this.session.resume({ ...this.options, submissionId: this.id });
  }
}

export class RunStream implements AsyncIterable<RunEvent> {
  private current?: RunResult;
  private consuming = false;
  private saved: Cursors;
  private iterator: AsyncGenerator<RunEvent, RunResult>;
  constructor(
    harness: Harness,
    sessionId: string,
    cursors: Cursors,
    options: RunOptions,
  ) {
    this.saved = { ...cursors };
    this.submissionId = options.submissionId;
    this.iterator = this.produce(harness, sessionId, { ...options });
  }
  /** Save after handling an event. Replays are at-least-once across app crashes. */
  checkpoint(): { submissionId?: string; cursors: Cursors } {
    return { submissionId: this.submissionId, cursors: { ...this.saved } };
  }
  private submissionId?: string;
  private async *produce(
    harness: Harness,
    sessionId: string,
    options: RunOptions,
  ): AsyncGenerator<RunEvent, RunResult> {
    this.submissionId = options.submissionId;
    let cursors = { ...this.saved };
    while (true) {
      const state = record(
        await harness.read(
          "run/wait",
          {
            session_id: sessionId,
            submission_id: options.submissionId,
            cursors,
            wait_ms: 1000,
            max_events: 128,
          },
          options.signal,
        ),
      );
      if (!Array.isArray(state.events) || !state.cursors)
        throw new HarnessError("Protocol", "Missing streamed journal page");
      for (const raw of state.events) {
        aborted(options.signal);
        const item = record(raw);
        const event = record(item.event);
        const sid = String(item.session_id);
        if (!Number.isSafeInteger(event.event_id))
          throw new HarnessError("Protocol", "Invalid journal cursor");
        this.saved[sid] = Number(event.event_id);
        let summary = (item.summary ?? null) as RunEvent["summary"];
        if (summary?.type === "tool_started" || summary?.type === "tool_finished") {
          const wireSummary = record(item.summary);
          // Older hosts retain the ID in the journal but omit it from summaries.
          const callId = wireSummary.call_id ?? record(event.data).call_id;
          summary = {
            type: summary.type, tool: summary.tool,
            callId: typeof callId === "string" ? callId : "",
            ...(typeof wireSummary.qualified_name === "string" ? {qualifiedName: wireSummary.qualified_name} : {}),
            ...(typeof wireSummary.model_alias === "string" ? {modelAlias: wireSummary.model_alias} : {}),
            ...(summary.type === "tool_started" && Object.hasOwn(wireSummary,"arguments") ? {arguments: wireSummary.arguments as Json} : {}),
          };
        }
        if (summary && ["model_attempt_started", "model_attempt_finished", "assistant_delta", "reasoning_delta", "model_activity", "model_route", "model_usage", "provider_error"].includes(summary.type)) {
          const wire = record(item.summary);
          const attemptId = String(wire.attempt_id ?? "");
          switch (summary.type) {
            case "model_attempt_started": summary = { type:summary.type, attemptId, attempt:Number(wire.attempt) }; break;
            case "model_attempt_finished": summary = { type:summary.type, attemptId, status:wire.status as "completed" | "failed" | "interrupted", failure:typeof wire.kind === "string" ? wire.kind as import("./types.js").ProviderFailure : undefined }; break;
            case "assistant_delta": summary = { type:summary.type, attemptId, text:String(wire.text ?? "") }; break;
            case "reasoning_delta": summary = { type:summary.type, attemptId, kind:wire.kind as "summary" | "thinking", text:String(wire.text ?? ""), blockIndex:Number(wire.block_index) }; break;
            case "model_activity": summary = { type:summary.type, attemptId, elapsedMs:Number(wire.elapsed_ms) }; break;
            case "model_route": summary = { type:summary.type, attemptId,
              ...(typeof wire.request_id === "string" ? {requestId:wire.request_id} : {}),
              ...(typeof wire.route_locus === "string" ? {routeLocus:wire.route_locus} : {}),
              ...(typeof wire.response_model === "string" ? {responseModel:wire.response_model} : {}),
            }; break;
            case "model_usage": summary = {type:summary.type,inputTokens:Number(wire.input_tokens),outputTokens:Number(wire.output_tokens),cachedInputTokens:Number(wire.cached_input_tokens),...(wire.purpose === "compaction" ? {purpose:"compaction" as const} : {})}; break;
            case "provider_error": {
              const diagnostic = providerDiagnostic(wire.diagnostic);
              summary = diagnostic ? { type:summary.type, attemptId, diagnostic } : null;
              break;
            }
          }
        }
        const approvalDecision = approvalDecisionOf(item.approval_decision);
        yield {
          ...(approvalDecision ? {approvalDecision} : {}),
          agent: String(item.agent),
          ...(typeof item.agent_id === "string"
            ? { agentId: item.agent_id }
            : {}),
          ...(typeof item.team_id === "string" ? { teamId: item.team_id } : {}),
          ...(typeof item.parent_session_id === "string" ? { parentSessionId: item.parent_session_id } : {}),
          sessionId: sid,
          event: event as unknown as RunEvent["event"],
          summary,
        };
      }
      cursors = state.cursors as Cursors;
      this.saved = { ...cursors };
      if (state.status !== "running" && state.more_events !== true) {
        this.current = resultOf(state);
        return this.current;
      }
    }
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<RunEvent> {
    if (this.consuming)
      throw new HarnessError("InvalidInput", "Stream already has a consumer");
    this.consuming = true;
    try {
      while (true) {
        const next = await this.iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      this.consuming = false;
    }
  }
  /** Drain remaining events if necessary, then return completion or interruptions. */
  async result(): Promise<RunResult> {
    if (this.consuming)
      throw new HarnessError(
        "InvalidInput",
        "Finish consuming the stream before reading its result",
      );
    if (!this.current)
      for await (const _ of this) {
        /* drain */
      }
    if (!this.current)
      throw new HarnessError(
        "Protocol",
        "Stream ended without a terminal state",
      );
    return this.current;
  }
}

export class Team {
  constructor(
    private readonly harness: Harness,
    public readonly id: string,
  ) {}
  async board(): Promise<TeamBoard> {
    const snap = record(
      await this.harness.request("team/snapshot", { team_id: this.id }),
    );
    return (snap.board ?? snap) as TeamBoard;
  }
  events(after = 0): Promise<unknown> {
    return this.harness.request("team/events", { team_id: this.id, after });
  }
  createItem(spec: ItemSpec, requestId?: string): Promise<TeamItem> {
    return this.item(
      "team_create_item",
      { description: "", dependencies: [], ...spec },
      requestId,
    );
  }
  assign(
    itemId: string,
    revision: number,
    workerSession: string,
    requestId?: string,
  ): Promise<TeamItem> {
    return this.item(
      "team_assign",
      {
        item_id: itemId,
        expected_revision: revision,
        session_id: workerSession,
      },
      requestId,
    );
  }
  transition(
    itemId: string,
    revision: number,
    status: ItemStatus,
    requestId?: string,
  ): Promise<TeamItem> {
    return this.item(
      "team_transition",
      { item_id: itemId, expected_revision: revision, status },
      requestId,
    );
  }
  postMessage(
    body: string,
    options: { itemId?: string; recipient?: string; requestId?: string } = {},
  ): Promise<unknown> {
    return this.command(
      "team_post_message",
      {
        body,
        item_id: options.itemId ?? "",
        recipient: options.recipient ?? "",
      },
      options.requestId,
    );
  }
  cancel(requestId?: string): Promise<unknown> {
    return this.command("team_cancel", {}, requestId);
  }
  async command(
    operation: string,
    args: unknown,
    requestId: string = randomUUID(),
  ): Promise<unknown> {
    try {
      return await this.harness.request("team/command", {
        team_id: this.id,
        command: { request_id: requestId, operation, arguments: args },
      });
    } catch (e) {
      if (e instanceof HarnessError)
        throw new HarnessError(e.code, e.message, {
          method: "team/command",
          requestId,
        });
      throw e;
    }
  }
  private async item(
    operation: string,
    args: unknown,
    requestId?: string,
  ): Promise<TeamItem> {
    const value = record(await this.command(operation, args, requestId));
    const item = record(record(value.data).item);
    if (typeof item.id !== "string" || typeof item.revision !== "number")
      throw new HarnessError("Protocol", "Missing team item");
    return item as unknown as TeamItem;
  }
}

/** Named multi-instance teams; the Rust host owns all coordination decisions. */
export interface AgentTeamOptions {
  workspaceDefaults?: import("./types.js").WorkspaceDefaults;
  agentTypes: string[];
  agentId?: string;
  communication?: { board: boolean; directMessages: boolean };
  maxInstances?: number;
  /** App-owned custom-role ceiling; omission disables team_define_type.
   * Custom roles currently share the team's authorized execution environment. */
  delegation?: { tools: string[]; models?: { provider: string; name: string }[] };
  limits?: {
    maxModelCalls: number;
    maxOutputTokens: number;
    summaryTokens?: number;
  };
}
export interface AgentTeamRef {
  lead: SessionRef;
  teamId: string;
}
export class AgentTeam {
  constructor(
    private harness: Harness,
    readonly lead: Session,
    readonly id: string,
  ) {}
  reference(): AgentTeamRef {
    return { lead: this.lead.reference(), teamId: this.id };
  }
  async snapshot(): Promise<Record<string, unknown>> {
    return record(await this.query("snapshot", {}));
  }
  history(
    options: {
      messageId?: string;
      direction?: "before" | "after";
      limit?: number;
    } = {},
  ): Promise<unknown> {
    return this.query("team_read_board", {
      message_id: options.messageId ?? null,
      direction: options.direction ?? "before",
      limit: options.limit ?? 20,
    });
  }
  spawn(
    requestId: string,
    agentType: string,
    agentId: string,
    message: string,
    options: ChildSpawnOptions = {},
  ): Promise<unknown> {
    return this.command(requestId, "team_spawn", {
      ...options,
      model: options.model ? {connection:options.model.provider,model:options.model.name} : undefined,
      sandbox:sandboxWire(options.sandbox),
      agent_type: agentType,
      agent_id: agentId,
      message,
      context: options.context ?? {mode:"fresh"},
    });
  }
  members(options: {after?: string; limit?: number} = {}): Promise<unknown> {
    return this.query("team_manage", {...options, action:"list"});
  }
  retire(requestId: string, agentId: string, mode: "finish_current" | "cancel" = "finish_current"): Promise<unknown> {
    return this.command(requestId,"team_manage",{action:"retire",agent_id:agentId,mode});
  }
  post(requestId: string, message: string): Promise<unknown> {
    return this.command(requestId, "team_post_board", { message });
  }
  sendMessage(
    requestId: string,
    agentId: string,
    message: string,
  ): Promise<unknown> {
    return this.command(requestId, "team_send_message", {
      agent_id: agentId,
      message,
    });
  }
  async stop(requestId: string): Promise<unknown> {
    return this.command(requestId, "stop", {});
  }
  private command(
    request_id: string,
    operation: string,
    args: unknown,
  ): Promise<unknown> {
    return this.query("command", { request_id, operation, arguments: args });
  }
  private query(operation: string, args: unknown): Promise<unknown> {
    return this.harness.request("agent-team/command", {
      session_id: this.lead.id,
      operation,
      arguments: args,
    });
  }
}

export { resolveOpenShellRuntime, resolveRuntimeExecutable } from "./runtime-package.js";
export { LocalOpenShell } from "./local-openshell.js";
export type { OpenShellProvider, OpenShellSandboxClaim, OpenShellSandboxRef, OpenShellSetupOptions, OpenShellTarget, OpenShellTargetOptions } from "./local-openshell.js";
export { Mailroom } from "./mailroom.js";
export type {
  MailroomAgent, MailroomMessage, MailroomSnapshot, MailroomState, MailroomTask,
  MailroomTraceEvent, MailroomWorker, MailroomWorkerControl,
} from "./mailroom.js";
export { SDK_VERSION } from "./version.js";
export * from "./observe.js";
export { loadProject, type ProjectBindings, type LoadedProject } from "./project.js";
