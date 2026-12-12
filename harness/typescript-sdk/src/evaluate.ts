/**
 * Checks on live turns, registered once on an agent: `harness.evaluate(agent, rules)`.
 *
 * The engine watches the agent's turns end and scores them itself, in the background, with
 * the ready-made checks and judges of each rule, and saves the scores when the rule says so.
 * This side keeps what only the app can run: checks written as code (`scorers.custom`), and
 * `onFail`. When a rule has checks written as code, the engine hands each turn here; it is
 * scored here and the verdict is sent back to be saved and counted.
 */
import { HarnessError } from "./types.js";
import { Observability } from "./observability.js";
import { FILE_CHECKS, scoreItems, verdictFromWire, type RunVerdict, type Scorer } from "./scorers.js";

/** One rule: the checks made on every turn of the agent it covers, and what to do with the result. */
export interface EvalRule {
  /** Names the rule in counts and in saved scores: 1 to 64 letters, digits, `.`, `_` or `-`. */
  name: string;
  /** The checks made on each turn: `scorers.*` (not file checks: a live turn has no listings from before it). */
  turn: Scorer[];
  /** Score only this share of sessions, from more than 0 to 1. A session is in or out for good: chosen from its ID. */
  sample?: number;
  /** Save every score in the recording's evaluation store (needs recording with `evaluations: true`). */
  save?: boolean;
  /** Called with the verdict of every turn that fails. Errors it throws are ignored. */
  onFail?: (verdict: RunVerdict) => void | Promise<void>;
}

type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;
type Remember = (key: string, wire: unknown, method: string) => void;

/** The app's side of live checks: one per harness. */
export class LiveChecks {
  private readonly rules = new Map<string, EvalRule>();
  constructor(private readonly request: Request, private readonly remember: Remember) {}

  /** Sends one agent's rules to the engine, replacing its earlier ones. */
  async register(agent: string, rules: EvalRule[]): Promise<void> {
    if (typeof agent !== "string" || agent === "" || !Array.isArray(rules)) throw new HarnessError("InvalidInput", "evaluate needs an agent's name and a list of rules");
    const wire = rules.map(rule => {
      if (rule === null || typeof rule !== "object" || !Array.isArray(rule.turn)) throw new HarnessError("InvalidInput", "a rule needs a `name` and a list of checks in `turn`");
      const turn: Record<string, unknown>[] = [];
      const code: string[] = [];
      for (const scorer of rule.turn) {
        if (scorer?.custom !== undefined && typeof scorer.score !== "function") throw new HarnessError("InvalidInput", `\`${scorer.custom.type}\` is a check written as code that a dataset names; give its code with caseScorers first`);
        if (typeof scorer?.score === "function") { code.push(scorer.criterion); continue; }
        if (scorer?.spec === undefined) throw new HarnessError("InvalidInput", "every check of a rule must be made with scorers.*");
        if (FILE_CHECKS.has(scorer.spec.type)) throw new HarnessError("InvalidInput", `rule \`${rule.name}\`: a file check needs folder listings from before the turn, which a live turn does not have`);
        const named = scorer.renamed ? { name: scorer.criterion } : {};
        const optional = scorer.optional ? { optional: true } : {};
        if (scorer.spec.type === "judge") { const { type: _type, ...judge } = scorer.spec; turn.push({ judge, ...named, ...optional }); }
        else turn.push({ check: scorer.spec, ...named, ...optional });
      }
      return {
        name: rule.name, turn,
        ...(code.length ? { code } : {}),
        ...(rule.sample !== undefined ? { sample: rule.sample } : {}),
        ...(rule.save ? { save: true } : {}),
        ...(rule.onFail ? { notify: true } : {}),
      };
    });
    const params = { agent, rules: wire };
    const answer = await this.request("observability/evals-watch", params) as Record<string, unknown> | null;
    if (typeof answer?.invalid === "string") throw new HarnessError("InvalidInput", answer.invalid);
    for (const key of [...this.rules.keys()]) if (key.startsWith(`${agent}\n`)) this.rules.delete(key);
    for (const rule of rules) this.rules.set(`${agent}\n${rule.name}`, rule);
    // Sent again when a managed engine is restarted.
    this.remember(`evals:${agent}`, params, "observability/evals-watch");
  }

  /** A turn the engine handed over: a failed verdict for `onFail`, or a turn to score here. */
  async turn(event: Record<string, unknown>): Promise<void> {
    const { agent, rule: name, session_id: sessionId, turn_id: turnId } = event;
    if (typeof agent !== "string" || typeof name !== "string" || typeof sessionId !== "string" || typeof turnId !== "string") return;
    const rule = this.rules.get(`${agent}\n${name}`);
    if (rule === undefined) return;
    const tell = async (verdict: RunVerdict): Promise<void> => {
      if (verdict.outcome !== "fail" || !rule.onFail) return;
      try { await rule.onFail(verdict); } catch { /* The app's own code cannot stop the checks. */ }
    };
    if (event.verdict !== undefined) { await tell(verdictFromWire(event.verdict)); return; }
    const report: Record<string, unknown> = { agent, rule: name, session_id: sessionId, turn_id: turnId };
    let verdict: RunVerdict | undefined;
    try {
      const observability = new Observability((method, args) => this.request(method, args as Record<string, unknown>));
      const record = await observability.runRecord({ sessionId, turnId });
      const items = await scoreItems({ record }, rule.turn);
      const answer = await this.request("observability/score", { session_id: sessionId, turn_id: turnId, items, record_digest: record.digest }) as Record<string, unknown> | null;
      if (typeof answer?.invalid === "string") throw new Error(answer.invalid);
      if (answer?.verdict === undefined) throw new Error("The engine gave no verdict");
      verdict = verdictFromWire(answer.verdict);
      report.verdict = answer.verdict;
    } catch (e) {
      report.error = e instanceof Error ? e.message : String(e);
    }
    await this.request("observability/evals-report", report).catch(() => {});
    if (verdict) await tell(verdict);
  }
}
