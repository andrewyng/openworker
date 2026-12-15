#!/usr/bin/env node
// `openworker-eval`: runs a dataset file against an agent and answers with an exit code made
// for CI (0 passed, 1 failed, 2 a mistake in the command or a file, 3 not run).
//
// Two ways to give it the agent:
// - `--config eval.json`: an agent described in a file, with the engine's own tools only. The
//   engine program's `eval` command does the work; this passes the arguments on.
// - `--setup ./evals/setup.mjs`: your app's own setup, with its tools written in code, its
//   providers and its checks. The module exports `setup()`, which starts the harness and answers
//   `{ harness, agent, checks?, rules?, session? }`. Then `eval check --rule NAME` also checks
//   the agent's past chats with one of `rules`.
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realpathSync, statSync } from "node:fs";
import { resolveRuntimeExecutable } from "./runtime-package.js";
import { reportFromWire, reportToWire, type EvalChecks, type EvalReport, type EvalTrial } from "./evals.js";
import type { EvalRule } from "./evaluate.js";

export const PASSED = 0, FAILED = 1, USAGE = 2, BROKEN = 3;

const USAGE_TEXT = `Usage: openworker-eval run <cases.jsonl> (--config <eval.json> | --setup <setup.mjs>) [options]
       openworker-eval check --setup <setup.mjs> --rule NAME [options]
       openworker-eval compare <before> <after> [--config <eval.json> | --setup <setup.mjs>] [--allow-worse N]

run: runs every case of the dataset and prints the report. Exits 0 when it passed, 1 when it
did not (or got worse than --baseline), 2 for a mistake in the command, the config or the
dataset, and 3 when the run could not be made.
  --config FILE         An agent described in a file (the engine's own tools only).
  --setup FILE          A module whose setup() starts your harness and names the agent.
  --experiment NAME     The run's name (default: the dataset file's name).
  --trials N            Runs per case (default 1).
  --pass-mark X         Share of trials, 0 to 1, that must pass (default: every trial).
  --case ID             Run only this case; may repeat.
  --tag TAG             Run only cases with this tag; may repeat.
  --results FILE        Write each trial as it ends; a stopped run resumes from it.
  --records FILE        Keep each trial's run record (its messages, steps and replies, as far
                        as the evidence settings allow), one line each.
  --save-report FILE    Save the report as JSON, to compare a later run with.
  --baseline FILE       A saved report: fail when more cases got worse than --allow-worse.
  --allow-worse N       Cases that may get worse than the baseline (default 0).
  --label KEY=VALUE     A note kept in the report, such as the commit; may repeat.
  --save                Save the scores and the report in the recording store, under the
                        experiment's name, to find and compare later. With --setup, the
                        harness must record with evaluations on.

compare: compares two runs and prints what got worse or better. Each of <before> and <after> is
a report file (from --save-report) or the name of a run saved with --save; names need --config
or --setup, for the store. Exits 0 when no more cases got worse than --allow-worse (default 0),
1 when more did, 2 for a mistake (a name with no saved run, say), 3 when it could not run.

check: checks the agent's past turns with one of setup()'s rules and prints what passed and
failed. Exits 0 when every turn passed, 1 when one did not, 2 for a mistake, 3 when it could not
run (such as another program using the state folder: close the app first).
  --rule NAME           The rule whose turn checks are made.
  --since TIME          Turns of the last 7d, 24h or 30m, or since a time in milliseconds since
                        1970 (default 7d).
  --sample SHARE        Check this share of the conversations found: 20% or 0.2.
  --limit N             The most turns checked, newest first: 1 to 1000 (default 100).
  --label KEY=VALUE     Only turns with this label; may repeat.
  --tool NAME           Only turns in which this tool was called.
  --save                Save the scores as the rule's live scores (same IDs: never twice).
`;

/** What a setup module's `setup()` answers. */
export interface EvalSetup {
  /** The harness, started with your tools and providers. The command shuts it down at the end. */
  harness: {
    evals: {
      load(path: string, options?: { checks?: EvalChecks }): Promise<unknown>;
      run(dataset: never, run: (trial: EvalTrial) => Promise<unknown>, options: Record<string, unknown>): Promise<EvalReport>;
      compare(before: EvalReport, after: EvalReport): Promise<{ worse: number; text: string }>;
      saved(experiment: string): Promise<EvalReport | undefined>;
      experiments(options?: { limit?: number }): Promise<{ experiments: { experiment: string }[] }>;
      checkPast(agent: string, rule: EvalRule, options: Record<string, unknown>): Promise<{ text: string; passedAll: boolean }>;
    };
    session(agent: string, options: { workspace: string; scratch?: boolean }): Promise<unknown>;
    shutdown(): Promise<void>;
  };
  /** The agent each case is sent to, and whose past turns `check` reads. */
  agent: string;
  /** Checks written as code, for the cases that name them. */
  checks?: EvalChecks;
  /** Live rules, for `check --rule NAME`. */
  rules?: EvalRule[];
  /** How a trial's session is made, when not `harness.session(agent, { workspace: trial.dir })`. */
  session?: (trial: EvalTrial) => Promise<unknown>;
}

