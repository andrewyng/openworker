import type { Writable } from "node:stream";
import type { Json } from "@openworkerai/harness-sdk";
import { TerminalActivity, duration, TerminalReply } from "./terminal-turn.js";
import type { UiEvent } from "./events.js";
import { planLines, toolDetail, toolLine, toolResult, type Style } from "./render.js";

/** A stream that knows whether its cursor is at the start of a line. */
class Sink {
  private midLine = false;
  lastLineBlank = true;
  constructor(private readonly target: Writable) {}
  write(text: string): void {
    if (!text) return;
    this.target.write(text);
    this.lastLineBlank = text.endsWith("\n\n") || (text === "\n" && !this.midLine);
    this.midLine = !text.endsWith("\n");
  }
  fresh(): void {
    if (this.midLine) this.write("\n");
  }
  line(text: string): void {
    this.fresh();
    this.write(text + "\n");
  }
  get atLineStart(): boolean {
    return !this.midLine;
  }
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface ScreenOptions {
  style: Style;
  /** Show a "Working" line while nothing else is happening. Terminals only. */
  spinner: boolean;
  reasoning: boolean;
  conversation?: boolean;
  artifactUrl?: (id:string)=>string|undefined;
  /** Where the agent's own words go, when that differs from the activity lines. */
  textOut?: Writable;
}

/** Draws a turn: the agent's words, one line per tool call, and what came back. */
export class Screen {
  private readonly side: Sink;
  private readonly text: Sink;
  private last: "none" | "text" | "reasoning" | "side" = "none";
  private timer: NodeJS.Timeout | undefined;
  private since = 0;
  private activity?: TerminalActivity;
  private reply?: TerminalReply;
  clearDetails(): void { this.activity = undefined; }
  get details(): readonly string[] { return this.activity?.details ?? []; }

  private flushActions(): void {
    const summary = this.activity?.flush();
    if (summary) {
      if (this.last !== "none") this.side.line("");
      this.side.line(this.style.dim("  ↳ " + summary));
      this.last = "side";
    }
  }

  private flushReply(): void {
    this.reply?.finish();
    this.reply = undefined;
  }

  private frame = 0;
  private spinnerGap = false;
  private working = false;
  /** Calls whose details were already shown on an approval card. */
  private readonly shown = new Set<string>();

  constructor(
    private readonly out: Writable,
    private readonly options: ScreenOptions,
  ) {
    this.side = new Sink(out);
    this.text = options.textOut ? new Sink(options.textOut) : this.side;
  }

  private get style(): Style {
    return this.options.style;
  }

  /** The turn is running: show the spinner whenever the screen is otherwise quiet. */
  startWork(): void {
    this.working = true;
    this.since = Date.now();
    if (this.options.conversation) this.activity = new TerminalActivity(this.style);
    this.last = "none";
    this.spin();
  }
  stopWork(): void {
    this.working = false;
    this.unspin();
    this.flushReply();
    this.flushActions();
  }
  /** Hide the spinner while a person is being asked something, without resetting its clock. */
  pauseWork(): void {
    this.working = false;
    this.unspin();
  }
  resumeWork(): void {
    this.working = true;
    this.spin();
  }
  private spin(): void {
    if (!this.options.spinner || this.timer || !this.working || !this.side.atLineStart) return;
    // Borrow a row only if the transcript hasn't already left a blank line.
    // Return to the original line when the spinner clears, including on tool updates.
    this.spinnerGap = !this.side.lastLineBlank && ((this.out as NodeJS.WriteStream).rows || 24) >= 8;
    if (this.spinnerGap) this.raw("\r\x1b[2K\n");
    const draw = (): void => {
      const seconds = Math.floor((Date.now() - this.since) / 1000);
      this.frame = (this.frame + 1) % FRAMES.length;
      // Drawn directly so the line-start tracking is not disturbed.
      const width = (this.out as NodeJS.WriteStream).columns || 80;
      const label = this.activity?.running || "Working";
      const message = label + " · " + duration(seconds * 1000) + " · Esc to stop";
      this.raw(`\r\x1b[2K${this.style.cyan(FRAMES[this.frame]!)} ${this.style.dim(message.slice(0, Math.max(1, width - 4)))}`);
    };
    draw();
    this.timer = setInterval(draw, 120);
    this.timer.unref();
  }
  private unspin(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.raw(this.spinnerGap ? "\r\x1b[2K\x1b[A" : "\r\x1b[2K");
  }
  private raw(text: string): void {
    this.out.write(text);
  }

