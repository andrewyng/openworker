// The application's three screen-access calls.
// 1. The calls themselves, with no harness at all.
// 2. Against the real `openworker-harness` binary (set OW_TS_COMPUTER_HOST). Nothing looks at the screen.
// 3. One run on a real Windows desktop (also set OW_TS_COMPUTER_FIXTURE to the test window built by
//    `cargo build -p openworker-computer-tools --example fixture`). It covers the screen with a harmless
//    window for a few seconds and takes a screenshot of it. No input is sent and no model is called:
//    a stand-in on localhost speaks the Chat Completions format.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ComputerUseError, Harness, HarnessError, SessionComputerUse } from "../dist/index.js";

const present = { computer_use: { tool: "computer.use", platform: "windows" } };
/** The calls with a recording stand-in for the harness. */
function calls(capabilities = present, answer = (request) => request.action === "status" ? { enabled: false, reason: "not_enabled" } : request.action === "disable" ? { enabled: false } : { enabled: true, control: request.allow_input, remaining_seconds: request.duration_seconds, scope: "primary_display" }) {
  const sent = [];
  const screen = new SessionComputerUse(() => capabilities, async (message) => {
    sent.push(message);
    return answer(message.request);
  });
  return { screen, sent };
}
const refusal = (words) => () => { throw new HarnessError("InvalidInput", words); };
const reason = (expected) => (error) => error instanceof ComputerUseError && error instanceof HarnessError && error.reason === expected;

test("enable sends an explicit, bounded grant", async () => {
  const { screen, sent } = calls();
  assert.deepEqual(await screen.enable({ input: false }), { enabled: true, input: false, forSession: false, secondsLeft: 300, paused: false, apps: [] });
  assert.deepEqual(await screen.enable({ input: true, minutes: 1 }), { enabled: true, input: true, forSession: false, secondsLeft: 60, paused: false, apps: [] });
  assert.deepEqual(await screen.enable({ input: false, minutes: 1440 }), { enabled: true, input: false, forSession: false, secondsLeft: 86400, paused: false, apps: [] });
  assert.deepEqual(await screen.enable({ input: false, minutes: 1.5 }), { enabled: true, input: false, forSession: false, secondsLeft: 90, paused: false, apps: [] });
  // The agent's name, for the mark on the desktop.
  await screen.enable({ input: false, agent: " implementer-1 " });
  assert.deepEqual(sent.pop().request, { action: "enable", share_with_model: true, allow_input: false, duration_seconds: 300, scope: "turn", agent: "implementer-1" });
  for (const agent of ["", "  ", "two\nlines", "x".repeat(41), 7])
    await assert.rejects(screen.enable({ input: false, agent }), /agent is a name/, String(agent));
  assert.deepEqual(sent.map((m) => m.request), [
    { action: "enable", share_with_model: true, allow_input: false, duration_seconds: 300, scope: "turn" },
    { action: "enable", share_with_model: true, allow_input: true, duration_seconds: 60, scope: "turn" },
    { action: "enable", share_with_model: true, allow_input: false, duration_seconds: 86400, scope: "turn" },
    { action: "enable", share_with_model: true, allow_input: false, duration_seconds: 90, scope: "turn" },
  ]);
  assert.ok(sent.every((m) => m.tool === "computer.use"));
});

test("a grant that is unclear or out of bounds sends nothing", async () => {
  const { screen, sent } = calls();
  for (const access of [
    undefined, null, {}, "view", { minutes: 5 }, { input: "yes" }, { input: 1 },
    { input: false, minutes: 0 }, { input: false, minutes: 0.5 }, { input: false, minutes: 1441 },
    { input: false, minutes: -5 }, { input: false, minutes: NaN }, { input: false, minutes: Infinity },
    { input: false, minutes: "5" }, { input: false, minutes: 1.001 }, { input: false, minutes: null },
    { input: true, seconds: 30 }, { input: true, shareWithModel: false },
  ]) await assert.rejects(screen.enable(access), { code: "InvalidInput" }, JSON.stringify(access));
  assert.equal(sent.length, 0);
});

