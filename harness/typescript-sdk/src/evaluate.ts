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

/** Checks on whole conversations: stretches of turns of one session. */
export interface ConversationChecks {
  /**
   * Ready-made checks and judges. A ready-made check sees the conversation as one run: every turn's
   * tool calls and replies in order, the first turn's request, the last turn's final reply and status.
   * A judge reads each turn's message and final reply (tool calls with `include: ["tools"]`).
   */
  checks: Scorer[];
  /** A conversation ends when no turn has run for this many minutes. Default 30, 1 to 1440. */
  idleMinutes?: number;
  /** A conversation ends when it has this many turns. Default 50, 2 to 200. */
  maxTurns?: number;
  /** Conversations with fewer turns are not checked. Default 2. */
  minTurns?: number;
  /** The most judge calls for one `every_turn` judge on one conversation. Default 10, 1 to 50. */
  maxPieces?: number;
}
/** How a conversation ended, given to `onFail` for a conversation that failed. */
export interface ConversationEnd { turns: string[]; endedBy: "app" | "idle" | "turn_cap" }

/** One rule: the checks made on the turns and conversations of the agent it covers, and what to do with the result. */
export interface EvalRule {
  /** Names the rule in counts and in saved scores: 1 to 64 letters, digits, `.`, `_` or `-`. */
  name: string;
  /** The checks made on each turn: `scorers.*` (not file checks: a live turn has no listings from before it). */
  turn?: Scorer[];
  /** Checks made on each conversation once it ends: by `session.endConversation()`, idle time, or its turn cap. */
  conversation?: ConversationChecks;
  /**
   * Which turns the rule covers: those carrying these labels, and in which this tool was called (by its
   * registered name, such as `orders.refund`). A conversation is covered when one of its turns carries the
   * labels and the tool was called in it. Label names must be declared on the agent.
   */
  when?: { labels?: Record<string, string>; toolCalled?: string };
  /** Score only this share of sessions, from more than 0 to 1. A session is in or out for good: chosen from its ID. */
  sample?: number;
  /** Save every score in the recording's evaluation store (needs recording with `evaluations: true`). */
  save?: boolean;
  /**
   * Called with the verdict of every turn, and every conversation, that fails. For a conversation the
   * second argument names its turns; the verdict's `turnId` is its last turn. Errors it throws are ignored.
   */
  onFail?: (verdict: RunVerdict, conversation?: ConversationEnd) => void | Promise<void>;
}

/** A ready-made check or judge as the engine takes it in a list of checks it runs itself. */
export function engineItem(scorer: Scorer, where: string): Record<string, unknown> {
  if (scorer?.spec === undefined || typeof scorer.score === "function" || scorer.custom !== undefined) throw new HarnessError("InvalidInput", `${where}: a check written as code cannot be run on a conversation; use ready-made checks and judges`);
  if (FILE_CHECKS.has(scorer.spec.type)) throw new HarnessError("InvalidInput", `${where}: a file check needs folder listings from before the turn, which a live turn does not have`);
  const named = scorer.renamed ? { name: scorer.criterion } : {};
  const optional = scorer.optional ? { optional: true } : {};
  if (scorer.spec.type === "judge") { const { type: _type, ...judge } = scorer.spec; return { judge, ...named, ...optional }; }
  return { check: scorer.spec, ...named, ...optional };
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
      if (rule === null || typeof rule !== "object" || (rule.turn !== undefined && !Array.isArray(rule.turn)) || (rule.turn === undefined && rule.conversation === undefined)) throw new HarnessError("InvalidInput", "a rule needs a `name` and checks in `turn` or `conversation`");
      const turn: Record<string, unknown>[] = [];
      const code: string[] = [];
      for (const scorer of rule.turn ?? []) {
        if (scorer?.custom !== undefined && typeof scorer.score !== "function") throw new HarnessError("InvalidInput", `\`${scorer.custom.type}\` is a check written as code that a dataset names; give its code with caseScorers first`);
        if (typeof scorer?.score === "function") { code.push(scorer.criterion); continue; }
        if (scorer?.spec === undefined) throw new HarnessError("InvalidInput", "every check of a rule must be made with scorers.*");
        if (FILE_CHECKS.has(scorer.spec.type)) throw new HarnessError("InvalidInput", `rule \`${rule.name}\`: a file check needs folder listings from before the turn, which a live turn does not have`);
        const named = scorer.renamed ? { name: scorer.criterion } : {};
        const optional = scorer.optional ? { optional: true } : {};
        if (scorer.spec.type === "judge") { const { type: _type, ...judge } = scorer.spec; turn.push({ judge, ...named, ...optional }); }
        else turn.push({ check: scorer.spec, ...named, ...optional });
      }
      const c = rule.conversation;
      if (c !== undefined && (c === null || typeof c !== "object" || !Array.isArray(c.checks))) throw new HarnessError("InvalidInput", `rule \`${rule.name}\`: \`conversation\` needs a list of \`checks\``);
      const conversation = c === undefined ? undefined : {
        checks: c.checks.map(s => engineItem(s, `rule \`${rule.name}\``)),
        ...(c.idleMinutes !== undefined ? { idle_minutes: c.idleMinutes } : {}),
        ...(c.maxTurns !== undefined ? { max_turns: c.maxTurns } : {}),
        ...(c.minTurns !== undefined ? { min_turns: c.minTurns } : {}),
        ...(c.maxPieces !== undefined ? { max_pieces: c.maxPieces } : {}),
      };
      return {
        name: rule.name, turn,
        ...(conversation ? { conversation } : {}),
        ...(rule.when ? { when: { ...(rule.when.labels ? { labels: rule.when.labels } : {}), ...(rule.when.toolCalled !== undefined ? { tool_called: rule.when.toolCalled } : {}) } } : {}),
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
    const conversation: ConversationEnd | undefined = event.scope === "conversation" && Array.isArray(event.turns)
      ? { turns: event.turns as string[], endedBy: event.ended_by as ConversationEnd["endedBy"] } : undefined;
    const tell = async (verdict: RunVerdict): Promise<void> => {
      if (verdict.outcome !== "fail" || !rule.onFail) return;
      try { await rule.onFail(verdict, conversation); } catch { /* The app's own code cannot stop the checks. */ }
    };
    if (event.verdict !== undefined) { await tell(verdictFromWire(event.verdict)); return; }
    const report: Record<string, unknown> = { agent, rule: name, session_id: sessionId, turn_id: turnId };
    let verdict: RunVerdict | undefined;
    try {
      const observability = new Observability((method, args) => this.request(method, args as Record<string, unknown>));
      const record = await observability.runRecord({ sessionId, turnId });
      const items = await scoreItems({ record }, rule.turn ?? []);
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
