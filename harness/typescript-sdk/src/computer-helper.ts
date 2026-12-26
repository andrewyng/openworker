// Computer use for an application whose engine runs on a server. The screen
// belongs to the machine this code runs on, so the tool runs here too, in a
// helper program this class starts and watches. The helper holds the access
// and every guard. This class passes requests through, tells the server what
// access there is, and answers the server's question before a screenshot is sent.
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { SessionComputerUse } from "./computer-use.js";
import { HarnessError, ToolImageResult, type Json, type LeaseEvent, type ToolAccess } from "./types.js";

const PROTOCOL = 1;
/** The helper drops a longer request line whole. */
const MAX_LINE = 16_000;
const ANSWER_MS = 10_000;
const WATCH_MS = 2_000;

export type ComputerHelperOptions = {
  /** The helper program. Without it, the `OPENWORKER_COMPUTER_HELPER` environment variable. */
  path?: string;
  /** Arguments for the program, when the helper is started through another one. */
  args?: string[];
};
/** What `registerAgent` returned. */
export type ComputerHelperRegistration = {
  reportToolAccess(tool: string, sessionId: string, access: ToolAccess): Promise<boolean>;
};
/** The tool as `registerAgent` takes it. */
export type ComputerHelperTool = {
  description: string;
  inputSchema: Record<string, unknown> & { type: "object" };
  version: string;
  execute(
    args: Record<string, unknown>,
    context: { sessionId: string; turnId: string; callId: string; signal: AbortSignal },
  ): Promise<unknown>;
  lease(event: LeaseEvent): Promise<boolean | void>;
};

type Waiting = { resolve(value: any): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> };
type Known = { number: number; last?: string; enabled: boolean; queue: Promise<unknown> };
type State = {
  status?: Record<string, Json>;
  images_allowed?: boolean;
  consent_covers_calls?: boolean;
  ended?: { session: string; change: Record<string, string | number | boolean> }[];
};

/** The helper refused a request, with its fixed code. */
class Refusal extends HarnessError {
  constructor(
    public readonly refusal: string,
    message: string,
  ) {
    // The same words an engine uses, so `ComputerUseError` reads them the same way.
    super("InvalidInput", `${refusal}: ${message}`);
  }
}

export class ComputerHelper {
  private child?: ChildProcess;
  private starting?: Promise<void>;
  private closed = false;
  private count = 0;
  private readonly waiting = new Map<string, Waiting>();
  private readonly sessions = new Map<string, Known>();
  private registration?: ComputerHelperRegistration;
  private name = "computer_use";
  private watch?: ReturnType<typeof setInterval>;
  private descriptor: { description: string; input_schema: Record<string, unknown>; version: string } | undefined;
  private platform: string | undefined;

  private constructor(
    private readonly path: string,
    private readonly args: string[],
  ) {}

  /** Starts the helper and checks that it speaks this SDK's protocol. */
  static async start(options: ComputerHelperOptions = {}): Promise<ComputerHelper> {
    const path = options.path ?? process.env.OPENWORKER_COMPUTER_HELPER;
    if (!path) throw new HarnessError("Setup", "Say where the computer-use helper program is: { path }");
    const helper = new ComputerHelper(path, options.args ?? []);
    await helper.launch();
    return helper;
  }