test("status and disable are typed", async () => {
  const { screen, sent } = calls(present, (request) => request.action === "status"
    ? { enabled: true, control: true, remaining_seconds: 42, scope: "primary_display", stop_shortcut: "Ctrl+Alt+Escape" }
    : { enabled: false });
  assert.deepEqual(await screen.status(), { enabled: true, input: true, forSession: false, secondsLeft: 42, paused: false, apps: [] });
  // Access kept for the session is asked for by name and reported back.
  const kept = calls(present, (request) => ({ enabled: true, control: false, consent: request.scope, remaining_seconds: 60 }));
  assert.equal((await kept.screen.enable({ input: false, forSession: true })).forSession, true);
  assert.equal((await kept.screen.enable({ input: false, forSession: false })).forSession, false);
  assert.deepEqual(kept.sent.map((m) => m.request.scope), ["session", "turn"]);
  await assert.rejects(kept.screen.enable({ input: false, forSession: "yes" }), { code: "InvalidInput" });
  assert.equal(await screen.disable(), undefined);
  assert.deepEqual(sent, [
    { tool: "computer.use", request: { action: "status" } },
    { tool: "computer.use", request: { action: "disable" } },
  ]);
  for (const [answer, expected] of [
    [{ enabled: false, reason: "emergency_stop" }, { enabled: false, input: false, forSession: false, paused: false, apps: [], offReason: "emergency_stop" }],
    [{ enabled: false }, { enabled: false, input: false, forSession: false, paused: false, apps: [], offReason: "not_enabled" }],
    // An ended grant never reports input, whatever else the answer holds.
    [{ enabled: false, control: true, remaining_seconds: 9 }, { enabled: false, input: false, forSession: false, paused: false, apps: [], offReason: "not_enabled" }],
  ]) assert.deepEqual(await calls(present, () => answer).screen.status(), expected);
  for (const broken of [null, undefined, {}, "enabled", { enabled: "yes" }, { enabled: true }, { enabled: true, control: true }, { enabled: true, control: "yes", remaining_seconds: 5 }, { enabled: true, control: true, remaining_seconds: -1 }, { enabled: true, control: true, remaining_seconds: 1.5 }])
    await assert.rejects(calls(present, () => broken).screen.status(), { code: "Protocol" }, JSON.stringify(broken));
});

test("allowed apps, the app question and its answer, pause and resume are typed", async () => {
  const path = "c:\\\\users\\\\priya\\\\tool.exe";
  const { screen, sent } = calls(present, (request) => request.action === "hold" ? { paused: true } : request.action === "release" ? { paused: false }
    : { enabled: true, control: true, remaining_seconds: 60, paused: request.action === "status", apps: request.apps ?? [path],
      ...(request.action === "status" ? { app_request: { app: path, name: "tool.exe" } } : {}) });
  assert.deepEqual((await screen.enable({ input: true, apps: [path] })).apps, [path]);
  assert.deepEqual(await screen.status(), { enabled: true, input: true, forSession: false, secondsLeft: 60, paused: true, apps: [path], appRequest: { app: path, name: "tool.exe" } });
  const answered = await screen.answerApp(path, true);
  assert.equal(answered.paused, false);
  assert.equal(answered.appRequest, undefined);
  assert.equal(await screen.pause(), undefined);
  assert.equal(await screen.resume(), undefined);
  assert.deepEqual(sent.map((m) => m.request), [
    { action: "enable", share_with_model: true, allow_input: true, duration_seconds: 300, scope: "turn", apps: [path] },
    { action: "status" },
    { action: "answer_app", app: path, allow: true },
    { action: "hold" },
    { action: "release" },
  ]);
  // Nothing unclear is sent, and a status with a broken question drops the question.
  const before = sent.length;
  for (const apps of ["tool.exe", [1], [""], Array(257).fill("a"), ["a".repeat(1025)]])
    await assert.rejects(screen.enable({ input: true, apps }), { code: "InvalidInput" }, JSON.stringify(apps).slice(0, 40));
  for (const [app, allow] of [[undefined, true], ["", true], [path, "yes"], [path, undefined], [7, false]])
    await assert.rejects(screen.answerApp(app, allow), { code: "InvalidInput" });
  assert.equal(sent.length, before);
  const broken = calls(present, () => ({ enabled: true, control: true, remaining_seconds: 5, paused: "yes", apps: [path, 3, null], app_request: { app: path } }));
  assert.deepEqual(await broken.screen.status(), { enabled: true, input: true, forSession: false, secondsLeft: 5, paused: false, apps: [path] });
});

