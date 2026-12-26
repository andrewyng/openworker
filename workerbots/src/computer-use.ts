import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { UsageError, readJson, writeJsonAtomic } from "./config.js";

/** What `/computer-use` was asked to do. */
export type ComputerUseCommand =
  | { action: "status" }
  | { action: "off"; worker?: string; lead?: true }
  | { action: "enable"; input: boolean; minutes?: number; worker?: string };

export const COMPUTER_USE_HELP = "Use /computer-use view|control [MINUTES] [WORKER], /computer-use status, or /computer-use off [WORKER]. Leave the name out, or say lead, for the Lead.";

/** How long access lasts when the person names no time. A session is longer than one turn. */
export const TURN_MINUTES = 5;
export const SESSION_MINUTES = 60;

export function parseComputerUse(arg: string): ComputerUseCommand {
  const [verb, ...rest] = arg.split(/\s+/).filter(Boolean);
  if (!verb || verb === "status") {
    if (rest.length) throw new UsageError(COMPUTER_USE_HELP);
    return { action: "status" };
  }
  // "lead" names the Lead itself, as leaving the name out does for view and control.
  const lead = (word: string) => word.toLowerCase() === "lead";
  if (verb === "off") {
    if (rest.length > 1) throw new UsageError(COMPUTER_USE_HELP);
    return { action: "off", ...(rest[0] ? lead(rest[0]) ? { lead: true } : { worker: rest[0] } : {}) };
  }
  if (verb !== "view" && verb !== "control") {
    // A name alone does not say what the agent may do.
    if (!rest.length && /^[A-Za-z_][\w-]*$/.test(verb))
      throw new UsageError(`Say what ${verb} may do: /computer-use view ${verb} (look only) or /computer-use control ${verb} (look, click and type).`);
    throw new UsageError(COMPUTER_USE_HELP);
  }
  let minutes: number | undefined;
  let worker: string | undefined;
  for (const word of rest) {
    if (/^\d+$/.test(word) && minutes === undefined && worker === undefined) {
      minutes = Number(word);
      // The engine allows one minute to one day.
      if (minutes < 1 || minutes > 1440) throw new UsageError("Screen access lasts from 1 to 1440 minutes.");
    } else if (worker === undefined && /^[A-Za-z_][\w-]*$/.test(word)) worker = word; // a name, never a number
    else throw new UsageError(COMPUTER_USE_HELP);
  }
  return { action: "enable", input: verb === "control", ...(minutes === undefined ? {} : { minutes }), ...(worker && !lead(worker) ? { worker } : {}) };
}

/** Role names for `computerUseRoles`: "lead", "worker" (a worker without a role) or a role such as "researcher". */
export function computerUseRoles(value: unknown, source: string): string[] {
  const names = typeof value === "string" ? value.split(",").map((name) => name.trim()) : value;
  if (!Array.isArray(names) || !names.length || !names.every((name) => typeof name === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(name)))
    throw new UsageError(`${source} must list role names such as lead, researcher.`);
  return [...new Set(names as string[])];
}

/**
 * Why an agent in this role is not offered the screen, or `undefined` when it is. No list means every role.
 * `own` is the operator's choice for one agent on the Board's Add agent form; it comes before the role switch.
 */
export function roleWithoutComputerUse(role: string, roles?: readonly string[], own?: boolean): string | undefined {
  if (own === true) return undefined;
  if (own === false) return "Computer use is switched off for this agent. It was added on the Board without it.";
  if (!roles || roles.includes(role)) return undefined;
  return `Computer use is not switched on for ${role === "lead" ? "the Lead" : `the role "${role}"`}. It is on for: ${roles.join(", ")}.`;
}

/** A finished computer.use call that did not go through. With access off, the agent is asking for the screen. */
export function screenCallRefused(tool: string | undefined, finished: boolean, data: { executed?: boolean; result?: { isError?: boolean } } | null | undefined): boolean {
  return finished && (tool === "computer.use" || tool === "computer__use") && (data?.executed === false || data?.result?.isError === true);
}

