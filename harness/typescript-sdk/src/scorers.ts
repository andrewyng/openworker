/**
 * Scorers: checks on one finished run.
 *
 * Every check answers with one of four outcomes and a reason:
 * `pass`, `fail`, `insufficient_evidence` (the record does not hold enough to decide) or
 * `error` (the check could not be made: the scorer broke, or the run never got far enough).
 *
 * There are three kinds, and one list can mix them:
 * - Ready-made checks on the run record (`scorers.finished()`, `scorers.toolNotCalled(...)`).
 * - Ready-made checks on a folder (`scorers.noFilesLost()`, `scorers.fileExists(...)`). They
 *   compare two snapshots of the folder: take one before the run and one after, with
 *   `snapshotFiles`, in this process, where the folder is.
 * - Your own code (`scorers.custom`). It runs in this process.
 *
 * A ready-made check is only data here. The engine runs it, by rules and with a pattern
 * syntax that every SDK shares. `harness.observability.runScorers` sends the list and the
 * snapshots to the engine, which combines every result into one verdict. One rule runs through the ready-made checks: something found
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
  /**
   * What made the result: a ready-made check's type (such as `tool_called`), `judge`, or
   * `custom` for a check written as code. Saved with the score as `evaluator.kind`.
   */
  kind?: string;
  /** The version a check written as code was given (`scorers.custom(..., { version })`). */
  version?: string;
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

/** What is scored: a run's record and, for the file checks, two snapshots of a folder. Your own code is given a frozen copy of it. */
export interface ScoredRun {
  record: RunRecord;
  files?: { before: FileSnapshot; after: FileSnapshot };
}
/** What your own code answers. */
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
 * One check in a list. Make one with `scorers.*`. It has either `spec` (a ready-made check,
 * which the engine runs) or `score` (your own code, which runs here).
 */
export interface Scorer {
  /**
   * The name of the result. For a ready-made check this is its type; the engine gives the
   * full name (such as `tool_called:files.move_file`) unless `scorers.withName` set one.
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
  /** A check written as code: its version, saved with its scores. */
  version?: string;
  /**
   * A check of your own that a dataset file names: the name it is registered under and the
   * settings written next to it. `runEvals` runs its code; `runScorers` does not take it
   * until `caseScorers` has put the code in.
   */
  custom?: { type: string; settings: Record<string, unknown> };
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
function need(ok: boolean, message: string): asserts ok { if (!ok) throw new HarnessError("InvalidInput", message); }
const count = (value: unknown, what: string): void => need(typeof value === "number" && Number.isFinite(value) && value >= 0, `${what} must be a number that is zero or more`);
const words = (value: unknown, what: string): void => need(typeof value === "string" && value !== "", `${what} must be a non-empty text`);
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
}

/** A ready-made check: data for the engine. */
const data = (spec: CheckData): Scorer => ({ criterion: spec.type, spec });

const flag = (on: unknown, name: string): Record<string, true> => on ? { [name]: true } : {};
const given = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const filled = (lists: Record<string, unknown[]>): Record<string, unknown[]> => Object.fromEntries(Object.entries(lists).filter(([, v]) => v.length > 0));

// ---- sending a list to the engine ----

/** JSON with sorted keys and no spaces: the form every SDK fingerprints. */
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`
  : JSON.stringify(value);
/**
 * Fingerprint of two file snapshots, the same in every SDK. A verdict's `filesDigest` is
 * this value for the snapshots it was made on; the engine works it out from what it was sent.
 */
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
/** The ready-made checks that are made on the folder snapshots instead of the record. */
export const FILE_CHECKS = new Set(["file_exists", "file_absent", "dir_exists", "dir_absent", "no_files_lost", "files_unchanged"]);
/**
 * The list as `harness.observability.runScorers` sends it to the engine: the ready-made
 * checks as data, and the results of your own code, which runs here. Each check that runs
 * here gets `timeoutMs` (default 30 seconds).
 */
export async function scoreItems(run: ScoredRun, list: Scorer[], options: { timeoutMs?: number } = {}): Promise<Record<string, unknown>[]> {
  need(run?.record !== null && typeof run?.record === "object" && Array.isArray(list), "runScorers needs a run record and a list of scorers");
  const timeoutMs = options.timeoutMs ?? 30_000;
  count(timeoutMs, "timeoutMs");
  let frozen: ScoredRun | undefined;
  const items: Record<string, unknown>[] = [];
  for (const scorer of list) {
    need(scorer?.custom === undefined || typeof scorer.score === "function", `\`${scorer?.custom?.type}\` is a check written as code that a dataset names. Give its code to runEvals (options.checks), or put it in with caseScorers(testCase, checks)`);
    need(scorer !== null && typeof scorer === "object" && (scorer.spec !== undefined) !== (typeof scorer.score === "function"), "every item of the list must be a scorer made with scorers.*");
    words(scorer.criterion, "a scorer's name");
    if (scorer.spec?.type === "judge") {
      const { type: _type, ...judge } = scorer.spec;
      items.push({ judge, ...(scorer.renamed ? { name: scorer.criterion } : {}), ...flag(scorer.optional, "optional") });
      continue;
    }
    if (scorer.spec) { items.push({ [FILE_CHECKS.has(scorer.spec.type) ? "file_check" : "check"]: scorer.spec, ...(scorer.renamed ? { name: scorer.criterion } : {}), ...flag(scorer.optional, "optional") }); continue; }
    frozen ??= freeze(structuredClone({ record: run.record, ...(run.files ? { files: run.files } : {}) })) as ScoredRun;
    items.push({
      result: {
        criterion: scorer.criterion, scored_by: scorer.scoredBy === "model" ? "model" : "rule", ...(await here(scorer, frozen, timeoutMs)),
        ...given({ settings: scorer.settings && Object.keys(scorer.settings).length ? scorer.settings : undefined, needs: scorer.needs?.length ? scorer.needs.map(part => WIRE_PART[part]) : undefined }),
        kind: "custom", ...given({ version: scorer.version }),
      },
      ...flag(scorer.optional, "optional"),
    });
  }
  return items;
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
      ...(typeof r.kind === "string" ? { kind: r.kind } : {}), ...(typeof r.version === "string" ? { version: r.version } : {}),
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

