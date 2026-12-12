import { createHash } from "node:crypto";
import type { ApplicationTools, Json, ToolContext } from "./types.js";

export type MailroomAgent = "lead" | "worker";
export type MailroomOutcome = "completed" | "failed" | "cancelled" | "needs_check";
export type MailroomTaskStatus = "queued" | "running" | "waiting" | MailroomOutcome;

export type MailroomTraceEvent = {
  time: string;
  kind: "model" | "tool" | "approval";
  label: string;
  detail?: string;
  durationMs?: number;
};

export type MailroomTask = {
  id: string;
  worker: string;
  leadTurnId?: string;
  leadCallId?: string;
  assignmentRef?: string;
  text: string;
  status: MailroomTaskStatus;
  createdAt: string;
  detail?: string;
  result?: string;
  trace?: MailroomTraceEvent[];
};

export type MailroomMessage = {
  id: number;
  from: MailroomAgent;
  to: MailroomAgent;
  worker: string;
  text: string;
  kind: "message" | "assignment" | "result";
  time: string;
  taskId?: string;
};

export type MailroomSnapshot = {
  worker?: string;
  workers?: string[];
  messages: MailroomMessage[];
  tasks: MailroomTask[];
  error?: string;
};

export type MailroomState = {
  version: 1;
  messages: MailroomMessage[];
  tasks: MailroomTask[];
  assignments: [string, string][];
};

export type MailroomWorkerControl = {
  signal: AbortSignal;
  waiting(detail?: string): void;
  record(event: MailroomTraceEvent): void;
};

export interface MailroomWorker {
  name: string;
  run(task: MailroomTask, control: MailroomWorkerControl): Promise<{ status: MailroomOutcome; text: string }>;
}

const SAVE_ERROR = "Could not save the Mailroom. Reopen this session after checking local storage.";
const UNCERTAIN = "The previous worker outcome could not be confirmed. Check the worker before retrying.";
const CANCELLED = "Worker stopped.";

function validText(value: Json | undefined): string | undefined {
  return typeof value === "string" && value.trim() && Buffer.byteLength(value) <= 8000
    ? value.trim() : undefined;
}

function clipText(value: string): string {
  if (Buffer.byteLength(value) <= 8000) return value;
  return [...value].slice(0, 1900).join("") + "…";
}

function other(agent: MailroomAgent): MailroomAgent {
  return agent === "lead" ? "worker" : "lead";
}

type AssignmentContext = Pick<ToolContext, "sessionId" | "turnId" | "callId">;

function assignmentKey(ctx: AssignmentContext): string | undefined {
  if (!ctx.turnId || !ctx.callId) return undefined;
  return createHash("sha256").update(JSON.stringify([ctx.sessionId, ctx.turnId, ctx.callId])).digest("hex");
}

function taskCopy(task: MailroomTask): MailroomTask {
  return { ...task, ...(task.trace ? { trace: task.trace.map((event) => ({ ...event })) } : {}) };
}

type ActiveTask = { task: MailroomTask; abort: AbortController; finished: Promise<void> };

/** Host-owned communication and independently cancellable worker tasks. */
export class Mailroom {
  private messages: MailroomMessage[] = [];
  private tasks: MailroomTask[] = [];
  private readonly assignments = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly active = new Map<string, ActiveTask>();
  private readonly workers: Map<string, MailroomWorker>;
  private sequence = 0;
  private nextTask = 0;
  private closed = false;
  private write?: (state: MailroomState) => void;
  private writeFailed = false;

  constructor(worker?: MailroomWorker | readonly MailroomWorker[]) {
    const workers = !worker ? [] : "name" in worker ? [worker] : worker;
    this.workers = new Map(workers.map((entry) => [entry.name, entry]));
  }

  addWorker(worker: MailroomWorker): void {
    if (this.closed || this.workers.has(worker.name)) throw Error("This Mailroom worker already exists or the room is closed.");
    this.workers.set(worker.name, worker);
  }

