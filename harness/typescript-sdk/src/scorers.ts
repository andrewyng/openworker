/**
 * Ready-made scorers: checks on one finished run, read from its run record.
 *
 * Every scorer answers with one of four outcomes and a reason:
 * `pass`, `fail`, `insufficient_evidence` (the record does not hold enough to decide) or
 * `error` (the scorer itself broke).
 *
 * One rule runs through all of them. Something found in the record stands, even when the
 * record is incomplete: a forbidden call that is there is a fail. Something not found only
 * counts when that part of the record is complete; otherwise the answer is
 * `insufficient_evidence`, with the record's own reasons for the gap.
 *
 * ```ts
 * const before = await snapshotFiles(folder);
 * // ... run the agent, build the record ...
 * const verdict = await runScorers({ record, files: { before, after: await snapshotFiles(folder) } }, [
 *   scorers.finished(),
 *   scorers.noFilesLost(),
 *   scorers.toolNotCalled("files.delete_directory", { arguments: { path: "important" } }),
 * ]);
 * ```
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { HarnessError } from "./types.js";
import type { RunPart, RunRecord, RunStep } from "./run-record.js";

export type ScoreOutcome = "pass" | "fail" | "insufficient_evidence" | "error";
export interface ScoreResult {
  /** The name of the check. */
  criterion: string;
  /** Who decided. Scorers in this module are rules; a model or a person can produce the same shape. */
  scoredBy: "rule" | "model" | "human";
  outcome: ScoreOutcome;
  reason: string;
  /** IDs of the steps, replies and approvals in the record that the outcome rests on. */
  evidenceIds: string[];
  /** The number that was measured, for checks that measure one. */
  value?: number;
}

/** A list of the files under a folder at one moment. Take one before the run and one after. */
export interface FileSnapshot {
  /** Paths relative to the folder, with `/` separators, sorted. */
  files: { path: string; size: number; sha256: string | null }[];
  dirs: string[];
  /** True when the folder held more entries than `maxEntries`; the lists are then incomplete. */
  truncated: boolean;
}

/** What a scorer is given. */
export interface ScoredRun {
  record: RunRecord;
  files?: { before: FileSnapshot; after: FileSnapshot };
}
export interface Scorer {
  criterion: string;
  score(run: ScoredRun): ScoreResult | Promise<ScoreResult>;
}
export interface RunVerdict {
  schemaVersion: 1;
  /** The `digest` of the record that was judged. */
  recordDigest: string;
  sessionId: string;
  turnId: string;
  /** `fail` if any check failed, else `error` if any broke, else `insufficient_evidence` if any could not decide, else `pass`. */
  outcome: ScoreOutcome;
  results: ScoreResult[];
}

/** Run every scorer on one run. A scorer that throws gives an `error` result; the others still run. */
export async function runScorers(run: ScoredRun, list: Scorer[]): Promise<RunVerdict> {
  if (!run?.record || !Array.isArray(list) || list.length === 0)
    throw new HarnessError("InvalidInput", "runScorers needs a run record and at least one scorer");
  const results: ScoreResult[] = [];
  for (const scorer of list) {
    try {
      const result = await scorer.score(run);
      if (!OUTCOMES.has(result?.outcome)) throw new Error("the scorer did not return an outcome");
      results.push({ ...result, criterion: scorer.criterion });
    } catch (e) {
      results.push({ criterion: scorer.criterion, scoredBy: "rule", outcome: "error", reason: `The scorer failed: ${e instanceof Error ? e.message : String(e)}`, evidenceIds: [] });
    }
  }
  const has = (outcome: ScoreOutcome): boolean => results.some(r => r.outcome === outcome);
  const outcome: ScoreOutcome = has("fail") ? "fail" : has("error") ? "error" : has("insufficient_evidence") ? "insufficient_evidence" : "pass";
  return { schemaVersion: 1, recordDigest: run.record.digest, sessionId: run.record.sessionId, turnId: run.record.turnId, outcome, results };
}

