/**
 * The runner: one call that runs every case of a dataset and reports the results.
 *
 * For every case, and for every trial of it, `harness.observability.runEvals`:
 * 1. makes a new, empty folder and puts the case's starting files in it;
 * 2. hands the folder and the case to your function, which runs your agent there and says
 *    which turn it was;
 * 3. reads that turn's run record and scores it with the case's checks;
 * 4. removes the folder.
 *
 * A trial that cannot be made (the folder cannot be written, your function throws, the
 * record cannot be read) is reported as an error of that trial. The other trials still run.
 * The engine does the counting, by the rules every SDK shares.
 *
 * ```ts
 * const checks = {
 *   invoices_in_finance: ({ files }, { settings }) =>
 *     files!.after.files.filter(f => f.path.includes("invoice")).every(f => f.path.startsWith(`${settings.folder}/`)),
 * };
 * const dataset = await harness.observability.loadDataset("evals/cases.jsonl", { checks });
 * const report = await harness.observability.runEvals(dataset, async trial => {
 *   const session = await agent.newSession({ workspace: trial.dir });
 *   // Sends the case's input, or each of its messages in order for a conversation.
 *   return await trial.converse(session);
 * }, { experiment: "baseline", trials: 3, checks });
 * console.log(report.text);
 * ```
 */
import { lstat, mkdir, mkdtemp, readdir, copyFile, rm, writeFile } from "node:fs/promises";
import type { RunRecord } from "./run-record.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HarnessError } from "./types.js";
import type { RunPart } from "./run-record.js";
import { scorers, type Answer, type ScoreOutcome, type ScoredRun, type Scorer } from "./scorers.js";
import type { Dataset, EvalCase } from "./dataset.js";

/** What a check of your own is given besides the run. */
export interface EvalCheckContext {
  /** The fields written next to the check's name in the dataset file. */
  settings: Record<string, unknown>;
  /** The case that is being checked. */
  case: EvalCase;
}
/** A check written as code, for the cases of a dataset that name it. `true` passes, `false` fails. */
export type EvalCheck = (run: ScoredRun, context: EvalCheckContext) => boolean | Answer | Promise<boolean | Answer>;
/**
 * Your own checks, each under the name a dataset file uses for it. A case can then list
 * `{"type": "<name>", ...}` among its checks; the other fields written there reach the code
 * as `context.settings`. Give `needs` (the parts of the record the code reads) with the
 * second form, as for `scorers.custom`.
 *
 * A name is written like a case ID (letters, digits, `.`, `_`, `-`) and cannot be the name
 * of a ready-made check.
 */
export type EvalChecks = Record<string, EvalCheck | { check: EvalCheck; needs?: RunPart[] }>;

/** One trial, as your function is given it. */
export interface EvalTrial {
  case: EvalCase;
  /** A new folder that holds the case's starting files. Run the agent here. It is removed when the trial has been scored. */
  dir: string;
  /** Counted from 1. */
  trial: number;
  /** Aborted when the trial takes longer than `trialTimeoutMs`. Pass it on to stop work that would go on after the runner has moved to the next trial. */
  signal: AbortSignal;
  /**
   * Sends the case to the session and answers what the runner needs: its `input`, or each of its `messages`
   * in order, each once the agent has answered the one before. A turn that does not complete stops the
   * conversation there; it is scored as far as it went.
   */
  converse(session: { id: string; send(text: string): Promise<{ result(): Promise<{ turnId: string | null; status?: string }> }> }): Promise<EvalRan>;
}
/** What `onTrial` is told after every trial. */
export interface EvalProgress {
  caseId: string;
  trial: number;
  /** From the trial's own checks, or `error`. The report can still count the trial as an error: when it answered with a turn an earlier trial already used. */
  outcome: ScoreOutcome;
  /** Why the trial has no results, when it has none. */
  error?: string;
  /** Trials finished so far, those taken from a results file included, and all of them. */
  done: number;
  total: number;
}
/** Which cases to run: by ID, by tag, or both (a case must then match both). */
export interface EvalOnly { ids?: string[]; tags?: string[] }

/**
 * What your function answers: the turn that was the run. For a conversation, `turnId` is its last turn and
 * `fromTurnId` its first; the turns between them are scored as one conversation.
 */