  snapshot(): MailroomSnapshot {
    const names = [...this.workers.keys()];
    return {
      ...(names[0] ? { worker: names[0], workers: names } : {}),
      messages: this.messages.map((message) => ({ ...message })),
      tasks: this.tasks.map(taskCopy),
      ...(this.writeFailed ? { error: SAVE_ERROR } : {}),
    };
  }

  /** Attach the session's journal before accepting any deliveries or starting a worker. */
  restore(previous: MailroomState | undefined, write: (state: MailroomState) => void): void {
    if (this.write || this.tasks.length || this.messages.length) throw Error("Mailroom journal is already active.");
    this.write = write;
    if (!previous) return;

    this.messages = previous.messages.map((message) => ({ ...message }));
    this.tasks = previous.tasks.map(taskCopy);
    for (const [key, id] of previous.assignments) this.assignments.set(key, id);
    this.sequence = this.messages.at(-1)?.id ?? 0;
    this.nextTask = Number(this.tasks.at(-1)?.id.slice(5) ?? "0");
    let recovered = false;
    for (const task of this.tasks) {
      if (task.status === "queued") {
        task.status = "cancelled";
        task.result = "The CLI exited before this task started.";
      } else if (task.status === "running" || task.status === "waiting") {
        task.status = "needs_check";
        task.result = UNCERTAIN;
      } else continue;
      delete task.detail;
      recovered = true;
    }
    if (recovered) this.changed();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): boolean {
    if (!this.writeFailed && this.write) {
      try {
        this.write({
          version: 1, messages: this.messages, tasks: this.tasks, assignments: [...this.assignments],
        });
      } catch {
        this.writeFailed = true;
      }
    }
    for (const listener of this.listeners) {
      try { listener(); }
      catch { /* A viewer cannot affect delivery. */ }
    }
    return !this.writeFailed;
  }

  private deliver(from: MailroomAgent, worker: string, text: string, kind: MailroomMessage["kind"], taskId?: string): MailroomMessage {
    const message = {
      id: ++this.sequence, from, to: other(from), worker, text, kind,
      time: new Date().toISOString(), ...(taskId ? { taskId } : {}),
    };
    this.messages.push(message);
    if (this.messages.length > 256) this.messages.shift();
    return message;
  }

  private singleWorker(): string | undefined {
    return this.workers.size === 1 ? this.workers.keys().next().value : undefined;
  }

  canDispatch(name: string): boolean {
    return !this.closed && !this.writeFailed && this.workers.has(name) && !this.active.has(name)
      && !this.tasks.some((task) => task.worker === name && task.status === "needs_check");
  }

  dispatch(name: string, text: string, ctx: AssignmentContext, assignmentRef: string): Json {
    if (this.closed || this.writeFailed) return { error: this.writeFailed ? SAVE_ERROR : "The Mailroom is closed." };
    return this.delegate(text, name, ctx, assignmentRef);
  }