test("a harness without the tool, or on another system, is never asked", async () => {
  for (const capabilities of [{}, { computer_use: true }, { computer_use: null }, { computer_use: "computer.use" }, { computer_use: { tool: "other.tool", platform: "windows" } }, { computer_use: { platform: "windows" } }]) {
    const { screen, sent } = calls(capabilities);
    await assert.rejects(screen.enable({ input: false }), reason("not_available"));
    await assert.rejects(screen.status(), reason("not_available"));
    await assert.rejects(screen.disable(), (error) => reason("not_available")(error) && error.code === "Setup");
    assert.equal(sent.length, 0, JSON.stringify(capabilities));
  }
  for (const platform of [null, undefined, false, 1]) {
    const { screen, sent } = calls({ computer_use: { tool: "computer.use", platform } });
    await assert.rejects(screen.enable({ input: true }), (error) => reason("unsupported_platform")(error) && error.code === "Setup");
    await assert.rejects(screen.status(), reason("unsupported_platform"));
    assert.equal(sent.length, 0);
  }
});

test("the harness's refusals are typed and other failures pass through", async () => {
  await assert.rejects(calls(present, refusal("computer_busy: Stop screen access in the other conversation first")).screen.enable({ input: false }),
    (error) => reason("busy")(error) && error.code === "InvalidInput");
  await assert.rejects(calls(present, refusal("tool_not_available: Tool not available to this coworker")).screen.status(), reason("tool_not_listed"));
  await assert.rejects(calls(present, refusal("unsupported_platform: Computer use requires Windows")).screen.enable({ input: false }), reason("unsupported_platform"));
  const other = new HarnessError("InvalidInput", "invalid_control: Expected object");
  await assert.rejects(calls(present, () => { throw other; }).screen.status(), (error) => error === other);
  // Only a refusal counts: the same words from any other failure are not trusted.
  const remote = new HarnessError("Remote", "computer_busy: not a refusal");
  await assert.rejects(calls(present, () => { throw remote; }).screen.status(), (error) => error === remote && !(error instanceof ComputerUseError));
  const lost = new HarnessError("OutcomeUnknown", "lost");
  await assert.rejects(calls(present, () => { throw lost; }).screen.disable(), (error) => error === lost);
});

const host = process.env.OW_TS_COMPUTER_HOST;
const windows = process.platform === "win32";
async function start(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), "ow-computer-ts-"));
  await mkdir(join(root, "work"));
  const h = await Harness.start({ executable: host, stateDir: join(root, "state"), sandbox: "off", scripted: true, ...extra });
  t.after(async () => {
    await h.shutdown().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  });
  const agent = (name, tools) => h.createAgent({ name, instructions: "Use the screen when allowed.", tools, planning: false, memory: false, scheduling: false, approvals: { mode: "never" }, ...(extra.scripted === false ? { defaultModel: { provider: "Fixture", name: "fixture" } } : {}) });
  const session = (a) => a.newSession({ workspace: join(root, "work"), scratch: false });
  return { h, agent, session };
}

test("the standard engine grants, reads, changes and ends access", { skip: !host || !windows, timeout: 120000 }, async (t) => {
  const { h, agent, session } = await start(t);
  assert.deepEqual(h.capabilities.computer_use, { tool: "computer.use", platform: "windows" });
  const withTool = agent("desk", ["computer.use"]);
  const first = await session(withTool);
  const second = await session(withTool);
  const screen = first.computerUse;
  assert.deepEqual(await screen.status(), { enabled: false, input: false, forSession: false, paused: false, apps: [], offReason: "not_enabled" });

  const view = await screen.enable({ input: false });
  assert.equal(view.enabled, true);
  assert.equal(view.input, false);
  assert.ok(view.secondsLeft >= 290 && view.secondsLeft <= 300, JSON.stringify(view));

  await assert.rejects(second.computerUse.enable({ input: false }), reason("busy"));
  await assert.rejects(second.computerUse.enable({ input: true }), reason("busy"));
  assert.equal((await second.computerUse.status()).enabled, false);
  await second.computerUse.disable();
  assert.equal((await screen.status()).enabled, true);

  const control = await screen.enable({ input: true, minutes: 1 });
  assert.equal(control.input, true);
  assert.ok(control.secondsLeft <= 60);
  await assert.rejects(screen.enable({ input: false, minutes: 0.5 }), { code: "InvalidInput" });
  assert.equal((await screen.status()).input, true);

  await screen.disable();
  await screen.disable();
  assert.deepEqual(await screen.status(), { enabled: false, input: false, forSession: false, paused: false, apps: [], offReason: "stopped" });
  assert.equal((await second.computerUse.enable({ input: false })).enabled, true);
});