  private launch(): Promise<void> {
    if (this.closed) return Promise.reject(new HarnessError("Closed", "The computer-use helper was closed"));
    return (this.starting ??= (async () => {
      const child = spawn(this.path, this.args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
      const gone = () => this.gone(child);
      child.once("error", gone);
      child.once("exit", gone);
      child.stdin!.on("error", () => {});
      createInterface({ input: child.stdout! }).on("line", (line) => this.answer(line));
      this.child = child;
      try {
        const hello = await this.send("hello", {});
        if (hello?.protocol !== PROTOCOL || hello.tool?.qualified_name !== "computer.use")
          throw new HarnessError("Setup", "The computer-use helper does not match this SDK; install the matching one");
        this.descriptor = hello.tool;
        this.platform = typeof hello.platform === "string" ? hello.platform : undefined;
      } catch (error) {
        child.kill();
        throw error instanceof HarnessError && error.code !== "Closed"
          ? error
          : new HarnessError("Setup", "The computer-use helper did not start");
      }
    })().finally(() => (this.starting = undefined)));
  }

  // The helper stopped. Every access it held is gone with it: nothing waits
  // for an answer any more, and the server is told each session is off.
  private gone(child: ChildProcess): void {
    if (this.child !== child) return;
    this.child = undefined;
    for (const [id, waiting] of this.waiting) {
      clearTimeout(waiting.timer);
      waiting.reject(new HarnessError("Closed", "The computer-use helper stopped"));
      this.waiting.delete(id);
    }
    for (const [sessionId, known] of this.sessions) {
      if (!known.enabled) continue;
      known.enabled = false;
      known.last = undefined;
      this.report(sessionId, known, { enabled: false, remainingSeconds: 0 });
    }
  }

  private answer(line: string): void {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const waiting = typeof message?.id === "string" ? this.waiting.get(message.id) : undefined;
    // A call says what it is doing while it runs. Only its end is an answer.
    if (!waiting || "progress" in message) return;
    this.waiting.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error)
      waiting.reject(new Refusal(String(message.error.code ?? "computer_error"), String(message.error.message ?? "")));
    else waiting.resolve(message.result);
  }

  private send(method: string, fields: object, id = `r${++this.count}`): Promise<any> {
    const child = this.child;
    const line = JSON.stringify({ id, method, ...fields });
    if (Buffer.byteLength(line) > MAX_LINE)
      return Promise.reject(new HarnessError("InvalidInput", "Request too large for the computer-use helper"));
    if (!child?.stdin?.writable)
      return Promise.reject(new HarnessError("Closed", "The computer-use helper stopped"));
    return new Promise((resolve, reject) => {
      const waiting: Waiting = { resolve, reject };
      // A call lasts as long as the action. Everything else is answered at once.
      if (method !== "call")
        waiting.timer = setTimeout(() => {
          this.waiting.delete(id);
          reject(new HarnessError("Unavailable", "The computer-use helper did not answer"));
        }, ANSWER_MS);
      this.waiting.set(id, waiting);
      child.stdin!.write(line + "\n");
    });
  }

  // A helper that stopped is started again for the next request. It starts
  // with no access: the person has to give it again.
  private async request(method: string, fields: object, id?: string): Promise<any> {
    if (!this.child) await this.launch();
    return this.send(method, fields, id);
  }

  private known(sessionId: string): Known {
    let known = this.sessions.get(sessionId);
    if (!known) {
      if (this.sessions.size >= 256)
        for (const [id, old] of this.sessions) if (!old.enabled) this.sessions.delete(id);
      known = { number: 0, enabled: false, queue: Promise.resolve() };
      this.sessions.set(sessionId, known);
    }
    return known;
  }

  private report(sessionId: string, known: Known, access: Omit<ToolAccess, "number">): void {
    const registration = this.registration;
    if (!registration) return;
    const number = ++known.number;
    // Not awaited by the caller in order, but sent in order: the server keeps
    // only a report newer than the one it holds.
    known.queue = known.queue
      .then(() => registration.reportToolAccess(this.name, sessionId, { number, ...access }))
      .catch(() => {
        // Not delivered. Forget what was said last, so the next look says it again.
        known.last = undefined;
      });
  }

  // Reads what the helper holds for a session now and tells the server when it
  // differs from what was said last. `keepsImages`: the access is as it was.
  private async sync(sessionId: string, keepsImages?: boolean, record?: ToolAccess["record"]): Promise<State> {
    const state: State = (await this.request("state", { session: sessionId })) ?? {};
    // Endings are handed out once, for whichever session they belong to.
    for (const ended of state.ended ?? []) {
      if (ended.session === sessionId) record ??= ended.change;
      else this.tell(ended.session, {}, false, ended.change);
    }
    this.tell(sessionId, state, keepsImages, record);
    return state;
  }