class Mistake extends Error {}

/** `7d`, `24h`, `30m` before now, or milliseconds since 1970. */
export function sinceOf(value: string, now = Date.now()): number {
  const m = /^(\d{1,4})([dhm])$/.exec(value);
  if (m) {
    const n = Number(m[1]);
    if (n < 1 || n > 3650) throw new Mistake(`--since takes 7d, 24h, 30m or milliseconds since 1970, not \`${value}\``);
    return now - n * { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as "d" | "h" | "m"];
  }
  if (/^\d{1,16}$/.test(value)) return Number(value);
  throw new Mistake(`--since takes 7d, 24h, 30m or milliseconds since 1970, not \`${value}\``);
}
/** `20%` or `0.2`: more than 0, at most 1. */
export function shareOf(value: string): number {
  const n = value.endsWith("%") ? Number(value.slice(0, -1)) / 100 : Number(value);
  if (!(value.trim() !== "" && n > 0 && n <= 1)) throw new Mistake(`--sample takes a share such as 20% or 0.2, not \`${value}\``);
  return n;
}

type Command = "run" | "check" | "compare";
interface Parsed { command: Command; positional: string[]; values: Map<string, string[]>; flags: Set<string> }
const TAKES_VALUE: Record<Command, string[]> = {
  run: ["--config", "--setup", "--experiment", "--trials", "--pass-mark", "--case", "--tag", "--results", "--records", "--save-report", "--baseline", "--allow-worse", "--label"],
  check: ["--setup", "--rule", "--since", "--sample", "--limit", "--label", "--tool"],
  compare: ["--config", "--setup", "--allow-worse"],
};
function parse(args: string[]): Parsed | undefined {
  const command = args[0];
  if (command === undefined || ["-h", "--help", "help"].includes(command)) return undefined;
  if (command !== "run" && command !== "check" && command !== "compare") throw new Mistake(`\`${command}\` is not a command; the commands are run, check and compare`);
  const out: Parsed = { command, positional: [], values: new Map(), flags: new Set() };
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") return undefined;
    if (command !== "compare" && arg === "--save") { out.flags.add(arg); continue; }
    if (!arg.startsWith("--")) { out.positional.push(arg); continue; }
    if (!TAKES_VALUE[command].includes(arg)) throw new Mistake(`${arg} is not an option of ${command}`);
    const value = args[++i];
    if (value === undefined) throw new Mistake(`${arg} needs a value`);
    out.values.set(arg, [...(out.values.get(arg) ?? []), value]);
  }
  return out;
}
const one = (p: Parsed, name: string): string | undefined => p.values.get(name)?.at(-1);
const labels = (p: Parsed): Record<string, string> => Object.fromEntries((p.values.get("--label") ?? []).map(l => {
  const at = l.indexOf("=");
  if (at < 1) throw new Mistake(`--label takes KEY=VALUE, not \`${l}\``);
  return [l.slice(0, at), l.slice(at + 1)];
}));
const whole = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d{1,9}$/.test(value)) throw new Mistake(`${name} takes a whole number, not \`${value}\``);
  return Number(value);
};

