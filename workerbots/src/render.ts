import { setTimeout as delay } from "node:timers/promises";
import type { Json } from "@openworkerai/harness-sdk";
import type { Usage } from "./engine.js";

export interface Style {
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  green(s: string): string;
  addition(s: string): string;
  removal(s: string): string;
  yellow(s: string): string;
  cyan(s: string): string;
}
export function makeStyle(color: boolean): Style {
  const wrap = (open: number, close: number) => (s: string) => (color ? `\x1b[${open}m${s}\x1b[${close}m` : s);
  return { addition: color ? s => "\x1b[48;5;22m" + s + "\x1b[49m" : s => s,
    removal: color ? s => "\x1b[48;5;52m" + s + "\x1b[49m" : s => s, bold: wrap(1, 22), dim: wrap(2, 22), red: wrap(31, 39), green: wrap(32, 39), yellow: wrap(33, 39), cyan: wrap(36, 39) };
}

const mascotMinColumns = 48;

function mascotVisor(closed: boolean, color: boolean): string {
  const eyes = closed ? "  ─    ─  " : "  ◠    ◠  ";
  return color ? "\x1b[48;5;60;38;5;231m" + eyes + "\x1b[39;49m" : eyes;
}

/** Redraw just the visor while the startup header owns the terminal. */
export async function blinkStartupEyes(terminal: NodeJS.WriteStream, color: boolean): Promise<void> {
  if (!terminal.isTTY || !terminal.columns || terminal.columns < mascotMinColumns || !(terminal.rows >= 8)) return;
  let resized = false;
  const onResize = () => { resized = true; };
  terminal.once("resize", onResize);
  try {
    // Each blink closes briefly, then stays open long enough to read as a separate blink.
    for (const pause of [170, 210]) {
      await delay(pause);
      if (resized) return;
      terminal.write("\x1b7\x1b[3;5H" + mascotVisor(true, color) + "\x1b8");
      await delay(85);
      if (resized) return;
      terminal.write("\x1b7\x1b[3;5H" + mascotVisor(false, color) + "\x1b8");
    }
  } finally {
    terminal.off("resize", onResize);
  }
}

/** The startup mark occupies 16 columns, including its two side sensors. */
export function startupHeader(version: string, folder: string, columns: number, color: boolean): string {
  const style = makeStyle(color);
  const name = style.bold("OpenWorker Agent Teams CLI");
  const versionLabel = style.dim("v" + version);
  const wide = columns >= mascotMinColumns;
  const available = Math.max(1, columns - (wide ? 18 : 0));
  const path = Array.from(folder.replace(/[\x00-\x1f\x7f-\x9f]/g, "?"));
  const location = style.dim(path.length <= available ? path.join("") : "…" + path.slice(path.length - available + 1).join(""));
  if (!wide) return [name, versionLabel, location].join("\n");

  const shell = (text: string) => color ? "\x1b[38;5;183m" + text + "\x1b[39m" : text;
  return [
    shell("       ▗▄"),
    shell("   ▟██████████▙") + "   " + name,
    shell("  ▐█") + mascotVisor(false, color) + shell("█▌") + "  " + versionLabel,
    shell("   ▜▄▄▄▄▄▄▄▄▄▄▛") + "   " + location,
  ].join("\n");
}

export function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function lineCount(text: string): number {
  return text ? text.replace(/\n$/, "").split("\n").length : 0;
}

function patchFiles(patch: string): string[] {
  const files = new Set<string>();
  const lines = patch.split("\n");
  for (const [i, line] of lines.entries()) {
    const native = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line);
    if (native) files.add(native[1]!);
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const oldPath = line.slice(4).split("\t")[0]!.replace(/^a\//, "");
      const newPath = lines[i + 1]!.slice(4).split("\t")[0]!.replace(/^b\//, "");
      files.add(newPath === "/dev/null" ? oldPath : newPath);
    }
  }
  return [...files];
}