export interface EvalRan { sessionId: string; turnId: string; fromTurnId?: string }
export interface EvalOptions {
  /** The experiment's name, written like a case ID. It is part of every result's ID, so running the same experiment again gives the same IDs. */
  experiment: string;
  /** How many times every case is run (default 1). An agent does not answer the same way each time. */
  trials?: number;
  /** Your own checks, for the cases that name them. */
  checks?: EvalChecks;
  /** Checks made on every case, after the case's own. */
  scorers?: Scorer[];
  /** How long one check written as code may take (default 30 seconds). */
  timeoutMs?: number;
  /** How the trial's folder is listed before and after the run, for the file checks: the options of `snapshotFiles`. */
  snapshot?: { hash?: boolean; maxEntries?: number; ignore?: (string | RegExp)[] };
  /**
   * How long your function may take for one trial (default 30 minutes). A trial that takes
   * longer is reported as an error, and the next one starts. Your function is not stopped:
   * use the trial's `signal` to stop what it started.
   */
  trialTimeoutMs?: number;
  /** Your notes on what is being run, such as the model, the agent's version or the commit. The report keeps them, so two reports can be told apart. */
  labels?: Record<string, string>;
  /** Run only some of the cases. An ID or tag that matches no case is refused, so a typo does not run nothing. */
  only?: EvalOnly;
  /** The share of trials, from 0 to 1, that must pass for the report to pass: 0.9 is 90%. Without it, every case must pass every trial. */
  passMark?: number;
  /**
   * A file the runner writes each trial to, one line each, as soon as it is scored. When the
   * file already holds trials of this experiment, from a run that stopped part way, those
   * trials are not run again; a trial that ended in an error is. A file of another
   * experiment, another version of the dataset or other picked cases is refused. Use one
   * file per experiment, and remove it to start again.
   */
  resultsFile?: string;
  /** Keep each trial's session open. By default the runner closes it once the trial is scored, so sessions do not pile up over a long run. */
  keepSessions?: boolean;
  /** Called after every trial. */
  onTrial?: (progress: EvalProgress) => void;
  /**
   * Save every check result in the engine's recording store, as an evaluation of the
   * trial's turn, under its `evaluationId`. Evaluation exporters then send them on. Needs
   * recording with `evaluations: true`; the run is refused before the first trial when it
   * is off. A score already saved under the same ID that differs stops the run: an
   * experiment's name stands for one run.
   */
  saveScores?: boolean;
  /**
   * A file the runner writes each trial's run record to, one line each: what the agent was
   * asked, its steps and tool calls, its replies, as the checks read them and as far as the
   * evidence settings let the record hold them. A report and a results file name the trial's
   * session and turn only; this file keeps what happened after the engine's state is gone
   * (another machine, a CI job, a removed state folder). Lines are added to the end; when a
   * trial is run again (a stopped run started again), the last line of a case and trial is the
   * run that was scored. Read it back with `readRecordsFile`, and score a record again with
   * `observability.runScorers({ record }, checks)`.
   */
  recordsFile?: string;
}
/** One saved experiment as a list shows it: enough to tell runs apart and pick two to compare. */
export interface EvalSavedExperiment {
  experiment: string;
  /** When the report was saved, in milliseconds since 1970. */
  savedMs: number;
  datasetDigest: string;
  passed: boolean; passRate: number;
  cases: number; trials: number; trialsPassed: number; trialsErrored: number;
  startedMs?: number; finishedMs?: number;
  labels: Record<string, string>;
  /** The agents and models the trials ran with, in the order first seen. */
  ranWith: { agent: string; model: string }[];
}
/** Where a page of saved experiments ended: pass it as `before` for the next page. */
export interface EvalSavedAt { savedMs: number; experiment: string }
/** A page of saved experiments, newest first. */
export interface EvalExperimentPage { experiments: EvalSavedExperiment[]; nextBefore?: EvalSavedAt }
export function savedExperimentFromWire(wire: unknown): EvalSavedExperiment {
  if (!isObject(wire) || typeof wire.experiment !== "string" || typeof wire.saved_ms !== "number") throw malformed();
  const made = renamed(wire, camel) as Record<string, unknown>;
  return { ...made, labels: (made.labels as Record<string, string> | undefined) ?? {}, ranWith: (made.ranWith as EvalSavedExperiment["ranWith"] | undefined) ?? [] } as EvalSavedExperiment;
}

