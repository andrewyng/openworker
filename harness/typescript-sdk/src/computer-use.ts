import { HarnessError } from "./types.js";

const TOOL = "computer.use";
const DEFAULT_MINUTES = 5;

/** What the application grants. `input` has no default: seeing the screen and controlling it are separate decisions for a person to make. */
export type ComputerAccess = {
  /** `false`: the model may only look. `true`: it may also click and type. */
  input: boolean;
  /** One minute to one day, as a whole number of seconds. Five minutes when omitted. */
  minutes?: number;
  /** `true`: access stays for later turns of this session, until `minutes` run out. Otherwise it ends with the first turn that uses it. */
  forSession?: boolean;
  /** Programs the person allowed before, as `ComputerAppRequest.app` gave them. Every other program is asked for the first time the model clicks or types in it. */
  apps?: string[];
  /** What the person calls this agent, such as "implementer-1": at most 40 characters on one line. The mark on the desktop names it, so the person sees who has the screen. */
  agent?: string;
};

/** The model aimed at a program the person has not allowed. Ask them, then call `answerApp`. */
export type ComputerAppRequest = {
  /** The program's full path. Pass it back to `answerApp`, and keep it to allow the program again later. It can hold the person's name: do not send it elsewhere. */
  app: string;
  /** The program's file name, to show the person. */
  name: string;
};

export type ComputerStatus = {
  enabled: boolean;
  /** Whether clicking and typing are allowed. Always `false` when not enabled. */
  input: boolean;
  /** Whether access stays for later turns of this session. Always `false` when not enabled. */
  forSession: boolean;
  /** Clicking and typing are refused right now, because a question waits for the person. Always `false` when not enabled. */
  paused: boolean;
  /** This agent is on the screen now. Several agents may have access; one uses the screen at a time. Absent when not. */
  using?: boolean;
  /** A call of this agent waits for the screen while another agent uses it. Absent when not. */
  waiting?: boolean;
  /** Programs the model may click and type in. Terminals and code editors are refused even when listed. Empty when not enabled. */
  apps: string[];
  /** The program the person is being asked about. Input stays paused until `answerApp`. */
  appRequest?: ComputerAppRequest;
  /** Time left on the grant. Absent when not enabled. */
  secondsLeft?: number;
  /** Why access is off. Absent when enabled. */
  offReason?: "not_enabled" | "stopped" | "expired" | "task_finished" | "task_failed" | "emergency_stop" | "screen_locked" | "computer_slept" | (string & {});
};

export type ComputerUseErrorReason =
  /** This harness does not hold the computer-use tool. No request was sent. */
  | "not_available"
  /** The harness holds the tool but cannot act on this operating system. No request was sent. */
  | "unsupported_platform"
  /** Too many conversations have screen access (32). End one first. Several may have it; they use the screen one at a time. */
  | "busy"
  /** The session's agent does not list `computer.use` in its tools. */
  | "tool_not_listed";

const MESSAGES: Record<ComputerUseErrorReason, string> = {
  not_available: "This harness does not provide computer use",
  unsupported_platform: "Computer use is not available on this operating system",
  busy: "Too many conversations have screen access; end one first",
  tool_not_listed: "This session's agent does not list the computer.use tool",
};

export class ComputerUseError extends HarnessError {
  constructor(public readonly reason: ComputerUseErrorReason) {
    super(reason === "not_available" || reason === "unsupported_platform" ? "Setup" : "InvalidInput", MESSAGES[reason]);
    this.name = "ComputerUseError";
  }
}

// The harness refuses with fixed words that start with a code.
const REFUSALS: Record<string, ComputerUseErrorReason> = {
  computer_busy: "busy",
  unsupported_platform: "unsupported_platform",
  tool_not_available: "tool_not_listed",
};

function parseStatus(value: unknown): ComputerStatus {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (v.enabled === true && typeof v.control === "boolean" && Number.isSafeInteger(v.remaining_seconds) && (v.remaining_seconds as number) >= 0) {
    const asked = v.app_request as { app?: unknown; name?: unknown } | undefined;
    return {
      enabled: true, input: v.control, forSession: v.consent === "session", secondsLeft: v.remaining_seconds as number,
      paused: v.paused === true,
      ...(v.using === true ? { using: true } : {}), ...(v.waiting === true ? { waiting: true } : {}),
      apps: Array.isArray(v.apps) ? v.apps.filter((app): app is string => typeof app === "string") : [],
      ...(typeof asked === "object" && asked !== null && typeof asked.app === "string" && typeof asked.name === "string"
        ? { appRequest: { app: asked.app, name: asked.name } } : {}),
    };
  }
  if (v.enabled === false)
    return { enabled: false, input: false, forSession: false, paused: false, apps: [], offReason: typeof v.reason === "string" ? v.reason : "not_enabled" };
  throw new HarnessError("Protocol", "Invalid computer-use status");
}