  private delegate(text: string, name: string | undefined, ctx: AssignmentContext, assignmentRef?: string): Json {
    const worker = name ? this.workers.get(name) : undefined;
    if (!worker) return { error: this.workers.size > 1 ? "Choose a worker by name with mailroom.delegate_to." : "Unknown or missing worker." };
    const key = assignmentKey(ctx);
    const priorId = key ? this.assignments.get(key) : undefined;
    if (priorId) {
      const task = this.tasks.find((entry) => entry.id === priorId);
      return task && task.text === text && task.worker === worker.name
        ? { task: taskCopy(task) } : { error: "This assignment was already recorded.", task_id: priorId };
    }
    const busy = this.active.get(worker.name);
    if (busy) return { error: "The worker is already assigned.", task: taskCopy(busy.task) };
    const uncertain = this.tasks.find((task) => task.worker === worker.name && task.status === "needs_check");
    if (uncertain) return { error: UNCERTAIN, task: taskCopy(uncertain) };

    const task: MailroomTask = {
      id: `task-${++this.nextTask}`, worker: worker.name, text, status: "queued", createdAt: new Date().toISOString(),
      ...(ctx.turnId ? { leadTurnId: ctx.turnId } : {}),
      ...(ctx.callId ? { leadCallId: ctx.callId } : {}),
      ...(assignmentRef ? { assignmentRef } : {}),
    };
    const abort = new AbortController();
    this.tasks.push(task);
    if (this.tasks.length > 64) {
      const expired = this.tasks.findIndex((entry) => !["queued", "running", "waiting", "needs_check"].includes(entry.status));
      if (expired >= 0) this.tasks.splice(expired, 1);
    }
    if (key) this.assignments.set(key, task.id);
    this.deliver("lead", worker.name, text, "assignment", task.id);
    if (!this.changed()) {
      task.status = "cancelled";
      task.result = "The assignment was not started.";
      return { error: SAVE_ERROR };
    }

    const finished = Promise.resolve().then(() => this.run(task, worker, abort.signal));
    this.active.set(worker.name, { task, abort, finished });
    return { task: taskCopy(task) };
  }

  private async run(task: MailroomTask, worker: MailroomWorker, signal: AbortSignal): Promise<void> {
    try {
      if (signal.aborted) {
        task.status = "cancelled";
        task.result = CANCELLED;
        return;
      }
      task.status = "running";
      if (!this.changed()) {
        task.status = "cancelled";
        task.result = "The assignment was not started.";
        return;
      }
      const result = await worker.run(taskCopy(task), {
        signal,
        waiting: (detail) => {
          if (signal.aborted) return;
          task.status = detail ? "waiting" : "running";
          task.detail = detail;
          this.changed();
        },
        record: (event) => {
          const trace = task.trace ??= [];
          trace.push({ ...event });
          if (trace.length > 128) trace.shift();
          this.changed();
        },
      });
      task.status = result.status;
      task.result = clipText(result.text);
    } catch {
      task.status = "needs_check";
      task.result = UNCERTAIN;
    } finally {
      delete task.detail;
      this.active.delete(worker.name);
      if (task.result && task.status !== "needs_check") this.deliver("worker", worker.name, task.result, "result", task.id);
      this.changed();
    }
  }

