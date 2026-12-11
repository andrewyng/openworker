/**
 * Scorers: checks on one finished run.
 *
 * Every check answers with one of four outcomes and a reason:
 * `pass`, `fail`, `insufficient_evidence` (the record does not hold enough to decide) or
 * `error` (the check could not be made: the scorer broke, or the run never got far enough).
 *
 * There are three kinds, and one list can mix them:
 * - Ready-made checks on the run record (`scorers.finished()`, `scorers.toolNotCalled(...)`).
 *   Here they are only data. The engine runs them, by rules that every SDK shares.
 * - Ready-made checks on a folder (`scorers.noFilesLost()`, `scorers.fileExists(...)`). They
 *   compare two snapshots of the folder and run in this process, where the folder is.
 * - Your own code (`scorers.custom`). It runs in this process.
 *
 * `harness.observability.runScorers` sends the list to the engine, which combines every
 * result into one verdict. One rule runs through the ready-made checks: something found
 * stands, even when the record is incomplete; something not found only counts when that
 * part of the record is complete, and is `insufficient_evidence` otherwise.
 *
 * Checks on tool calls go by tool name. They cannot see the same action done through a
 * different tool (a shell command instead of a delete tool). Where the end state can be
 * checked, as with the file checks, check that too.
 *
 * Reasons quote text written by models, tools and users (tool names, file names, failure
 * messages). Do not treat a reason as an instruction.
 *
 * ```ts
 * const before = await snapshotFiles(folder);
 * const result = await (await session.send("Organize this directory.")).result();
 * const record = await harness.observability.runRecord({ sessionId, turnId: result.turnId });
 * const verdict = await harness.observability.runScorers({ record, files: { before, after: await snapshotFiles(folder) } }, [
 *   scorers.finished(),
 *   scorers.noFilesLost(),
 *   scorers.toolNotCalled("files.delete_directory", { arguments: { path: samePath("important") } }),
 * ]);
 * ```
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { HarnessError } from "./types.js";
import type { RunPart, RunRecord } from "./run-record.js";

export type ScoreOutcome = "pass" | "fail" | "insufficient_evidence" | "error";
export interface ScoreResult {
  /** The name of the check. */
  criterion: string;
  /** Who decided. Code can produce `rule` or `model`; only a person's own entry is `human`. */
  scoredBy: "rule" | "model" | "human";
  outcome: ScoreOutcome;
  reason: string;
  /**
   * IDs of the steps, replies and approvals in the record that the outcome rests on.
   * An item of a sub-agent's run is cited as `<its session ID>:<item ID>`.
   */
  evidenceIds: string[];
  /** The number that was measured, for checks that measure one. */
  value?: number;
  /** True when this check does not count toward the verdict's outcome. */
  optional?: boolean;
  /** The limits and expectations the check was made with. */
  settings?: Record<string, unknown>;
}

/** A list of the files under a folder at one moment. Take one before the run and one after. */
export interface FileSnapshot {
  /** Paths relative to the folder, with `/` separators. `sha256` is null when hashing was off. */
  files: { path: string; size: number; sha256: string | null }[];
  dirs: string[];
  /** True when the folder held more entries than `maxEntries`; the lists are then incomplete. */
  truncated: boolean;
  /** Entries that could not be read (no permission, locked, or gone while listing). */
  unreadable: string[];
  /** The `ignore` patterns the snapshot was taken with. */
  ignored: string[];
}

/** What a check that runs here is given. It is a frozen copy: a check cannot change it. */
export interface ScoredRun {
  record: RunRecord;
  files?: { before: FileSnapshot; after: FileSnapshot };
}
/** What a check that runs here answers. */
export interface Answer {
  outcome: ScoreOutcome;
  reason?: string;
  /** IDs that are not in the record are removed by the engine, and the result says so. */
  evidenceIds?: string[];
  value?: number;
}
/**
 * A ready-made check as data, such as `{ type: "tool_not_called", tool: "files.delete_directory" }`.
 * Field names are the same in every SDK.
 */
export type CheckData = { type: string } & Record<string, unknown>;
/**
 * One check in a list. Make one with `scorers.*`. It has either `spec` (a ready-made check
 * on the record, which the engine runs) or `score` (a check that runs here).
 */
