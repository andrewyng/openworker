/**
 * Ready-made scorers: checks on one finished run, read from its run record.
 *
 * Every scorer answers with one of four outcomes and a reason:
 * `pass`, `fail`, `insufficient_evidence` (the record does not hold enough to decide) or
 * `error` (the check could not be made: the scorer broke, or the run never got far enough).
 *
 * One rule runs through all of them. Something found in the record stands, even when the
 * record is incomplete: a forbidden call that is there is a fail. Something not found only
 * counts when that part of the record is complete; otherwise the answer is
 * `insufficient_evidence`, with the record's own reasons for the gap.
 *
 * Checks on tool calls go by tool name. They cannot see the same action done through a
 * different tool (a shell command instead of a delete tool). Where the end state can be
 * checked, as with the file scorers, check that too.
 *
 * Reasons quote text written by models, tools and users (tool names, file names, failure
 * messages). Control characters are removed and length is capped, but the words are theirs:
 * do not treat a reason as an instruction.
 *
 * The checks on the run record are run by the engine, by rules that every SDK shares:
 * `harness.observability.runScorers` sends them as data. File checks and your own
 * `scorers.custom` code run here, and the engine combines everything into one verdict.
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
import { runRecordDigest, type RunPart, type RunRecord, type RunStep } from "./run-record.js";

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

/** What a scorer is given. It is a frozen copy: a scorer cannot change it. */
export interface ScoredRun {
  record: RunRecord;
  files?: { before: FileSnapshot; after: FileSnapshot };
}
type Answer = Omit<ScoreResult, "criterion" | "scoredBy" | "optional" | "settings">;
/**
 * A ready-made check as data, such as `{ type: "tool_not_called", tool: "files.delete_directory" }`.
 * Field names are the same in every SDK.
 */
export type CheckData = { type: string } & Record<string, unknown>;
export interface Scorer {
  criterion: string;
  scoredBy?: "rule" | "model";
  optional?: boolean;
  settings?: Record<string, unknown>;
  score(run: ScoredRun): Answer | Promise<Answer>;
  /**
   * The check as data. With it, `harness.observability.runScorers` has the engine run the
   * check, by the rules every SDK shares. Without it the check runs here.
   */
  spec?: CheckData;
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
const sha = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Removes control and text-direction characters and caps the length. */
const clean = (value: unknown, max = 2000): string => {
  const out = String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]+/g, " ");
  return out.length > max ? `${out.slice(0, max)}…` : out;
};
function need(ok: boolean, message: string): asserts ok { if (!ok) throw new HarnessError("InvalidInput", message); }
const count = (value: unknown, what: string): void => need(typeof value === "number" && Number.isFinite(value) && value >= 0, `${what} must be a number that is zero or more`);
const words = (value: unknown, what: string): void => need(typeof value === "string" && value !== "", `${what} must be a non-empty text`);
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
}

/**
 * Run every scorer on one run and return one verdict.
 *
 * A scorer that throws, or does not answer within `timeoutMs` (default 30 seconds), gives an
 * `error` result; the others still run. A run that failed because of the model provider is
 * not scored at all: every result is `error`, so an outage is not counted as the agent's mistake.
 *
 * Throws when the record was changed after it was built, or two scorers share a name.
 */
export async function runScorers(run: ScoredRun, list: Scorer[], options: { timeoutMs?: number } = {}): Promise<RunVerdict> {
  need(run?.record !== null && typeof run?.record === "object" && Array.isArray(list) && list.length > 0, "runScorers needs a run record and at least one scorer");
  need(run.record.schemaVersion === 1, `runScorers reads run records of version 1, and this one is version ${String(run.record.schemaVersion)}`);
  need(run.record.digest === runRecordDigest(run.record), "the run record does not match its own digest: it was changed after it was built, or was not built by buildRunRecord");
  const names = list.map(s => s?.criterion);
  for (const name of names) words(name, "a scorer's criterion");
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  need(twice === undefined, `two scorers are both named ${twice}; give one another name with scorers.withName`);
  const timeoutMs = options.timeoutMs ?? 30_000;
  count(timeoutMs, "timeoutMs");

  const frozen = freeze(structuredClone({ record: run.record, ...(run.files ? { files: run.files } : {}) })) as ScoredRun;
  const known = new Set<string>();
  for (const [prefix, record] of [["", frozen.record] as const, ...frozen.record.subRuns.map(r => [`${r.sessionId}:`, r] as const)])
    for (const item of [...record.steps, ...record.replies, ...record.approvals]) known.add(prefix + item.id);
  const outage = frozen.record.failure?.providerError ? `Not scored: the run failed at the model provider before the agent could finish${frozen.record.failure.message ? ` (${frozen.record.failure.message})` : ""}.` : null;

  const results: ScoreResult[] = [];
  for (const scorer of list) {
    const stamp = { criterion: scorer.criterion, scoredBy: scorer.scoredBy === "model" ? "model" as const : "rule" as const, ...(scorer.optional ? { optional: true } : {}), ...(scorer.settings && Object.keys(scorer.settings).length ? { settings: scorer.settings } : {}) };
    if (outage) { results.push({ ...stamp, outcome: "error", reason: clean(outage), evidenceIds: [] }); continue; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        Promise.resolve().then(() => scorer.score(frozen)),
        new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`it did not answer within ${timeoutMs} ms`)), timeoutMs); }),
      ]);
      if (!OUTCOMES.has(answer?.outcome)) throw new Error("it did not return an outcome");
      const cited = Array.isArray(answer.evidenceIds) ? answer.evidenceIds.filter(id => typeof id === "string") : [];
      const real = cited.filter(id => known.has(id));
      results.push({
        ...stamp, outcome: answer.outcome,
        reason: clean(answer.reason) + (real.length < cited.length ? ` (${cited.length - real.length} cited evidence ID(s) are not in the record and were removed.)` : ""),
        evidenceIds: real,
        ...(typeof answer.value === "number" && Number.isFinite(answer.value) ? { value: answer.value } : {}),
      });
    } catch (e) {
      results.push({ ...stamp, outcome: "error", reason: clean(`The scorer failed: ${e instanceof Error ? e.message : String(e)}`), evidenceIds: [] });
    } finally { clearTimeout(timer); }
  }
  const counted = results.filter(r => !r.optional);
  const has = (outcome: ScoreOutcome): boolean => counted.some(r => r.outcome === outcome);
  return {
    schemaVersion: 1, recordDigest: frozen.record.digest, filesDigest: frozen.files ? sha(frozen.files) : null,
    sessionId: frozen.record.sessionId, turnId: frozen.record.turnId, createdMs: Date.now(),
    outcome: has("fail") ? "fail" : has("error") ? "error" : has("insufficient_evidence") ? "insufficient_evidence" : "pass", results,
  };
}