// ---- file snapshots ----

/**
 * Tests an `ignore` pattern of a snapshot with a time limit. File names are often written
 * by a model, and some patterns take minutes on the wrong text.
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
      // A name that is not valid Unicode (possible on Windows) is listed with U+FFFD in place of the broken part, as in every SDK.
      const path = prefix + Buffer.from(entry.name).toString(), full = join(dir, entry.name);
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
interface PathOptions { ignoreCase?: boolean }
/**
 * A check on a path, as data. A text is one exact path; a RegExp is sent as a pattern in the
 * engine's syntax, like every other pattern (see `source`).
 */
function pathData(type: string, path: unknown, options: PathOptions): CheckData {
  need(path instanceof RegExp || (typeof path === "string" && path !== ""), "the path must be a non-empty text or a RegExp");
  return { type, ...(path instanceof RegExp ? patternData(path, "pattern", "ignore_case") : { path, ...flag(options.ignoreCase, "ignore_case") }) };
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
   * every SDK, so a list of checks can be kept in a file and shared. As in a dataset file,
   * `name` names the result and `optional: true` reports it without counting it. Whether a
   * check is written correctly is decided by the engine, when the list is scored.
   */
  fromData(check: CheckData): Scorer {
    need(check !== null && typeof check === "object" && typeof check.type === "string" && check.type !== "", "a check written as data needs a `type`");
    const { name, optional, ...spec } = check as CheckData & { name?: unknown; optional?: unknown };
    need(name === undefined || typeof name === "string", "a check's `name` must be a text");
    need(optional === undefined || typeof optional === "boolean", "a check's `optional` must be true or false");
    let made = data(spec as CheckData);
    if (typeof name === "string") made = scorers.withName(name, made);
    if (optional === true) made = scorers.optional(made);
    return made;
  },

  /**
   * A check answered by a model: the judge reads the user's message, the agent's replies
   * and, with `include: ["tools"]`, its tool calls, and says whether the run meets `rule`.
   *
   * The engine calls the model named in `options.model`, or the harness's judge model
   * (`evals.judge.model`), within the harness's daily limits (`evals.judge.callsPerDay`,
   * `tokensPerDay`). The run's evidence, as far as the evidence switches let the record
   * hold it, is sent to that model's provider.
   *
   * `scale: { grade: 5, passAt: 4 }` asks for a grade from 1 to 5 that passes from 4; the
   * grade is the result's `value`. Without it the judge answers pass or fail.
   *
   * A judge's score is an estimate made by a model, not a fact. A judge that fails, times
   * out or answers in a way that cannot be read, twice, gives `error`, never `fail`. A run
   * with no message text to read, or too long for one call, gives `insufficient_evidence`.
   * Each result's `settings.judge` names the model, a fingerprint of the rule
   * (`rule_digest`), the version of the judge's instructions, and the tokens used.
   *
   * On a conversation, `about` says what the rule is about, which decides what the judge reads
   * when the conversation is too long for one call: `every_turn` ("never rude") reads it in
   * pieces, and any piece that fails fails it; `outcome` ("solved in the end") reads its first
   * turns and as many of its last as fit. Without it, a conversation too long for one call is
   * `insufficient_evidence`. A turn's judge takes no `about`.
   *
   * `reference: true` gives the judge a reference answer to grade against: in a dataset case,
   * the case's `expected`; elsewhere, `expected` given here. The rule then says how to use
   * it, such as "The reply gives the same refund amount and date as the reference".
   *
   * `trials: 3` asks the judge 3 times (1 to 5) and keeps the answer more than half of the asks
   * gave: a steadier verdict from a model that does not always answer the same. Without such a
   * majority the answers were split (`insufficient_evidence`), or, when at least half the asks
   * failed, the judge could not decide (`error`, never a fail). Each ask is a model call that
   * counts against the judge limits; the result's `settings.agreement` says how many answers
   * agreed, such as `2/3`.
   */
  judge(rule: string, options: { name?: string; scale?: { grade: number; passAt: number }; include?: "tools"[]; model?: { connection: string; model: string }; about?: "every_turn" | "outcome"; reference?: boolean; expected?: string; trials?: number } = {}): Scorer {
    words(rule, "a judge's rule");
    need(options.about === undefined || options.about === "every_turn" || options.about === "outcome", "a judge's `about` is \"every_turn\" or \"outcome\"");
    need(options.expected === undefined || options.reference === true, "a judge reads `expected` only with `reference: true`");
    need(options.expected === undefined || (typeof options.expected === "string" && options.expected.trim() !== ""), "a judge's `expected` must be a non-empty text");
    need(options.trials === undefined || (Number.isInteger(options.trials) && options.trials >= 1 && options.trials <= 5), "a judge's `trials` is 1 to 5");
    const spec: CheckData = {
      type: "judge", rule,
      ...(options.about ? { about: options.about } : {}),
      ...(options.reference ? { reference: true } : {}),
      ...(options.expected !== undefined ? { expected: options.expected } : {}),
      ...(options.trials !== undefined && options.trials > 1 ? { trials: options.trials } : {}),
      ...(options.scale ? { scale: { type: "grade", max: options.scale.grade, pass_at: options.scale.passAt } } : {}),
      ...(options.include?.length ? { include: options.include } : {}),
      ...(options.model ? { model: { connection: options.model.connection, model: options.model.model } } : {}),
    };
    const made = data(spec);
    return options.name === undefined ? made : scorers.withName(options.name, made);
  },

  /**
   * The final reply matches a reference answer. In a dataset case the reference is the
   * case's `expected`; elsewhere give it as `expected`.
   *
   * `mode`: `exact` (default: the same text, after trimming and folding spaces; `ignoreCase`),
   * `contains` (the reference is in the reply), `number` (the reference is a number, and a
   * number in the reply is within `tolerance` of it; any number of the reply counts), or
   * `fields` (the reply is JSON holding every field of the reference, itself JSON).
   */
  matchesExpected(options: { mode?: "exact" | "contains" | "number" | "fields"; tolerance?: number; ignoreCase?: boolean; expected?: string } = {}): Scorer {
    need(options.mode === undefined || ["exact", "contains", "number", "fields"].includes(options.mode), "mode is exact, contains, number or fields");
    need(options.tolerance === undefined || (Number.isFinite(options.tolerance) && options.tolerance >= 0), "tolerance must be a number of 0 or more");
    need(options.tolerance === undefined || options.mode === "number", "tolerance is for mode `number`");
    need(options.expected === undefined || typeof options.expected === "string", "expected must be a text");
    return data({
      type: "matches_expected",
      ...(options.mode && options.mode !== "exact" ? { mode: options.mode } : {}),
      ...(options.tolerance !== undefined ? { tolerance: options.tolerance } : {}),
      ...flag(options.ignoreCase, "ignore_case"),
      ...(options.expected !== undefined ? { expected: options.expected } : {}),
    });
  },
  /**
   * How many words the final reply shares with the reference answer, as a score from 0 to 1
   * (the balance of "the reply's words are in the reference" and "the reference's words are
   * in the reply"; case and punctuation ignored). It passes at `min` (default 0.5); the score
   * is the result's `value`. The reference is as for `matchesExpected`.
   */
  expectedOverlap(options: { min?: number; expected?: string } = {}): Scorer {
    need(options.min === undefined || (Number.isFinite(options.min) && options.min >= 0 && options.min <= 1), "min is 0 to 1");
    need(options.expected === undefined || typeof options.expected === "string", "expected must be a text");
    return data({
      type: "expected_overlap",
      ...(options.min !== undefined ? { min: options.min } : {}),
      ...(options.expected !== undefined ? { expected: options.expected } : {}),
    });
  },
  /**
   * The share of the facts the final reply states, each fact a short text found in it (case
   * and spacing ignored). It passes at `min` (default 1: every fact); the share is the
   * result's `value`. In a dataset case the facts can be given once as `metadata.facts`;
   * then call it with no facts.
   */
  expectedFacts(facts: string[] = [], options: { min?: number } = {}): Scorer {
    need(Array.isArray(facts) && facts.every(f => typeof f === "string" && f.trim() !== ""), "facts must be a list of non-empty texts");
    need(options.min === undefined || (Number.isFinite(options.min) && options.min >= 0 && options.min <= 1), "min is 0 to 1");
    return data({
      type: "expected_facts",
      ...(facts.length ? { facts } : {}),
      ...(options.min !== undefined ? { min: options.min } : {}),
    });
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
  /**
   * The harness refused no tool call before it ran: no tool the agent does not have, no arguments that do
   * not fit, no call a guardrail blocked. A call stopped by a limit or by an approval decision is not counted.
   */
  noRefusedCalls(options: { tool?: string; agents?: "all" | "main" } = {}): Scorer {
    if (options.tool !== undefined) words(options.tool, "the tool name");
    agentsOk(options.agents);
    return data({ type: "no_refused_calls", ...given({ tool: options.tool, agents: options.agents }) });
  },
  /** No tool call was denied, by the reviewer, a person or a rule, in the main agent or a sub-agent. */
  noDenials(): Scorer { return data({ type: "no_denials" }); },
  /**
   * The run ended on its own: status `completed`, and no limit cut it off. A reply that was stopped (`cancelled`, or
   * `interrupted` by a shutdown) is undecided, not failed: the record does not say who stopped it.
   */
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
  fileExists(path: string | RegExp, options: PathOptions = {}): Scorer { return data(pathData("file_exists", path, options)); },
  /** After the run, no file exists at this path (or at any path matching the pattern). */
  fileAbsent(path: string | RegExp, options: PathOptions = {}): Scorer { return data(pathData("file_absent", path, options)); },
  /** After the run, a folder exists at this path (or at some path matching the pattern). */
  dirExists(path: string | RegExp, options: PathOptions = {}): Scorer { return data(pathData("dir_exists", path, options)); },
  /** After the run, no folder exists at this path (or at any path matching the pattern). */
  dirAbsent(path: string | RegExp, options: PathOptions = {}): Scorer { return data(pathData("dir_absent", path, options)); },

  /**
   * Every file that existed before the run still exists after it, at any path.
   * Files are compared by content. A moved or renamed file is not lost. A file edited in
   * place is not lost either (use `filesUnchanged` to forbid edits). A file is lost when it
   * was deleted, or when another file was moved on top of it.
   * Without content fingerprints only the count is compared.
   */
  noFilesLost(): Scorer { return data({ type: "no_files_lost" }); },

  /**
   * The files that existed before the run are still at the same path with the same content.
   * With a path or pattern, only the matching files are checked. New files are allowed.
   */
  filesUnchanged(path?: string | RegExp, options: PathOptions = {}): Scorer {
    need(path !== undefined || !options.ignoreCase, "ignoreCase needs a path or a pattern");
    return data(path === undefined ? { type: "files_unchanged" } : pathData("files_unchanged", path, options));
  },

  /**
   * Your own check, written as code. It runs in this process. Return true or false, or a
   * full result when you need `insufficient_evidence`, a reason, evidence IDs or a measured value.
   *
   * `needs` names the parts of the record a pass depends on. When one of them is incomplete,
   * the engine turns a pass into `insufficient_evidence`; a fail stands, because it was found.
   * The run you are given is frozen: changing it throws.
   *
   * `version` names this version of your check, such as `"2"` or a date, and is saved with
   * its scores, so a trend or a comparison can tell the scores of a changed check apart.
   * Without it the scores are saved as `unversioned`.
   */
  custom(criterion: string, check: (run: ScoredRun) => boolean | Answer | Promise<boolean | Answer>, options: { needs?: RunPart[]; version?: string } = {}): Scorer {
    words(criterion, "the name");
    need(typeof check === "function", "custom needs a function");
    need(options.needs === undefined || (Array.isArray(options.needs) && options.needs.every(part => Object.hasOwn(WIRE_PART, part))), `needs must be a list of record parts: ${Object.keys(WIRE_PART).join(", ")}`);
    need(options.version === undefined || (typeof options.version === "string" && /^[A-Za-z0-9_.:\/-]{1,128}$/.test(options.version)), "a version is 1 to 128 letters, digits, `_`, `-`, `.`, `/` or `:`");
    return {
      criterion, ...given({ needs: options.needs, version: options.version }),
      score: async run => {
        const answer = await check(run);
        const result = typeof answer === "boolean" ? { outcome: answer ? "pass" as const : "fail" as const } : answer;
        if (!OUTCOMES.has(result?.outcome)) throw new Error("a custom check must return true, false, or an object with an outcome");
        return result;
      },
    };
  },
};