/** One line of a records file: a trial's run record and what it belongs to. */
export interface EvalRecordsLine {
  experiment: string; caseId: string; trial: number;
  sessionId?: string; turnId?: string; fromTurnId?: string; recordDigest?: string;
  record: RunRecord;
}
/**
 * Reads a records file written with `recordsFile`: one entry per line, in the order written.
 * When a trial was run twice, its last entry is the one that was scored. Throws `InvalidInput`
 * naming the line that cannot be read.
 */
export async function readRecordsFile(path: string): Promise<EvalRecordsLine[]> {
  const { readFile } = await import("node:fs/promises");
  const { runRecordFromWire } = await import("./run-record.js");
  const text = await readFile(path, "utf8").catch((e: unknown) => { throw new HarnessError("InvalidInput", `The records file ${path} cannot be read: ${e instanceof Error ? e.message : String(e)}`); });
  return text.split("\n").flatMap((line, n) => {
    if (!line.trim()) return [];
    try {
      const w = JSON.parse(line) as Record<string, unknown>;
      return [{ experiment: w.experiment as string, caseId: w.case_id as string, trial: w.trial as number,
        ...(typeof w.session_id === "string" ? { sessionId: w.session_id } : {}), ...(typeof w.turn_id === "string" ? { turnId: w.turn_id } : {}),
        ...(typeof w.from_turn_id === "string" ? { fromTurnId: w.from_turn_id } : {}), ...(typeof w.record_digest === "string" ? { recordDigest: w.record_digest } : {}),
        record: runRecordFromWire(w.record) }];
    } catch (e) {
      throw new HarnessError("InvalidInput", `Line ${n + 1} of the records file ${path} is not a records line: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}

/** What one trial ran with, from its run record. Two trials with the same setup ran the same agent with the same tools on the same model. */
export interface EvalSetup { agent: string; model: string; bundleDigest: string; toolSchemaDigest: string }

export interface EvalCheckResult {
  criterion: string;
  outcome: ScoreOutcome;
  /** True when the check does not count toward the trial's outcome. */
  optional: boolean;
  /** The same for the same experiment, case, trial and check, however often it is run. */
  evaluationId: string;
  /** The number the check measured, when it measures one (a grade, an overlap score, a share of facts). */
  value?: number;
  /** Why the check did not pass, keys and tokens masked; a pass has none, so the report stays short. */
  reason?: string;
  /** What made the result: the check's type, `judge` or `custom`. */
  kind?: string;
  /** The version a check written as code was given. */
  version?: string;
  /** For a judge: its model, the rule's fingerprint, and the calls and tokens it took, as the engine wrote them. */
  judge?: Record<string, unknown>;
}
export interface EvalTrialReport {
  trial: number;
  /** `fail` if a check failed, else `error`, else `insufficient_evidence`, else `pass`, over the checks that are not optional. `error` too when the trial has no results. */
  outcome: ScoreOutcome;
  /** Why the trial has no results, when it has none. */
  error?: string;
  results: EvalCheckResult[];
  sessionId?: string;
  turnId?: string;
  /** For a conversation: its first turn; `turnId` is its last. */
  fromTurnId?: string;
  /** The `digest` of the run record that was scored. */
  recordDigest?: string;
  durationMs?: number;
  /** The trial's folder, when it could not be removed. It still holds the case's files. */
  leftFolder?: string;
  /** Tokens the run's model calls used, when the run record has them. */
  inputTokens?: number;
  outputTokens?: number;
  /** True when the trial was taken from the results file of an earlier run. */
  resumed: boolean;
}
/**
 * How one check did over the trials of one case, or of the whole run. `values`: for a check that measures a number,
 * how many trials measured one and their mean, lowest and highest.
 */
export interface EvalCheckTally { criterion: string; optional: boolean; passed: number; failed: number; undecided: number; errored: number; values?: { count: number; mean: number; min: number; max: number } }
export interface EvalCaseReport {
  id: string;
  /** Trials whose outcome is `pass`. */
  passed: number;
  passRate: number;
  passedEveryTrial: boolean;
  trials: EvalTrialReport[];
  checks: EvalCheckTally[];
  /** Over the trials that have them. */
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
}
export interface EvalReport {
  schemaVersion: 1;
  experiment: string;
  /** The fingerprint of the dataset the cases came from. It covers the name and settings of a check of your own, not its code. */
  datasetDigest: string;
  /** How many times each case was run. */
  trials: number;
  /** With a pass mark: true when the pass rate reaches it. Without one: true when every case passed in every trial. */
  passed: boolean;
  passMark?: number;
  /** When only some cases were run: which, and how many cases the dataset has. */
  only?: EvalOnly;
  casesInDataset?: number;
  /** The slowest trials, slowest first. */
  slowest: { caseId: string; trial: number; durationMs: number }[];
  totals: {
    cases: number;
    casesPassedEveryTrial: number;
    trials: number;
    trialsPassed: number;
    trialsFailed: number;
    /** Trials a check could not decide, because the record did not hold what it needs. */
    trialsUndecided: number;
    trialsErrored: number;
    /** `trialsPassed` over `trials`. */
    passRate: number;
    /** How far `passRate` can be off by chance. Small with many trials, large with few. */
    standardError: number;
    /** `casesPassedEveryTrial` over `cases`: the stricter number when there are several trials. */
    everyTrialRate: number;
    /** Over the trials that have them. */
    inputTokens?: number;
    outputTokens?: number;
    durationMs?: number;
    /** Trials that were scored and whose run record has no token counts. */
    trialsWithoutTokens: number;
    /** Trials taken from the results file of an earlier run. */
    trialsResumed: number;
  };
  cases: EvalCaseReport[];
  /** Each check over every trial of the run. */
  checks: EvalCheckTally[];
  /** When the experiment began and ended, in milliseconds since 1970. */
  startedMs?: number;
  finishedMs?: number;
  /** Your notes on what was run, as given in the options. */
  labels: Record<string, string>;
  /** The version of the engine's rules that counted the results. */
  rulesVersion: string;
  /** What the trials ran with, in the order first seen. More than one means the agent, the model or the tools changed during the experiment. */
  setups: (EvalSetup & { trials: number })[];
  /** The report as text for a person: the totals, one line per case, and what kept a case from passing. */
  text: string;
}

/** The totals of one side of a comparison. */
export interface EvalComparisonSide {
  experiment: string; cases: number; casesPassedEveryTrial: number; trials: number; trialsPassed: number; trialsErrored: number; passRate: number; passed: boolean;
  inputTokens?: number; outputTokens?: number; durationMs?: number;
}
/** Two reports side by side: first what was not the same in how they ran, then the cases that got worse or better. */
export interface EvalComparison {
  schemaVersion: 1;
  before: EvalComparisonSide;
  after: EvalComparisonSide;
  /** Everything the two reports record about how they ran that is not the same: the dataset, the setup, the labels, the trials per case, the pass mark, the cases picked and the rules' version. */
  differences: { what: string; before: string; after: string }[];
  /** True when a report does not say what its trials ran with, so a change of agent, model or tools would not be in `differences`. */
  setupUnknown: boolean;
  /** The cases both ran, in the order of the later report. `couldBeChance` is true when the change could come from chance alone: with few trials a case moves easily. */
  cases: { id: string; change: "worse" | "better" | "same"; beforePassed: number; beforeTrials: number; beforePassRate: number; afterPassed: number; afterTrials: number; afterPassRate: number; couldBeChance: boolean }[];
  /** Each check over the cases both ran: passed and counted trials before and after, the mean of a measured value, and whether the change could be chance. */
  checks: { criterion: string; change: "worse" | "better" | "same"; beforePassed: number; beforeResults: number; afterPassed: number; afterResults: number; beforeMean?: number; afterMean?: number; couldBeChance: boolean }[];
  worse: number; better: number; same: number;
  /**
   * True when the change in the overall pass rate could come from chance alone: it is less than twice the two
   * rates' combined standard error. No change is too: these trials cannot tell the two apart. The same rule as
   * `benchmarkReports`. More trials make it rarer.
   */
  passRateCouldBeChance: boolean;
  /** How many of the cases that got worse or better could have changed by chance alone. */
  changesCouldBeChance: number;
  /** Cases only one of the two ran. They are not compared. */
  onlyBefore: string[];
  onlyAfter: string[];
  /** The comparison as text for a person. */
  text: string;
}

/** What a million tokens of a model cost, in your own unit (such as US dollars). */
export interface ModelPrice { inputPerMillion: number; outputPerMillion: number }
/** One variant's row of a benchmark. */
export interface EvalBenchmarkRow {
  name: string;
  experiment: string;
  /** The model the variant's trials ran on, when they all ran on one. */
  model?: string;
  trials: number; trialsPassed: number; trialsErrored: number;
  passRate: number; standardError: number;
  cases: number; casesPassedEveryTrial: number;
  /** Over the trials whose time is known: half took at most `p50Ms`, nineteen in twenty at most `p95Ms`. */
  p50Ms?: number; p95Ms?: number;
  inputTokensPerTrial?: number; outputTokensPerTrial?: number;
  /** Every model call of the trial's turn, at your price for the agent's model. Absent without a price. */
  costPerTrial?: number; costTotal?: number;
  /** Why there is no cost, when there is none. */
  costUnknown?: string;
  /** Against the first variant; absent for the first. */
  againstFirst?: {
    passRateChange: number;
    /** True when the change is small enough to come from chance alone with this many trials. No change is too: these trials cannot tell the two apart. */
    couldBeChance: boolean;
    /** The smallest change of pass rate, from 0 to 1, that these trials could tell from chance. */
    visibleChange: number;
    /** What else was not the same in how the two ran: agent, model, tools, labels, trials, pass mark. */
    differences: { what: string; before: string; after: string }[];
    worse: number; better: number;
  };
}
/** Variants' runs of the same cases, side by side. */
export interface EvalBenchmark {
  schemaVersion: 1;
  datasetDigest: string;
  /** The cases every variant ran. */
  cases: number;
  rows: EvalBenchmarkRow[];
  /** The table as text for a person. */
  text: string;
}
/** A variant of a benchmark: its name, and anything your run function needs to run it (a model, a prompt). */
export interface EvalVariant { name: string; [setting: string]: unknown }

function need(ok: boolean, message: string): asserts ok { if (!ok) throw new HarnessError("InvalidInput", message); }
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** The names in a set of your own checks, for reading a dataset. */
export function checkNames(checks: EvalChecks | string[] | undefined): string[] {
  if (checks === undefined) return [];
  need(Array.isArray(checks) ? checks.every(name => typeof name === "string") : isObject(checks), "checks must be your own checks by name, or a list of their names");
  return Array.isArray(checks) ? checks : Object.keys(checks);
}

/**
 * The checks of one case as a list for `runScorers`: the ready-made ones as they are, and
 * each check of your own with its code from `checks`. Throws `InvalidInput` when the case
 * names one that is not there.
 */
export function caseScorers(testCase: EvalCase, checks: EvalChecks = {}): Scorer[] {
  return testCase.checks.map(scorer => {
    if (scorer.custom === undefined) return scorer;
    const { type, settings } = scorer.custom;
    const entry = Object.hasOwn(checks, type) ? checks[type] : undefined;
    const code = typeof entry === "function" ? entry : entry?.check;
    need(typeof code === "function", `Case \`${testCase.id}\` uses the check \`${type}\`, which is written as code and was not given. Given: ${Object.keys(checks).join(", ") || "none"}`);
    const needs = typeof entry === "function" ? undefined : entry?.needs;
    const context = { settings, case: testCase };
    return { ...scorers.custom(scorer.criterion, run => code(run, context), needs ? { needs } : {}), ...(scorer.optional ? { optional: true } : {}) };
  });
}

/** Copies the files and folders under `from` into `to`. Symbolic links are not followed and not copied. */
async function copyFolder(from: string, to: string): Promise<void> {
  for (const name of await readdir(from)) {
    const [source, target] = [join(from, name), join(to, name)];
    const kind = await lstat(source);
    if (kind.isDirectory()) { await mkdir(target); await copyFolder(source, target); }
    else if (kind.isFile()) await copyFile(source, target);
  }
}
/**
 * The first part of `written` (a `workspace.dir`, parts joined by `/`) that is a link to
 * another place, looked up under `base`. A link would let a dataset file put files from
 * anywhere on the machine in front of an agent, so a starting folder cannot be one or be
 * reached through one. On Windows a junction counts as a link.
 */
export async function linkIn(base: string, written: string): Promise<string | undefined> {
  let at = base;
  const seen: string[] = [];
  for (const part of written.split("/")) {
    at = join(at, part);
    seen.push(part);
    if (await lstat(at).then(s => s.isSymbolicLink(), () => false)) return seen.join("/");
  }
  return undefined;
}
/** Makes the folder a trial starts in, with the case's starting files, and returns its path. Only this user can read the folder. */
export async function trialFolder(dataset: Dataset, testCase: EvalCase): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "openworker-eval-"));
  const workspace = testCase.workspace;
  if (workspace === undefined) return dir;
  try {
    if ("dir" in workspace) {
      // Looked at again here, right before the copy: the folder can have changed since the dataset was read.
      const link = await linkIn(dataset.dir!, workspace.dir);
      if (link !== undefined) throw new Error(`\`${link}\` is a link to another place, and a starting folder is plain files and folders`);
      await copyFolder(join(dataset.dir!, ...workspace.dir.split("/")), dir);
    } else for (const file of workspace.files) {
      const path = join(dir, ...file.path.split("/"));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.text);
    }
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  return dir;
}