/** Footer and Board text when a worker needs the screen and has no access. */
export const screenRequestLine = (worker: string) => `${worker} asks for the screen: /computer-use view ${worker} or /computer-use control ${worker}`;

export interface ComputerUseSetting {
  platform: NodeJS.Platform;
  /** The engine reported the tool and a platform it can act on. */
  capable: boolean;
  openshell?: boolean;
  /** Claude Code, Codex and other runtimes that do not run on the OpenWorker engine. */
  externalRuntime?: boolean;
  serving?: boolean;
}

/** Why computer use is not offered here, or `undefined` when it is. */
export function computerUseUnavailable(setting: ComputerUseSetting): string | undefined {
  if (setting.platform !== "win32") return "Computer use is available on Windows only.";
  if (setting.openshell) return "Computer use is not available for OpenShell teams: the agent runs in a sandbox, not on your desktop.";
  if (setting.externalRuntime) return "Computer use is available only for agents that run on the OpenWorker engine.";
  if (setting.serving) return "Computer use is not available under owteams serve: nobody is at this screen to agree.";
  if (!setting.capable) return "This OpenWorker engine does not provide computer use.";
  return undefined;
}

/**
 * The one question a person answers before an agent may use the screen. Nothing
 * asks again afterwards, so it states plainly what is being agreed to.
 */
export function consentLines(agent: string, input: boolean): string[] {
  const lines = [
    `The agent "${agent}" wants to ${input ? "control" : "view"} your computer.`,
    "",
    "It takes pictures of your main screen and sends them to the model provider.",
    "Anything visible is included, such as email or chats.",
  ];
  if (!input) lines.push("It cannot click or type.");
  else lines.push(
    "It can also:",
    "  - click and type in the Start menu, the taskbar and the desktop",
    "  - click and type in each program you allow: you are asked once for",
    "    every program, the first time it wants to use it",
    "  - paste whatever you last copied",
    "It cannot use a terminal, the Run box or a code editor with a terminal.",
    "It cannot click or type while a question is waiting for your answer.",
    "What it does is done as you, and some of it cannot be undone.",
    "Text on the screen, such as a web page or an email, can mislead it.",
    "Inside a program you allowed, it will not ask before each click or keystroke.",
  );
  lines.push("", "Press Ctrl+Alt+Escape to stop it at any time.");
  return lines;
}

export type ConsentAnswer = "turn" | "session" | "deny";

/** The answers, in the order shown. Deny is last and is what Escape means. */
export function consentChoices(minutes?: number): { label: string; answer: ConsentAnswer }[] {
  const span = (fallback: number) => {
    const value = minutes ?? fallback;
    return value === 1 ? "1 minute" : `${value} minutes`;
  };
  return [
    { label: `Allow for this turn (at most ${span(TURN_MINUTES)})`, answer: "turn" },
    { label: `Allow for this session (at most ${span(SESSION_MINUTES)})`, answer: "session" },
    { label: "Deny", answer: "deny" },
  ];
}

/** The grant to send for an answer, or `undefined` for deny. */
export function grantFor(command: { input: boolean; minutes?: number }, answer: ConsentAnswer):
  { input: boolean; minutes: number; forSession: boolean } | undefined {
  if (answer === "deny") return undefined;
  return {
    input: command.input,
    minutes: command.minutes ?? (answer === "session" ? SESSION_MINUTES : TURN_MINUTES),
    forSession: answer === "session",
  };
}

export interface ScreenStatus {
  enabled: boolean;
  input: boolean;
  forSession?: boolean;
  secondsLeft?: number;
  offReason?: string;
  /** This agent is on the screen now. Several agents may have access; one uses the screen at a time. */
  using?: boolean;
  /** A call of this agent waits for the screen while another agent uses it. */
  waiting?: boolean;
  /** No agent may click or type right now: a question is waiting for the person. */
  paused?: boolean;
  /** The program the agent wants to use and the person has not answered for yet. */
  appRequest?: { app: string; name: string };
}