/** One line that says what a tool call does. */
export function toolLine(tool: string, args: Json): string {
  const a = obj(args);
  const path = str(a.path);
  switch (tool) {
    case "read_file": {
      const from = typeof a.offset === "number" ? a.offset : undefined;
      const count = typeof a.limit === "number" ? a.limit : undefined;
      const range = from !== undefined ? ` from line ${from + 1}` : "";
      return `Read ${path}${range}${count !== undefined && from === undefined ? ` (first ${count} lines)` : ""}`;
    }
    case "write_file": {
      const count = lineCount(str(a.content));
      return `Write ${path} (${count} ${count === 1 ? "line" : "lines"})`;
    }
    case "edit_file":
      return `Edit ${path}`;
    case "apply_patch": {
      const files = patchFiles(str(a.patch));
      return `Patch ${files.length ? clip(files.join(", "), 80) : "files"}`;
    }
    case "list_files":
      return `List ${path || "."}${str(a.glob) ? ` (${str(a.glob)})` : ""}`;
    case "search_files":
      return `Search "${clip(str(a.query), 50)}"${path ? ` in ${path}` : ""}`;
    case "git_status":
      return "git status";
    case "git_diff":
      return `git diff${a.staged ? " --staged" : ""}${path ? ` ${path}` : ""}`;
    case "git_log":
      return "git log";
    case "run_shell":
      return `$ ${clip(str(a.command), 100)}`;
    case "process_start":
      return `Start ${clip(str(a.command), 100)}`;
    case "process_status":
    case "process_logs":
    case "process_stop":
      return `${tool.replace("process_", "Process ")} ${str(a.process_id)}`;
    case "web_fetch":
      return `Fetch ${clip(str(a.url), 100)}`;
    case "computer_use":
      switch (a.action) {
        case "observe": return "Look at the screen";
        case "click": return `Click on the screen at ${Number(a.x)}, ${Number(a.y)}`;
        case "type": return `Type on the screen: ${clip(JSON.stringify(str(a.text)), 60)}`;
        case "scroll": return `Scroll the screen ${str(a.direction)}`;
        case "keypress": return `Press ${Array.isArray(a.keys) ? a.keys.map(String).join("+") : ""} on the screen`;
        default: return "Use the screen";
      }
    case "work.list":
      return "Read Work board";
    case "work.get":
      return `Read ${str(a.id)}`;
    case "work.create":
      return `Create card “${clip(str(a.title), 75)}”`;
    case "work.assign":
      return a.worker ? `Assign ${str(a.id)} to ${str(a.worker)}` : `Route ${str(a.id)} by role`;
    case "work.review":
      return `${a.outcome === "accept" ? "Accept" : "Reopen"} ${str(a.id)}`;
    case "work.upload_artifact":
      return `Attach ${str(a.filename)} to ${str(a.id)}`;
    case "work.comment":
      return `Comment on ${str(a.id)}`;
    case "work.report":
      return `Report ${a.outcome === "blocked" ? "a blocker" : "evidence"} for ${str(a.id)}`;
    case "work.cancel":
      return `Cancel ${str(a.id)}`;
    default:
      return `${tool} ${clip(JSON.stringify(args ?? {}), 80)}`;
  }
}

/** Keep the full request available while a decision is pending. */
export function approvalPreview(tool: string, args: Json) {
  const a = obj(args);
  const path = str(a.path);
  const lines = (text: string) => text ? text.replace(/\n$/, "").split("\n") : [];
  if (tool === "write_file") {
    const content = lines(str(a.content));
    const digits = String(content.length).length;
    return {
      title: a.create_only === true ? "Create file" : "Write file", path, numbered: true,
      details: content.length ? content.map((line, i) => String(i + 1).padStart(digits) + "  " + line) : ["(empty file)"],
    };
  }
  if (tool === "edit_file") {
    const change = (text: string, sign: string) => [
      ...lines(text).map(line => sign + " " + line),
      ...(text && !text.endsWith("\n") ? ["\\ No newline at end of replacement text"] : []),
    ];
    return {title: "Edit file", path, diff:true, details: [
      ...change(str(a.old_text), "-"), ...change(str(a.new_text), "+"),
    ]};
  }
  if (tool === "apply_patch") {
    const patch = str(a.patch);
    return {title: "Apply patch", path: patchFiles(patch).join(" · "), details: lines(patch)};
  }
  if (tool === "run_shell" || tool === "process_start") {
    return {title: tool === "run_shell" ? "Run shell command?" : "Start process?", path: "", details: ("$ " + str(a.command)).split("\n")};
  }
  return {title: "Allow this action?", path: "", details: [toolLine(tool, args), ...toolDetail(tool, args, makeStyle(false))]};
}

// Owner decisions and one-off runtime prompts must never mint reusable Board grants.
export function boardSessionLabel(tool:string, onceOnly=false):string|undefined {
  const qualified=tool.replace("__",".");
  if(onceOnly || qualified==="workspace.integrate" || qualified==="workspace.finish_merge")return;
  return sessionApprovalLabel(qualified.replace(/^coding\./,""));
}

export function sessionApprovalLabel(tool: string): string {
  const actions: Record<string,string> = {
    write_file: "file writes", edit_file: "file edits", apply_patch: "patches",
    run_shell: "shell commands", process_start: "process launches", read_file: "file reads",
  };
  return "Allow " + (actions[tool] ?? tool) + " for this session";
}

function head(text: string, max: number, prefix: string): string[] {
  const lines = text.replace(/\n$/, "").split("\n");
  const shown = lines.slice(0, max).map((l) => prefix + l);
  if (lines.length > max) shown.push(`${prefix.trim() ? "  " : ""}… ${lines.length - max} more lines`);
  return shown;
}

