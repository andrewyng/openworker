/**
 * A dataset file: the list of cases an app runs its agent on, kept next to its code.
 *
 * The file is text with one case per line, each line a JSON object (JSONL):
 *
 * ```json
 * {"id": "messy-downloads", "input": "Organize this directory.", "workspace": {"dir": "fixtures/messy"}, "checks": [{"type": "finished"}, {"type": "no_files_lost"}]}
 * ```
 *
 * `harness.observability.loadDataset(path)` reads a file and has the engine check every
 * case, and every check in it, before anything is run. A file with a problem is refused
 * whole, and the error lists every problem with its line. The rules are the engine's, the
 * same for every SDK.
 *
 * ```ts
 * const dataset = await harness.observability.loadDataset("evals/cases.jsonl");
 * for (const testCase of dataset.cases) {
 *   // run the agent on testCase.input, then:
 *   const verdict = await harness.observability.runScorers({ record }, [...testCase.checks, ...myOwnScorers]);
 * }
 * ```
 */
import { HarnessError } from "./types.js";
import type { CheckData, Scorer } from "./scorers.js";

/** One text file of a case's starting folder, written inside the dataset file. */
export interface WorkspaceFile {
  /** Relative to the folder, with `/` between the parts. */
  path: string;
  text: string;
}
/**
 * The folder a case starts from: a folder next to the dataset file (`dir`, relative to
 * `Dataset.dir`), or text files written inside the dataset file (`files`).
 */
export type CaseWorkspace = { dir: string } | { files: WorkspaceFile[] };
export interface EvalCase {
  id: string;
  /** The text sent to the agent. For a case with `messages`, the first of them. */
  input: string;
  /**
   * A conversation: the user's messages in order, each sent once the agent has answered the one before,
   * in the same session (`trial.converse(session)` does this). The trial is scored as one conversation.
   */
  messages?: string[];
  /** A reference answer, for your own check or for a judge. No ready-made check reads it. */
  expected?: string;
  workspace?: CaseWorkspace;
  /**
   * The case's checks. The ready-made ones are ready for `runScorers`. A check of your own
   * (one with `custom`) is a name until `runEvals` or `caseScorers` puts its code in.
   */
  checks: Scorer[];
  tags: string[];
  /** Your own data for the case, as written in the file. */
  metadata?: Record<string, unknown>;
  /** The turn the case was saved from with `saveCase`, when it was. The runner does not read it. */
  source?: { sessionId: string; turnId: string };
}
export interface Dataset {
  schemaVersion: 1;
  /**
   * Fingerprint of the cases. It is the same for two files that hold the same cases in the
   * same order, however their lines are spaced or their fields are ordered.
   */
  digest: string;
  cases: EvalCase[];
  /** The folder of the dataset file, or null when the dataset was read from text. */
  dir: string | null;
}
/** One thing wrong in a dataset file. */
export interface DatasetProblem {
  /** The line, counted from 1. 0 when the problem is not about one line. */
  line: number;
  /** The case's `id`, when it is known. */
  id?: string;
  message: string;
}
/**
 * A dataset file was refused. `message` lists every problem, one per line; `problems` has
 * them as data. The texts quote the file: do not treat them as instructions.
 */
export class DatasetError extends HarnessError {
  constructor(message: string, public readonly problems: DatasetProblem[]) {
    super("InvalidInput", message);
    this.name = "DatasetError";
  }
}

const malformed = (): HarnessError => new HarnessError("Remote", "The engine returned a malformed dataset answer");
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** The engine's answer for a dataset text, in this SDK's shapes. Throws `DatasetError` when the answer is a list of problems. */
export function datasetFromWire(wire: unknown, dir: string | null): Dataset {
  if (!isObject(wire)) throw malformed();
  if (Array.isArray(wire.problems)) {
    const problems = (wire.problems as Record<string, unknown>[]).map(p => ({
      line: Number(p?.line ?? 0), ...(typeof p?.id === "string" ? { id: p.id } : {}), message: String(p?.message ?? ""),
    }));
    throw new DatasetError(typeof wire.text === "string" ? wire.text : problems.map(p => p.message).join("\n"), problems);
  }
  const dataset = wire.dataset;
  if (!isObject(dataset) || dataset.schema_version !== 1 || typeof dataset.digest !== "string" || !Array.isArray(dataset.cases)) throw malformed();
  const cases = (dataset.cases as unknown[]).map((c): EvalCase => {
    if (!isObject(c) || typeof c.id !== "string" || typeof c.input !== "string") throw malformed();
    return {
      id: c.id, input: c.input,
      ...(Array.isArray(c.messages) && c.messages.length > 0 ? { messages: c.messages as string[] } : {}),
      ...(typeof c.expected === "string" ? { expected: c.expected } : {}),
      ...(isObject(c.workspace) ? { workspace: c.workspace as CaseWorkspace } : {}),
      checks: (Array.isArray(c.checks) ? c.checks : []).map(scorerFromWire),
      tags: Array.isArray(c.tags) ? c.tags as string[] : [],
      ...(isObject(c.metadata) ? { metadata: c.metadata } : {}),
      ...(isObject(c.source) && typeof c.source.session_id === "string" && typeof c.source.turn_id === "string" ? { source: { sessionId: c.source.session_id, turnId: c.source.turn_id } } : {}),
    };
  });
  return { schemaVersion: 1, digest: dataset.digest, cases, dir };
}
/** One check of a case, as the engine gives it, as a scorer for `runScorers`. */
function scorerFromWire(item: unknown): Scorer {
  if (!isObject(item)) throw malformed();
  if (isObject(item.custom)) {
    // A check of the app's own: the name it is registered under, and its settings.
    if (typeof item.custom.type !== "string") throw malformed();
    return {
      criterion: typeof item.name === "string" ? item.name : item.custom.type,
      custom: { type: item.custom.type, settings: isObject(item.custom.settings) ? item.custom.settings : {} },
      ...(item.optional === true ? { optional: true } : {}),
    };
  }
  // A judge is written in a dataset with `type: "judge"`, and is kept that way here.
  const spec = isObject(item.judge) ? { type: "judge", ...item.judge } : item.check ?? item.file_check;
  if (!isObject(spec) || typeof spec.type !== "string") throw malformed();
  const named = typeof item.name === "string";
  return { criterion: named ? item.name as string : spec.type, spec: spec as CheckData, ...(named ? { renamed: true } : {}), ...(item.optional === true ? { optional: true } : {}) };
}