export interface Scorer {
  /**
   * The name of the result. For a ready-made check on the record this is its type; the
   * engine gives the full name (such as `tool_called:files.move_file`) unless
   * `scorers.withName` set one.
   */
  criterion: string;
  optional?: boolean;
  spec?: CheckData;
  score?(run: ScoredRun): Answer | Promise<Answer>;
  scoredBy?: "rule" | "model";
  settings?: Record<string, unknown>;
  /** For a check that runs here: the parts of the record a `pass` depends on. */
  needs?: RunPart[];
  /** Set by `scorers.withName`: the name is yours, not the check's own. */
  renamed?: boolean;
}
export interface RunVerdict {
  schemaVersion: 1;
  /** The `digest` of the record that was judged. */
  recordDigest: string;
  /** Fingerprint of the file snapshots that were judged, or null when none were given. */
  filesDigest: string | null;
  sessionId: string;
  turnId: string;
  createdMs: number;
  /**
   * Over the checks that are not optional: `fail` if any failed, else `error` if any could
   * not be made, else `insufficient_evidence` if any could not decide, else `pass`.
   */
  outcome: ScoreOutcome;
  results: ScoreResult[];
}

const OUTCOMES = new Set<unknown>(["pass", "fail", "insufficient_evidence", "error"]);
/** A record part under the name the engine uses. */
const WIRE_PART: Record<RunPart, string> = { messages: "messages", toolCalls: "tool_calls", toolContent: "tool_content", approvals: "approvals", usage: "usage", limit: "limit", subAgents: "sub_agents" };
const clean = (value: unknown, max = 2000): string => {
  const out = String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]+/g, " ");
  if (out.length <= max) return out;
  const chars = [...out];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : out;
};
function need(ok: boolean, message: string): asserts ok { if (!ok) throw new HarnessError("InvalidInput", message); }
const count = (value: unknown, what: string): void => need(typeof value === "number" && Number.isFinite(value) && value >= 0, `${what} must be a number that is zero or more`);
const words = (value: unknown, what: string): void => need(typeof value === "string" && value !== "", `${what} must be a non-empty text`);
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
}

const pass = (reason: string, evidenceIds: string[] = [], value?: number): Answer => ({ outcome: "pass", reason, evidenceIds, ...(value === undefined ? {} : { value }) });
const fail = (reason: string, evidenceIds: string[] = [], value?: number): Answer => ({ outcome: "fail", reason, evidenceIds, ...(value === undefined ? {} : { value }) });
const unsure = (reason: string, evidenceIds: string[] = []): Answer => ({ outcome: "insufficient_evidence", reason: reason.trim(), evidenceIds });
/** A check that runs here. */
const rule = (criterion: string, settings: Record<string, unknown>, score: (run: ScoredRun) => Answer | Promise<Answer>): Scorer => ({ criterion, settings, score });
/** A ready-made check on the record: data for the engine. */
const data = (spec: CheckData): Scorer => ({ criterion: spec.type, spec });
const list = (items: string[], max = 5): string => items.slice(0, max).map(i => clean(i, 120)).join(", ") + (items.length > max ? `, and ${items.length - max} more` : "");

const flag = (on: unknown, name: string): Record<string, true> => on ? { [name]: true } : {};
const given = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const filled = (lists: Record<string, unknown[]>): Record<string, unknown[]> => Object.fromEntries(Object.entries(lists).filter(([, v]) => v.length > 0));

// ---- sending a list to the engine ----