test("the standard engine refuses an agent that does not list the tool", { skip: !host, timeout: 120000 }, async (t) => {
  const { agent, session } = await start(t);
  const plain = await session(agent("plain", []));
  if (!windows) return assert.rejects(plain.computerUse.status(), reason("unsupported_platform"));
  await assert.rejects(plain.computerUse.enable({ input: false }), reason("tool_not_listed"));
  await assert.rejects(plain.computerUse.status(), reason("tool_not_listed"));
  await assert.rejects(plain.computerUse.disable(), reason("tool_not_listed"));
});

test("the example grants, ends and reports access without a model", { skip: !host || !windows, timeout: 120000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "ow-computer-example-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}));
  const example = fileURLToPath(new URL("../examples/computer-use.mjs", import.meta.url));
  const child = spawn(process.execPath, [example], { cwd, env: { ...process.env, OPENWORKER_BIN: host, OW_EXAMPLE_SCRIPTED: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(code, 0, output);
  assert.match(output, /granted: \{\s+enabled: true,\s+input: false,\s+forSession: false,\s+secondsLeft: \d+,\s+paused: false,\s+apps: \[\]\s+\}/);
  assert.match(output, /now: \{\s+enabled: false,\s+input: false,\s+forSession: false,\s+paused: false,\s+apps: \[\],\s+offReason: 'stopped'\s+\}/);
});

/** The words of a tool result. Before OPE-479 a screenshot result is a list of parts, not a string. */
const words = (message) => typeof message.content === "string" ? message.content
  : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");

test("a screenshot reaches the model, input stays off, and access ends with the turn",
  { skip: !host || !windows || !process.env.OW_TS_COMPUTER_FIXTURE, timeout: 180000 }, async (t) => {
    // The stand-in model: observe, then try to type, then answer in text. A later
    // turn hands it its steps, each given the tool results so far.
    const requests = [];
    let script = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      const name = body.tools?.map((tool) => tool.function?.name).find((n) => n?.includes("computer")) ?? "computer__use";
      const results = body.messages.filter((m) => m.role === "tool").map(words);
      const assistantTurns = body.messages.filter((m) => m.role === "assistant").length;
      const step = script.length ? script.shift()(results)
        : requests.length > 3 ? undefined
        : assistantTurns === 0 ? { action: "observe" }
        : assistantTurns === 1 ? { action: "type", observation_id: /obs_[0-9a-f]{32}/.exec(results.at(-1))?.[0] ?? "obs_" + "0".repeat(32), text: "must not arrive" }
        : undefined;
      const delta = step
        ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(step) } }] }
        : { content: "Done." };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: step ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const { h, agent, session } = await start(t, { scripted: false });
    await h.setModelProvider({ name: "Fixture", api: "chat-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, credentials: { apiKey: "synthetic-fixture-key", storage: "memory" } });
    const desk = await session(agent("desk", ["computer.use"]));

    const window = spawn(process.env.OW_TS_COMPUTER_FIXTURE, { stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => { try { window.stdin.write("exit\n"); } catch {} window.kill(); });
    const lines = createInterface({ input: window.stdout })[Symbol.asyncIterator]();
    const ask = async (command) => {
      if (command) window.stdin.write(command + "\n");
      return JSON.parse((await lines.next()).value);
    };
    await ask();
    let front = false;
    for (let n = 0; n < 20 && !front; n++) {
      front = (await ask("focus")).focused === true;
      if (!front) await delay(1000);
    }
    assert.ok(front, "the test window never came to the front");

    const images = (body) => body.messages.flatMap((m) => Array.isArray(m.content) ? m.content.filter((part) => part.type === "image_url").map(() => m.role) : []);
    assert.equal((await desk.computerUse.enable({ input: false, minutes: 2 })).input, false);
    const run = await (await desk.send("Look at the screen.")).result();
    assert.equal(run.status, "completed", JSON.stringify(run));
    assert.equal(requests.length, 3);
    assert.deepEqual(images(requests[0]), []);
    // Exactly one screenshot. With the tool-image fix (OPE-479) it sits in a user message after the
    // tool result, the only place Chat Completions providers accept it; set OW_TS_TOOL_IMAGE_ROLE=user
    // to require that. The shape itself is tested in the runtime.
    assert.equal(images(requests[1]).length, 1);
    if (process.env.OW_TS_TOOL_IMAGE_ROLE) assert.deepEqual(images(requests[1]), [process.env.OW_TS_TOOL_IMAGE_ROLE]);
    const observed = requests[1].messages.find((m) => Array.isArray(m.content) && m.content.some((part) => part.type === "image_url"));
    assert.match(observed.content.find((part) => part.type === "image_url").image_url.url, /^data:image\/jpeg;base64,\/9j\//);
    const results = requests[2].messages.filter((m) => m.role === "tool").map(words);
    assert.match(results[0], /obs_[0-9a-f]{32}/);
    // View only: the typing was refused and nothing reached the window.
    assert.match(results[1], /input_disabled/);
    assert.deepEqual(await ask("read"), { text: "" });

    assert.deepEqual(await desk.computerUse.status(), { enabled: false, input: false, forSession: false, paused: false, apps: [], offReason: "task_finished" });
    const later = await (await desk.send("Say hello.")).result();
    assert.equal(later.status, "completed");
    assert.deepEqual(images(requests.at(-1)), [], "a screenshot was sent after access ended");

    // Control. The first typing waits for the person; the application answers
    // for them, and the agent has to look again before anything is typed.
    const observe = () => ({ action: "observe" });
    const type = (text) => (results) => ({ action: "type", observation_id: /obs_[0-9a-f]{32}/.exec(results.findLast((r) => /obs_/.test(r)))?.[0], text });
    const lastResult = () => requests.at(-1).messages.filter((m) => m.role === "tool").map(words).at(-1);
    assert.equal((await ask("focus")).focused, true);
    script = [observe, type("typed from TypeScript"), observe, type("typed from TypeScript")];
    assert.deepEqual((await desk.computerUse.enable({ input: true, minutes: 2 })).apps, []);
    const turn = desk.send("Type into the window.");
    let request;
    for (let n = 0; n < 150 && !request; n++) {
      const now = await desk.computerUse.status();
      request = now.appRequest;
      if (request) assert.equal(now.paused, true);
      else await delay(100);
    }
    assert.match(request?.name ?? "", /^fixture\.exe$/i);
    assert.equal(request.app, request.app.toLowerCase());
    assert.deepEqual(await ask("read"), { text: "" });
    await desk.computerUse.answerApp(request.app, true);
    assert.equal((await (await turn).result()).status, "completed");
    assert.equal(script.length, 0);
    assert.match(lastResult(), /"input_dispatched":true/);
    assert.deepEqual(await ask("read"), { text: "typed from TypeScript" });

    // A program allowed earlier comes with the grant, and input stops while the
    // application has a question of its own on the screen.
    assert.equal((await ask("focus")).focused, true);
    assert.deepEqual((await desk.computerUse.enable({ input: true, minutes: 2, apps: [request.app] })).apps, [request.app]);
    await desk.computerUse.pause();
    assert.equal((await desk.computerUse.status()).paused, true);
    script = [observe, type(" must wait")];
    assert.equal((await (await desk.send("Type more.")).result()).status, "completed");
    assert.match(lastResult(), /waiting_for_person/);
    assert.deepEqual(await ask("read"), { text: "typed from TypeScript" });
    await desk.computerUse.resume();
    assert.equal((await ask("focus")).focused, true);
    await desk.computerUse.enable({ input: true, minutes: 2, apps: [request.app] });
    script = [observe, type(" twice")];
    assert.equal((await (await desk.send("Type more.")).result()).status, "completed");
    assert.match(lastResult(), /"input_dispatched":true/);
    assert.equal((await desk.computerUse.status()).appRequest, undefined);
    assert.deepEqual(await ask("read"), { text: "typed from TypeScript twice" });
  });