/** The lines a person needs to judge a call: the diff, the file body, the whole command. */
export function toolDetail(tool: string, args: Json, style: Style): string[] {
  const a = obj(args);
  switch (tool) {
    case "write_file":
      return head(str(a.content), 14, "+ ").map((l) => (l.startsWith("+ ") ? style.green(l) : style.dim(l)));
    case "edit_file":
      return [
        ...head(str(a.old_text), 10, "- ").map((l) => (l.startsWith("- ") ? style.red(l) : style.dim(l))),
        ...head(str(a.new_text), 10, "+ ").map((l) => (l.startsWith("+ ") ? style.green(l) : style.dim(l))),
      ];
    case "apply_patch":
      return head(str(a.patch), 30, "").map((l) =>
        l.startsWith("+") ? style.green(l) : l.startsWith("-") ? style.red(l) : style.dim(l),
      );
    case "run_shell":
    case "process_start": {
      const command = str(a.command);
      return command.includes("\n") || command.length > 100 ? head(command, 20, "") : [];
    }
    default:
      return [];
  }
}

function tail(text: string, max: number): string[] {
  const lines = text.replace(/\s+$/, "").split("\n");
  const shown = lines.slice(-max);
  return lines.length > max ? [`… ${lines.length - max} earlier lines`, ...shown] : shown;
}

/** A short account of what came back. Empty when a plain success needs no comment. */
export function toolResult(tool: string, ok: boolean, output: string, style: Style): string[] {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = obj(JSON.parse(output));
  } catch {
    /* Plain text output. */
  }
  if (!ok) return tail(str(parsed.message) || str(parsed.error) || output || "failed", 4).map((l) => style.red(l));
  if ("exit_code" in parsed || "stdout" in parsed || "stderr" in parsed) {
    const text = [str(parsed.stdout), str(parsed.stderr)].filter((s) => s.trim()).join("\n");
    const lines = text.trim() ? tail(text, 10).map((l) => style.dim(l)) : [];
    if (parsed.status === "timed_out" || parsed.timed_out === true) lines.push(style.red("timed out"));
    else if (parsed.status === "stopped" || parsed.cancelled === true) lines.push(style.yellow("stopped"));
    else if (typeof parsed.exit_code === "number" && parsed.exit_code !== 0) lines.push(style.red(`exit code ${parsed.exit_code}`));
    const launching = tool === "run_shell" || tool === "process_start";
    if (launching && parsed.status === "running" && typeof parsed.process_id === "string")
      lines.push(style.dim(`running · ${parsed.process_id}`));
    if (launching && typeof parsed.log_file === "string")
      lines.push(style.dim(`log · ${parsed.log_file}`));
    if (tool === "process_status" && typeof parsed.status === "string" && lines.length === 0)
      lines.push(style.dim(parsed.status));
    return lines;
  }
  switch (tool) {
    case "read_file":
      return Array.isArray(parsed.lines) ? [style.dim(`${parsed.lines.length} ${parsed.lines.length === 1 ? "line" : "lines"}`)] : [];
    case "search_files":
      return Array.isArray(parsed.matches) ? [style.dim(`${parsed.matches.length} matches`)] : [];
    case "list_files": {
      const list = [parsed.files, parsed.entries, parsed.paths].find(Array.isArray) as unknown[] | undefined;
      return list ? [style.dim(`${list.length} files`)] : [];
    }
    case "git_status":
    case "git_diff":
    case "git_log": {
      const text = str(parsed.text) || str(parsed.output) || str(parsed.stdout) || str(parsed.diff) || (Object.keys(parsed).length ? "" : output);
      return text.trim() ? tail(text, 8).map((l) => style.dim(l)) : [];
    }
    default:
      return [];
  }
}

/** The agent's plan as a short checklist. */
export function planLines(plan: Json, style: Style): string[] {
  const p = obj(plan);
  const items = (Array.isArray(plan) ? plan : [p.items, p.steps, p.tasks, p.plan].find(Array.isArray)) as unknown[] | undefined;
  if (!items?.length) return [];
  return items.slice(0, 12).map((raw) => {
    const item = obj(raw);
    const text = str(item.description) || str(item.title) || str(item.step) || str(item.text) || str(item.content) || (typeof raw === "string" ? raw : JSON.stringify(raw));
    const status = str(item.status);
    const mark = /done|complete/.test(status) ? style.green("✓") : /progress|active|doing/.test(status) ? style.yellow("▸") : style.dim("·");
    return `${mark} ${clip(text, 90)}`;
  });
}

function count(n: number): string {
  return n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
export function usageLine(model: string, usage: Usage, ms: number): string {
  const seconds = ms / 1000;
  const time = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s` : `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const tokens = usage.inputTokens || usage.outputTokens ? ` · ${count(usage.inputTokens)} in, ${count(usage.outputTokens)} out` : "";
  return `${model}${tokens} · ${time}`;
}