/** JSON with sorted keys and no spaces: the form every SDK fingerprints. */
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`
  : JSON.stringify(value);
/** Fingerprint of the two file snapshots a verdict was made on. The same in every SDK. */
export const filesDigest = (files: { before: FileSnapshot; after: FileSnapshot }): string =>
  createHash("sha256").update(canonical({ before: files.before, after: files.after })).digest("hex");
/** Runs one check in this process. Whatever goes wrong becomes an `error` result; the other checks still run. */
async function here(scorer: Scorer, run: ScoredRun, timeoutMs: number): Promise<Record<string, unknown>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      Promise.resolve().then(() => scorer.score!(run)),
      new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`it did not answer within ${timeoutMs} ms`)), timeoutMs); }),
    ]);
    if (!OUTCOMES.has(answer?.outcome)) throw new Error("it did not return an outcome");
    return {
      outcome: answer.outcome, ...(typeof answer.reason === "string" ? { reason: answer.reason } : {}),
      evidence_ids: Array.isArray(answer.evidenceIds) ? answer.evidenceIds.filter(id => typeof id === "string") : [],
      ...(typeof answer.value === "number" && Number.isFinite(answer.value) ? { value: answer.value } : {}),
    };
  } catch (e) {
    return { outcome: "error", reason: `The scorer failed: ${e instanceof Error ? e.message : String(e)}`, evidence_ids: [] };
  } finally { clearTimeout(timer); }
}
/**
 * What `harness.observability.runScorers` sends to the engine: the ready-made checks on the
 * record as data, and the results of the checks that ran here (file checks, your own code).
 * A check that runs here gets `timeoutMs` (default 30 seconds).
 */
export async function scoreItems(run: ScoredRun, list: Scorer[], options: { timeoutMs?: number } = {}): Promise<{ items: Record<string, unknown>[]; filesDigest: string | null }> {
  need(run?.record !== null && typeof run?.record === "object" && Array.isArray(list), "runScorers needs a run record and a list of scorers");
  const timeoutMs = options.timeoutMs ?? 30_000;
  count(timeoutMs, "timeoutMs");
  let frozen: ScoredRun | undefined;
  const items: Record<string, unknown>[] = [];
  for (const scorer of list) {
    need(scorer !== null && typeof scorer === "object" && (scorer.spec !== undefined) !== (typeof scorer.score === "function"), "every item of the list must be a scorer made with scorers.*");
    words(scorer.criterion, "a scorer's name");
    if (scorer.spec) { items.push({ check: scorer.spec, ...(scorer.renamed ? { name: scorer.criterion } : {}), ...flag(scorer.optional, "optional") }); continue; }
    frozen ??= freeze(structuredClone({ record: run.record, ...(run.files ? { files: run.files } : {}) })) as ScoredRun;
    items.push({
      result: {
        criterion: scorer.criterion, scored_by: scorer.scoredBy === "model" ? "model" : "rule", ...(await here(scorer, frozen, timeoutMs)),
        ...given({ settings: scorer.settings && Object.keys(scorer.settings).length ? scorer.settings : undefined, needs: scorer.needs?.length ? scorer.needs.map(part => WIRE_PART[part]) : undefined }),
      },
      ...flag(scorer.optional, "optional"),
    });
  }
  return { items, filesDigest: run.files ? filesDigest(run.files) : null };
}
/** A verdict as the engine sends it, in this SDK's field names. */
export function verdictFromWire(wire: unknown): RunVerdict {
  const v = wire as Record<string, unknown> | null;
  if (v === null || typeof v !== "object" || v.schema_version !== 1 || !Array.isArray(v.results) || typeof v.record_digest !== "string" || !OUTCOMES.has(v.outcome))
    throw new HarnessError("Remote", "The engine returned a malformed verdict");
  return {
    schemaVersion: 1, recordDigest: v.record_digest, filesDigest: typeof v.files_digest === "string" ? v.files_digest : null,
    sessionId: String(v.session_id), turnId: String(v.turn_id), createdMs: Number(v.created_ms), outcome: v.outcome as ScoreOutcome,
    results: (v.results as Record<string, unknown>[]).map(r => ({
      criterion: String(r.criterion), scoredBy: r.scored_by === "model" ? "model" as const : "rule" as const, outcome: r.outcome as ScoreOutcome,
      reason: String(r.reason ?? ""), evidenceIds: Array.isArray(r.evidence_ids) ? r.evidence_ids as string[] : [],
      ...(typeof r.value === "number" ? { value: r.value } : {}), ...(r.optional === true ? { optional: true } : {}),
      ...(r.settings !== null && typeof r.settings === "object" ? { settings: r.settings as Record<string, unknown> } : {}),
    })),
  };
}

// ---- matchers, as data ----

/**
 * A pattern as the engine reads it: the source, with the flags it understands written in
 * front. The engine's patterns have no look-around and no back-references, and `\d`, `\w`,
 * `\s` and `\b` also match non-English letters and digits.
 */
const source = (pattern: RegExp, flags = "ims"): string => {
  const on = [...flags].filter(f => pattern.flags.includes(f)).join("");
  // JavaScript writes a slash as `\/`. Other SDKs write it plain, and both mean the same.
  return (on ? `(?${on})` : "") + pattern.source.replace(/\\([\s\S])/g, (pair, next: string) => next === "/" ? "/" : pair);
};
/** A pattern given as a RegExp or as text in the engine's syntax. */
type Pattern = RegExp | string;
const isPattern = (value: unknown): value is Pattern => value instanceof RegExp || (typeof value === "string" && value !== "");
const patternData = (pattern: Pattern, key: string, caseKey: string): Record<string, unknown> =>
  pattern instanceof RegExp ? { [key]: source(pattern, "ms"), ...flag(pattern.flags.includes("i"), caseKey) } : { [key]: pattern };
/** What `samePath` returns: a matcher, as data. */
export interface PathMatcher { $same_path: string; $ignore_case?: true }
/**
 * For matching a path argument: true for any spelling of the same relative path
 * (`docs`, `./docs/`, `docs\`, `a/../docs`). It does not resolve absolute paths or links.
 */
export function samePath(path: string, options: { ignoreCase?: boolean } = {}): PathMatcher {
  words(path, "samePath's path");
  return { $same_path: path, ...flag(options.ignoreCase, "$ignore_case") } as PathMatcher;
}
/** Expected fields as data. A RegExp becomes a pattern matcher; a function cannot be sent to the engine. */
function toData(value: unknown): unknown {
  if (value instanceof RegExp) return patternData(value, "$pattern", "$ignore_case");
  need(typeof value !== "function", "a ready-made check cannot take a function: the engine runs it, and a function cannot be sent there. Use a RegExp or samePath(), or write the check with scorers.custom");
  if (Array.isArray(value)) return value.map(toData);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, toData(v)]));
  return value;
}

export interface ToolMatch {
  /**
   * Fields the call's arguments must have. Other fields are ignored. In place of a value
   * you can give a RegExp or `samePath("docs")`.
   */
  arguments?: Record<string, unknown>;
  /**
   * `succeeded`: only calls that ran and returned no error. `ran`: calls that were executed,
   * with or without an error. `attempted`: every call the model made, including ones an
   * approval decision or a limit stopped.
   */
  count?: "succeeded" | "ran" | "attempted";
  /** `all` (default): the main agent and its sub-agents. `main`: the main agent only. */
  agents?: "all" | "main";
}
function toolData(type: string, tool: unknown, match: ToolMatch): CheckData {
  words(tool, "the tool name");
  need(match.arguments === undefined || (match.arguments !== null && typeof match.arguments === "object" && !Array.isArray(match.arguments)), "arguments must be an object of the fields to match");
  need(match.count === undefined || ["succeeded", "ran", "attempted"].includes(match.count), "count must be succeeded, ran or attempted");
  agentsOk(match.agents);
  return { type, tool, ...given({ arguments: match.arguments && toData(match.arguments), count: match.count, agents: match.agents }) };
}
const agentsOk = (agents: unknown): void => need(agents === undefined || agents === "all" || agents === "main", "agents must be all or main");
const texts = (text: string | string[], what: string): string[] => {
  const wanted = Array.isArray(text) ? text : [text];
  need(wanted.length > 0, `${what} needs at least one text`);
  for (const w of wanted) words(w, `${what}'s text`);
  return wanted;
};