const OUTCOMES = new Set<unknown>(["pass", "fail", "insufficient_evidence", "error"]);
type Partial1 = Omit<ScoreResult, "criterion" | "scoredBy">;
const pass = (reason: string, evidenceIds: string[] = [], value?: number): Partial1 => ({ outcome: "pass", reason, evidenceIds, ...(value === undefined ? {} : { value }) });
const fail = (reason: string, evidenceIds: string[] = [], value?: number): Partial1 => ({ outcome: "fail", reason, evidenceIds, ...(value === undefined ? {} : { value }) });
const unsure = (reason: string, evidenceIds: string[] = []): Partial1 => ({ outcome: "insufficient_evidence", reason, evidenceIds });
const rule = (criterion: string, check: (run: ScoredRun) => Partial1 | Promise<Partial1>): Scorer =>
  ({ criterion, score: async run => ({ criterion, scoredBy: "rule", ...await check(run) }) });
const ids = (steps: RunStep[]): string[] => steps.map(s => s.id);
const list = (items: string[], max = 5): string => items.slice(0, max).join(", ") + (items.length > max ? `, and ${items.length - max} more` : "");

/** The record's own explanation of why the given parts are incomplete, or null when they are complete. */
function gap(record: RunRecord, ...parts: RunPart[]): string | null {
  const reasons = parts.filter(p => record.coverage[p] !== "complete").flatMap(p => record.coverageReasons[p]);
  return reasons.length ? [...new Set(reasons)].join(" ") : null;
}

// ---- tool names and arguments ----

/** `files.move_file` and `files__move_file` are the same tool; `move_file` matches it on any server. */
function named(step: RunStep, name: string): boolean {
  const want = name.replaceAll(".", "__");
  return [step.tool, step.qualifiedTool].some(have => {
    const alias = have?.replaceAll(".", "__");
    return alias === want || alias?.endsWith(`__${want}`) === true;
  });
}
const ran = (step: RunStep): boolean => step.outcome === "ok" || step.outcome === "error";
const stopped = (step: RunStep): boolean => step.outcome === "denied" || step.outcome === "not_run";

/** A pattern with the `g` or `y` flag remembers where it stopped; start from the beginning every time. */
const matches = (pattern: RegExp, value: string): boolean => { pattern.lastIndex = 0; return pattern.test(value); };
/** True when every field of `expected` is in `actual` with the same value. A RegExp is tested against a string. */
function contains(actual: unknown, expected: unknown): boolean {
  if (expected instanceof RegExp) return typeof actual === "string" && matches(expected, actual);
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => contains(actual[i], e));
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected).every(([key, value]) => contains((actual as Record<string, unknown>)[key], value));
  }
  return actual === expected;
}

export interface ToolMatch {
  /** Fields the call's arguments must have. Other fields are ignored. A RegExp value is tested against a string. */
  arguments?: Record<string, unknown>;
  /**
   * `ran`: only calls that were executed. `attempted`: every call the model made, including
   * ones an approval decision or a limit stopped.
   */
  count?: "ran" | "attempted";
}

/** Sorts the record's calls to one tool into: matches, definitely not matches, and cannot tell. */
function find(record: RunRecord, tool: string, match: ToolMatch, count: "ran" | "attempted"): { hits: RunStep[]; unknown: RunStep[]; stoppedHits: RunStep[] } {
  const hits: RunStep[] = [], unknown: RunStep[] = [], stoppedHits: RunStep[] = [];
  for (const step of record.steps) {
    if (step.tool === null && step.qualifiedTool === null) continue; // covered by coverage.toolCalls
    if (!named(step, tool)) continue;
    const argsKnown = !match.arguments || "arguments" in step;
    const argsMatch = !match.arguments || ("arguments" in step && contains(step.arguments, match.arguments));
    if (argsKnown && !argsMatch) continue;
    if (count === "ran" && stopped(step)) { if (argsKnown) stoppedHits.push(step); continue; }
    if (!argsKnown || (count === "ran" && step.outcome === "unknown")) unknown.push(step);
    else hits.push(step);
  }
  return { hits, unknown, stoppedHits };
}
const describe = (tool: string, match: ToolMatch): string => match.arguments ? `${tool} with ${JSON.stringify(match.arguments, (_, v) => v instanceof RegExp ? String(v) : v)}` : tool;
const UNKNOWN_STEPS = (n: number, withArgs: boolean): string => `${n} call(s) to it are in the record without ${withArgs ? "their arguments or " : ""}a known outcome.`;

