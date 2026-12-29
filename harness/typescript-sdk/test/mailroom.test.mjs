import assert from "node:assert/strict";
import { test } from "node:test";
import { Mailroom } from "../dist/index.js";

const context = (sessionId, callId) => ({ sessionId, turnId: "turn-test", callId, signal: new AbortController().signal });

test("the lead and worker use their own mailroom identities and see approvals and results", async () => {
  let approve;
  const decision = new Promise((resolve) => { approve = resolve; });
  const room = new Mailroom({
    name: "worker-sandbox",
    async run(task, { waiting }) {
      assert.equal(task.text, "Check the worker workspace.");
      await worker.send.execute({ text: "I started." }, context("worker-session"));
      waiting("Waiting for tool approval");
      await decision;
      waiting();
      return { status: "completed", text: "Checked." };
    },
  });
  const lead = Mailroom.tools("lead", ({ sessionId }) => sessionId === "lead-session" ? room : undefined).tools;
  const worker = Mailroom.tools("worker", ({ sessionId }) => sessionId === "worker-session" ? room : undefined).tools;
  assert.equal(worker.delegate, undefined);
  assert.match((await lead.send.execute({ text: "wrong session" }, context("worker-session"))).error, /no active mailroom/);
  const { task } = await lead.delegate.execute({ task: "Check the worker workspace." }, context("lead-session"));
  await lead.send.execute({ text: "Report findings to me." }, context("lead-session"));
  assert.equal((await lead.wait.execute({ task_id: task.id }, context("lead-session"))).task.status, "waiting");
  assert.equal((await lead.delegate.execute({ task: "Another task." }, context("lead-session"))).task.id, task.id);
  assert.deepEqual((await worker.inbox.execute({}, context("worker-session"))).messages.map((message) => message.text),
    ["Check the worker workspace.", "Report findings to me."]);
  const finished = new Promise((resolve) => {
    const unsubscribe = room.subscribe(() => {
      if (room.snapshot().tasks[0].status === "completed") {
        unsubscribe();
        resolve();
      }
    });
  });
  approve();
  await finished;
  const inbox = await lead.inbox.execute({}, context("lead-session"));
  assert.deepEqual(inbox.messages.map(({ from, to, kind, text }) => [from, to, kind, text]), [
    ["worker", "lead", "message", "I started."],
    ["worker", "lead", "result", "Checked."],
  ]);
  const snapshot = room.snapshot();
  snapshot.tasks[0].status = "failed";
  assert.equal(room.snapshot().tasks[0].status, "completed");
  await room.close();
});

test("stopping the worker reports cancellation and the lead can assign another task", async () => {
  let calls = 0;
  const room = new Mailroom({
    name: "worker-sandbox",
    async run(_, { signal }) {
      if (calls++ === 0) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return signal.aborted ? { status: "cancelled", text: "Stopped." } : { status: "completed", text: "Finished." };
    },
  });
  const lead = Mailroom.tools("lead", () => room).tools;
  const { task } = await lead.delegate.execute({ task: "First." }, context("lead-session"));
  const stopped = await room.stopWorker();
  assert.equal(stopped, true);
  assert.equal((await lead.wait.execute({ task_id: task.id }, context("lead-session"))).task.status, "cancelled");
  const later = await lead.delegate.execute({ task: "Second." }, context("lead-session"));
  const result = await lead.wait.execute({ task_id: later.task.id }, context("lead-session"));
  assert.equal(result.task.status, "completed");
  await room.close();
});

test("restart restores messages, fences an uncertain task and never replays its callback", async () => {
  let stored;
  let executions = 0;
  const worker = {
    name: "worker-sandbox",
    async run(task, { signal, waiting, record }) {
      executions++;
      assert.equal(stored.tasks.at(-1).status, "running");
      record({ kind: "model", label: "Fixture", time: new Date().toISOString(), durationMs: 12 });
      if (task.id === "task-1") {
        waiting("Waiting for tool approval");
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return { status: "cancelled", text: "Stopped." };
      }
      return { status: "completed", text: "Finished." };
    },
  };
  const room = new Mailroom(worker);
  const writer = (state) => { stored = structuredClone(state); };
  room.restore(undefined, writer);
  const original = Mailroom.tools("lead", () => room).tools;
  const first = context("lead-session", "stable-call");
  await original.delegate.execute({ task: "Inspect the test setup." }, first);
  const beforeExit = structuredClone(stored);
  await room.close();

  const reopened = new Mailroom(worker);
  reopened.restore(beforeExit, writer);
  const lead = Mailroom.tools("lead", () => reopened).tools;
  const replay = await lead.delegate.execute({ task: "Inspect the test setup." }, first);
  assert.equal(executions, 1);
  assert.equal(replay.task.status, "needs_check");
  assert.equal(reopened.snapshot().messages[0].text, "Inspect the test setup.");
  assert.equal(reopened.snapshot().tasks[0].trace[0].durationMs, 12);
  assert.equal((await lead.delegate.execute({ task: "Retry." }, context("lead-session", "new-call"))).task.status, "needs_check");
  assert.equal(reopened.resolveTask("task-1", "cancelled"), true);
  const {task} = await lead.delegate.execute({ task: "Continue." }, context("lead-session", "third-call"));
  assert.equal(task.id, "task-2");
  assert.equal((await lead.wait.execute({ task_id: task.id }, first)).task.status, "completed");
  assert.equal(executions, 2);
  await reopened.close();
});

test("a failed journal write prevents worker execution", async () => {
  let executions = 0;
  const room = new Mailroom({
    name: "worker-sandbox",
    async run() { executions++; return { status: "completed", text: "Finished." }; },
  });
  room.restore(undefined, () => { throw Error("disk full"); });
  const lead = Mailroom.tools("lead", () => room).tools;
  const response = await lead.delegate.execute({ task: "Do the task." }, context("lead-session", "assignment"));
  assert.match(response.error, /Could not save/);
  assert.equal(executions, 0);
  assert.match(room.snapshot().error, /Could not save/);
  await room.close();
});

test("two workers receive separate inboxes, tasks and stop signals", async () => {
  const worker = (name) => ({
    name,
    async run(_, { signal, waiting }) {
      waiting("Waiting for tool approval");
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { status: "cancelled", text: name + " stopped" };
    },
  });
  const room = new Mailroom([worker("review"), worker("tests")]);
  const lead = Mailroom.tools("lead", () => room, undefined, true).tools;
  const first = Mailroom.tools("worker", () => room, "review").tools;
  const second = Mailroom.tools("worker", () => room, "tests").tools;
  const leadCtx = context("lead");
  await lead.delegate_to.execute({ worker: "review", task: "Review changes." }, leadCtx);
  await lead.delegate_to.execute({ worker: "tests", task: "Check tests." }, leadCtx);
  await lead.send_to.execute({ worker: "tests", text: "Test inbox only." }, leadCtx);
  assert.deepEqual((await first.inbox.execute({}, context("review"))).messages.map(({ text }) => text), ["Review changes."]);
  assert.deepEqual((await second.inbox.execute({}, context("tests"))).messages.map(({ text }) => text), ["Check tests.", "Test inbox only."]);
  await second.send.execute({ text: "Tests here." }, context("tests"));
  assert.equal((await lead.inbox.execute({}, leadCtx)).messages[0].worker, "tests");
  assert.equal(await room.stopWorker("review"), true);
  assert.deepEqual(room.snapshot().tasks.map(({ worker, status }) => [worker, status]), [["review", "cancelled"], ["tests", "waiting"]]);
  await room.close();
});