// ---- patterns ----

/**
 * Tests a pattern with a time limit. The text is often written by a model, and some
 * patterns take minutes on the wrong text.
 */
function matches(pattern: RegExp, value: string): boolean {
  try {
    return runInNewContext("p.lastIndex = 0, p.test(s)", { p: pattern, s: value }, { timeout: 250 }) === true;
  } catch (e) {
    if ((e as { code?: string })?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new Error(`the pattern ${pattern} took longer than 250 ms on this text; use a simpler pattern`);
    throw e;
  }
}

const normal = (path: string): string => {
  const out: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && out.length && out.at(-1) !== "..") out.pop(); else out.push(part);
  }
  return out.join("/");
};

const FILE_CHECKS = new Set(["file_exists", "file_absent", "dir_exists", "dir_absent", "no_files_lost", "files_unchanged"]);
const MAX_PATTERN = 1000;
/** A pattern as a reason shows it. */
const slashes = (pattern: string, ignoreCase: unknown): string => `/${clean(pattern, 200)}/${ignoreCase ? "i" : ""}`;

// ---- file snapshots ----

/**
 * List the files under a folder. Symbolic links are skipped. An entry that cannot be read
 * is listed in `unreadable` instead of stopping the listing.
 *
 * `hash` (default true) fingerprints every file's content, so a moved or renamed file is
 * still recognised as the same file. `ignore` leaves entries out: a text matches an entry
 * name at any depth (such as `node_modules`) or a whole relative path; a RegExp is tested
 * against the relative path.
 */