  /** A line of the CLI's own, not the agent's. */
  line(text = ""): void {
    this.unspin();
    this.side.line(text);
    this.last = "side";
    this.spin();
  }
  /** Leave the cursor on a clean line, with no spinner, ready for a prompt. */
  settle(): void {
    this.unspin();
    this.flushReply();
    this.flushActions();
    this.text.fresh();
    this.side.fresh();
  }

  rememberShellApproval(id: string, label: string, scope: string): boolean {
    if (!this.activity || !this.options.conversation) return false;
    this.activity.shellApprovals.set(id, {label, scope});
    return true;
  }

  rememberCard(tool: string, args: Json): void {
    if (!this.activity) this.shown.add(tool + JSON.stringify(args));
  }

  event(event: UiEvent): void {
    this.unspin();
    if (this.activity) {
      switch (event.type) {
        case "text": {
          this.flushActions();
          if (!this.reply) {
            if (this.last !== "none") this.side.line("");
            this.reply = new TerminalReply(this.style, () => (this.out as NodeJS.WriteStream).columns || 80, text => this.text.write(text), this.options.artifactUrl);
          }
          this.reply.push(event.text);
          this.last = "text";
          return;
        }
        case "text_end":
          this.flushReply();
          this.spin();
          return;
        case "tool_start":
          this.flushReply();
          this.activity.start(event);
          this.spin();
          return;
        case "tool_end": {
          const failure = this.activity.finish(event);
          if (failure) {
            this.flushActions();
            this.line(this.style.red("  × " + failure));
          }
          this.spin();
          return;
        }
        case "decision":
          this.activity.decision(event);
          if (event.verdict === "allow") { this.spin(); return; }
          break;
      }
      if (event.type !== "usage" && event.type !== "reasoning") this.flushActions();
    }
    switch (event.type) {
      case "text":
        if (this.last !== "text") {
          this.side.fresh();
          if (this.last !== "none" && this.text === this.side) this.text.write("\n");
        }
        this.text.write(event.text);
        this.last = "text";
        break;
      case "text_end":
        this.text.fresh();
        break;
      case "reasoning":
        if (!this.options.reasoning) break;
        if (this.last !== "reasoning") {
          this.text.fresh();
          this.side.fresh();
          if (this.last !== "none") this.side.write("\n");
        }
        this.side.write(this.style.dim(event.text));
        this.last = "reasoning";
        break;
      case "retry":
        this.text.fresh();
        this.side.line(this.style.yellow(`The model request failed (${event.reason}).${event.again ? " Trying again." : ""}`));
        this.last = "side";
        break;
      case "tool_start": {
        this.text.fresh();
        this.side.fresh();
        if (this.last === "text" || this.last === "reasoning") this.side.write("\n");
        this.side.line(`${this.style.cyan("●")} ${toolLine(event.tool, event.args)}`);
        const key = event.tool + JSON.stringify(event.args);
        if (!this.shown.delete(key)) for (const l of toolDetail(event.tool, event.args, this.style)) this.side.line(`    ${l}`);
        this.last = "side";
        break;
      }
      case "tool_end": {
        // A refused call never started, so there is no line to add a result to.
        if (!event.executed) break;
        const lines = toolResult(event.tool, event.ok, event.output, this.style);
        lines.forEach((l, i) => this.side.line(`${i === 0 ? "  └ " : "    "}${l}`));
        this.last = "side";
        break;
      }
      case "decision": {
        const who = event.origin === "reviewer" ? "The reviewer" : event.origin === "hard_policy" ? "A fixed rule" : "Policy";
        const what = event.verdict === "allow" ? "allowed" : event.verdict === "deny" ? "refused" : "was unsure about";
        this.text.fresh();
        this.side.line(this.style.dim(`${who} ${what} ${event.tool}${event.reason ? `: ${event.reason}` : ""}`));
        this.last = "side";
        break;
      }
      case "plan": {
        const lines = planLines(event.plan, this.style);
        if (!lines.length) break;
        this.text.fresh();
        this.side.fresh();
        if (this.last === "text") this.side.write("\n");
        this.side.line(this.style.dim("Plan"));
        for (const l of lines) this.side.line(`  ${l}`);
        this.last = "side";
        break;
      }
      case "notice":
        this.text.fresh();
        this.side.line(this.style.dim(event.text));
        this.last = "side";
        break;
      case "usage":
        break;
    }
    this.spin();
  }
}
