// `harness.evals`: one place to start testing an agent. Every method here is a short way to an
// `Observability` method or a helper; the rules stay in the engine.
import { HarnessError } from "./types.js";
import type { Observability, PastOptions, PastReport } from "./observability.js";
import { FILE_CHECKS, scorers, snapshotFiles, type FileSnapshot, type RunVerdict, type Scorer } from "./scorers.js";
import type { RunRecord } from "./run-record.js";
import type { Dataset } from "./dataset.js";
import type { EvalBenchmark, EvalChecks, EvalComparison, EvalExperimentPage, EvalSavedAt, EvalOptions, EvalRan, EvalReport, EvalTrial, EvalVariant, ModelPrice } from "./evals.js";
import type { EvalRule } from "./evaluate.js";

/** How a folder is listed: see `snapshotFiles`. */
export type SnapshotOptions = { hash?: boolean; maxEntries?: number; ignore?: (string | RegExp)[] };
/** What `sendAndScore` answers. */
export interface Scored<R> {
  verdict: RunVerdict;
  /** The run's result, as `session.send(...).result()` gave it. */
  result: R;
  /** The run record the checks were made on. */
  record: RunRecord;
}

const fileChecks = (checks: Scorer[]): string[] => checks.filter(c => c.spec && FILE_CHECKS.has(c.spec.type)).map(c => c.criterion);

export class Evals {
  constructor(private readonly observability: Observability, private readonly register: (agent: string, rules: EvalRule[]) => Promise<void>) {}
  /** The ready-made checks, and `scorers.custom` for your own: the same as the `scorers` export. */
  readonly checks: typeof scorers = scorers;

  /**
   * Sends one message to a session, waits for the agent to finish, and scores the turn. The
   * simplest test: `await harness.evals.sendAndScore(session, "Sort my files", [checks.finished()])`.
   *
   * With `dir`, the folder is listed before the message is sent and again after, so file checks
   * (`noFilesLost`, `fileExists`, ...) can be made; a file check without `dir` is refused before
   * anything is sent. Costs what the turn costs, plus a judge's model call for each judge check.
   */
  async sendAndScore<R extends { turnId: string | null; status: string }>(
    session: { id: string; send(text: string): Promise<{ result(): Promise<R> }> },
    message: string,
    checks: Scorer[],
    options: { dir?: string; snapshot?: SnapshotOptions; timeoutMs?: number } = {},
  ): Promise<Scored<R>> {
    if (session === null || typeof session !== "object" || typeof session.send !== "function" || typeof session.id !== "string") throw new HarnessError("InvalidInput", "sendAndScore needs a session to send the message to");
    if (typeof message !== "string" || !message.trim()) throw new HarnessError("InvalidInput", "sendAndScore needs a message to send");
    this.needChecks(checks, options.dir, "sendAndScore");
    const before = options.dir === undefined ? undefined : await snapshotFiles(options.dir, options.snapshot);
    const result = await (await session.send(message)).result();
    if (typeof result.turnId !== "string") throw new HarnessError("Remote", "The engine did not say which turn ran; update the engine");
    const { verdict, record } = await this.scoreWith({ sessionId: session.id, turnId: result.turnId }, checks, before, options);
    return { verdict, result, record };
  }

  /**
   * Scores a turn that already ran: `{ sessionId, turnId }`, or with `fromTurnId` the turns from
   * that one to `turnId` as one conversation. For file checks, list the folder before the turn
   * with `snapshot(dir)` and pass it as `before` with the same `dir`: the folder is listed again now.
   */
  async score(
    turn: { sessionId: string; turnId: string; fromTurnId?: string },
    checks: Scorer[],
    options: { before?: FileSnapshot; dir?: string; snapshot?: SnapshotOptions; timeoutMs?: number } = {},
  ): Promise<{ verdict: RunVerdict; record: RunRecord }> {
    if ((options.before === undefined) !== (options.dir === undefined)) throw new HarnessError("InvalidInput", "Give `before` and `dir` together: `before` is the folder's listing from before the turn, and `dir` is listed again now");
    this.needChecks(checks, options.dir, "score");
    return await this.scoreWith(turn, checks, options.before, options);
  }

