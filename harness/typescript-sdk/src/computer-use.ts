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
};

export type ComputerStatus = {
  enabled: boolean;
  /** Whether clicking and typing are allowed. Always `false` when not enabled. */
  input: boolean;
  /** Whether access stays for later turns of this session. Always `false` when not enabled. */
  forSession: boolean;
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
  /** Another conversation holds the screen. Stop it there first. */
  | "busy"
  /** The session's agent does not list `computer.use` in its tools. */
  | "tool_not_listed";

const MESSAGES: Record<ComputerUseErrorReason, string> = {
  not_available: "This harness does not provide computer use",
  unsupported_platform: "Computer use is not available on this operating system",
  busy: "Another conversation holds screen access; stop it first",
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
  if (v.enabled === true && typeof v.control === "boolean" && Number.isSafeInteger(v.remaining_seconds) && (v.remaining_seconds as number) >= 0)
    return { enabled: true, input: v.control, forSession: v.consent === "session", secondsLeft: v.remaining_seconds as number };
  if (v.enabled === false)
    return { enabled: false, input: false, forSession: false, offReason: typeof v.reason === "string" ? v.reason : "not_enabled" };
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
    const unknown = Object.keys(access).filter((key) => key !== "input" && key !== "minutes" && key !== "forSession");
    if (unknown.length > 0) throw new HarnessError("InvalidInput", "Screen access takes only input, minutes and forSession");
    if (access.forSession !== undefined && typeof access.forSession !== "boolean")
      throw new HarnessError("InvalidInput", "forSession is true or false");
    const minutes = access.minutes === undefined ? DEFAULT_MINUTES : access.minutes;
    const seconds = typeof minutes === "number" ? minutes * 60 : NaN;
    if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 86400)
      throw new HarnessError("InvalidInput", "Screen access lasts from 1 minute to 1440 minutes, as a whole number of seconds");
    return parseStatus(await this.control({ action: "enable", share_with_model: true, allow_input: access.input, duration_seconds: seconds, scope: access.forSession ? "session" : "turn" }));
  }

  async status(): Promise<ComputerStatus> {
    return parseStatus(await this.control({ action: "status" }));
  }

  /** End screen access now. Harmless when it is already off. Input that was already sent cannot be undone. */
  async disable(): Promise<void> {
    await this.control({ action: "disable" });
  }
}