  private async wait(task: MailroomTask, signal: AbortSignal): Promise<Json> {
    if (["queued", "running"].includes(task.status) && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          unsubscribe();
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const unsubscribe = this.subscribe(() => {
          if (task.status !== "queued" && task.status !== "running") finish();
        });
        const timer = setTimeout(finish, 12_000);
        signal.addEventListener("abort", finish, { once: true });
      });
    }
    const { trace: _trace, ...status } = task;
    return { task: status };
  }

  /** Record an outcome verified by the user after an interruption. */
  resolveTask(id: string, outcome: "completed" | "cancelled"): boolean {
    const task = this.tasks.find((entry) => entry.id === id && entry.status === "needs_check");
    if (this.writeFailed || !task) return false;
    task.status = outcome;
    task.result = outcome === "completed" ? "The user verified that this task completed." : "The user verified that this task stopped.";
    return this.changed();
  }

  /** Stop just one worker's task, then allow that worker to receive a new assignment. */
  async stopWorker(name?: string): Promise<boolean> {
    const active = name ? this.active.get(name) : this.active.size === 1 ? [...this.active.values()][0] : undefined;
    if (!active) return false;
    active.abort.abort();
    await active.finished;
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.active.keys()].map((name) => this.stopWorker(name)));
    this.listeners.clear();
  }

  /** Keep established tool descriptors stable so saved agents can rebind. */
  static tools(role: MailroomAgent, lookup: (context: ToolContext) => Mailroom | undefined, workerName?: string, multi = false): ApplicationTools {
    const schema = (properties: Record<string, Json>, required: string[]): Json =>
      ({ type: "object", properties, required, additionalProperties: false });
    const text = { type: "string", minLength: 1, maxLength: 8000 };
    const worker = { type: "string", description: "Name of a worker from mailroom.workers" };
    const taskId = { type: "string", description: "Task ID returned by mailroom.delegate" };
    const action = (run: (room: Mailroom, args: Record<string, Json>, ctx: ToolContext) => Json | Promise<Json>) =>
      (args: Record<string, Json>, ctx: ToolContext): Json | Promise<Json> => {
        const room = lookup(ctx);
        if (!room || room.closed || ctx.signal.aborted) return { error: "This session has no active mailroom." };
        if (room.writeFailed) return { error: SAVE_ERROR };
        return run(room, args, ctx);
      };
    const send = (room: Mailroom, args: Record<string, Json>, name: string | undefined): Json => {
      const message = validText(args.text);
      if (!message) return { error: "Provide nonempty message text up to 8000 bytes." };
      if (!name || !room.workers.has(name)) return { error: "Choose a worker by name with mailroom.send_to." };
      const delivered = room.deliver(role, name, message, "message");
      return room.changed() ? { message: delivered } : { error: SAVE_ERROR };
    };
    const delegate = (room: Mailroom, args: Record<string, Json>, name: string | undefined, ctx: ToolContext): Json => {
      const task = validText(args.task);
      return task ? room.delegate(task, name, ctx) : { error: "Provide nonempty task text up to 8000 bytes." };
    };
    const tools: ApplicationTools["tools"] = {
      send: {
        description: `Send a message directly to the ${other(role)} agent. Use delegate to start a worker task.`,
        inputSchema: schema({ text }, ["text"]),
        execute: action((room, args) => send(room, args, workerName ?? room.singleWorker())),
      },
      inbox: {
        description: "Read the recent agent-to-agent messages addressed to you.",
        inputSchema: schema({}, []),
        execute: action((room) => ({
          messages: room.messages
            .filter((message) => message.to === role && (role === "lead" || message.worker === (workerName ?? room.singleWorker())))
            .slice(-12),
        })),
      },
    };
    if (role === "lead") {
      tools.delegate = {
        description: "Assign one task to the worker in its separate sandbox. Returns immediately with the task ID.",
        inputSchema: schema({ task: text }, ["task"]),
        execute: action((room, args, ctx) => delegate(room, args, room.singleWorker(), ctx)),
      };
      tools.wait = {
        description: "Check a worker task, waiting briefly for a result or human decision. A running task can be checked again.",
        inputSchema: schema({ task_id: taskId }, ["task_id"]),
        execute: action((room, args, ctx) => {
          const task = room.tasks.find((item) => item.id === args.task_id);
          return task ? room.wait(task, ctx.signal) : { error: "Unknown task ID." };
        }),
      };
    }
    if (role === "lead" && multi) {
      tools.workers = {
        description: "List workers by name and whether each worker can take a task.",
        inputSchema: schema({}, []),
        execute: action((room) => ({
          workers: [...room.workers.keys()].map((name) => ({
            name, status: room.active.has(name) ? "busy" : room.tasks.some((task) => task.worker === name && task.status === "needs_check") ? "needs_check" : "ready",
          })),
        })),
      };
      tools.send_to = {
        description: "Send a message to a named worker in the mailroom.",
        inputSchema: schema({ worker, text }, ["worker", "text"]),
        execute: action((room, args) => send(room, args, typeof args.worker === "string" ? args.worker : undefined)),
      };
      tools.delegate_to = {
        description: "Assign a task to a named worker in its separate sandbox. Returns a task ID.",
        inputSchema: schema({ worker, task: text }, ["worker", "task"]),
        execute: action((room, args, ctx) => delegate(room, args, typeof args.worker === "string" ? args.worker : undefined, ctx)),
      };
    }
    return { namespace: "mailroom", tools };
  }
}