  /** Lists a folder, for `score`'s `before` and for your own checks. */
  snapshot(dir: string, options: SnapshotOptions = {}): Promise<FileSnapshot> { return snapshotFiles(dir, options); }
  /** Reads a dataset file (JSONL, one case per line). Same as `observability.loadDataset`. */
  load(path: string, options: { checks?: EvalChecks | string[] } = {}): Promise<Dataset> { return this.observability.loadDataset(path, options); }
  /** Runs every case of a dataset and scores it into one report. Same as `observability.runEvals`. */
  run(dataset: Dataset, run: (trial: EvalTrial) => EvalRan | Promise<EvalRan>, options: EvalOptions): Promise<EvalReport> { return this.observability.runEvals(dataset, run, options); }
  /** Runs the same cases once per variant and sets them side by side. Same as `observability.runBenchmark`. */
  benchmark<V extends EvalVariant>(dataset: Dataset, variants: V[], run: (trial: EvalTrial, variant: V) => EvalRan | Promise<EvalRan>, options: EvalOptions & { prices?: Record<string, ModelPrice> }): Promise<{ reports: { name: string; report: EvalReport }[]; benchmark: EvalBenchmark }> { return this.observability.runBenchmark(dataset, variants, run, options); }
  /** What changed between two reports of the same dataset. Same as `observability.compareReports`. */
  compare(before: EvalReport, after: EvalReport): Promise<EvalComparison> { return this.observability.compareReports(before, after); }
  /** Saved experiments, newest first. Same as `observability.listExperiments`. */
  experiments(options: { since?: number; before?: EvalSavedAt; limit?: number } = {}): Promise<EvalExperimentPage> { return this.observability.listExperiments(options); }
  /** The report saved under an experiment's name. Same as `observability.experimentReport`. */
  saved(experiment: string): Promise<EvalReport | undefined> { return this.observability.experimentReport(experiment); }
  /** Compares two saved experiments by name. Same as `observability.compareExperiments`. */
  compareSaved(before: string, after: string): Promise<EvalComparison> { return this.observability.compareExperiments(before, after); }
  /** Scores an agent's turns as they end, with the rules given. Same as `harness.evaluate`. */
  watch(agent: string, rules: EvalRule[]): Promise<void> { return this.register(agent, rules); }

  /**
   * Waits until live checks have no work left, at most `timeoutMs` (default 30 seconds): no turn waiting to be
   * scored, none being scored, and every turn handed to your checks written as code reported on. Call it before
   * `close()`, after the last turn (and after `endConversation()` for conversation checks): checks still running
   * when the engine stops are lost. A conversation that has not ended is not waited for.
   *
   * Answers where the checks stand; `idle` is false when the time ran out. Idle means the same answer twice,
   * 100 ms apart, so a turn that has just ended is seen first.
   */
  async idle(options: { timeoutMs?: number } = {}): Promise<{ idle: boolean; waiting: number; running: number; withApp: number }> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000) throw new HarnessError("InvalidInput", "`timeoutMs` is 0 to 3,600,000");
    const until = Date.now() + timeoutMs;
    let quiet = 0;
    for (;;) {
      const status = await this.observability.evalsStatus();
      quiet = status.idle ? quiet + 1 : 0;
      if (quiet >= 2 || Date.now() >= until) return status;
      await new Promise(done => setTimeout(done, Math.max(0, Math.min(100, until - Date.now()))));
    }
  }

  /**
   * Checks past turns of `agent` with a rule's turn checks, as if they had just ended, and reports what passed and
   * failed (`text` to print). The same as `observability.checkPast`; see there for the options.
   */
  checkPast(agent: string, rule: EvalRule, options: PastOptions = {}): Promise<PastReport> { return this.observability.checkPast(agent, rule, options); }

  private needChecks(checks: Scorer[], dir: string | undefined, name: string): void {
    if (!Array.isArray(checks) || checks.length === 0) throw new HarnessError("InvalidInput", `${name} needs at least one check, such as checks.finished()`);
    const onFiles = fileChecks(checks);
    if (onFiles.length && dir === undefined) throw new HarnessError("InvalidInput", `${onFiles.join(", ")} ${onFiles.length === 1 ? "is a file check" : "are file checks"}: give \`dir\`, the folder the agent works in, so it is listed before the turn and after`);
  }
  private async scoreWith(turn: { sessionId: string; turnId: string; fromTurnId?: string }, checks: Scorer[], before: FileSnapshot | undefined, options: { dir?: string; snapshot?: SnapshotOptions; timeoutMs?: number }): Promise<{ verdict: RunVerdict; record: RunRecord }> {
    // Recorded steps are written in the background; the record is read after them.
    await this.observability.flush(5000);
    const record = await this.observability.runRecord(turn);
    const files = before === undefined || options.dir === undefined ? undefined : { before, after: await snapshotFiles(options.dir, options.snapshot) };
    const verdict = await this.observability.runScorers({ record, ...(files ? { files } : {}) }, checks, options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs });
    return { verdict, record };
  }
}