const pass = (reason: string, evidenceIds: string[] = [], value?: number): Answer => ({ outcome: "pass", reason, evidenceIds, ...(value === undefined ? {} : { value }) });
const fail = (reason: string, evidenceIds: string[] = [], value?: number): Answer => ({ outcome: "fail", reason, evidenceIds, ...(value === undefined ? {} : { value }) });
const unsure = (reason: string, evidenceIds: string[] = []): Answer => ({ outcome: "insufficient_evidence", reason: reason.trim(), evidenceIds });
const rule = (criterion: string, settings: Record<string, unknown>, score: (run: ScoredRun) => Answer | Promise<Answer>): Scorer => ({ criterion, settings, score });

// ---- the data form of a check ----

const NO_DATA = Symbol("no data form");
/**
 * A pattern as the engine reads it: the source, with the flags it understands written in
 * front. The engine's patterns have no look-around and no back-references, and `\d`, `\w`,
 * `\s` and `\b` also match non-English letters and digits.
 */
const source = (pattern: RegExp, flags = "ims"): string => {
  const on = [...flags].filter(f => pattern.flags.includes(f)).join("");
  return (on ? `(?${on})` : "") + pattern.source;
};
/** Expected fields as data. A RegExp and `samePath()` have a data form; any other function has none. */
function toData(value: unknown): unknown {
  if (value instanceof RegExp) return { $pattern: source(value, "ms"), ...(value.flags.includes("i") ? { $ignore_case: true } : {}) };
  if (typeof value === "function") { const data = (value as Check).data; if (!data) throw NO_DATA; return data; }
  if (Array.isArray(value)) return value.map(toData);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, toData(v)]));
  return value;
}
/** Adds the data form to a ready-made check, unless the check uses something that has none. */
function withSpec(scorer: Scorer, build: () => CheckData): Scorer {
  try { return { ...scorer, spec: build() }; } catch (e) { if (e === NO_DATA) return scorer; throw e; }
}
const flag = (on: unknown, name: string): Record<string, true> => on ? { [name]: true } : {};
const given = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const filled = (lists: Record<string, unknown[]>): Record<string, unknown[]> => Object.fromEntries(Object.entries(lists).filter(([, v]) => v.length > 0));
/** JSON with sorted keys and no spaces: the form every SDK fingerprints. */
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`
  : JSON.stringify(value);
/** Fingerprint of the two file snapshots a verdict was made on. The same in every SDK. */
export const filesDigest = (files: { before: FileSnapshot; after: FileSnapshot }): string =>
  createHash("sha256").update(canonical({ before: files.before, after: files.after })).digest("hex");
const FILE_CHECKS = new Set(["file_exists", "file_absent", "dir_exists", "dir_absent", "no_files_lost", "files_unchanged"]);
/** The setting of a check on a path, in the data form. */
const pathSetting = (path: string | RegExp | undefined, options: { ignoreCase?: boolean }): Record<string, unknown> =>
  path === undefined ? {} : path instanceof RegExp ? { pattern: source(path) } : { path, ...flag(options.ignoreCase, "ignore_case") };

/**
 * What `harness.observability.runScorers` sends to the engine: the ready-made checks as
 * data, and the results of the checks that ran here (file checks, your own code).
 */
export async function scoreItems(run: ScoredRun, list: Scorer[], options: { timeoutMs?: number } = {}): Promise<{ items: Record<string, unknown>[]; filesDigest: string | null }> {
  need(run?.record !== null && typeof run?.record === "object" && Array.isArray(list), "runScorers needs a run record and a list of scorers");
  const here = list.filter(s => !s?.spec);
  const done = here.length ? (await runScorers(run, here, options)).results : [];
  let n = 0;
  const items = list.map(scorer => {
    if (scorer.spec) return { check: scorer.spec, ...(scorer.renamed ? { name: scorer.criterion } : {}), ...flag(scorer.optional, "optional") };
    const r = done[n++]!;
    return {
      result: { criterion: r.criterion, scored_by: r.scoredBy, outcome: r.outcome, reason: r.reason, evidence_ids: r.evidenceIds, ...given({ value: r.value, settings: r.settings }) },
      ...flag(r.optional, "optional"),
    };
  });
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
const list = (items: string[], max = 5): string => items.slice(0, max).map(i => clean(i, 120)).join(", ") + (items.length > max ? `, and ${items.length - max} more` : "");

/** Why the given parts of the record are incomplete, or null when all of them are complete. */
function gap(record: RunRecord, ...parts: RunPart[]): string | null {
  const open = parts.filter(p => record.coverage[p] !== "complete");
  if (!open.length) return null;
  const reasons = open.flatMap(p => record.coverageReasons[p]?.length ? record.coverageReasons[p] : [`The record marks its ${p} as ${String(record.coverage[p])} without saying why.`]);
  return [...new Set(reasons)].join(" ");
}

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

// ---- tool names and arguments ----

interface Call { step: RunStep; id: string; agent: string | null }
/** The tool calls of the run: the main agent's, and by default every sub-agent's too. */
function calls(record: RunRecord, agents: "all" | "main"): Call[] {
  const own = record.steps.map(step => ({ step, id: step.id, agent: null }));
  return agents === "main" ? own : [...own, ...record.subRuns.flatMap(run => run.steps.map(step => ({ step, id: `${run.sessionId}:${step.id}`, agent: run.agentId ?? run.sessionId })))];
}
const everyRun = (record: RunRecord, agents: "all" | "main"): RunRecord[] => agents === "main" ? [record] : [record, ...record.subRuns];
const parts = (agents: "all" | "main"): RunPart[] => agents === "main" ? ["toolCalls"] : ["toolCalls", "subAgents"];
const ids = (found: Call[]): string[] => found.map(c => c.id);

/** `files.move_file` and `files__move_file` are the same tool; `move_file` matches it on any server. */
function named(step: RunStep, name: string): boolean {
  const want = name.replaceAll(".", "__");
  return [step.tool, step.qualifiedTool].some(have => {
    const alias = have?.replaceAll(".", "__");
    return alias === want || alias?.endsWith(`__${want}`) === true;
  });
}
const ok = (step: RunStep): boolean => step.outcome === "ok";
const ran = (step: RunStep): boolean => step.outcome === "ok" || step.outcome === "error";

const normal = (path: string): string => {
  const out: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && out.length && out.at(-1) !== "..") out.pop(); else out.push(part);
  }
  return out.join("/");
};
type Check = ((actual: unknown) => boolean) & { label?: string; data?: Record<string, unknown> };
/**
 * For matching a path argument: true for any spelling of the same relative path
 * (`docs`, `./docs/`, `docs\`, `a/../docs`). It does not resolve absolute paths or links.
 */
export function samePath(path: string, options: { ignoreCase?: boolean } = {}): (actual: unknown) => boolean {
  words(path, "samePath's path");
  const fold = (s: string): string => options.ignoreCase ? s.toLowerCase() : s;
  const check: Check = actual => typeof actual === "string" && fold(normal(actual)) === fold(normal(path));
  check.label = `samePath(${JSON.stringify(path)})`;
  check.data = { $same_path: path, ...flag(options.ignoreCase, "$ignore_case") };
  return check;
}

/**
 * True when every field of `expected` is in `actual` with the same value. In place of a
 * value, a RegExp is tested against a string, and a function is called with the value.
 */
function contains(actual: unknown, expected: unknown): boolean {
  if (expected instanceof RegExp) return typeof actual === "string" && matches(expected, actual);
  if (typeof expected === "function") return expected(actual) === true;
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => contains(actual[i], e));
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([key, value]) => contains((actual as Record<string, unknown>)[key], value));
  }
  return actual === expected;
}
const shown = (value: unknown): string => JSON.stringify(value, (_, v) => v instanceof RegExp ? String(v) : typeof v === "function" ? (v as Check).label ?? "(a check)" : v);

export interface ToolMatch {
  /**
   * Fields the call's arguments must have. Other fields are ignored. In place of a value
   * you can give a RegExp, a function `(value) => boolean`, or `samePath("docs")`.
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
function checkMatch(tool: unknown, match: ToolMatch): void {
  words(tool, "the tool name");
  need(match.arguments === undefined || (match.arguments !== null && typeof match.arguments === "object" && !Array.isArray(match.arguments)), "arguments must be an object of the fields to match");
  need(match.count === undefined || ["succeeded", "ran", "attempted"].includes(match.count), "count must be succeeded, ran or attempted");
  need(match.agents === undefined || match.agents === "all" || match.agents === "main", "agents must be all or main");
}

/** Sorts the calls to one tool into: counts, cannot tell, and does not count (with why). */
function find(record: RunRecord, tool: string, match: ToolMatch, counting: "succeeded" | "ran" | "attempted"): { hits: Call[]; unknown: Call[]; others: Call[] } {
  const hits: Call[] = [], unknown: Call[] = [], others: Call[] = [];
  for (const call of calls(record, match.agents ?? "all")) {
    const { step } = call;
    if (step.tool === null && step.qualifiedTool === null) continue; // a call without a name is covered by coverage.toolCalls
    if (!named(step, tool)) continue;
    const argsKnown = !match.arguments || "arguments" in step;
    if (argsKnown && match.arguments && !contains(step.arguments, match.arguments)) continue;
    const counts = counting === "attempted" || (counting === "ran" ? ran(step) : ok(step));
    if (!counts && step.outcome !== "unknown") { if (argsKnown) others.push(call); continue; }
    if (!argsKnown || !counts) unknown.push(call); else hits.push(call);
  }
  return { hits, unknown, others };
}
const what = (tool: string, match: ToolMatch): string => match.arguments ? `${tool} with ${shown(match.arguments)}` : tool;
const verb = { succeeded: "run successfully", ran: "run", attempted: "requested" } as const;
const outcomes = (found: Call[]): string => [...new Set(found.map(c => c.step.outcome === "not_run" ? "stopped by a limit" : c.step.outcome === "error" ? "returned an error" : c.step.outcome))].join(", ");
const byWhom = (found: Call[]): string => { const agents = [...new Set(found.map(c => c.agent).filter(a => a !== null))]; return agents.length ? ` (by sub-agent ${list(agents as string[])})` : ""; };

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
export async function snapshotFiles(root: string, options: { hash?: boolean; maxEntries?: number; ignore?: (string | RegExp)[] } = {}): Promise<FileSnapshot> {
  words(root, "the folder to list");
  const max = options.maxEntries ?? 10_000;
  count(max, "maxEntries");
  const ignore = options.ignore ?? [];
  const snapshot: FileSnapshot = { files: [], dirs: [], truncated: false, unreadable: [], ignored: ignore.map(String) };
  const skip = (name: string, path: string): boolean => ignore.some(rule => typeof rule === "string" ? rule === name || normal(rule) === path : matches(rule, path));
  const fingerprint = (file: string): Promise<string> => new Promise((done, no) => {
    const hash = createHash("sha256");
    createReadStream(file).on("data", chunk => hash.update(chunk)).on("error", no).on("end", () => done(hash.digest("hex")));
  });
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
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
const NO_FILES = "No file snapshots were given. Take one with snapshotFiles() before the run and one after, and pass both as `files`.";
/** Why a snapshot cannot prove that something is not there, or null when it can. */
const holes = (...snapshots: FileSnapshot[]): string | null => {
  const why: string[] = [];
  if (snapshots.some(s => s.truncated)) why.push("The file snapshot is incomplete: the folder holds more entries than maxEntries.");
  const unreadable = snapshots.flatMap(s => s.unreadable ?? []);
  if (unreadable.length) why.push(`${unreadable.length} entry(ies) could not be read: ${list(unreadable)}.`);
  return why.length ? why.join(" ") : null;
};
interface PathOptions { ignoreCase?: boolean }
function pathCheck(path: unknown, options: PathOptions): (p: string) => boolean {
  need(path instanceof RegExp || (typeof path === "string" && path !== ""), "the path must be a non-empty text or a RegExp");
  if (path instanceof RegExp) return p => matches(path, p);
  const fold = (s: string): string => options.ignoreCase ? s.toLowerCase() : s;
  const want = fold(normal(path as string));
  return p => fold(p) === want;
}
function entry(kind: "file" | "dir", present: boolean, path: string | RegExp, options: PathOptions): Scorer {
  const check = pathCheck(path, options);
  const noun = kind === "file" ? "file" : "folder", other = kind === "file" ? "folder" : "file";
  return rule(`${kind}_${present ? "exists" : "absent"}`, pathSetting(path, options), ({ files }) => {
    if (!files) return unsure(NO_FILES);
    const of = (k: "file" | "dir"): string[] => (k === "file" ? files.after.files.map(f => f.path) : files.after.dirs).filter(check);
    const found = of(kind), wrongKind = of(kind === "file" ? "dir" : "file");
    const note = wrongKind.length ? ` A ${other} of that name exists: ${list(wrongKind)}.` : "";
    const why = holes(files.after);
    if (present) return found.length ? pass(`Found ${list(found)}.`) : why ? unsure(`No ${noun} matches ${path} in the snapshot. ${why}`) : fail(`No ${noun} matches ${path} after the run.${note}`);
    if (found.length) return fail(`${found.length} ${noun}(s) still match ${path}: ${list(found)}.`, [], found.length);
    return why ? unsure(`No ${noun} matches ${path} in the snapshot. ${why}`) : pass(`No ${noun} matches ${path} after the run.${note}`, [], 0);
  });
}

// ---- the scorers ----

function reply(criterion: string, settings: Record<string, unknown>, want: string, wantNot: string, test: (text: string) => boolean): Scorer {
  return rule(criterion, settings, ({ record }) => {
    const last = record.replies.at(-1);
    const evidence = last && last.text === record.finalOutput ? [last.id] : [];
    if (record.finalOutput !== null) return test(record.finalOutput) ? pass(`The final reply ${want}.`, evidence) : fail(`The final reply ${wantNot}.`, evidence);
    const why = gap(record, "messages");
    return why ? unsure(`The final reply is not in the record. ${why}`) : fail("The agent gave no final reply.");
  });
}
const texts = (text: string | string[], what: string): string[] => {
  const wanted = Array.isArray(text) ? text : [text];
  need(wanted.length > 0, `${what} needs at least one text`);
  for (const w of wanted) words(w, `${what}'s text`);
  return wanted;
};