/**
 * Screen access for one session. The application grants it, reads it and ends it;
 * the model can do none of the three. From `session.computerUse`.
 */
export class SessionComputerUse {
  constructor(
    private readonly capabilities: () => Readonly<Record<string, unknown>>,
    private readonly send: (request: object) => Promise<unknown>,
  ) {}

  private async control(request: object): Promise<unknown> {
    // Decided from what the harness reported at start, before anything is sent.
    const capability = this.capabilities().computer_use as { tool?: unknown; platform?: unknown } | undefined;
    if (typeof capability !== "object" || capability === null || capability.tool !== TOOL)
      throw new ComputerUseError("not_available");
    if (typeof capability.platform !== "string") throw new ComputerUseError("unsupported_platform");
    try {
      return await this.send({ tool: TOOL, request });
    } catch (error) {
      const reason = error instanceof HarnessError && error.code === "InvalidInput"
        ? REFUSALS[error.message.split(":")[0] ?? ""]
        : undefined;
      throw reason ? new ComputerUseError(reason) : error;
    }
  }

  /**
   * Grant or change screen access for this session. Call it only after a person has
   * agreed, and say then that screenshots go to the model provider. One session
   * holds the screen at a time.
   */
  async enable(access: ComputerAccess): Promise<ComputerStatus> {
    if (typeof access !== "object" || access === null || typeof access.input !== "boolean")
      throw new HarnessError("InvalidInput", "Say whether input is allowed: { input: true } or { input: false }");
    const unknown = Object.keys(access).filter((key) => key !== "input" && key !== "minutes" && key !== "forSession" && key !== "apps" && key !== "agent");
    if (unknown.length > 0) throw new HarnessError("InvalidInput", "Screen access takes only input, minutes, forSession, apps and agent");
    if (access.apps !== undefined && (!Array.isArray(access.apps) || access.apps.length > 256 || access.apps.some((app) => typeof app !== "string" || app.length === 0 || app.length > 1024)))
      throw new HarnessError("InvalidInput", "apps is a list of at most 256 program paths");
    const agent = access.agent === undefined ? undefined : typeof access.agent === "string" ? access.agent.trim() : "";
    if (agent !== undefined && (agent.length === 0 || [...agent].length > 40 || /\p{Cc}/u.test(agent)))
      throw new HarnessError("InvalidInput", "agent is a name of at most 40 characters on one line");
    if (access.forSession !== undefined && typeof access.forSession !== "boolean")
      throw new HarnessError("InvalidInput", "forSession is true or false");
    const minutes = access.minutes === undefined ? DEFAULT_MINUTES : access.minutes;
    const seconds = typeof minutes === "number" ? minutes * 60 : NaN;
    if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 86400)
      throw new HarnessError("InvalidInput", "Screen access lasts from 1 minute to 1440 minutes, as a whole number of seconds");
    return parseStatus(await this.control({ action: "enable", share_with_model: true, allow_input: access.input, duration_seconds: seconds, scope: access.forSession ? "session" : "turn", ...(access.apps ? { apps: access.apps } : {}), ...(agent ? { agent } : {}) }));
  }

  /**
   * Pass on the person's answer for the program in `status().appRequest`. Call it
   * only after a person answered: the model must not be able to reach this call.
   * A refused program is not asked for again while this access lasts.
   */
  async answerApp(app: string, allow: boolean): Promise<ComputerStatus> {
    if (typeof app !== "string" || app.length === 0 || typeof allow !== "boolean")
      throw new HarnessError("InvalidInput", "Say which program and whether it is allowed: answerApp(app, true) or answerApp(app, false)");
    return parseStatus(await this.control({ action: "answer_app", app, allow }));
  }

  /**
   * Call before the application asks the person anything the model must not answer
   * for them, such as an approval, and `resume` once they answered. In between,
   * clicking and typing are refused for every session of this harness. Each
   * `pause` needs its own `resume`.
   */
  async pause(): Promise<void> {
    await this.control({ action: "hold" });
  }

  /** The question from one `pause` is answered. Harmless when nothing is paused. */
  async resume(): Promise<void> {
    await this.control({ action: "release" });
  }

  async status(): Promise<ComputerStatus> {
    return parseStatus(await this.control({ action: "status" }));
  }

  /** End screen access now. Harmless when it is already off. Input that was already sent cannot be undone. */
  async disable(): Promise<void> {
    await this.control({ action: "disable" });
  }
}