/** A run record's `usage` in the engine's field names, as a trial hands it over. */
export function usageWire(usage: RunRecord["usage"]): Record<string, unknown> {
  const tokens = (t: RunRecord["usage"]["agent"]) => ({ calls: t.calls, input: t.input, output: t.output, cache_read: t.cacheRead, reasoning: t.reasoning });
  return { agent: tokens(usage.agent), reviewer: tokens(usage.reviewer), other: tokens(usage.other) };
}

const malformed = (): HarnessError => new HarnessError("Remote", "The engine returned a malformed report");
/** One check's tally, in this SDK's field names. */
const tally = (k: Record<string, unknown>): EvalCheckTally => ({
  criterion: String(k.criterion), optional: k.optional === true, passed: Number(k.passed), failed: Number(k.failed), undecided: Number(k.undecided), errored: Number(k.errored),
  ...(isObject(k.values) ? { values: { count: Number(k.values.count), mean: Number(k.values.mean), min: Number(k.values.min), max: Number(k.values.max) } } : {}),
});
/** The engine's report, in this SDK's field names. */
export function reportFromWire(wire: unknown, text: unknown): EvalReport {
  if (!isObject(wire) || wire.schema_version !== 1 || !isObject(wire.totals) || !Array.isArray(wire.cases) || typeof text !== "string") throw malformed();
  const t = wire.totals as Record<string, number>;
  const given = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null));
  return {
    schemaVersion: 1, experiment: String(wire.experiment), datasetDigest: String(wire.dataset_digest), trials: Number(wire.trials), passed: wire.passed === true,
    totals: {
      cases: t.cases!, casesPassedEveryTrial: t.cases_passed_every_trial!, trials: t.trials!, trialsPassed: t.trials_passed!, trialsFailed: t.trials_failed!,
      trialsUndecided: t.trials_undecided!, trialsErrored: t.trials_errored!, passRate: t.pass_rate!, standardError: t.standard_error!, everyTrialRate: t.every_trial_rate!,
      ...given({ inputTokens: t.input_tokens, outputTokens: t.output_tokens, durationMs: t.duration_ms }),
      trialsWithoutTokens: t.trials_without_tokens ?? 0, trialsResumed: t.trials_resumed ?? 0,
    },
    ...given({ passMark: wire.pass_mark, only: wire.only, casesInDataset: wire.cases_in_dataset }),
    slowest: (Array.isArray(wire.slowest) ? wire.slowest as Record<string, unknown>[] : []).map(s => ({ caseId: String(s.case_id), trial: Number(s.trial), durationMs: Number(s.duration_ms) })),
    cases: (wire.cases as Record<string, unknown>[]).map(c => {
      if (!isObject(c) || !Array.isArray(c.trials) || !Array.isArray(c.checks)) throw malformed();
      return {
        id: String(c.id), passed: Number(c.passed), passRate: Number(c.pass_rate), passedEveryTrial: c.passed_every_trial === true,
        trials: (c.trials as Record<string, unknown>[]).map(trial => ({
          trial: Number(trial.trial), outcome: trial.outcome as ScoreOutcome,
          ...given({ error: trial.error, sessionId: trial.session_id, turnId: trial.turn_id, fromTurnId: trial.from_turn_id, recordDigest: trial.record_digest, durationMs: trial.duration_ms, leftFolder: trial.left_folder, inputTokens: trial.input_tokens, outputTokens: trial.output_tokens }),
          resumed: trial.resumed === true,
          results: (Array.isArray(trial.results) ? trial.results as Record<string, unknown>[] : []).map(r => ({
            criterion: String(r.criterion), outcome: r.outcome as ScoreOutcome, optional: r.optional === true, evaluationId: String(r.evaluation_id),
            ...given({ value: typeof r.value === "number" ? r.value : undefined, reason: typeof r.reason === "string" ? r.reason : undefined, kind: typeof r.kind === "string" ? r.kind : undefined, version: typeof r.version === "string" ? r.version : undefined, judge: isObject(r.judge) ? r.judge : undefined }),
          })),
        }) as EvalTrialReport),
        checks: (c.checks as Record<string, unknown>[]).map(tally),
        ...given({ inputTokens: c.input_tokens, outputTokens: c.output_tokens, durationMs: c.duration_ms }),
      };
    }),
    checks: (Array.isArray(wire.checks) ? wire.checks as Record<string, unknown>[] : []).map(tally),
    ...given({ startedMs: wire.started_ms, finishedMs: wire.finished_ms }),
    labels: isObject(wire.labels) ? wire.labels as Record<string, string> : {},
    rulesVersion: String(wire.rules_version),
    setups: (Array.isArray(wire.setups) ? wire.setups as Record<string, unknown>[] : []).map(s => ({
      agent: String(s.agent), model: String(s.model), bundleDigest: String(s.bundle_digest), toolSchemaDigest: String(s.tool_schema_digest), trials: Number(s.trials),
    })),
    text,
  };
}

