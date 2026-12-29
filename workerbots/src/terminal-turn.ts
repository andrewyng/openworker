import { clip, toolDetail, toolLine, toolResult, type Style } from "./render.js";
import type { UiEvent } from "./events.js";

const groups: Record<string, [string, string]> = {
  "work.list": ["Checked", "board"], spawn: ["Added", "worker"], "work.review": ["Reviewed", "ticket"],
  "workspace.git_diff":["Checked","commit diff"],"workspace.read_file":["Read","file"],"work.comment":["Posted","comment"],
  "work.read_attachment":["Opened","attachment"],"team.personas":["Checked","roster"],"team.spawn":["Started","worker"],
  list_files: ["Listed", "directory"], git_status: ["Checked", "working tree"], integrate: ["Integrated", "change"],
  read_file: ["Read", "file"], write_file: ["Wrote", "file"], edit_file: ["Edited", "file"],
  run_shell: ["Ran", "shell command"], search_files: ["Ran", "search"], "work.get": ["Read", "ticket"],
  "work.create": ["Created", "ticket"], "work.assign": ["Assigned", "ticket"],
};
type Start = Extract<UiEvent, { type: "tool_start" }>;

/** Public tool activity for the current interactive turn. */
export class TerminalActivity {
  private readonly calls = new Map<string, { label: string; lines: string[] }>();
  private readonly successes = new Map<string, number>();
  readonly shellApprovals = new Map<string, {label:string; scope:string}>();
  private readonly approvedShells: string[] = [];
  private readonly entries: string[][] = [];

  get details(): string[] { return this.entries.flat(); }

  decision(event: Extract<UiEvent, { type: "decision" }>): void {
    this.entries.push([[event.origin, event.verdict, event.tool, event.reason].filter(Boolean).join(" · ")]);
  }

  constructor(private readonly style: Style) {}

  start(call: Start): void {
    const label = toolLine(call.tool, call.args);
    const lines = [label, ...toolDetail(call.tool, call.args, this.style).map(line => "  " + line)];
    this.calls.set(call.callId, { label, lines });
    this.entries.push(lines);
  }

  get running(): string | undefined {
    return this.calls.values().next().value?.label;
  }

  finish(event: Extract<UiEvent, { type: "tool_end" }>): string | undefined {
    const call = this.calls.get(event.callId);
    this.calls.delete(event.callId);
    const approval = event.interactionId ? this.shellApprovals.get(event.interactionId) : undefined;
    if (event.interactionId) this.shellApprovals.delete(event.interactionId);
    if (!event.executed) return;
    const label = call?.label ?? event.tool;
    const result = toolResult(event.tool, event.ok, event.output, this.style);
    const lines = result.map(line => "  " + line);
    if (call) call.lines.push(...lines);
    else this.entries.push([label, ...lines]);
    let issue: string | undefined;
    if (event.tool === "run_shell" || event.tool === "process_start") {
      try {
        const r = JSON.parse(event.output);
        if (typeof r?.exit_code === "number" && r.exit_code !== 0) issue = "exit " + r.exit_code;
        if (r?.timed_out || r?.status === "timed_out") issue = "timed out";
      } catch { /* Tools can also return plain text. */ }
    }
    if (!event.ok || issue) return [label, issue || result.join(" ") || "failed", approval?.scope].filter(Boolean).join(" · ");
    if (approval) {
      this.approvedShells.push(["Ran 1 shell command", approval.label, approval.scope].join(" · "));
      return;
    }
    if(event.tool==="work.request_input")return;
    this.successes.set(event.tool, (this.successes.get(event.tool) ?? 0) + 1);
  }

  flush(): string {
    const parts = [];
    for (const [tool, n] of this.successes) {
      const group = groups[tool];
      if (!group) {
        parts.push(clip(tool.replace(/[._]/g, " "), 32) + (n === 1 ? "" : " ×" + n));
        continue;
      }
      const [verb, noun] = group;
      const plural = noun === "directory" ? "directories" : noun === "search" ? "searches" : noun + "s";
      parts.push(`${verb} ${n} ${n === 1 ? noun : plural}`);
    }
    this.successes.clear();
    return [...parts, ...this.approvedShells.splice(0)].join(" · ");
  }
}

/** Stream prose a word at a time so markup split between provider deltas stays intact. */
export class TerminalReply {
  private pending = "";
  private spaces = "";
  private column = 0;
  private first = true;
  private bold = false;
  private code = false;
  private heading = false;
  private fence = false;
  private fenceMarker = false;

  constructor(private readonly style: Style, private readonly width: () => number, private readonly write: (text: string) => void,
    private readonly artifactUrl?: (id:string)=>string|undefined) {}

  push(delta: string): void {
    for (const part of delta.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").split(/(\n|[^\S\n]+)/)) {
      if (!part) continue;
      if (!/^\s+$/.test(part)) { this.pending += part; continue; }
      this.word();
      if (part !== "\n") { this.spaces += part; continue; }
      if (!this.fenceMarker) this.write("\n");
      this.fenceMarker = false;
      this.heading = false;
      this.spaces = "";
      this.column = 0;
    }
  }

  finish(): void {
    this.word();
    if (this.column) this.write("\n");
  }

  private word(): void {
    let word = this.pending;
    this.pending = "";
    if (!word || this.fenceMarker) return;
    if (!this.column && word.startsWith("```")) {
      this.fence = !this.fence;
      this.fenceMarker = true;
      return;
    }
    if (!this.fence && !this.column && /^#{1,6}$/.test(word)) { this.heading = true; return; }
    if (!this.fence && !this.column && /^[-*]$/.test(word)) word = "•";
    if (!this.fence && !this.code) {
      word=word.replace(/\]\(artifact:(art_[a-f0-9]{64})\)/g,(_match,id)=>{
        const url=this.artifactUrl?.(id);
        return url ? "] "+url : "] (ticket Resources)";
      });
    }
    let output = "";
    let length = 0;
    for (const token of this.fence ? [word] : word.split(/(\*\*|`)/)) {
      if (!this.fence && token === "`") this.code = !this.code;
      else if (!this.fence && !this.code && token === "**") this.bold = !this.bold;
      else {
        length += [...token].length;
        output += this.code ? this.style.cyan(token) : this.bold || this.heading ? this.style.bold(token) : token;
      }
    }
    const width = this.width();
    if (!this.fence && this.column > 2 && this.column + this.spaces.length + length >= width) {
      this.write("\n");
      this.column = 0;
      this.spaces = "";
    }
    if (!this.column) {
      this.write(this.first ? this.style.cyan("●") + " " : "  ");
      this.first = false;
      this.column = 2;
      if (this.heading) this.spaces = "";
    }
    this.write(this.spaces + output);
    this.column += this.spaces.length + length;
    this.spaces = "";
  }
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + s % 60 + "s";
}