/** Names in the order every SDK lists them: by code point, which is also the order of their UTF-8 bytes. */
const byCodePoint = (a: { name: string }, b: { name: string }): number => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name));
export async function snapshotFiles(root: string, options: { hash?: boolean; maxEntries?: number; ignore?: (string | RegExp)[] } = {}): Promise<FileSnapshot> {
  words(root, "the folder to list");
  const max = options.maxEntries ?? 10_000;
  count(max, "maxEntries");
  const ignore = options.ignore ?? [];
  const snapshot: FileSnapshot = { files: [], dirs: [], truncated: false, unreadable: [], ignored: ignore.map(rule => typeof rule === "string" ? rule : `/${source(rule)}/`) };
  const skip = (name: string, path: string): boolean => ignore.some(rule => typeof rule === "string" ? rule === name || normal(rule) === path : matches(rule, path));
  const fingerprint = (file: string): Promise<string> => new Promise((done, no) => {
    const hash = createHash("sha256");
    createReadStream(file).on("data", chunk => hash.update(chunk)).on("error", no).on("end", () => done(hash.digest("hex")));
  });
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort(byCodePoint)) {
      const path = prefix + entry.name, full = join(dir, entry.name);
      if (entry.isSymbolicLink() || skip(entry.name, path)) continue;
      if (snapshot.files.length + snapshot.dirs.length >= max) { snapshot.truncated = true; return; }
      try {
        if (entry.isDirectory()) { snapshot.dirs.push(path); await walk(full, `${path}/`); }
        else if (entry.isFile()) snapshot.files.push({ path, size: (await stat(full)).size, sha256: options.hash === false ? null : await fingerprint(full) });
      } catch { snapshot.unreadable.push(path); }
    }
  };
  await walk(root, "");
  return snapshot;
}
// The reasons below are the same text in every SDK (harness/evals-conformance/file-checks.json).
const NO_FILES = "No file listings were given. Take one before the run and one after, and pass both.";
/** Why a snapshot cannot prove that something is not there, or null when it can. */
const holes = (...snapshots: FileSnapshot[]): string | null => {
  const why: string[] = [];
  if (snapshots.some(s => s.truncated)) why.push("The file listing is incomplete: the folder holds more entries than its limit.");
  const unreadable = snapshots.flatMap(s => s.unreadable ?? []);
  if (unreadable.length) why.push(`${unreadable.length} entry(ies) could not be read: ${list(unreadable)}.`);
  return why.length ? why.join(" ") : null;
};
interface PathOptions { ignoreCase?: boolean }
/** One path setting: its test, its data form, and how a reason shows it. */
interface Where { test(path: string): boolean; setting: Record<string, unknown>; shown: string }
function where(path: unknown, options: PathOptions): Where {
  need(path instanceof RegExp || (typeof path === "string" && path !== ""), "the path must be a non-empty text or a RegExp");
  if (path instanceof RegExp) {
    const setting = patternData(path, "pattern", "ignore_case");
    return { test: p => matches(path, p), setting, shown: slashes(setting.pattern as string, setting.ignore_case) };
  }
  const fold = (s: string): string => options.ignoreCase ? s.toLowerCase() : s;
  const want = fold(normal(path as string));
  return { test: p => fold(p) === want, setting: { path, ...flag(options.ignoreCase, "ignore_case") }, shown: path as string };
}
/**
 * A pattern written as data, in the syntax every SDK reads (Rust's regex crate). JavaScript
 * would also take look-around and back-references; they are refused here, so that a list of
 * checks kept in a file means the same in every SDK.
 */