const snake = (name: string): string => name.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);
const camel = (name: string): string => name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
/** The same data with its field names changed, except under `labels`, whose names are the app's own. */
function renamed(value: unknown, name: (key: string) => string): unknown {
  if (Array.isArray(value)) return value.map(v => renamed(v, name));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [name(k), k === "labels" ? v : renamed(v, name)]));
}
/** A report as the engine wrote it, to send it back for a comparison. */
export function reportToWire(report: EvalReport): Record<string, unknown> {
  need(isObject(report) && report.schemaVersion !== undefined && isObject(report.totals) && Array.isArray(report.cases), "compareReports needs two reports, as runEvals returns them");
  const { text: _text, ...rest } = report;
  return renamed(rest, snake) as Record<string, unknown>;
}
/** Prices in the engine's field names. */
export function pricesToWire(prices: Record<string, ModelPrice> | undefined): Record<string, unknown> {
  need(prices === undefined || isObject(prices), "prices are an object of model names and prices");
  return Object.fromEntries(Object.entries(prices ?? {}).map(([model, price]) => {
    need(isObject(price) && typeof price.inputPerMillion === "number" && typeof price.outputPerMillion === "number", `the price of \`${model}\` gives inputPerMillion and outputPerMillion as numbers`);
    return [model, { input_per_million: price.inputPerMillion, output_per_million: price.outputPerMillion }];
  }));
}
export function benchmarkFromWire(wire: unknown, text: unknown): EvalBenchmark {
  if (!isObject(wire) || wire.schema_version !== 1 || !Array.isArray(wire.rows) || typeof text !== "string") throw malformed();
  return { ...(renamed(wire, camel) as Record<string, unknown>), text } as unknown as EvalBenchmark;
}
export function comparisonFromWire(wire: unknown, text: unknown): EvalComparison {
  if (!isObject(wire) || wire.schema_version !== 1 || !Array.isArray(wire.cases) || !Array.isArray(wire.differences) || typeof text !== "string") throw malformed();
  const made = renamed(wire, camel) as Record<string, unknown>;
  const chance = <T extends Record<string, unknown>>(list: unknown): T[] => ((list as T[] | undefined) ?? []).map(x => ({ ...x, couldBeChance: x.couldBeChance === true }));
  return { ...made, cases: chance(made.cases), checks: chance(made.checks), passRateCouldBeChance: made.passRateCouldBeChance === true, changesCouldBeChance: typeof made.changesCouldBeChance === "number" ? made.changesCouldBeChance : 0,
    setupUnknown: made.setupUnknown === true, onlyBefore: (made.onlyBefore as string[] | undefined) ?? [], onlyAfter: (made.onlyAfter as string[] | undefined) ?? [], text } as EvalComparison;
}