  private tell(sessionId: string, state: State, keepsImages?: boolean, record?: ToolAccess["record"]): void {
    const known = this.known(sessionId);
    const enabled = state.images_allowed === true;
    const { remaining_seconds: left, ...facts } = state.status ?? {};
    const said = JSON.stringify([enabled, state.consent_covers_calls === true, facts]);
    const stayed = enabled && known.enabled;
    known.enabled = enabled;
    if (said === known.last && !record) return;
    known.last = said;
    // The model is told file names of allowed programs. A long list is left out
    // rather than the whole report refused.
    const status = state.status && JSON.stringify(state.status).length <= 2000 ? state.status : undefined;
    this.report(sessionId, known, {
      enabled,
      remainingSeconds: enabled && typeof left === "number" ? left : 0,
      ...(status && { status }),
      consentCoversCalls: enabled && state.consent_covers_calls === true,
      // Only an access that is still on can be "as it was".
      keepsImages: enabled && (keepsImages ?? stayed),
      ...(record && { record }),
    });
    if (enabled) this.watching();
  }

  // The person can end access at the machine at any time: the stop keys, a
  // locked screen, sleep. Nothing tells this class, so it looks.
  private watching(): void {
    if (this.watch || this.closed) return;
    this.watch = setInterval(() => {
      const enabled = [...this.sessions].filter(([, known]) => known.enabled);
      if (enabled.length === 0 || !this.child) {
        clearInterval(this.watch);
        this.watch = undefined;
        return;
      }
      for (const [sessionId] of enabled) void this.sync(sessionId).catch(() => {});
    }, WATCH_MS);
    this.watch.unref?.();
  }

  /**
   * The tool to give `registerAgent`, under the name `computer_use`:
   * `tools: { computer_use: helper.tool() }`. Then call `attach` with what
   * `registerAgent` returned.
   */
  tool(): ComputerHelperTool {
    const descriptor = this.descriptor!;
    return {
      description: descriptor.description,
      inputSchema: descriptor.input_schema as ComputerHelperTool["inputSchema"],
      version: descriptor.version,
      execute: async (args, context) => {
        const id = `c${++this.count}`;
        const stop = () => void this.request("cancel", { target: id }).catch(() => {});
        context.signal.addEventListener("abort", stop, { once: true });
        try {
          const done = await this.request(
            "call",
            { session: context.sessionId, turn: context.turnId, call: context.callId, arguments: args },
            id,
          );
          await this.sync(context.sessionId).catch(() => {});
          const image = done?.images?.[0];
          return image
            ? new ToolImageResult(done.output ?? null, { mimeType: image.mime_type, base64: image.base64 })
            : (done?.output ?? null);
        } catch (error) {
          // The model is told why the tool refused, in the tool's own fixed words.
          if (error instanceof Refusal) {
            await this.sync(context.sessionId).catch(() => {});
            return { error: { code: error.refusal, message: error.message } };
          }
          throw error;
        } finally {
          context.signal.removeEventListener("abort", stop);
        }
      },
      lease: async (event) => {
        if (event.kind === "imageCheck") {
          // A helper that is gone or slow is a "no".
          const state = await this.sync(event.sessionId).catch(() => undefined);
          return state?.images_allowed === true;
        }
        // Without a helper there is no access left to end.
        if (!this.child) return;
        if (event.kind === "turnFinished")
          await this.request("turn_finished", { session: event.sessionId, completed: event.completed });
        else await this.request("revoke", { session: event.sessionId });
        await this.sync(event.sessionId, false);
      },
    };
  }

  /** Lets the helper tell the server about access. `name`: the tool's name in the registration. */
  attach(registration: ComputerHelperRegistration, name = "computer_use"): void {
    this.registration = registration;
    this.name = name;
  }

  /**
   * Grant, read or end screen access for one session, as `session.computerUse`
   * does with a local engine. The person agrees on this machine: say then that
   * screenshots pass through the application's server to the model provider.
   */
  session(sessionId: string): SessionComputerUse {
    return new SessionComputerUse(
      () => ({ computer_use: { tool: "computer.use", platform: this.platform } }),
      async (sent) => {
        const { request } = sent as { request: object };
        const done = await this.request("control", { session: sessionId, request });
        await this.sync(sessionId, done?.keeps_images === true, done?.record ?? undefined);
        return done?.response;
      },
    );
  }

  /** Stops the helper. Every access it held ends with it. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.watch);
    this.watch = undefined;
    const child = this.child;
    if (!child) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    // The helper stops by itself when its input ends, after cancelling its calls.
    child.stdin?.end();
    const timer = setTimeout(() => child.kill(), 8_000);
    await exited;
    clearTimeout(timer);
    await Promise.allSettled([...this.sessions.values()].map((known) => known.queue));
  }
}
