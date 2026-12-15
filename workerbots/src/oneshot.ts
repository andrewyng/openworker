import type { Readable, Writable } from "node:stream";
import type { Attachment, Interruption } from "@openworkerai/harness-sdk";
import type { Approval, Conversation, Question, TurnHandlers, TurnResult } from "./engine.js";
import { shortTool } from "./events.js";
import { failureText, pickAnswer } from "./interactive.js";
import { INTERRUPTED, Prompter } from "./prompter.js";
import { formatModel } from "./providers.js";
import { makeStyle, toolDetail, toolLine, usageLine } from "./render.js";
import { Screen } from "./screen.js";
import { shortId } from "./sessions.js";

/** What the agent is told when it asks a question and nobody is there. */
export const NOBODY_ANSWER =
  "No one is available to answer. Choose the least destructive option that still satisfies the task as written.";

export const EXIT = { done: 0, crashed: 1, usage: 2, stoppedEarly: 3, interrupted: 130 } as const;

export interface OneshotOptions {
  conversation: Conversation;
  attachments?: Attachment[];
  /** Absent when continuing a turn that was left waiting. */
  prompt?: string;
  format: "default" | "json";
  /** Answer the agent's questions by rule even at a terminal. */
  autoAnswer: boolean;
  reasoning: boolean;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** True when a person can be asked: stdin and stderr are a terminal. */
  attended: boolean;
  color: boolean;
  signal?: AbortSignal;
  onJournal?: TurnHandlers["onJournal"];
  onResult?(result: TurnResult): void;
}

/** Run one turn and exit. With nobody at the terminal, approvals are refused and questions are answered by rule. */
export async function oneshot(options: OneshotOptions): Promise<number> {
  const { conversation, stdout, stderr } = options;
  const json = options.format === "json";
  const style = makeStyle(options.color);
  const emit = (value: unknown): void => void stdout.write(JSON.stringify(value) + "\n");
  const screen = new Screen(stderr, { style, spinner: false, reasoning: options.reasoning, textOut: stdout });
  let prompter: Prompter | undefined;
  const ask = (text: string) => {
    prompter ??= new Prompter({ input: options.stdin, output: stderr, isTTY: true, color: options.color });
    return prompter.ask(text);
  };

  const handlers: TurnHandlers = {
    onJournal:options.onJournal,
    onEvent: (event) => (json ? emit(event) : screen.event(event)),
    onApproval: async (approval: Approval) => {
      const tool = shortTool(approval.tool);
      if (!options.attended) {
        if (json) emit({ type: "approval", tool, args: approval.arguments, decision: "refused", reason: "nobody was there to approve" });
        else screen.line(style.yellow(`Refused (nobody to approve): ${toolLine(tool, approval.arguments)}`));
        return "deny";
      }
      screen.settle();
      screen.line(`${style.yellow("Allow this?")} ${style.bold(toolLine(tool, approval.arguments))}`);
      for (const l of toolDetail(tool, approval.arguments, style)) screen.line(`    ${l}`);
      screen.rememberCard(tool, approval.arguments);
      screen.line(style.dim("  y = yes, once    a = yes, always for this tool in this session    n = no (or n <reason>)"));
      for (;;) {
        const reply = await ask("  Allow? ");
        if (reply === null || reply === INTERRUPTED) return "cancel";
        const refusal = /^(?:n|no)\s+(.+)$/i.exec(reply.trim())?.[1];
        if (refusal) {
          if (Buffer.byteLength(refusal) > 2048) {
            screen.line(style.dim("Use a reason of at most 2,048 bytes."));
            continue;
          }
          if (json) emit({ type: "approval", tool, args: approval.arguments, decision: "deny" });
          return { deny: refusal };
        }
        const key = reply.trim().toLowerCase();
        const decision = ["y", "yes", "1"].includes(key) ? "once" : ["a", "always", "2"].includes(key) ? "session" : ["n", "no", "3"].includes(key) ? "deny" : undefined;
        if (decision) {
          if (json) emit({ type: "approval", tool, args: approval.arguments, decision });
          return decision;
        }
      }
    },
    onQuestion: async (question: Question) => {
      if (!options.attended || options.autoAnswer) {
        // A question with options accepts only one of them, so there is no honest answer to give.
        if (question.options.length) {
          if (json) emit({ type: "question", question: question.question, options: question.options, answer: null, answeredBy: "nobody" });
          else screen.line(style.yellow(`The agent asked "${question.question}" and nobody was there to choose.`));
          return { defer: true };
        }
        if (json) emit({ type: "question", question: question.question, options: [], answer: NOBODY_ANSWER, answeredBy: "rule" });
        else screen.line(style.yellow(`The agent asked "${question.question}". Nobody was there, so it was told to choose the safest option.`));
        return NOBODY_ANSWER;
      }
      screen.settle();
      screen.line(`${style.yellow("The agent asks:")} ${question.question}`);
      question.options.forEach((o, i) => screen.line(`  ${i + 1}. ${o}`));
      for (;;) {
        const reply = await ask("  Answer: ");
        if (reply === null || reply === INTERRUPTED) return { cancel: true };
        const answer = pickAnswer(question.options, reply);
        if (answer === undefined) continue;
        if (json) emit({ type: "question", question: question.question, options: question.options, answer, answeredBy: "person" });
        return answer;
      }
    },
  };

  let interrupted = false;
  const onSignal = (): void => {
    interrupted = true;
    if (prompter) prompter.interrupt();
    void conversation.cancel();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  options.signal?.addEventListener("abort", onSignal, { once: true });
  let result: TurnResult;
  try {
    if (options.signal?.aborted) return EXIT.interrupted;
    if (options.prompt !== undefined) result = await conversation.runTurn(options.prompt, handlers, { reasoning: options.reasoning, attachments: options.attachments });
    else {
      const pending: Interruption[] | "running" | undefined = await conversation.unfinished();
      if (!pending) throw new Error("Nothing to continue: give a message");
      result = await conversation.continueTurn(handlers, pending);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    options.signal?.removeEventListener("abort", onSignal);
    prompter?.close();
  }

  options.onResult?.(result);

  const sessionId = conversation.id ?? null;
  if (json)
    emit({
      type: "result",
      status: result.status,
      finalOutput: result.finalOutput,
      ...(result.status === "failed" ? { failure: failureText(result) } : {}),
      sessionId,
      model: formatModel(conversation.choice.model),
      approvalMode: conversation.approvalMode,
      usage: result.usage,
      ms: result.ms,
    });
  else {
    screen.settle();
    if (result.status === "failed") screen.line(style.red(`The run failed: ${failureText(result)}`));
    else if (result.status === "cancelled") screen.line(style.yellow("Stopped."));
    else if (result.status === "interrupted") screen.line(style.yellow(conversation.usesOpenShell
      ? "The run is paused. Answer with `owteams-cli -c` and the same OpenShell options."
      : "The run is paused, waiting for an answer. Open it with `owteams-cli -c` to answer."));
    screen.line(style.dim(`${usageLine(formatModel(conversation.choice.model), result.usage, result.ms)}${sessionId ? ` · session ${shortId(sessionId)}` : ""}`));
  }
  if (interrupted || result.status === "cancelled") return EXIT.interrupted;
  return result.status === "completed" ? EXIT.done : EXIT.stoppedEarly;
}