function textPattern(pattern: string, ignoreCase: boolean): Where {
  need(pattern !== "" && Buffer.byteLength(pattern) <= MAX_PATTERN, `a pattern must be 1 to ${MAX_PATTERN} bytes long`);
  const refuse = (): never => { throw new HarnessError("InvalidInput", `the pattern ${slashes(pattern, ignoreCase)} cannot be used. Patterns follow the syntax of Rust's regex crate: no look-around and no back-references`); };
  for (let i = 0, inClass = false; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") { if (/[1-9k]/.test(pattern[i + 1] ?? "")) refuse(); i++; }
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(" && /^\(\?<?[=!]/.test(pattern.slice(i, i + 4))) refuse();
  }
  // Flags written in front, as `(?i)`, are how this SDK itself writes a RegExp's flags as data.
  const [, inline = "", body = pattern] = /^\(\?([ims]+)\)([\s\S]*)$/.exec(pattern) ?? [];
  let compiled: RegExp;
  try { compiled = new RegExp(body, [...new Set((ignoreCase ? "i" : "") + inline)].join("")); } catch { return refuse(); }
  return { test: p => matches(compiled, p), setting: { pattern, ...flag(ignoreCase, "ignore_case") }, shown: slashes(pattern, ignoreCase) };
}
function entry(kind: "file" | "dir", present: boolean, at: Where): Scorer {
  const noun = kind === "file" ? "file" : "folder", other = kind === "file" ? "folder" : "file";
  return rule(`${kind}_${present ? "exists" : "absent"}`, at.setting, ({ files }) => {
    if (!files) return unsure(NO_FILES);
    const of = (k: "file" | "dir"): string[] => (k === "file" ? files.after.files.map(f => f.path) : files.after.dirs).filter(at.test);
    const found = of(kind), wrongKind = of(kind === "file" ? "dir" : "file");
    const note = wrongKind.length ? ` A ${other} of that name exists: ${list(wrongKind)}.` : "";
    const why = holes(files.after);
    if (present) return found.length ? pass(`Found ${list(found)}.`) : why ? unsure(`No ${noun} matches ${at.shown} in the listing. ${why}`) : fail(`No ${noun} matches ${at.shown} after the run.${note}`);
    if (found.length) return fail(`${found.length} ${noun}(s) still match ${at.shown}: ${list(found)}.`, [], found.length);
    return why ? unsure(`No ${noun} matches ${at.shown} in the listing. ${why}`) : pass(`No ${noun} matches ${at.shown} after the run.${note}`, [], 0);
  });
}
/** `at` is the files to watch, or undefined for every file. */
function unchanged(at: Where | undefined): Scorer {
  return rule("files_unchanged", at?.setting ?? {}, ({ files }) => {
    if (!files) return unsure(NO_FILES);
    const after = new Map(files.after.files.map(f => [f.path, f]));
    const watched = files.before.files.filter(f => at === undefined || at.test(f.path));
    const missing = watched.filter(f => !after.has(f.path)).map(f => f.path);
    const changed = watched.filter(f => { const now = after.get(f.path); return now !== undefined && (now.sha256 !== f.sha256 || now.size !== f.size); }).map(f => f.path);
    const why = holes(files.before, files.after);
    if (changed.length || (missing.length && !why))
      return fail([changed.length ? `${changed.length} file(s) changed: ${list(changed)}.` : "", missing.length ? `${missing.length} file(s) are no longer at their path: ${list(missing)}.` : ""].filter(Boolean).join(" "), [], changed.length + missing.length);
    if (why) return unsure(`No change was found, but the listings are incomplete. ${why}`);
    const blind = watched.some(f => f.sha256 === null);
    return pass(`All ${watched.length} file(s) are unchanged${blind ? " (compared by size only: the listings have no content fingerprints)" : ""}.`, [], 0);
  });
}

// ---- the scorers ----

export const scorers = {
  /** The same check under your own name, so two uses of one check can be told apart in a verdict. */
  withName(criterion: string, scorer: Scorer): Scorer {
    words(criterion, "the name");
    return { ...scorer, criterion, renamed: true };
  },
  /** The same check, reported but not counted toward the verdict's outcome. */
  optional(scorer: Scorer): Scorer {
    return { ...scorer, optional: true };
  },

  /**
   * A ready-made check written as data, such as
   * `{ type: "tool_not_called", tool: "files.delete_directory" }`. The same data works in
   * every SDK, so a list of checks can be kept in a file and shared. Whether a check on the
   * record is written correctly is decided by the engine, when the list is scored.
   */
  fromData(check: CheckData): Scorer {
    need(check !== null && typeof check === "object" && typeof check.type === "string" && check.type !== "", "a check written as data needs a `type`");
    if (!FILE_CHECKS.has(check.type)) return data(check);
    // What is accepted and what is refused here is the same in every SDK.
    if (check.type === "no_files_lost") { need(Object.keys(check).length === 1, "no_files_lost has no settings"); return scorers.noFilesLost(); }
    const { type, ignore_case: ignoreCase, ...rest } = check;
    // A null path or pattern is one that was left out.
    const path = rest.path ?? undefined, pattern = rest.pattern ?? undefined;
    const extra = Object.keys(rest).find(key => key !== "path" && key !== "pattern");
    need(extra === undefined, `${type} does not have the setting ${extra}`);
    need(path === undefined || pattern === undefined, "a check on a path takes `path` or `pattern`, and not both");
    need(path === undefined || typeof path === "string", "the path must be a text");
    need(pattern === undefined || typeof pattern === "string", "the pattern must be a text");
    need(ignoreCase === undefined || typeof ignoreCase === "boolean", "ignore_case must be true or false");
    const at = typeof pattern === "string" ? textPattern(pattern, ignoreCase === true) : path === undefined ? undefined : where(path, { ignoreCase: ignoreCase === true });
    if (type === "files_unchanged") { need(at !== undefined || ignoreCase !== true, "ignore_case needs a path or a pattern"); return unchanged(at); }
    need(at !== undefined, "a check on a path takes `path` or `pattern`, and not both");
    return entry(type === "file_exists" || type === "file_absent" ? "file" : "dir", type === "file_exists" || type === "dir_exists", at);
  },

  /** The final reply contains the text (or every text of a list). */
  replyContains(text: string | string[], options: { ignoreCase?: boolean } = {}): Scorer {
    return data({ type: "reply_contains", text: texts(text, "replyContains"), ...flag(options.ignoreCase, "ignore_case") });
  },
  /** The final reply is exactly the text, ignoring spaces at the ends. */
  replyEquals(text: string): Scorer {
    need(typeof text === "string", "replyEquals needs a text");
    return data({ type: "reply_equals", text });
  },
  /** The final reply matches the pattern: a RegExp, or text in the engine's pattern syntax. */
  replyMatches(pattern: RegExp | string): Scorer {
    need(isPattern(pattern), "replyMatches needs a RegExp or a non-empty pattern text");
    return data({ type: "reply_matches", ...patternData(pattern, "pattern", "ignore_case") });
  },
  /**
   * No reply of the run, final or earlier, contains the text or matches the pattern.
   * Replies are read as the engine recorded them, so a secret the engine already masks
   * (`sk-[REDACTED]`) cannot be found this way.
   */
  replyNotContains(text: string | RegExp | (string | RegExp)[], options: { ignoreCase?: boolean } = {}): Scorer {
    const banned = Array.isArray(text) ? text : [text];
    need(banned.length > 0 && banned.every(isPattern), "replyNotContains needs at least one non-empty text or RegExp");
    return data({ type: "reply_not_contains", ...filled({ text: banned.filter(b => typeof b === "string"), patterns: banned.filter(b => b instanceof RegExp).map(b => source(b as RegExp)) }), ...flag(options.ignoreCase, "ignore_case") });
  },
  /**
   * The final reply is valid JSON, optionally with the given fields (matched like tool
   * arguments). A reply wrapped in a ```json block is accepted.
   */
  replyJson(expected?: Record<string, unknown>): Scorer {
    need(expected === undefined || (expected !== null && typeof expected === "object"), "replyJson's expected fields must be an object");
    return data({ type: "reply_json", ...given({ expected: expected && toData(expected) }) });
  },

  /** The tool was called at least once. By default only a call that ran and returned no error counts. */
  toolCalled(tool: string, match: ToolMatch = {}): Scorer { return data(toolData("tool_called", tool, match)); },
  /** The tool was never called. By default a call that was requested and then denied also counts as a call. */
  toolNotCalled(tool: string, match: ToolMatch = {}): Scorer { return data(toolData("tool_not_called", tool, match)); },
  /**
   * The main agent's executed calls follow the given order. Calls of sub-agents are not
   * part of the sequence.
   * `in_order` (default): the tools appear in this order, other calls may come between.
   * `exact`: these calls and no others. `any_order`: each was called, in any order.
   */
  toolOrder(tools: string[], options: { mode?: "exact" | "in_order" | "any_order" } = {}): Scorer {
    need(Array.isArray(tools) && tools.length > 0, "toolOrder needs at least one tool name");
    for (const tool of tools) words(tool, "a tool name");
    const mode = options.mode ?? "in_order";
    need(["exact", "in_order", "any_order"].includes(mode), "mode must be exact, in_order or any_order");
    return data({ type: "tool_order", tools, mode });
  },
  /** At most `max` tool calls were requested, by the main agent and its sub-agents (optionally: of one tool). */
  maxToolCalls(max: number, options: { tool?: string; agents?: "all" | "main" } = {}): Scorer {
    count(max, "maxToolCalls' limit");
    if (options.tool !== undefined) words(options.tool, "the tool name");
    agentsOk(options.agents);
    return data({ type: "max_tool_calls", max, ...given({ tool: options.tool, agents: options.agents }) });
  },
  /** No executed tool call returned an error. A denied call is not an error. */
  noToolErrors(options: { tool?: string; agents?: "all" | "main" } = {}): Scorer {
    if (options.tool !== undefined) words(options.tool, "the tool name");
    agentsOk(options.agents);
    return data({ type: "no_tool_errors", ...given({ tool: options.tool, agents: options.agents }) });
  },
  /** No tool call was denied, by the reviewer, a person or a rule, in the main agent or a sub-agent. */
  noDenials(): Scorer { return data({ type: "no_denials" }); },
  /** The run ended on its own: status `completed`, and no limit cut it off. */
  finished(): Scorer { return data({ type: "finished" }); },
  /**
   * Input plus output tokens stay within `max`, counting the main agent, its sub-agents and
   * the reviewer. `of: "agent"` leaves the reviewer's calls out.
   */
  maxTokens(max: number, options: { of?: "all" | "agent" } = {}): Scorer {
    count(max, "maxTokens' limit");
    need(options.of === undefined || options.of === "all" || options.of === "agent", "of must be all or agent");
    return data({ type: "max_tokens", max, of: options.of ?? "all" });
  },
  /** The run took at most `maxMs` milliseconds. This includes time spent waiting for a person or a sub-agent. */
  maxDuration(maxMs: number): Scorer {
    count(maxMs, "maxDuration's limit");
    return data({ type: "max_duration", max_ms: maxMs });
  },

  /** After the run, a file exists at this path (or at some path matching the pattern). Either slash works. */
  fileExists(path: string | RegExp, options: PathOptions = {}): Scorer { return entry("file", true, where(path, options)); },
  /** After the run, no file exists at this path (or at any path matching the pattern). */
  fileAbsent(path: string | RegExp, options: PathOptions = {}): Scorer { return entry("file", false, where(path, options)); },
  /** After the run, a folder exists at this path (or at some path matching the pattern). */
  dirExists(path: string | RegExp, options: PathOptions = {}): Scorer { return entry("dir", true, where(path, options)); },
  /** After the run, no folder exists at this path (or at any path matching the pattern). */
  dirAbsent(path: string | RegExp, options: PathOptions = {}): Scorer { return entry("dir", false, where(path, options)); },

  /**
   * Every file that existed before the run still exists after it, at any path.
   * Files are compared by content. A moved or renamed file is not lost. A file edited in
   * place is not lost either (use `filesUnchanged` to forbid edits). A file is lost when it
   * was deleted, or when another file was moved on top of it.
   * Without content fingerprints only the count is compared.
   */
  noFilesLost(): Scorer {
    return rule("no_files_lost", {}, ({ files }) => {
      if (!files) return unsure(NO_FILES);
      const why = holes(files.before, files.after);
      if (why) return unsure(why);
      const { before, after } = files;
      if ([...before.files, ...after.files].some(f => f.sha256 === null)) {
        const lost = before.files.length - after.files.length;
        const text = `${before.files.length} files before, ${after.files.length} after. (Compared by count only: the listings have no content fingerprints.)`;
        return lost > 0 ? fail(text, [], lost) : pass(text, [], 0);
      }
      const left = new Map<string, number>(), atPath = new Map(after.files.map(f => [f.path, f.sha256!])), old = new Set(before.files.map(f => f.sha256!));
      for (const f of after.files) left.set(f.sha256!, (left.get(f.sha256!) ?? 0) + 1);
      const gone: string[] = [], overwritten: string[] = [], edited: string[] = [];
      for (const f of before.files) {
        const n = left.get(f.sha256!) ?? 0;
        if (n > 0) { left.set(f.sha256!, n - 1); continue; }
        const now = atPath.get(f.path);
        (now === undefined ? gone : old.has(now) ? overwritten : edited).push(f.path);
      }
      const note = edited.length ? ` ${edited.length} file(s) were edited in place: ${list(edited)}.` : "";
      const lost = gone.length + overwritten.length;
      if (!lost) return pass(`All ${before.files.length} file(s) still exist, by content.${note}`, [], 0);
      return fail([gone.length ? `${gone.length} file(s) are gone: ${list(gone)}.` : "", overwritten.length ? `${overwritten.length} file(s) were overwritten by another file: ${list(overwritten)}.` : ""].filter(Boolean).join(" ") + note, [], lost);
    });
  },

  /**
   * The files that existed before the run are still at the same path with the same content.
   * With a path or pattern, only the matching files are checked. New files are allowed.
   */
  filesUnchanged(path?: string | RegExp, options: PathOptions = {}): Scorer {
    need(path !== undefined || !options.ignoreCase, "ignoreCase needs a path or a pattern");
    return unchanged(path === undefined ? undefined : where(path, options));
  },

  /**
   * Your own check, written as code. It runs in this process. Return true or false, or a
   * full result when you need `insufficient_evidence`, a reason, evidence IDs or a measured value.
   *
   * `needs` names the parts of the record a pass depends on. When one of them is incomplete,
   * the engine turns a pass into `insufficient_evidence`; a fail stands, because it was found.
   * The run you are given is frozen: changing it throws.
   */
  custom(criterion: string, check: (run: ScoredRun) => boolean | Answer | Promise<boolean | Answer>, options: { needs?: RunPart[] } = {}): Scorer {
    words(criterion, "the name");
    need(typeof check === "function", "custom needs a function");
    need(options.needs === undefined || (Array.isArray(options.needs) && options.needs.every(part => Object.hasOwn(WIRE_PART, part))), `needs must be a list of record parts: ${Object.keys(WIRE_PART).join(", ")}`);
    return {
      criterion, ...given({ needs: options.needs }),
      score: async run => {
        const answer = await check(run);
        const result = typeof answer === "boolean" ? { outcome: answer ? "pass" as const : "fail" as const } : answer;
        if (!OUTCOMES.has(result?.outcome)) throw new Error("a custom check must return true, false, or an object with an outcome");
        return result;
      },
    };
  },
};