export type AppAnswer = "session" | "always" | "deny";

/** How long the Board and the terminal say that an agent has the screen again. */
export const SCREEN_BACK_MS = 15_000;

/** Said once the person allowed a program: the agent acts again within seconds, so the person should let go. */
export const screenBackLine = (agent: string) =>
  `${agent} has the screen again. Keep your hands off the keyboard and mouse until it is done. Ctrl+Alt+Escape stops it.`;

/** The question asked the first time an agent wants to click or type in a program. */
export function appQuestionLines(agent: string, request: { app: string; name: string }): string[] {
  return [
    `The agent "${agent}" wants to click and type in ${request.name}.`,
    `  ${request.app}`,
    "It is paused: nothing is clicked or typed until you answer, here or on the Board.",
  ];
}

/** The answers, in the order shown. Deny is last and is what Escape means. */
export function appChoices(name: string): { label: string; answer: AppAnswer }[] {
  return [
    { label: `Allow ${name} for this session`, answer: "session" },
    { label: `Always allow ${name}`, answer: "always" },
    { label: "Deny", answer: "deny" },
  ];
}

// The engine's own form: a full path in lower case, at most 256 of them.
const appPath = (value: unknown): value is string => typeof value === "string" && value.length > 2 && value.length <= 1024 && value === value.toLowerCase();

/** What the terminal prints once a program question is answered. */
export function appAnswerLine(name: string, answer: AppAnswer, by: "terminal" | "board" | "nobody"): string {
  if (by === "nobody") return `${name} was not allowed: the answer has to come from a terminal or the Board.`;
  const where = by === "board" ? " (answered on the Board)" : "";
  return answer === "deny" ? `${name} was not allowed${where}.`
    : `${name} is allowed ${answer === "always" ? "from now on" : "for this session"}${where}.`;
}

/**
 * One program question, shown on the terminal and on the Board at the same time.
 * Whichever answers first settles it; the other one closes and says what was answered.
 */
export class AppQuestion {
  /** The program whose menu is open on the terminal. */
  private menu?: string;
  private board?: { app: string; answer: AppAnswer };
  constructor(private readonly io: {
    /** Shows the menu. Undefined when the input is not a terminal, -1 when it was closed. */
    choose(labels: string[]): Promise<number | undefined>;
    /** Closes the menu that `choose` has open. */
    closeMenu(): void;
    /** Passes the answer on to the agent's screen access. Throws when the question is no longer open. */
    settle(agent: string, worker: boolean, app: string, answer: AppAnswer): Promise<void>;
    say(line: string): void;
  }) {}
  private boardAnswer(app: string): { app: string; answer: AppAnswer } | undefined {
    const given = this.board?.app === app ? this.board : undefined;
    this.board = undefined;
    return given;
  }
  /** Asks on the terminal. Closing the menu is a no, unless the Board answered meanwhile. */
  async onTerminal(agent: string, worker: boolean, request: { app: string; name: string }): Promise<void> {
    this.io.say("");
    for (const line of appQuestionLines(agent, request)) this.io.say("  " + line);
    const choices = appChoices(request.name);
    this.board = undefined;
    this.menu = request.app;
    let picked;
    try { picked = await this.io.choose(choices.map((choice) => choice.label)); }
    finally { this.menu = undefined; }
    // The Board answered while the menu was open: it closed the menu, and its answer is the one that counts.
    const board = this.boardAnswer(request.app);
    const answer = board?.answer ?? choices[picked ?? -1]?.answer ?? "deny";
    if (!board) await this.io.settle(agent, worker, request.app, answer);
    this.io.say(appAnswerLine(request.name, answer, board ? "board" : picked === undefined ? "nobody" : "terminal"));
    if (answer !== "deny") this.io.say(screenBackLine(agent));
  }
  /** The Board's answer, already through its second step. The terminal's menu for it closes. */
  async onBoard(asked: { agent: string; worker: boolean; app: string; name: string }, answer: AppAnswer): Promise<void> {
    await this.io.settle(asked.agent, asked.worker, asked.app, answer);
    if (this.menu === asked.app) {
      this.board = { app: asked.app, answer };
      this.io.closeMenu(); // `onTerminal` prints what was answered
      return;
    }
    this.io.say(appAnswerLine(asked.name, answer, "board"));
    if (answer !== "deny") this.io.say(screenBackLine(asked.agent));
  }
}