async function loadSetup(file: string): Promise<EvalSetup> {
  const module = await import(pathToFileURL(resolve(file)).href).catch((e: unknown) => {
    throw new Mistake(`The setup module ${file} could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
  }) as { setup?: () => Promise<EvalSetup> | EvalSetup };
  if (typeof module.setup !== "function") throw new Mistake(`The setup module ${file} must export a function \`setup()\``);
  let made: EvalSetup;
  try { made = await module.setup(); }
  catch (e) {
    // A mistake in what setup() asked for (an option out of range, say) is a usage mistake, as in Rust.
    const words = `The setup failed: ${e instanceof Error ? e.message : String(e)}`;
    if ((e as { code?: unknown })?.code === "InvalidInput") throw new Mistake(words);
    throw new Error(words);
  }
  if (made === null || typeof made !== "object" || typeof made.agent !== "string" || typeof made.harness?.shutdown !== "function") {
    // A harness it started is shut down all the same, or the command would never end.
    await (made as { harness?: { shutdown?: () => Promise<void> } } | null)?.harness?.shutdown?.().catch(() => {});
    throw new Mistake("setup() must answer { harness, agent }, with the harness it started and the agent's name");
  }
  return made;
}

async function runWithSetup(p: Parsed, setup: EvalSetup): Promise<number> {
  const [file] = p.positional;
  if (file === undefined || p.positional.length > 1) throw new Mistake("Give one dataset file to run");
  const dataset = await setup.harness.evals.load(file, setup.checks ? { checks: setup.checks } : {});
  const baselineFile = one(p, "--baseline");
  const baseline = baselineFile === undefined ? undefined : await readReport(baselineFile, "baseline");
  const passMark = one(p, "--pass-mark");
  const cases = p.values.get("--case") ?? [], tags = p.values.get("--tag") ?? [];
  const options: Record<string, unknown> = {
    experiment: one(p, "--experiment") ?? file.replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, ""),
    trials: whole(one(p, "--trials"), "--trials") ?? 1,
    ...(passMark !== undefined ? { passMark: Number(passMark) } : {}),
    ...(cases.length || tags.length ? { only: { ids: cases, tags } } : {}),
    ...(one(p, "--results") !== undefined ? { resultsFile: one(p, "--results") } : {}),
    ...(one(p, "--records") !== undefined ? { recordsFile: one(p, "--records") } : {}),
    ...(p.flags.has("--save") ? { saveScores: true } : {}),
    labels: labels(p),
    ...(setup.checks ? { checks: setup.checks } : {}),
    onTrial: (t: { done: number; total: number; caseId: string; trial: number; outcome: string; error?: string }) =>
      console.error(`[${t.done}/${t.total}] ${t.caseId} trial ${t.trial}: ${t.outcome}${t.error ? ` (${t.error})` : ""}`),
  };
  const session = setup.session ?? ((trial: EvalTrial) => setup.harness.session(setup.agent, { workspace: trial.dir, scratch: false }));
  const report = await setup.harness.evals.run(dataset as never, async trial => trial.converse(await session(trial) as Parameters<EvalTrial["converse"]>[0]), options);
  console.log(report.text);
  const saveTo = one(p, "--save-report");
  // In the engine's field names, as `openworker-harness eval run` writes it, so either program reads it.
  if (saveTo !== undefined) await writeFile(saveTo, JSON.stringify(reportToWire(report), null, 2));
  if (report.totals.trials > 0 && report.totals.trialsErrored === report.totals.trials) {
    console.error("No trial could be made: every one ended in an error. See the report above.");
    return BROKEN;
  }
  let code = report.passed ? PASSED : FAILED;
  if (baseline !== undefined) {
    const allowed = whole(one(p, "--allow-worse"), "--allow-worse") ?? 0;
    const change = await setup.harness.evals.compare(baseline, report);
    console.log(`\n${change.text}`);
    if (change.worse > allowed) { console.log(`\n${change.worse} case(s) got worse than the baseline; ${allowed} may.`); code = FAILED; }
  }
  return code;
}

/** A report file from --save-report, in the engine's field names; one in this SDK's names is read too. */
async function readReport(file: string, what: string): Promise<EvalReport> {
  const text = await readFile(file, "utf8").catch(() => { throw new Mistake(`The ${what} ${file} could not be read`); });
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return parsed.schemaVersion !== undefined ? parsed as unknown as EvalReport : reportFromWire(parsed, "");
  } catch { throw new Mistake(`The file ${file} is not a saved report`); }
}

/** A report file, else the report saved under that name. */
async function reportOf(side: string, setup: EvalSetup): Promise<EvalReport> {
  if (isFile(side)) return readReport(side, "report");
  const report = await setup.harness.evals.saved(side);
  if (report !== undefined) return report;
  const names = (await setup.harness.evals.experiments({ limit: 10 }).catch(() => ({ experiments: [] }))).experiments.map(e => e.experiment);
  throw new Mistake(names.length
    ? `There is no saved run \`${side}\`. The newest saved runs: ${names.join(", ")}`
    : `There is no saved run \`${side}\`, and none is saved here yet: save runs with \`run --save\``);
}

async function compareWithSetup(p: Parsed, setup: EvalSetup): Promise<number> {
  const [before, after] = p.positional;
  const allowed = whole(one(p, "--allow-worse"), "--allow-worse") ?? 0;
  const change = await setup.harness.evals.compare(await reportOf(before!, setup), await reportOf(after!, setup));
  console.log(change.text);
  if (change.worse > allowed) { console.log(`\n${change.worse} case(s) got worse; ${allowed} may.`); return FAILED; }
  return PASSED;
}