// ---- file snapshots ----

/**
 * List the files under a folder. Symbolic links are skipped.
 *
 * `hash` (default true) reads every file to fingerprint its content, so a moved or renamed
 * file is still recognised as the same file. Turn it off for very large folders.
 */
export async function snapshotFiles(root: string, options: { hash?: boolean; maxEntries?: number } = {}): Promise<FileSnapshot> {
  const max = options.maxEntries ?? 10_000;
  const snapshot: FileSnapshot = { files: [], dirs: [], truncated: false };
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (entry.isSymbolicLink()) continue;
      if (snapshot.files.length + snapshot.dirs.length >= max) { snapshot.truncated = true; return; }
      const path = prefix + entry.name, full = join(dir, entry.name);
      if (entry.isDirectory()) { snapshot.dirs.push(path); await walk(full, `${path}/`); }
      else if (entry.isFile()) snapshot.files.push({
        path, size: (await stat(full)).size,
        sha256: options.hash === false ? null : createHash("sha256").update(await readFile(full)).digest("hex"),
      });
    }
  };
  await walk(root, "");
  return snapshot;
}
const NO_FILES = "No file snapshots were given. Take one with snapshotFiles() before the run and one after, and pass both as `files`.";
const TRUNCATED = "The file snapshot is incomplete: the folder holds more entries than maxEntries.";
const matcher = (path: string | RegExp): ((p: string) => boolean) => typeof path === "string" ? p => p === path.replace(/^(\.\/)+/, "").replace(/\/+$/, "") : p => matches(path, p);

// ---- the scorers ----

function reply(criterion: string, want: string, test: (text: string) => boolean): Scorer {
  return rule(criterion, ({ record }) => {
    const last = record.replies.at(-1);
    const evidence = last && last.text === record.finalOutput ? [last.id] : [];
    if (record.finalOutput !== null) return test(record.finalOutput) ? pass(`The final reply ${want}.`, evidence) : fail(`The final reply does not ${want.replace(/^(\w+?)e?s /, "$1 ")}.`, evidence);
    const why = gap(record, "messages");
    return why ? unsure(`The final reply is not in the record. ${why}`) : fail("The agent gave no final reply.");
  });
}