/**
 * The programs the person allowed. "Always" is kept in a file under the CLI's
 * own folder; "this session" is forgotten when owteams exits. Every grant of
 * control carries the list, so the person is asked once for each program.
 */
export class AllowedApps {
  private readonly session = new Set<string>();
  private readonly always = new Set<string>();
  private readonly file: string;
  constructor(home: string) {
    this.file = join(home, "computer-use-apps.json");
    // A file that cannot be read allows nothing: the person is asked again.
    const saved = readJson<{ apps?: unknown } | null>(this.file, null);
    if (Array.isArray(saved?.apps)) for (const app of saved.apps) if (appPath(app)) this.always.add(app);
  }
  list(): string[] { return [...new Set([...this.always, ...this.session])].slice(0, 256); }
  allow(app: string, always: boolean): void {
    if (!appPath(app)) return;
    this.session.add(app);
    if (!always || this.always.has(app)) return;
    this.always.add(app);
    mkdirSync(dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, { apps: [...this.always].sort() });
  }
}

// Minutes and seconds, so the footer is seen counting down.
const left = (seconds: number) => seconds >= 60 ? `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;

/** Footer text while an agent holds the screen. Empty when it does not. */
export function screenIndicator(agent: string, status: ScreenStatus): string {
  if (!status.enabled) return "";
  return `Screen: ${agent} can ${status.input ? "control" : "view"}`
    + (status.forSession ? " this session" : " this turn")
    + (status.using ? " · using the screen now" : status.waiting ? " · waiting for the screen" : "")
    + (!status.input ? "" : status.appRequest ? ` · paused: asks to use ${status.appRequest.name}` : status.paused ? " · paused for your answer" : "")
    + (status.secondsLeft === undefined ? "" : ` · ${left(status.secondsLeft)} left`)
    + " · Ctrl+Alt+Esc stops";
}

/** Footer text for access a worker was given and is not using now: it starts with its next task. */
export function screenKeptIndicator(agent: string, input: boolean, forSession: boolean, secondsLeft: number): string {
  return `Screen: ${agent} can ${input ? "control" : "view"} from its next task`
    + (forSession ? " (this session)" : "") + ` · ${left(Math.max(0, secondsLeft))} left · /computer-use off ${agent} ends it`;
}

const OFF: Record<string, string> = {
  not_enabled: "off",
  stopped: "off (stopped)",
  expired: "off (time ran out)",
  task_finished: "off (the turn that used it finished)",
  task_failed: "off (the turn failed)",
  emergency_stop: "off (stopped with Ctrl+Alt+Escape)",
  screen_locked: "off (the screen was locked)",
  computer_slept: "off (the computer slept)",
};

/** One line for `/computer-use status`. */
export function screenStatusLine(agent: string, status: ScreenStatus): string {
  if (status.enabled) return screenIndicator(agent, status);
  // Given to a worker that is not on a task: it starts with the worker's next task.
  if (status.offReason === "next_task")
    return `Screen: ${agent} · can ${status.input ? "control" : "view"} from its next task` + (status.forSession ? " (this session)" : "");
  return `Screen: ${agent} · ${OFF[status.offReason ?? "not_enabled"] ?? "off"}`;
}