const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };

async function checkWithSetup(p: Parsed, setup: EvalSetup): Promise<number> {
  if (p.positional.length) throw new Mistake(`\`${p.positional[0]}\` is not an option of check`);
  const name = one(p, "--rule");
  if (name === undefined) throw new Mistake("Give the rule to check with --rule NAME");
  const rule = (setup.rules ?? []).find(r => r.name === name);
  if (rule === undefined) {
    const names = (setup.rules ?? []).map(r => r.name);
    throw new Mistake(`There is no rule \`${name}\`; setup() gave ${names.length ? names.join(", ") : "none"}`);
  }
  const sample = one(p, "--sample"), tool = one(p, "--tool"), given = labels(p);
  const report = await setup.harness.evals.checkPast(setup.agent, rule, {
    since: sinceOf(one(p, "--since") ?? "7d"),
    ...(sample !== undefined ? { sample: shareOf(sample) } : {}),
    ...(whole(one(p, "--limit"), "--limit") !== undefined ? { limit: whole(one(p, "--limit"), "--limit") } : {}),
    ...(Object.keys(given).length ? { labels: given } : {}),
    ...(tool !== undefined ? { toolCalled: tool } : {}),
    ...(p.flags.has("--save") ? { save: true } : {}),
  });
  process.stdout.write(report.text);
  return report.passedAll ? PASSED : FAILED;
}

/** Runs the command with these arguments (after the program's name) and answers the exit code. */
export async function main(args: string[]): Promise<number> {
  let parsed: Parsed | undefined;
  try { parsed = parse(args); }
  catch (e) { console.error(`${(e as Error).message}\n\n${USAGE_TEXT}`); return USAGE; }
  if (parsed === undefined) { process.stdout.write(USAGE_TEXT); return PASSED; }
  if (parsed.command === "compare" && parsed.positional.length !== 2) { console.error(`Give two runs to compare, before and after: report files or saved names.\n\n${USAGE_TEXT}`); return USAGE; }
  const setupFile = one(parsed, "--setup");
  if (setupFile === undefined) {
    if (parsed.command === "check") { console.error(`check needs --setup: the rules are in your app's code.\n\n${USAGE_TEXT}`); return USAGE; }
    // Report files, or names with --config: the engine program compares them.
    return passOn(args);
  }
  if (parsed.values.has("--config")) { console.error(`Give --config or --setup, not both.\n\n${USAGE_TEXT}`); return USAGE; }
  let setup: EvalSetup | undefined;
  try {
    // Checked before the harness starts: a mistake in a value costs nothing.
    if (parsed.command === "check") {
      const since = one(parsed, "--since"), sample = one(parsed, "--sample");
      if (since !== undefined) sinceOf(since);
      if (sample !== undefined) shareOf(sample);
      whole(one(parsed, "--limit"), "--limit");
    } else {
      whole(one(parsed, "--trials"), "--trials");
      whole(one(parsed, "--allow-worse"), "--allow-worse");
    }
    labels(parsed);
    setup = await loadSetup(setupFile);
    if (parsed.command === "compare") return await compareWithSetup(parsed, setup);
    return parsed.command === "run" ? await runWithSetup(parsed, setup) : await checkWithSetup(parsed, setup);
  } catch (e) {
    const err = e as Error & { code?: unknown };
    console.error(err.message);
    if (e instanceof Mistake || err.name === "DatasetError" || (err as { code?: unknown }).code === "InvalidInput") return USAGE;
    return BROKEN;
  } finally {
    await setup?.harness.shutdown().catch(() => {});
  }
}

function passOn(args: string[]): number {
  let executable = process.env.OPENWORKER_EXECUTABLE;
  if (executable) {
    if (!isAbsolute(executable)) { console.error("OPENWORKER_EXECUTABLE must be an absolute path"); return USAGE; }
  } else {
    try { executable = resolveRuntimeExecutable(); }
    catch (error) { console.error((error as Error).message); return BROKEN; }
  }
  const ran = spawnSync(executable, ["eval", ...args], { stdio: "inherit" });
  if (ran.error) { console.error(`The engine could not be started: ${ran.error.message}`); return BROKEN; }
  return ran.status ?? BROKEN;
}

// Run as a program, not when imported (as the tests do). Paths are compared after links are
// followed, and without regard to case on Windows, where a drive letter can be written either way.
const same = (a: string, b: string): boolean => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
if (process.argv[1] !== undefined && same(real(resolve(process.argv[1])), real(fileURLToPath(import.meta.url))))
  main(process.argv.slice(2)).then(code => process.exit(code), () => process.exit(BROKEN));