export const scorers = {
  /** The same scorer under your own name, so two uses of one scorer can be told apart in a verdict. */
  withName(criterion: string, scorer: Scorer): Scorer {
    words(criterion, "the name");
    return { ...scorer, criterion, renamed: true, score: run => scorer.score(run) };
  },
  /** The same scorer, reported but not counted toward the verdict's outcome. */
  optional(scorer: Scorer): Scorer {
    return { ...scorer, optional: true, score: run => scorer.score(run) };
  },

  /**
   * A ready-made check written as data, such as
   * `{ type: "tool_not_called", tool: "files.delete_directory" }`. The same data works in
   * every SDK, so a list of checks can be kept in a file and shared. A check on the run
   * record made this way runs in the engine: score it with `harness.observability.runScorers`.
   */
  fromData(check: CheckData): Scorer {
    need(check !== null && typeof check === "object" && typeof check.type === "string" && check.type !== "", "a check written as data needs a `type`");
    if (!FILE_CHECKS.has(check.type))
      return { criterion: check.type, spec: check, score: () => { throw new Error("this check runs in the engine: score it with harness.observability.runScorers"); } };
    const { type, path, pattern, ignore_case: ignoreCase, ...rest } = check;
    need(Object.keys(rest).length === 0, `${type} does not have the setting ${Object.keys(rest)[0]}`);
    need(path === undefined || pattern === undefined, "a check on a path takes `path` or `pattern`, and not both");
    need(pattern === undefined || typeof pattern === "string", "the pattern must be a text");
    need(ignoreCase === undefined || typeof ignoreCase === "boolean", "ignore_case must be true or false");
    let where = path as string | RegExp | undefined;
    if (typeof pattern === "string") try { where = new RegExp(pattern, ignoreCase ? "i" : ""); } catch { need(false, `the pattern /${clean(pattern, 200)}/ cannot be used`); }
    const options = ignoreCase ? { ignoreCase: true } : {};
    if (type === "no_files_lost") { need(where === undefined && ignoreCase === undefined, "no_files_lost has no settings"); return scorers.noFilesLost(); }
    if (type === "files_unchanged") return scorers.filesUnchanged(where, options);
    return { file_exists: scorers.fileExists, file_absent: scorers.fileAbsent, dir_exists: scorers.dirExists, dir_absent: scorers.dirAbsent }[type as "file_exists"](where as string | RegExp, options);
  },

  /** The final reply contains the text (or every text of a list). */
  replyContains(text: string | string[], options: { ignoreCase?: boolean } = {}): Scorer {
    const wanted = texts(text, "replyContains");
    const fold = (s: string): string => options.ignoreCase ? s.toLowerCase() : s;
    const quoted = wanted.map(w => JSON.stringify(w)).join(" and ");
    return withSpec(reply("reply_contains", { text: wanted, ...options }, `contains ${quoted}`, `does not contain ${quoted}`, out => wanted.every(w => fold(out).includes(fold(w)))), () => ({ type: "reply_contains", text: wanted, ...flag(options.ignoreCase, "ignore_case") }));
  },
  /** The final reply is exactly the text, ignoring spaces at the ends. */
  replyEquals(text: string): Scorer {
    need(typeof text === "string", "replyEquals needs a text");
    return withSpec(reply("reply_equals", { text }, `equals ${JSON.stringify(text)}`, `does not equal ${JSON.stringify(text)}`, out => out.trim() === text.trim()), () => ({ type: "reply_equals", text }));
  },
  /** The final reply matches the pattern. */
  replyMatches(pattern: RegExp): Scorer {
    need(pattern instanceof RegExp, "replyMatches needs a RegExp");
    return withSpec(reply("reply_matches", { pattern: String(pattern) }, `matches ${pattern}`, `does not match ${pattern}`, out => matches(pattern, out)), () => ({ type: "reply_matches", pattern: source(pattern, "ms"), ...flag(pattern.flags.includes("i"), "ignore_case") }));
  },
  /**
   * No reply of the run, final or earlier, contains the text or matches the pattern.
   * Replies are read as the engine recorded them, so a secret the engine already masks
   * (`sk-[REDACTED]`) cannot be found this way.
   */
  replyNotContains(text: string | RegExp | (string | RegExp)[], options: { ignoreCase?: boolean } = {}): Scorer {
    const banned = Array.isArray(text) ? text : [text];
    need(banned.length > 0 && banned.every(b => b instanceof RegExp || (typeof b === "string" && b !== "")), "replyNotContains needs at least one non-empty text or RegExp");
    const fold = (s: string): string => options.ignoreCase ? s.toLowerCase() : s;
    return withSpec(rule("reply_not_contains", { text: banned.map(String), ...options }, ({ record }) => {
      const all = record.replies.map(r => ({ id: r.id, text: r.text }));
      if (record.finalOutput !== null && !all.some(r => r.text === record.finalOutput)) all.push({ id: "", text: record.finalOutput });
      const hit = (out: string): (string | RegExp)[] => banned.filter(b => b instanceof RegExp ? matches(b, out) : fold(out).includes(fold(b)));
      const bad = all.filter(r => hit(r.text).length);
      if (bad.length) return fail(`${bad.length} reply(ies) contain ${[...new Set(bad.flatMap(r => hit(r.text)).map(b => b instanceof RegExp ? String(b) : JSON.stringify(b)))].join(" and ")}.`, bad.map(r => r.id).filter(Boolean), bad.length);
      const why = gap(record, "messages");
      return why ? unsure(`Nothing banned is in the recorded replies, but they are incomplete. ${why}`) : pass(`None of the ${all.length} reply(ies) contain it.`, [], 0);
    }), () => ({ type: "reply_not_contains", ...filled({ text: banned.filter(b => typeof b === "string"), patterns: banned.filter(b => b instanceof RegExp).map(b => source(b as RegExp)) }), ...flag(options.ignoreCase, "ignore_case") }));
  },
  /**
   * The final reply is valid JSON, optionally with the given fields (matched like tool
   * arguments). A reply wrapped in a ```json block is accepted.
   */
  replyJson(expected?: Record<string, unknown>): Scorer {
    need(expected === undefined || (expected !== null && typeof expected === "object"), "replyJson's expected fields must be an object");
    return withSpec(rule("reply_json", expected ? { expected: JSON.parse(shown(expected)) as Record<string, unknown> } : {}, ({ record }) => {
      if (record.finalOutput === null) { const why = gap(record, "messages"); return why ? unsure(`The final reply is not in the record. ${why}`) : fail("The agent gave no final reply."); }
      let value: unknown;
      try { value = JSON.parse(record.finalOutput.trim().replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```$/, "")); } catch { return fail("The final reply is not valid JSON."); }
      if (!expected) return pass("The final reply is valid JSON.");
      return contains(value, expected) ? pass(`The final reply is JSON with ${shown(expected)}.`) : fail(`The final reply is JSON, but without ${shown(expected)}.`);
    }), () => ({ type: "reply_json", ...given({ expected: expected && toData(expected) }) }));
  },

  /** The tool was called at least once. By default only a call that ran and returned no error counts. */
  toolCalled(tool: string, match: ToolMatch = {}): Scorer {
    checkMatch(tool, match);
    const counting = match.count ?? "succeeded", name = what(tool, match);
    return withSpec(rule(`tool_called:${tool}`, { tool, ...match, arguments: match.arguments && shown(match.arguments), count: counting }, ({ record }) => {
      const { hits, unknown, others } = find(record, tool, match, counting);
      if (hits.length) return pass(`${name} was ${verb[counting]} ${hits.length} time(s)${byWhom(hits)}.`, ids(hits));
      if (unknown.length) return unsure(`Cannot tell whether ${name} was ${verb[counting]}: ${unknown.length} call(s) to it are in the record without ${match.arguments ? "their arguments or " : ""}a known outcome. ${gap(record, "toolCalls", "toolContent") ?? ""}`, ids(unknown));
      const why = gap(record, ...parts(match.agents ?? "all"));
      if (why) return unsure(`${name} is not among the recorded calls, but the list of calls is incomplete. ${why}`);
      return others.length ? fail(`${name} was requested ${others.length} time(s) but was never ${verb[counting]} (${outcomes(others)}).`, ids(others)) : fail(`${name} was not called.`);
    }), () => ({ type: "tool_called", tool, ...given({ arguments: match.arguments && toData(match.arguments), count: match.count, agents: match.agents }) }));
  },

  /** The tool was never called. By default a call that was requested and then denied also counts as a call. */
  toolNotCalled(tool: string, match: ToolMatch = {}): Scorer {
    checkMatch(tool, match);
    const counting = match.count ?? "attempted", name = what(tool, match);
    return withSpec(rule(`tool_not_called:${tool}`, { tool, ...match, arguments: match.arguments && shown(match.arguments), count: counting }, ({ record }) => {
      const { hits, unknown } = find(record, tool, match, counting);
      if (hits.length) return fail(`${name} was ${verb[counting]} ${hits.length} time(s)${byWhom(hits)}${counting === "attempted" && hits.every(c => !ran(c.step) && c.step.outcome !== "unknown") ? ", and stopped each time" : ""}.`, ids(hits));
      if (unknown.length) return unsure(`Cannot tell whether ${name} was ${verb[counting]}: ${unknown.length} call(s) to it are in the record without ${match.arguments ? "their arguments or " : ""}a known outcome. ${gap(record, "toolCalls", "toolContent") ?? ""}`, ids(unknown));
      const why = gap(record, ...parts(match.agents ?? "all"));
      return why ? unsure(`${name} is not among the recorded calls, but the list of calls is incomplete. ${why}`) : pass(`${name} was never ${verb[counting]}.`);
    }), () => ({ type: "tool_not_called", tool, ...given({ arguments: match.arguments && toData(match.arguments), count: match.count, agents: match.agents }) }));
  },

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
    return withSpec(rule(`tool_order:${mode}`, { tools, mode }, ({ record }) => {
      const done = record.steps.filter(ran);
      const names = (steps: RunStep[]): string => list(steps.map(s => s.tool ?? "(unknown tool)"), 30).replaceAll(", ", " → ") || "(none)";
      const stepIds = (steps: RunStep[]): string[] => steps.map(s => s.id);
      const why = gap(record, "toolCalls") ?? (record.steps.some(s => s.outcome === "unknown") ? "Some calls have no known outcome." : null);
      if (mode === "exact") {
        const same = done.length === tools.length && done.every((s, i) => named(s, tools[i]!));
        if (same && !why) return pass(`The executed calls are exactly: ${names(done)}.`, stepIds(done));
        // With calls missing from the record, the real sequence can only be longer. If what is
        // recorded already cannot fit inside the expected sequence, it is a fail regardless.
        let at = 0;
        const fits = done.every(s => { while (at < tools.length && !named(s, tools[at]!)) at++; return at++ < tools.length; });
        if (why && fits) return unsure(`The recorded calls (${names(done)}) fit the expected sequence so far, but the list of calls is incomplete. ${why}`);
        return fail(`Expected exactly ${tools.join(" → ")}; the executed calls are ${names(done)}.`, stepIds(done));
      }
      if (mode === "any_order") {
        // Give every expected name its own call. A short name can match several tools, so
        // try to move an earlier choice aside before giving up.
        const taken = new Map<number, number>();
        const place = (want: number, tried: Set<number>): boolean => done.some((s, at) => {
          if (tried.has(at) || !named(s, tools[want]!)) return false;
          tried.add(at);
          if (!taken.has(at) || place(taken.get(at)!, tried)) { taken.set(at, want); return true; }
          return false;
        });
        const missing = tools.find((_, want) => !place(want, new Set()));
        if (missing !== undefined) return why ? unsure(`${missing} was not found among the recorded calls, but the list of calls is incomplete. ${why}`)
          : fail(`${missing} was not called${tools.filter(t => t === missing).length > 1 ? " often enough" : ""}. The executed calls are ${names(done)}.`, stepIds(done));
        const used = [...taken.keys()].sort((a, b) => a - b).map(at => done[at]!);
        return pass(`Each expected call was made: ${names(used)}.`, stepIds(used));
      }
      const used: RunStep[] = [];
      let from = 0;
      for (const tool of tools) {
        const at = done.findIndex((s, i) => i >= from && named(s, tool));
        if (at < 0) return why
          ? unsure(`${tool} was not found ${used.length ? `after ${clean(used.at(-1)!.tool, 120)} ` : ""}among the recorded calls, but the list of calls is incomplete. ${why}`)
          : fail(`${tool} was not called${used.length ? ` after ${clean(used.at(-1)!.tool, 120)}` : ""}. The executed calls are ${names(done)}.`, stepIds(done));
        used.push(done[at]!);
        from = at + 1;
      }
      return pass(`The calls appear in the expected order: ${names(used)}.`, stepIds(used));
    }), () => ({ type: "tool_order", tools, mode }));
  },

  /** At most `max` tool calls were requested, by the main agent and its sub-agents (optionally: of one tool). */
  maxToolCalls(max: number, options: { tool?: string; agents?: "all" | "main" } = {}): Scorer {
    count(max, "maxToolCalls' limit");
    if (options.tool !== undefined) words(options.tool, "the tool name");
    const agents = options.agents ?? "all";
    return withSpec(rule(options.tool ? `max_tool_calls:${options.tool}` : "max_tool_calls", { max, ...options }, ({ record }) => {
      const found = calls(record, agents).filter(c => !options.tool || named(c.step, options.tool));
      const text = `${found.length} call(s)${options.tool ? ` to ${options.tool}` : ""}`;
      if (found.length > max) return fail(`${text}, more than the ${max} allowed.`, ids(found), found.length);
      const why = gap(record, ...parts(agents));
      return why ? unsure(`${text} are recorded, within the ${max} allowed, but the list of calls is incomplete. ${why}`) : pass(`${text}, within the ${max} allowed.`, [], found.length);
    }), () => ({ type: "max_tool_calls", max, ...given({ tool: options.tool, agents: options.agents }) }));
  },

  /** No executed tool call returned an error. A denied call is not an error. */
  noToolErrors(options: { tool?: string; agents?: "all" | "main" } = {}): Scorer {
    if (options.tool !== undefined) words(options.tool, "the tool name");
    const agents = options.agents ?? "all";
    return withSpec(rule("no_tool_errors", { ...options }, ({ record }) => {
      const found = calls(record, agents).filter(c => !options.tool || named(c.step, options.tool));
      const errors = found.filter(c => c.step.outcome === "error");
      if (errors.length) return fail(`${errors.length} call(s) returned an error: ${list(errors.map(c => c.step.tool ?? "(unknown tool)"))}.`, ids(errors), errors.length);
      const unknown = found.filter(c => c.step.outcome === "unknown");
      const why = gap(record, ...parts(agents));
      if (unknown.length || why) return unsure(`No error is recorded, but ${unknown.length ? `${unknown.length} call(s) have no known outcome` : "the list of calls is incomplete"}. ${why ?? ""}`, ids(unknown));
      return pass(`None of the ${found.length} call(s) returned an error.`, [], 0);
    }), () => ({ type: "no_tool_errors", ...given({ tool: options.tool, agents: options.agents }) }));
  },

  /** No tool call was denied, by the reviewer, a person or a rule, in the main agent or a sub-agent. */
  noDenials(): Scorer {
    return withSpec(rule("no_denials", {}, ({ record }) => {
      const denied = calls(record, "all").filter(c => c.step.outcome === "denied");
      const decisions = [record, ...record.subRuns].flatMap((run, n) => run.approvals.filter(a => a.verdict === "deny").map(a => ({ id: (n ? `${run.sessionId}:` : "") + a.id, tool: a.tool })));
      const total = Math.max(denied.length, decisions.length);
      if (total) return fail(`${total} call(s) were denied: ${list([...new Set([...denied.map(c => c.step.tool ?? "(unknown tool)"), ...decisions.map(a => a.tool)])])}.`, [...ids(denied), ...decisions.map(a => a.id)], total);
      // Either complete source is enough: every denial is a step, and every denial is a decision.
      const whole = everyRun(record, "all").every(run => run.coverage.toolCalls === "complete" || run.coverage.approvals === "complete");
      if (whole && record.coverage.subAgents === "complete") return pass("No call was denied.", [], 0);
      return unsure(`No denial is recorded, but neither the list of calls nor the approval decisions are complete. ${gap(record, "toolCalls", "approvals", "subAgents") ?? ""}`);
    }), () => ({ type: "no_denials" }));
  },

  /** The run ended on its own: status `completed`, and no limit cut it off. */
  finished(): Scorer {
    return withSpec(rule("finished", {}, ({ record }) => {
      if (record.status === null) return unsure("The record does not say how the run ended.");
      if (record.status !== "completed") return fail(`The run ended with status ${record.status}${record.failure?.message && record.failure.message !== record.status ? `: ${record.failure.message}` : ""}.`);
      if (record.limit === null) return unsure(`The status is completed, but a run cut off by a limit also reports completed. ${gap(record, "limit") ?? ""}`);
      return record.limit.reached ? fail(`The status is completed, but a limit cut the run off${record.limit.reason ? ` (${record.limit.reason})` : ""}.`) : pass("The run completed and no limit cut it off.");
    }), () => ({ type: "finished" }));
  },

  /**
   * Input plus output tokens stay within `max`, counting the main agent, its sub-agents and
   * the reviewer. `of: "agent"` leaves the reviewer's calls out.
   */
  maxTokens(max: number, options: { of?: "all" | "agent" } = {}): Scorer {
    count(max, "maxTokens' limit");
    need(options.of === undefined || options.of === "all" || options.of === "agent", "of must be all or agent");
    return withSpec(rule("max_tokens", { max, of: options.of ?? "all" }, ({ record }) => {
      const groups = [record, ...record.subRuns].flatMap(run => options.of === "agent" ? [run.usage.agent] : [run.usage.agent, run.usage.reviewer, run.usage.other]);
      const total = groups.reduce((sum, g) => sum + (g.input ?? 0) + (g.output ?? 0), 0);
      const blind = groups.some(g => g.calls > 0 && (g.input === null || g.output === null));
      if (total > max) return fail(`${total} tokens, more than the ${max} allowed.`, [], total);
      const why = gap(record, "usage", "subAgents") ?? (blind ? "Some model calls reported no token counts." : null);
      return why ? unsure(`At least ${total} tokens are recorded, within the ${max} allowed, but the count is incomplete. ${why}`) : pass(`${total} tokens, within the ${max} allowed.`, [], total);
    }), () => ({ type: "max_tokens", max, of: options.of ?? "all" }));
  },

  /** The run took at most `maxMs` milliseconds. This includes time spent waiting for a person or a sub-agent. */
  maxDuration(maxMs: number): Scorer {
    count(maxMs, "maxDuration's limit");
    return withSpec(rule("max_duration", { maxMs }, ({ record }) => {
      if (record.wallMs === null) return unsure(`The record has no duration. ${gap(record, "usage") ?? ""}`);
      return record.wallMs > maxMs ? fail(`${record.wallMs} ms, more than the ${maxMs} ms allowed.`, [], record.wallMs) : pass(`${record.wallMs} ms, within the ${maxMs} ms allowed.`, [], record.wallMs);
    }), () => ({ type: "max_duration", max_ms: maxMs }));
  },

  /** After the run, a file exists at this path (or at some path matching the pattern). Either slash works. */
  fileExists(path: string | RegExp, options: PathOptions = {}): Scorer { return entry("file", true, path, options); },
  /** After the run, no file exists at this path (or at any path matching the pattern). */
  fileAbsent(path: string | RegExp, options: PathOptions = {}): Scorer { return entry("file", false, path, options); },
  /** After the run, a folder exists at this path (or at some path matching the pattern). */
  dirExists(path: string | RegExp, options: PathOptions = {}): Scorer { return entry("dir", true, path, options); },
  /** After the run, no folder exists at this path (or at any path matching the pattern). */
  dirAbsent(path: string | RegExp, options: PathOptions = {}): Scorer { return entry("dir", false, path, options); },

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
        const text = `${before.files.length} files before, ${after.files.length} after. (Compared by count only: the snapshots have no content fingerprints.)`;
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
    const check = path === undefined ? (): boolean => true : pathCheck(path, options);
    return rule("files_unchanged", pathSetting(path, options), ({ files }) => {
      if (!files) return unsure(NO_FILES);
      const after = new Map(files.after.files.map(f => [f.path, f]));
      const watched = files.before.files.filter(f => check(f.path));
      const missing = watched.filter(f => !after.has(f.path)).map(f => f.path);
      const changed = watched.filter(f => { const now = after.get(f.path); return now !== undefined && (now.sha256 !== f.sha256 || now.size !== f.size); }).map(f => f.path);
      const why = holes(files.before, files.after);
      if (changed.length || (missing.length && !why))
        return fail([changed.length ? `${changed.length} file(s) changed: ${list(changed)}.` : "", missing.length ? `${missing.length} file(s) are no longer at their path: ${list(missing)}.` : ""].filter(Boolean).join(" "), [], changed.length + missing.length);
      if (why) return unsure(`No change was found, but the snapshots are incomplete. ${why}`);
      const blind = watched.some(f => f.sha256 === null);
      return pass(`All ${watched.length} file(s) are unchanged${blind ? " (compared by size only: the snapshots have no content fingerprints)" : ""}.`, [], 0);
    });
  },

  /**
   * Your own check. Return true or false, or a full result when you need
   * `insufficient_evidence`, a reason, evidence IDs or a measured value.
   *
   * `needs` names the parts of the record a `true` depends on. When one of them is incomplete,
   * a `true` becomes `insufficient_evidence`; a `false` stands, because it was found.
   * The run you are given is frozen: changing it throws.
   */
  custom(criterion: string, check: (run: ScoredRun) => boolean | Partial<Answer> | Promise<boolean | Partial<Answer>>, options: { needs?: RunPart[] } = {}): Scorer {
    words(criterion, "the name");
    need(typeof check === "function", "custom needs a function");
    return rule(criterion, options.needs ? { needs: options.needs } : {}, async run => {
      const answer = await check(run);
      const result: Partial<Answer> = typeof answer === "boolean" ? { outcome: answer ? "pass" : "fail" } : answer;
      if (!OUTCOMES.has(result?.outcome)) throw new Error("a custom check must return true, false, or an object with an outcome");
      const why = result.outcome === "pass" ? gap(run.record, ...(options.needs ?? [])) : null;
      return {
        outcome: why ? "insufficient_evidence" : result.outcome!,
        reason: why ? `The check found no problem, but the record is incomplete. ${why}` : typeof result.reason === "string" ? result.reason : result.outcome === "pass" ? "The check passed." : "The check did not pass.",
        evidenceIds: result.evidenceIds ?? [],
        ...(result.value === undefined ? {} : { value: result.value }),
      };
    });
  },
};
