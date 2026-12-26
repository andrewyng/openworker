import type { Json, RunEvent } from "@openworkerai/harness-sdk";

/** The kinds of failure the engine sends again (harness/runtime/src/provider.rs, `retryable`).
 *  The engine also gives up on the last attempt and on a long wait, which this cannot see. */
const RESENT = new Set(["rate_limit", "transient", "transport", "incomplete_stream"]);

/** What the CLI shows or prints. `--format json` writes these one per line. */
export type UiEvent =
  | { type: "text"; text: string }
  | { type: "text_end" }
  | { type: "reasoning"; text: string }
  /** A model request failed. `again` is false for a kind of failure the engine never sends again. */
  | { type: "retry"; reason: string; again: boolean }
  | { type: "tool_start"; callId: string; tool: string; args: Json }
  /** `executed` is false when the call was refused and never ran. */
  | { type: "tool_end"; callId: string; interactionId?: string; tool: string; ok: boolean; executed: boolean; output: string }
  | { type: "decision"; tool: string; origin: string; verdict: string; reason?: string }
  | { type: "plan"; plan: Json }
  | { type: "usage"; inputTokens: number; outputTokens: number; cachedInputTokens: number }
  | { type: "notice"; text: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** `coding__read_file` and `coding.read_file` both become `read_file`. */
export function shortTool(name: string): string {
  if (name.startsWith("work__")) return "work." + name.slice("work__".length);
  if (name.startsWith("work.")) return name;
  // The last part alone, "use", says nothing.
  if (name === "computer.use" || name === "computer__use") return "computer_use";
  const at = Math.max(name.lastIndexOf("__"), name.lastIndexOf("."));
  return at < 0 ? name : name.slice(at + (name[at] === "." ? 1 : 2));
}

function resultText(result: unknown): { ok: boolean; output: string } {
  const r = record(result);
  if (Array.isArray(r.content)) {
    const text = r.content
      .map((part) => (typeof record(part).text === "string" ? (record(part).text as string) : ""))
      .filter(Boolean)
      .join("\n");
    return { ok: r.isError !== true, output: text };
  }
  if (typeof result === "string") return { ok: true, output: result };
  return { ok: r.isError !== true, output: result === undefined || result === null ? "" : JSON.stringify(result) };
}

/** The runtime's own tools. They are shown as a question or a plan, not as tool calls. */
const INTERNAL = new Set(["ask_user", "update_plan"]);

/** Turns the runtime's journal events into the smaller set the CLI shows. One per turn. */
export class Translator {
  private streamed = false;

  apply(item: RunEvent): UiEvent[] {
    const out: UiEvent[] = [];
    const summary = item.summary;
    const data = record(item.event.data);
    const decision = item.approvalDecision;
    // A person already knows what they answered; show only decisions made for them.
    if (decision && decision.origin !== "human" && (decision.verdict !== "allow" || decision.origin === "reviewer"))
      out.push({ type: "decision", tool: shortTool(decision.tool), origin: decision.origin, verdict: decision.verdict, ...(decision.reason ? { reason: decision.reason } : {}) });

    switch (summary?.type) {
      case "model_attempt_started":
        this.streamed = false;
        break;
      case "assistant_delta":
        if (summary.text) {
          this.streamed = true;
          out.push({ type: "text", text: summary.text });
        }
        break;
      case "reasoning_delta":
        if (summary.text) out.push({ type: "reasoning", text: summary.text });
        break;
      case "model_attempt_finished":
        if (summary.status === "failed") {
          out.push({ type: "retry", reason: summary.failure ?? "the model request failed", again: RESENT.has(String(summary.failure)) });
          this.streamed = false;
        }
        break;
      case "tool_started":
        if (!INTERNAL.has(shortTool(summary.tool)))
          out.push({ type: "tool_start", callId: summary.callId, tool: shortTool(summary.tool), args: (summary.arguments ?? (data.arguments as Json) ?? null) as Json });
        break;
      case "tool_finished":
        if (!INTERNAL.has(shortTool(summary.tool))) {
          const { ok, output } = resultText(data.result);
          const executed = data.executed !== false;
          out.push({ type: "tool_end", callId: summary.callId, ...(typeof data.interaction_id === "string" ? {interactionId:data.interaction_id} : {}), tool: shortTool(summary.tool), ok: ok && executed, executed, output });
        }
        break;
      case "plan_updated":
        out.push({ type: "plan", plan: summary.plan });
        break;
      default:
        break;
    }

    switch (item.event.type) {
      case "assistant_message": {
        const text = (Array.isArray(data.messages) ? data.messages : [])
          .flatMap((m) => (Array.isArray(record(m).content) ? (record(m).content as unknown[]) : []))
          .map((part) => (typeof record(part).text === "string" ? (record(part).text as string) : ""))
          .join("");
        // A model that does not stream sends its text here in one piece.
        if (text && !this.streamed) out.push({ type: "text", text });
        if (text || this.streamed) out.push({ type: "text_end" });
        this.streamed = false;
        break;
      }
      case "model_usage":
        out.push({
          type: "usage",
          inputTokens: Number(data.input_tokens ?? 0) || 0,
          outputTokens: Number(data.output_tokens ?? 0) || 0,
          cachedInputTokens: Number(data.cached_input_tokens ?? 0) || 0,
        });
        break;
      case "interaction_resolved":
        if (data.kind === "question" && data.origin === "question_policy")
          out.push({ type: "notice", text: "The agent asked a question. Nobody was there to answer, so it was told to carry on without one." });
        break;
      case "compaction":
        out.push({ type: "notice", text: "Earlier parts of the conversation were summarised to save space." });
        break;
      case "turn_limit_exceeded":
      case "turn_budget_exceeded":
        out.push({ type: "notice", text: "The turn reached its limit and was stopped." });
        break;
      default:
        break;
    }
    return out;
  }
}