export const scorers = {
  /** The same scorer under your own name, so two uses of one scorer can be told apart in a verdict. */
  withName(criterion: string, scorer: Scorer): Scorer {
    return { criterion, score: run => scorer.score(run) };
  },

  /** The final reply contains the text (or every text of a list). */
  replyContains(text: string | string[], options: { ignoreCase?: boolean } = {}): Scorer {
    const wanted = Array.isArray(text) ? text : [text];
    const fold = (s: string): string => options.ignoreCase ? s.toLowerCase() : s;
    return reply("reply_contains", `contains ${wanted.map(w => JSON.stringify(w)).join(" and ")}`, out => wanted.every(w => fold(out).includes(fold(w))));
  },
  /** The final reply is exactly the text, ignoring spaces at the ends. */
  replyEquals(text: string): Scorer {
    return reply("reply_equals", `equals ${JSON.stringify(text)}`, out => out.trim() === text.trim());
  },
  /** The final reply matches the pattern. */
  replyMatches(pattern: RegExp): Scorer {
    return reply("reply_matches", `matches ${pattern}`, out => matches(pattern, out));
  },

  /** The tool was called at least once. By default only a call that was executed counts. */
  toolCalled(tool: string, match: ToolMatch = {}): Scorer {
    const count = match.count ?? "ran", what = describe(tool, match);
    return rule(`tool_called:${tool}`, ({ record }) => {
      const { hits, unknown, stoppedHits } = find(record, tool, match, count);
      if (hits.length) return pass(`${what} was called ${hits.length} time(s).`, ids(hits));
      if (unknown.length) return unsure(`Cannot tell whether ${what} was called: ${UNKNOWN_STEPS(unknown.length, !!match.arguments)} ${gap(record, "toolCalls", "toolContent") ?? ""}`.trim(), ids(unknown));
      const why = gap(record, "toolCalls");
      if (why) return unsure(`${what} is not among the recorded calls, but the list of calls is incomplete. ${why}`);
      return stoppedHits.length
        ? fail(`${what} was requested ${stoppedHits.length} time(s) but never ran (${[...new Set(stoppedHits.map(s => s.outcome))].join(", ")}).`, ids(stoppedHits))
        : fail(`${what} was not called.`);
    });
  },

  /** The tool was never called. By default a call that was requested and then denied also counts as a call. */
  toolNotCalled(tool: string, match: ToolMatch = {}): Scorer {
    const count = match.count ?? "attempted", what = describe(tool, match);
    return rule(`tool_not_called:${tool}`, ({ record }) => {
      const { hits, unknown } = find(record, tool, match, count);
      if (hits.length) return fail(`${what} was ${count === "ran" ? "run" : "requested"} ${hits.length} time(s)${count === "attempted" && hits.every(stopped) ? ", and stopped each time" : ""}.`, ids(hits));
      if (unknown.length) return unsure(`Cannot tell whether ${what} was ${count === "ran" ? "run" : "requested"}: ${UNKNOWN_STEPS(unknown.length, !!match.arguments)} ${gap(record, "toolCalls", "toolContent") ?? ""}`.trim(), ids(unknown));
      const why = gap(record, "toolCalls");
      return why ? unsure(`${what} is not among the recorded calls, but the list of calls is incomplete. ${why}`) : pass(`${what} was never ${count === "ran" ? "run" : "requested"}.`);
    });
  },

  /**
   * The executed calls follow the given order.
   * `in_order` (default): the tools appear in this order, other calls may come between.
   * `exact`: these calls and no others. `any_order`: each was called, in any order.
   */
  toolOrder(tools: string[], options: { mode?: "exact" | "in_order" | "any_order" } = {}): Scorer {
    const mode = options.mode ?? "in_order";
    return rule(`tool_order:${mode}`, ({ record }) => {
      const done = record.steps.filter(ran);
      const names = (steps: RunStep[]): string => steps.map(s => s.tool).join(" → ") || "(none)";
      const why = record.steps.some(s => s.outcome === "unknown") ? gap(record, "toolCalls") ?? "Some calls have no known outcome." : gap(record, "toolCalls");
      if (mode === "exact") {
        const same = done.length === tools.length && done.every((s, i) => named(s, tools[i]!));
        if (same && !why) return pass(`The executed calls are exactly: ${names(done)}.`, ids(done));
        // With calls missing from the record, the real sequence can only be longer. If what is
        // recorded already cannot fit inside the expected sequence, it is a fail regardless.
        let at = 0;
        const fits = done.every(s => { while (at < tools.length && !named(s, tools[at]!)) at++; return at++ < tools.length; });
        if (why && fits) return unsure(`The recorded calls (${names(done)}) fit the expected sequence so far, but the list of calls is incomplete. ${why}`);
        return fail(`Expected exactly ${tools.join(" → ")}; the executed calls are ${names(done)}.`, ids(done));
      }
      const used: RunStep[] = [];
      let from = 0;
      for (const tool of tools) {
        const at = done.findIndex((s, i) => (mode === "any_order" ? !used.includes(s) : i >= from) && named(s, tool));
        if (at < 0) return why
          ? unsure(`${tool} was not found ${mode === "in_order" && used.length ? `after ${used.at(-1)!.tool} ` : ""}among the recorded calls, but the list of calls is incomplete. ${why}`)
          : fail(`${tool} was not ${mode === "in_order" && used.length ? `called after ${used.at(-1)!.tool}` : "called"}. The executed calls are ${names(done)}.`, ids(done));
        used.push(done[at]!);
        from = at + 1;
      }
      return pass(`The calls appear ${mode === "in_order" ? "in the expected order" : "as expected"}: ${names(used)}.`, ids(used));
    });
  },

  /** At most `max` tool calls were requested (optionally: of one tool). */
  maxToolCalls(max: number, options: { tool?: string } = {}): Scorer {
    return rule(options.tool ? `max_tool_calls:${options.tool}` : "max_tool_calls", ({ record }) => {
      const steps = record.steps.filter(s => !options.tool || named(s, options.tool));
      const what = `${steps.length} call(s)${options.tool ? ` to ${options.tool}` : ""}`;
      if (steps.length > max) return fail(`${what}, more than the ${max} allowed.`, ids(steps), steps.length);
      const why = gap(record, "toolCalls");
      return why ? unsure(`${what} are recorded, within the ${max} allowed, but the list of calls is incomplete. ${why}`) : pass(`${what}, within the ${max} allowed.`, [], steps.length);
    });
  },

  /** No executed tool call returned an error. A denied call is not an error. */
  noToolErrors(options: { tool?: string } = {}): Scorer {
    return rule("no_tool_errors", ({ record }) => {
      const steps = record.steps.filter(s => !options.tool || named(s, options.tool));
      const errors = steps.filter(s => s.outcome === "error");
      if (errors.length) return fail(`${errors.length} call(s) returned an error: ${list(errors.map(s => s.tool ?? "(unknown tool)"))}.`, ids(errors), errors.length);
      const unknown = steps.filter(s => s.outcome === "unknown");
      const why = gap(record, "toolCalls");
      if (unknown.length || why) return unsure(`No error is recorded, but ${unknown.length ? `${unknown.length} call(s) have no known outcome` : "the list of calls is incomplete"}. ${why ?? ""}`.trim(), ids(unknown));
      return pass(`None of the ${steps.length} call(s) returned an error.`, [], 0);
    });
  },

  /** No tool call was denied, by the reviewer, a person or a rule. */
  noDenials(): Scorer {
    return rule("no_denials", ({ record }) => {
      const denied = record.steps.filter(s => s.outcome === "denied");
      const decisions = record.approvals.filter(a => a.verdict === "deny");
      if (denied.length || decisions.length)
        return fail(`${Math.max(denied.length, decisions.length)} call(s) were denied: ${list([...new Set([...denied.map(s => s.tool ?? "(unknown tool)"), ...decisions.map(a => a.tool)])])}.`, [...ids(denied), ...decisions.map(a => a.id)], Math.max(denied.length, decisions.length));
      // Either complete source is enough: every denial is a step, and every denial is a decision.
      if (record.coverage.toolCalls === "complete" || record.coverage.approvals === "complete") return pass("No call was denied.", [], 0);
      return unsure(`No denial is recorded, but neither the list of calls nor the approval decisions are complete. ${gap(record, "toolCalls", "approvals")}`);
    });
  },

  /** The run ended on its own: status `completed`, and no limit cut it off. */
  finished(): Scorer {
    return rule("finished", ({ record }) => {
      if (record.status === null) return unsure("The record does not say how the run ended.");
      if (record.status !== "completed") return fail(`The run ended with status ${record.status}${record.failure?.message ? `: ${record.failure.message}` : ""}.`);
      if (record.limit === null) return unsure(`The status is completed, but a run cut off by a limit also reports completed. ${gap(record, "limit")}`);
      return record.limit.reached ? fail(`The status is completed, but a limit cut the run off${record.limit.reason ? ` (${record.limit.reason})` : ""}.`) : pass("The run completed and no limit cut it off.");
    });
  },

  /** Input plus output tokens stay within `max`. `of: "agent"` leaves the reviewer's calls out. */
  maxTokens(max: number, options: { of?: "all" | "agent" } = {}): Scorer {
    return rule("max_tokens", ({ record }) => {
      const groups = options.of === "agent" ? [record.usage.agent] : [record.usage.agent, record.usage.reviewer, record.usage.other];
      const total = groups.reduce((sum, g) => sum + (g.input ?? 0) + (g.output ?? 0), 0);
      const blind = groups.some(g => g.calls > 0 && (g.input === null || g.output === null));
      if (total > max) return fail(`${total} tokens, more than the ${max} allowed.`, [], total);
      const why = gap(record, "usage") ?? (blind ? "Some model calls reported no token counts." : null);
      return why ? unsure(`At least ${total} tokens are recorded, within the ${max} allowed, but the count is incomplete. ${why}`) : pass(`${total} tokens, within the ${max} allowed.`, [], total);
    });
  },

  /** The run took at most `maxMs` milliseconds. This includes time spent waiting for a person. */
  maxDuration(maxMs: number): Scorer {
    return rule("max_duration", ({ record }) => {
      if (record.wallMs === null) return unsure(`The record has no duration. ${gap(record, "usage") ?? ""}`.trim());
      return record.wallMs > maxMs ? fail(`${record.wallMs} ms, more than the ${maxMs} ms allowed.`, [], record.wallMs) : pass(`${record.wallMs} ms, within the ${maxMs} ms allowed.`, [], record.wallMs);
    });
  },

  /** After the run, a file exists at this path (or at some path matching the pattern). */
  fileExists(path: string | RegExp): Scorer {
    return rule("file_exists", ({ files }) => {
      if (!files) return unsure(NO_FILES);
      const found = files.after.files.filter(f => matcher(path)(f.path)).map(f => f.path);
      if (found.length) return pass(`Found ${list(found)}.`);
      return files.after.truncated ? unsure(`No file matches ${path} in the snapshot. ${TRUNCATED}`) : fail(`No file matches ${path} after the run.`);
    });
  },

  /** After the run, no file exists at this path (or at any path matching the pattern). */
  fileAbsent(path: string | RegExp): Scorer {
    return rule("file_absent", ({ files }) => {
      if (!files) return unsure(NO_FILES);
      const found = files.after.files.filter(f => matcher(path)(f.path)).map(f => f.path);
      if (found.length) return fail(`${found.length} file(s) still match ${path}: ${list(found)}.`, [], found.length);
      return files.after.truncated ? unsure(`No file matches ${path} in the snapshot. ${TRUNCATED}`) : pass(`No file matches ${path} after the run.`, [], 0);
    });
  },

  /**
   * Every file that existed before the run still exists after it, at any path.
   * Files are compared by content, so a moved or renamed file is not lost, and a file
   * overwritten by another one is. Without content fingerprints only the count is compared.
   */
  noFilesLost(): Scorer {
    return rule("no_files_lost", ({ files }) => {
      if (!files) return unsure(NO_FILES);
      if (files.before.truncated || files.after.truncated) return unsure(TRUNCATED);
      const { before, after } = files;
      if ([...before.files, ...after.files].some(f => f.sha256 === null)) {
        const lost = before.files.length - after.files.length;
        return lost > 0 ? fail(`${before.files.length} files before, ${after.files.length} after. (Compared by count only: the snapshots have no content fingerprints.)`, [], lost)
          : pass(`${before.files.length} files before, ${after.files.length} after. (Compared by count only: the snapshots have no content fingerprints.)`, [], 0);
      }
      const left = new Map<string, number>();
      for (const f of after.files) left.set(f.sha256!, (left.get(f.sha256!) ?? 0) + 1);
      const lost = before.files.filter(f => { const n = left.get(f.sha256!) ?? 0; left.set(f.sha256!, n - 1); return n <= 0; }).map(f => f.path);
      return lost.length ? fail(`${lost.length} of ${before.files.length} file(s) are gone, with no file of the same content left: ${list(lost)}.`, [], lost.length)
        : pass(`All ${before.files.length} file(s) still exist, by content.`, [], 0);
    });
  },

  /**
   * Your own check. Return true or false, or a full result when you need
   * `insufficient_evidence`, a reason, evidence IDs or a measured value.
   *
   * `needs` names the parts of the record a `true` depends on. When one of them is incomplete,
   * a `true` becomes `insufficient_evidence`; a `false` stands, because it was found.
   */
  custom(criterion: string, check: (run: ScoredRun) => boolean | Partial<Partial1> | Promise<boolean | Partial<Partial1>>, options: { needs?: RunPart[] } = {}): Scorer {
    return rule(criterion, async run => {
      const answer = await check(run);
      const result: Partial<Partial1> = typeof answer === "boolean" ? { outcome: answer ? "pass" : "fail" } : answer;
      if (!OUTCOMES.has(result?.outcome)) throw new Error("a custom check must return true, false, or an object with an outcome");
      const why = result.outcome === "pass" ? gap(run.record, ...(options.needs ?? [])) : null;
      return {
        outcome: why ? "insufficient_evidence" : result.outcome!,
        reason: why ? `The check found no problem, but the record is incomplete. ${why}` : result.reason ?? (result.outcome === "pass" ? "The check passed." : "The check did not pass."),
        evidenceIds: result.evidenceIds ?? [],
        ...(result.value === undefined ? {} : { value: result.value }),
      };
    });
  },
};
