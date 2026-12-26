import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UsageError, loadConfig } from "../dist/config.js";
import { cli, sandbox, skipWithoutHost, until } from "./helpers.mjs";
import { CliTeam } from "../dist/team.js";
import { CONFIRM_WAIT_MS, openMailroomView } from "../dist/ui.js";
import { SessionTrace } from "../dist/trace.js";
import { Mailroom } from "@openworkerai/harness-sdk";
import { PassThrough, Writable } from "node:stream";
import { Prompter } from "../dist/prompter.js";
import { shortTool } from "../dist/events.js";
import { toolLine } from "../dist/render.js";
import {
  SESSION_MINUTES, TURN_MINUTES, computerUseUnavailable, consentChoices, consentLines, grantFor,
  AllowedApps, AppQuestion, appChoices, appQuestionLines,
  parseComputerUse, screenIndicator, screenKeptIndicator, screenStatusLine, computerUseRoles, roleWithoutComputerUse, screenCallRefused, screenRequestLine,
} from "../dist/computer-use.js";

test("computer use can be switched on for some roles only", async (t) => {
  assert.deepEqual(computerUseRoles("lead, researcher,lead", "--computer-use-roles"), ["lead", "researcher"]);
  assert.deepEqual(computerUseRoles(["worker"], "config"), ["worker"]);
  for (const bad of ["", "Lead", "lead,,qa", "1qa", "a b", [], [1], "lead;rm", 5, null, {}])
    assert.throws(() => computerUseRoles(bad, "--computer-use-roles"), /--computer-use-roles must list role names/, JSON.stringify(bad));
  // No list means every role.
  assert.equal(roleWithoutComputerUse("lead"), undefined);
  assert.equal(roleWithoutComputerUse("researcher", ["lead", "researcher"]), undefined);
  assert.equal(roleWithoutComputerUse("lead", ["researcher"]), "Computer use is not switched on for the Lead. It is on for: researcher.");
  assert.equal(roleWithoutComputerUse("verifier", ["lead", "researcher"]),
    'Computer use is not switched on for the role "verifier". It is on for: lead, researcher.');
  // The choice made for one agent on the Board comes before the role switch.
  assert.equal(roleWithoutComputerUse("verifier", ["lead"], true), undefined);
  assert.equal(roleWithoutComputerUse("researcher", ["researcher"], false), "Computer use is switched off for this agent. It was added on the Board without it.");
  assert.match(roleWithoutComputerUse("researcher", undefined, false), /switched off for this agent/);

  const f = await sandbox(t);
  await writeFile(join(f.home, "config.json"), JSON.stringify({ computerUseRoles: ["researcher", "researcher"] }));
  assert.deepEqual(loadConfig(f.home).computerUseRoles, ["researcher"]);
  await writeFile(join(f.home, "config.json"), JSON.stringify({ computerUseRoles: "everyone!" }));
  assert.throws(() => loadConfig(f.home), /computerUseRoles must list role names/);
});

test("the activity line says what a screen action does", () => {
  assert.equal(shortTool("computer.use"), "computer_use");
  assert.equal(shortTool("computer__use"), "computer_use");
  const line = (args) => toolLine(shortTool("computer.use"), args);
  assert.equal(line({ action: "observe" }), "Look at the screen");
  assert.equal(line({ action: "click", observation_id: "obs_1", x: 40, y: 7 }), "Click on the screen at 40, 7");
  assert.equal(line({ action: "type", observation_id: "obs_1", text: "hello" }), 'Type on the screen: "hello"');
  assert.equal(line({ action: "scroll", observation_id: "obs_1", direction: "down", amount: 3 }), "Scroll the screen down");
  assert.equal(line({ action: "keypress", observation_id: "obs_1", keys: ["CTRL", "S"] }), "Press CTRL+S on the screen");
  assert.equal(line({}), "Use the screen");
});

test("a refused screen call is recognised, and nothing else is", () => {
  const failed = { result: { isError: true } }, denied = { executed: false }, fine = { executed: true, result: { isError: false } };
  assert.equal(screenCallRefused("computer.use", true, failed), true);
  assert.equal(screenCallRefused("computer__use", true, denied), true);
  assert.equal(screenCallRefused("computer.use", true, fine), false);
  assert.equal(screenCallRefused("computer.use", false, failed), false); // only a finished call counts
  assert.equal(screenCallRefused("coding__run_shell", true, failed), false);
  assert.equal(screenCallRefused(undefined, true, failed), false);
  assert.equal(screenCallRefused("computer.use", true, null), false);
  assert.equal(screenRequestLine("ada"), "ada asks for the screen: /computer-use view ada or /computer-use control ada");
});

test("the command names view or control, an optional time and an optional worker", () => {
  assert.deepEqual(parseComputerUse(""), { action: "status" });
  assert.deepEqual(parseComputerUse(" status "), { action: "status" });
  assert.deepEqual(parseComputerUse("off"), { action: "off" });
  assert.deepEqual(parseComputerUse("off ada"), { action: "off", worker: "ada" });
  assert.deepEqual(parseComputerUse("view"), { action: "enable", input: false });
  assert.deepEqual(parseComputerUse("control"), { action: "enable", input: true });
  assert.deepEqual(parseComputerUse("view 10"), { action: "enable", input: false, minutes: 10 });
  assert.deepEqual(parseComputerUse("control  30  ada"), { action: "enable", input: true, minutes: 30, worker: "ada" });
  assert.deepEqual(parseComputerUse("control ada"), { action: "enable", input: true, worker: "ada" });
  // "lead" names the Lead, as leaving the name out does.
  assert.deepEqual(parseComputerUse("control lead"), { action: "enable", input: true });
  assert.deepEqual(parseComputerUse("view 10 Lead"), { action: "enable", input: false, minutes: 10 });
  assert.deepEqual(parseComputerUse("off lead"), { action: "off", lead: true });
  // A name alone gets the two commands for it, not the general usage line.
  assert.throws(() => parseComputerUse("lead"), /Say what lead may do: \/computer-use view lead .* \/computer-use control lead/);
  assert.throws(() => parseComputerUse("ada"), /\/computer-use control ada/);
  assert.deepEqual(parseComputerUse("view 1440"), { action: "enable", input: false, minutes: 1440 });
  // Nothing is guessed: a wrong word, an extra word or a time out of range is refused.
  for (const bad of ["on", "enable", "View", "status now", "off a b", "view 0", "view 1441", "view 5 6", "view ada 5", "view ada bob", "control 1.5", "control -5 ada x"])
    assert.throws(() => parseComputerUse(bad), UsageError, bad);
});

test("it is offered only where an agent on this engine can reach this screen", () => {
  const here = { platform: "win32", capable: true };
  assert.equal(computerUseUnavailable(here), undefined);
  assert.match(computerUseUnavailable({ ...here, platform: "linux" }), /Windows only/);
  assert.match(computerUseUnavailable({ ...here, platform: "darwin" }), /Windows only/);
  assert.match(computerUseUnavailable({ ...here, openshell: true }), /OpenShell/);
  assert.match(computerUseUnavailable({ ...here, externalRuntime: true }), /OpenWorker engine/);
  assert.match(computerUseUnavailable({ ...here, serving: true }), /owteams serve/);
  assert.match(computerUseUnavailable({ ...here, capable: false }), /does not provide/);
});

test("the consent question says what view and control each mean", () => {
  const view = consentLines("lead", false).join("\n");
  assert.match(view, /The agent "lead" wants to view your computer/);
  assert.match(view, /pictures of your main screen/);
  assert.match(view, /model provider/);
  assert.match(view, /such as email or chats/);
  assert.match(view, /cannot click or type/);
  assert.match(view, /Ctrl\+Alt\+Escape/);
  // A person choosing view only is not shown warnings about things that cannot happen.
  for (const absent of [/terminal/, /paste/, /cannot be undone/, /before each click/]) assert.doesNotMatch(view, absent);

  const control = consentLines("ada", true).join("\n");
  assert.match(control, /The agent "ada" wants to control your computer/);
  for (const present of [/pictures of your main screen/, /model provider/, /Start menu, the taskbar and the desktop/,
    /each program you allow: you are asked once/, /paste whatever you last copied/, /done as you/,
    /cannot use a terminal, the Run box or a code editor with a terminal/,
    /cannot click or type while a question is waiting for your answer/,
    /cannot be undone/, /can mislead it/, /Inside a program you allowed, it will not ask before each click or keystroke/, /Ctrl\+Alt\+Escape/])
    assert.match(control, present);
  // It no longer says the agent can use anything, or a terminal.
  for (const absent of [/anywhere you can/, /any program/, /It cannot click or type\./]) assert.doesNotMatch(control, absent);
});

test("the answers are this turn, this session or deny, each with its own time", () => {
  assert.deepEqual(consentChoices().map((c) => c.answer), ["turn", "session", "deny"]);
  assert.match(consentChoices()[0].label, new RegExp(`this turn \\(at most ${TURN_MINUTES} minutes\\)`));
  assert.match(consentChoices()[1].label, new RegExp(`this session \\(at most ${SESSION_MINUTES} minutes\\)`));
  assert.match(consentChoices(1)[0].label, /at most 1 minute\)/);
  assert.match(consentChoices(90)[1].label, /at most 90 minutes\)/);

  assert.equal(grantFor({ input: true }, "deny"), undefined);
  assert.deepEqual(grantFor({ input: false }, "turn"), { input: false, minutes: TURN_MINUTES, forSession: false });
  assert.deepEqual(grantFor({ input: true }, "session"), { input: true, minutes: SESSION_MINUTES, forSession: true });
  // A time the person named is used for either answer.
  assert.deepEqual(grantFor({ input: true, minutes: 20 }, "turn"), { input: true, minutes: 20, forSession: false });
  assert.deepEqual(grantFor({ input: false, minutes: 20 }, "session"), { input: false, minutes: 20, forSession: true });
});

test("the footer and the status line say who holds the screen and how", () => {
  assert.equal(screenIndicator("lead", { enabled: false, input: false, offReason: "stopped" }), "");
  assert.equal(screenIndicator("lead", { enabled: true, input: false, forSession: false, secondsLeft: 42 }),
    "Screen: lead can view this turn · 42s left · Ctrl+Alt+Esc stops");
  assert.equal(screenIndicator("ada", { enabled: true, input: true, forSession: true, secondsLeft: 3000 }),
    "Screen: ada can control this session · 50 min 00s left · Ctrl+Alt+Esc stops");
  assert.equal(screenIndicator("ada", { enabled: true, input: true }), "Screen: ada can control this turn · Ctrl+Alt+Esc stops");
  assert.equal(screenStatusLine("lead", { enabled: true, input: false, secondsLeft: 300 }),
    "Screen: lead can view this turn · 5 min 00s left · Ctrl+Alt+Esc stops");
  assert.equal(screenStatusLine("ada", { enabled: false, input: true, forSession: true, offReason: "next_task" }),
    "Screen: ada · can control from its next task (this session)");
  for (const [reason, words] of [["not_enabled", "off"], ["stopped", "off (stopped)"], ["expired", "off (time ran out)"],
    ["task_finished", "off (the turn that used it finished)"], ["task_failed", "off (the turn failed)"],
    ["emergency_stop", "off (stopped with Ctrl+Alt+Escape)"], ["screen_locked", "off (the screen was locked)"],
    ["computer_slept", "off (the computer slept)"], ["something_new", "off"]])
    assert.equal(screenStatusLine("lead", { enabled: false, input: false, offReason: reason }), `Screen: lead · ${words}`);
  assert.equal(screenStatusLine("lead", { enabled: false, input: false }), "Screen: lead · off");
  // While the person is asked something, the footer says why nothing moves.
  assert.equal(screenIndicator("ada", { enabled: true, input: true, secondsLeft: 9, paused: true }),
    "Screen: ada can control this turn · paused for your answer · 9s left · Ctrl+Alt+Esc stops");
  assert.equal(screenIndicator("ada", { enabled: true, input: true, secondsLeft: 9, paused: true, appRequest: { app: "c:\\w\\notepad.exe", name: "notepad.exe" } }),
    "Screen: ada can control this turn · paused: asks to use notepad.exe · 9s left · Ctrl+Alt+Esc stops");
  // Between a worker's tasks nobody holds the screen; the footer still says what was given and for how long.
  assert.equal(screenKeptIndicator("ada", true, true, 540),
    "Screen: ada can control from its next task (this session) · 9 min 00s left · /computer-use off ada ends it");
  assert.equal(screenKeptIndicator("ada", false, false, -3), "Screen: ada can view from its next task · 0s left · /computer-use off ada ends it");
  // Several agents may have access; the footer says which one is on the screen and which waits.
  assert.match(screenIndicator("ada", { enabled: true, input: true, forSession: true, using: true, secondsLeft: 60 }), /^Screen: ada can control this session · using the screen now · /);
  assert.match(screenIndicator("bob", { enabled: true, input: false, forSession: true, waiting: true, secondsLeft: 60 }), /^Screen: bob can view this session · waiting for the screen · /);
  // View-only access is never paused: it cannot click.
  assert.equal(screenIndicator("ada", { enabled: true, input: false, secondsLeft: 9, paused: true }),
    "Screen: ada can view this turn · 9s left · Ctrl+Alt+Esc stops");
});

test("each program is asked for once: this session, always or deny", async (t) => {
  const request = { app: "c:\\windows\\system32\\notepad.exe", name: "notepad.exe" };
  const lines = appQuestionLines("ada", request).join("\n");
  assert.match(lines, /The agent "ada" wants to click and type in notepad\.exe/);
  // The full path is shown: two programs can share a file name.
  assert.match(lines, /c:\\windows\\system32\\notepad\.exe/);
  assert.match(lines, /paused: nothing is clicked or typed until you answer/);
  assert.deepEqual(appChoices("notepad.exe").map((c) => c.answer), ["session", "always", "deny"]);
  assert.deepEqual(appChoices("notepad.exe").map((c) => c.label),
    ["Allow notepad.exe for this session", "Always allow notepad.exe", "Deny"]);

  const f = await sandbox(t);
  const file = join(f.home, "computer-use-apps.json");
  const apps = new AllowedApps(f.home);
  assert.deepEqual(apps.list(), []);
  apps.allow(request.app, false);
  assert.deepEqual(apps.list(), [request.app]);
  // "This session" is not written down: a new session asks again.
  assert.deepEqual(new AllowedApps(f.home).list(), []);
  apps.allow("c:\\tools\\calc.exe", true);
  apps.allow("c:\\tools\\calc.exe", true);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { apps: ["c:\\tools\\calc.exe"] });
  assert.deepEqual(new AllowedApps(f.home).list(), ["c:\\tools\\calc.exe"]);
  assert.deepEqual(apps.list().sort(), ["c:\\tools\\calc.exe", request.app]);
  // Only what the engine itself reports is kept: a full path in lower case.
  for (const bad of ["", "C:\\Tools\\App.exe", 7, null, "x".repeat(2000)]) apps.allow(bad, true);
  assert.deepEqual(new AllowedApps(f.home).list(), ["c:\\tools\\calc.exe"]);
  // A file that cannot be read, or holds something else, allows nothing.
  for (const text of ["not json", "[]", '{"apps":"all"}', '{"apps":["C:\\\\Upper.exe",5,null]}']) {
    await writeFile(file, text);
    assert.deepEqual(new AllowedApps(f.home).list(), [], text);
  }
  // The engine takes at most 256.
  for (let i = 0; i < 300; i++) apps.allow(`c:\\many\\app${i}.exe`, false);
  assert.equal(apps.list().length, 256);
});

test("while an agent controls the screen, a Board change needs a second step that an agent cannot give", async (t) => {
  let controlled = true, pauses = 0, resumes = 0, revoked = 0, stops = 0;
  const settings = {
    read: () => ({ mode: "ask", editable: true }), change: () => {},
    revoke: () => { revoked++; return true; },
    stopScreen: async () => { stops++; },
    pauseScreen: async () => controlled ? (pauses++, async () => { resumes++; }) : undefined,
  };
  const view = await openMailroomView(new Mailroom([]), new SessionTrace(), undefined, undefined, () => "s_lead",
    undefined, undefined, settings);
  t.after(() => view.close());
  const origin = new URL(view.url).origin;
  const post = (path, body, confirm) => fetch(view.url + path, { method: "POST", body: JSON.stringify(body),
    headers: { Origin: origin, "Content-Type": "application/json", "X-OpenWorker-Write": view.writeKey, ...(confirm ? { "X-OpenWorker-Confirm": confirm } : {}) } });
  const revoke = (id, confirm) => post("api/approval-grants/revoke", { id }, confirm);

  // The first step changes nothing, pauses every agent and hands back a one-time token.
  const first = await revoke("g1");
  assert.equal(first.status, 428);
  const asked = await first.json();
  assert.match(asked.error, /An agent is using your computer and is paused/);
  assert.equal(asked.waitMs, CONFIRM_WAIT_MS);
  assert.deepEqual([pauses, resumes, revoked], [1, 0, 0]);
  // Given at once it is refused, as keys an agent had already sent would be: a new token replaces it.
  const early = await revoke("g1", asked.confirm);
  assert.equal(early.status, 428);
  const again = await early.json();
  assert.notEqual(again.confirm, asked.confirm);
  assert.deepEqual([pauses, resumes, revoked], [2, 1, 0]);
  await new Promise((done) => setTimeout(done, CONFIRM_WAIT_MS + 50));
  // The old token is dead, and a token belongs to one change only.
  assert.equal((await revoke("g1", asked.confirm)).status, 428);
  const third = await (await revoke("g1")).json();
  assert.equal((await revoke("g2", third.confirm)).status, 428);
  assert.equal(revoked, 0);
  await new Promise((done) => setTimeout(done, CONFIRM_WAIT_MS + 50));
  // After the wait the same change with its token goes through, once, and the agents go on.
  const done = await revoke("g1", third.confirm);
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { revoked: true });
  assert.equal(revoked, 1);
  assert.equal((await revoke("g1", third.confirm)).status, 428);
  // Cancel lets the agents go on and changes nothing.
  const before = resumes;
  assert.equal((await revoke("g1", "cancel")).status, 409);
  assert.equal((await revoke("g2", "cancel")).status, 409);
  assert.ok(resumes >= before + 2, `${resumes} ${before}`);
  assert.equal(revoked, 1);
  assert.equal(pauses, resumes, "every pause was ended");
  // Stop is always one step.
  assert.equal((await post("api/screen-access/stop", {})).status, 200);
  assert.equal(stops, 1);
  // With nobody in control, a change is one step again.
  controlled = false;
  assert.equal((await revoke("g3")).status, 200);
  assert.equal(revoked, 2);
  // The page waits before its Confirm button works, and can cancel.
  const script = await (await fetch(view.url + "app.js")).text();
  assert.match(script, /X-OpenWorker-Confirm/);
  assert.match(script, /confirm\.disabled\s*=\s*true/);
  // Closing the Board ends any pause still open.
  controlled = true;
  assert.equal((await revoke("g4")).status, 428);
  await view.close();
  assert.equal(pauses, resumes);
});

test("a worker can be given the screen while it works or ahead of its next task, and loses it when the task ends", async (t) => {
  const f = await sandbox(t);
  const calls = [];
  let enabled = false;
  const access = { enable: async (grant) => { calls.push(["enable", grant]); }, disable: async () => { calls.push(["disable"]); },
    status: async () => ({ enabled, input: false }) };
  let started, finish, journal;
  const running = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { finish = resolve; });
  // Stands in for the worker's conversation on the shared engine.
  const conversation = {
    id: "s_ada", ensureWorkerSession: async () => ({ id: "s_ada" }), cancel: async () => {},
    screen: async () => access, endScreen: async () => { calls.push(["task ended"]); },
    runTurn: async (_prompt, handlers) => { journal = handlers.onJournal; started(); await gate; return { status: "completed", finalOutput: "done" }; },
  };
  const team = new CliTeam([{ name: "ada", open: async () => ({ shared: true, engine: { start: () => conversation } }) }], f.home);
  t.after(() => team.close());
  const room = team.createRoom({ model: { provider: "local", name: "lead" }, mode: "ask" });

  // Nobody is working yet. Access given now waits for ada's next task.
  assert.deepEqual(team.screenWorkers(room), []);
  await assert.rejects(team.workerScreen(room, "bob"), /There is no worker named "bob" on this team\./);
  const idle = await team.workerScreen(room, "ada");
  assert.deepEqual(await idle.status(), { enabled: false, input: false, offReason: "not_enabled" });
  await idle.enable({ input: false, minutes: 5, forSession: false });
  assert.deepEqual(calls, []);
  assert.deepEqual(team.screenWorkers(room), ["ada"]);
  assert.deepEqual(await idle.status(), { enabled: false, input: false, forSession: false, offReason: "next_task" });
  // The Board lists it as waiting, with the time the offer lapses.
  const [kept] = team.screenWaiting(room);
  assert.deepEqual({ ...kept, expiresAt: 0 }, { name: "ada", input: false, forSession: false, expiresAt: 0 });
  assert.ok(kept.expiresAt > Date.now() + 59 * 60_000 && kept.expiresAt <= Date.now() + 60 * 60_000);

  const sent = room.dispatch("ada", "Check the page.", { sessionId: "s_lead", turnId: "turn", callId: "call" }, "ref");
  assert.equal(sent.error, undefined, JSON.stringify(sent));
  await running;
  assert.deepEqual(team.screenWorkers(room), ["ada"]);
  // The task's start used the waiting access, once.
  assert.deepEqual(team.screenWaiting(room), []);
  assert.deepEqual(calls, [["enable", { input: false, minutes: 5, forSession: false, agent: "ada" }]]);
  calls.length = 0;
  assert.deepEqual(await (await team.workerScreen(room, "ada")).status(), { enabled: false, input: false });
  // Another worker's name still reaches nothing.
  await assert.rejects(team.workerScreen(room, "bob"), /no worker named "bob"/);
  assert.deepEqual(calls, []);

  // The worker tries the screen without access: the person is told, once, and only for this worker.
  let notices = 0;
  team.onScreenRequest = () => { notices++; };
  const tried = (data, tool = "computer.use") => journal({ sessionId: "s_ada", event: { type: "tool_call_finished", data },
    summary: { type: "tool_finished", tool, qualifiedName: tool, callId: "c1" } });
  tried({ result: { isError: true } }, "coding__run_shell");
  tried({ executed: true, result: { isError: false } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(team.screenRequests(room), []);
  tried({ result: { isError: true } });
  tried({ executed: false });
  await until(() => team.screenRequests(room).length > 0);
  assert.deepEqual(team.screenRequests(room), ["ada"]);
  assert.equal(notices, 1);
  // Giving it the screen answers the request. A failed call while it holds the screen is not a new one.
  team.clearScreenRequest(room, "ada");
  assert.deepEqual(team.screenRequests(room), []);
  assert.equal(notices, 2);
  enabled = true;
  tried({ result: { isError: true } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(team.screenRequests(room), []);
  enabled = false;
  tried({ result: { isError: true } });
  await until(() => team.screenRequests(room).length > 0);

  finish();
  await until(() => calls.length > 0);
  // The task's end takes the access away, and the worker can no longer be reached.
  assert.deepEqual(calls, [["task ended"]]);
  assert.deepEqual(team.screenWorkers(room), []);
  // A refused worker stops, so its request stays for the person to answer.
  assert.deepEqual(team.screenRequests(room), ["ada"]);
  // Access for the session given now is kept for the next task, and off takes it away.
  const later = await team.workerScreen(room, "ada");
  // From here the team knows which programs the person allowed.
  team.screenApps = () => ["c:\\tools\\calc.exe"];
  await later.enable({ input: true, minutes: 30, forSession: true });
  assert.deepEqual(await later.status(), { enabled: false, input: true, forSession: true, offReason: "next_task" });
  assert.deepEqual(team.screenWorkers(room), ["ada"]);
  await later.disable();
  assert.deepEqual(team.screenWorkers(room), []);
  assert.deepEqual(calls, [["task ended"]]);
});

test("access kept for a worker that cannot start, because another agent holds the screen, becomes a request", async (t) => {
  const f = await sandbox(t);
  let started, finish, journal, tries = 0;
  const running = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { finish = resolve; });
  const access = { enable: async () => { tries++; throw new Error("computer_busy"); }, disable: async () => {}, status: async () => ({ enabled: false, input: false }) };
  const conversation = {
    id: "s_ada", ensureWorkerSession: async () => ({ id: "s_ada" }), cancel: async () => {}, screen: async () => access, endScreen: async () => {},
    runTurn: async (_prompt, handlers) => { journal = handlers.onJournal; started(); await gate; return { status: "completed", finalOutput: "done" }; },
  };
  const team = new CliTeam([{ name: "ada", open: async () => ({ shared: true, engine: { start: () => conversation } }) }], f.home);
  t.after(() => team.close());
  const room = team.createRoom({ model: { provider: "local", name: "lead" }, mode: "ask" });
  await (await team.workerScreen(room, "ada")).enable({ input: false, minutes: 5, forSession: false });
  const sent = room.dispatch("ada", "Check the page.", { sessionId: "s_lead", turnId: "turn", callId: "call" }, "ref");
  assert.equal(sent.error, undefined, JSON.stringify(sent));
  await running; // the task still starts
  assert.equal(tries, 1);
  // What the person gave is not used up by a start that failed: it is there for the next task.
  assert.equal(team.screenWaiting(room).map((kept) => kept.name).join(), "ada");
  assert.deepEqual(team.screenRequests(room), []);
  journal({ sessionId: "s_ada", event: { type: "tool_call_finished", data: { result: { isError: true } } },
    summary: { type: "tool_finished", tool: "computer.use", qualifiedName: "computer.use", callId: "c1" } });
  await until(() => team.screenRequests(room).length > 0);
  assert.deepEqual(team.screenRequests(room), ["ada"]);
  finish();
});

test("the Board shows who holds the screen and can end it, but cannot give it", async (t) => {
  let held = { agent: "worker:ada", name: "ada", input: true, forSession: false, expiresAt: Date.now() + 240_000 };
  let stops = 0;
  let waiting = [{ name: "cy", input: false, forSession: true, expiresAt: Date.now() + 600_000 }];
  const settings = {
    read: () => ({ mode: "ask", editable: true }), change: () => {},
    screen: () => held, screenRequests: () => ["bob"], screenWaiting: () => waiting,
    stopScreen: async (worker) => { if (worker) waiting = waiting.filter((kept) => kept.name !== worker); else { stops++; held = undefined; } },
  };
  const view = await openMailroomView(new Mailroom([]), new SessionTrace(), undefined, undefined, () => "s_lead",
    undefined, undefined, settings);
  t.after(() => view.close());
  const origin = new URL(view.url).origin;
  const snapshot = async () => (await fetch(view.url + "snapshot.json")).json();
  const post = (path, key = view.writeKey, from = origin) => fetch(view.url + path, {
    method: "POST", headers: { Origin: from, "Content-Type": "application/json", "X-OpenWorker-Write": key }, body: "{}" });

  assert.deepEqual((await snapshot()).screenAccess, held);
  assert.deepEqual((await snapshot()).screenRequests, ["bob"]);
  // The page has the badge, and its script has the Stop request and nothing that gives access.
  const page = await (await fetch(view.url)).text(), script = await (await fetch(view.url + "app.js")).text();
  assert.match(page, /id="screen-badge" hidden><\/span>/);
  assert.match(script, /Screen in use/);
  // Every agent that has access is listed: the one on the screen, and the others with their own row.
  assert.match(script, /held\.others/);
  assert.match(script, /is waiting for the screen/);
  assert.match(script, /also has screen access/);
  assert.match(script, /asks for the screen/);
  assert.match(script, /is waiting to use the screen/);
  assert.match(script, /Screen waiting/);
  // Access kept for a worker's next task is shown, and Stop with its name drops only that.
  assert.deepEqual((await snapshot()).screenWaiting, waiting);
  const named = (worker, key = view.writeKey) => fetch(view.url + "api/screen-access/stop", { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "X-OpenWorker-Write": key }, body: JSON.stringify({ worker }) });
  assert.equal((await named("cy", "wrong")).status, 403);
  assert.equal((await named("not a name")).status, 400);
  assert.equal((await named(7)).status, 400);
  assert.equal((await named("cy")).status, 200);
  assert.deepEqual((await snapshot()).screenWaiting, []);
  assert.deepEqual((await snapshot()).screenAccess, held);
  assert.match(script, /api\/screen-access\/stop/);
  // The one other request answers a program question; it gives no access (see the next test).
  assert.doesNotMatch(script, /api\/screen-access\/(?!stop|answer)/);

  // Ending it needs the operator's key and this page's origin.
  assert.equal((await post("api/screen-access/stop", "wrong")).status, 403);
  assert.equal((await post("api/screen-access/stop", view.writeKey, "http://127.0.0.1:1")).status, 403);
  assert.equal(stops, 0);
  const stopped = await post("api/screen-access/stop");
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { stopped: true });
  assert.equal(stops, 1);
  assert.equal((await snapshot()).screenAccess, undefined);
  // There is no request that gives screen access.
  for (const path of ["api/screen-access", "api/screen-access/enable", "api/screen-access/start"])
    assert.equal((await post(path)).status, 404, path);

  // A Board whose terminal cannot end it says so.
  const plain = await openMailroomView(new Mailroom([]), new SessionTrace(), undefined, undefined, () => "s_lead",
    undefined, undefined, { read: () => ({ mode: "ask", editable: true }), change: () => {} });
  t.after(() => plain.close());
  const refused = await fetch(plain.url + "api/screen-access/stop", { method: "POST",
    headers: { Origin: new URL(plain.url).origin, "Content-Type": "application/json", "X-OpenWorker-Write": plain.writeKey }, body: "{}" });
  assert.equal(refused.status, 409);
  assert.equal((await (await fetch(plain.url + "snapshot.json")).json()).screenAccess, undefined);
});

test("a program question is shown on the Board and answered there only through the second step", async (t) => {
  let question = { agent: "ada", program: "Notepad.exe", path: "C:\\Users\\dev\\Notepad.exe" };
  let controlled = true, pauses = 0, resumes = 0, back;
  const answers = [];
  const settings = {
    read: () => ({ mode: "ask", editable: true }), change: () => {},
    pauseScreen: async () => controlled ? (pauses++, async () => { resumes++; }) : undefined,
    screenQuestion: () => question, screenBack: () => back,
    answerApp: async (agent, answer) => {
      if (!question || question.agent !== agent) return false;
      answers.push([agent, answer]); question = undefined; if (answer !== "deny") back = agent;
      return true;
    },
  };
  const view = await openMailroomView(new Mailroom([]), new SessionTrace(), undefined, undefined, () => "s_lead",
    undefined, undefined, settings);
  t.after(() => view.close());
  const origin = new URL(view.url).origin;
  const snapshot = async (key) => (await fetch(view.url + "snapshot.json", key ? { headers: { "X-OpenWorker-Write": key } } : {})).json();
  const answer = (body, confirm, key = view.writeKey) => fetch(view.url + "api/screen-access/answer", { method: "POST", body: JSON.stringify(body),
    headers: { Origin: origin, "Content-Type": "application/json", "X-OpenWorker-Write": key, ...(confirm ? { "X-OpenWorker-Confirm": confirm } : {}) } });

  // A Board that only reads gets the program's name; the one that may answer gets the path too.
  assert.deepEqual((await snapshot()).screenQuestion, { agent: "ada", program: "Notepad.exe" });
  assert.deepEqual((await snapshot(view.writeKey)).screenQuestion, question);
  const page = await (await fetch(view.url)).text(), script = await (await fetch(view.url + "app.js")).text();
  assert.match(page, /id="screen-banner" role="alert" hidden><\/div>/);
  assert.match(script, /is paused\. It asks to click and type in /);
  assert.match(script, /Answer needed/);
  assert.match(script, /has the screen again/);

  // It needs the operator's key, and the first step only pauses and says what will be answered.
  assert.equal((await answer({ agent: "ada", answer: "session" }, undefined, "wrong")).status, 403);
  const first = await answer({ agent: "ada", answer: "always" });
  assert.equal(first.status, 428);
  const asked = await first.json();
  assert.match(asked.error, /^Always allow: Notepad\.exe for ada\. ada stays paused until you confirm\./);
  assert.deepEqual([pauses, resumes, answers.length], [1, 0, 0]);
  // A token given at once, as an agent's keys would give it, is refused.
  assert.equal((await answer({ agent: "ada", answer: "always" }, asked.confirm)).status, 428);
  assert.equal(answers.length, 0);
  // Cancel answers nothing.
  assert.equal((await answer({ agent: "ada", answer: "always" }, "cancel")).status, 409);
  assert.equal(answers.length, 0);
  // Anything but the three answers is refused before it reaches the terminal.
  const second = await (await answer({ agent: "ada", answer: "forever" })).json();
  await new Promise((done) => setTimeout(done, CONFIRM_WAIT_MS + 50));
  assert.equal((await answer({ agent: "ada", answer: "forever" }, second.confirm)).status, 400);
  // The question of another agent is not this one.
  const other = await (await answer({ agent: "bob", answer: "session" })).json();
  assert.match(other.error, /An agent is using your computer and is paused/);
  await new Promise((done) => setTimeout(done, CONFIRM_WAIT_MS + 50));
  assert.equal((await answer({ agent: "bob", answer: "session" }, other.confirm)).status, 409);
  assert.equal(answers.length, 0);
  // After the wait the confirmed answer goes through once, and the Board says the agent goes on.
  const third = await (await answer({ agent: "ada", answer: "session" })).json();
  await new Promise((done) => setTimeout(done, CONFIRM_WAIT_MS + 50));
  const done = await answer({ agent: "ada", answer: "session" }, third.confirm);
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { answered: true });
  assert.deepEqual(answers, [["ada", "session"]]);
  assert.equal(pauses, resumes, "every pause was ended");
  const after = await snapshot(view.writeKey);
  assert.equal(after.screenQuestion, undefined);
  assert.equal(after.screenBack, "ada");
  // With no question open, and with nobody in control, there is nothing to answer.
  const late = await (await answer({ agent: "ada", answer: "session" })).json();
  await new Promise((done) => setTimeout(done, CONFIRM_WAIT_MS + 50));
  assert.equal((await answer({ agent: "ada", answer: "session" }, late.confirm)).status, 409);
  controlled = false;
  question = { agent: "ada", program: "Notepad.exe" };
  assert.equal((await answer({ agent: "ada", answer: "session" })).status, 409);
  assert.deepEqual(answers, [["ada", "session"]]);
});

test("a program question is on the terminal and the Board at once, and an answer on one closes the other", async (t) => {
  // The real terminal menu and the real Board server, wired as the session wires them.
  const input = new PassThrough();
  let shown = "";
  const output = new Writable({ write(chunk, _encoding, done) { shown += chunk; done(); } });
  const term = process.env.TERM;
  process.env.TERM = "xterm-256color";
  const prompter = new Prompter({ input, output, isTTY: true, color: false, interactiveChoices: true });
  t.after(() => { prompter.close(); if (term === undefined) delete process.env.TERM; else process.env.TERM = term; });
  const said = [], settled = [];
  let asked, back;
  const question = new AppQuestion({
    choose: (labels) => prompter.choose(labels, 0),
    closeMenu: () => prompter.withdrawApproval(),
    settle: async (agent, _worker, app, answer) => {
      if (!asked || asked.app !== app) throw new UsageError("not open");
      settled.push([agent, app, answer]); asked = undefined; if (answer !== "deny") back = agent;
    },
    say: (line) => said.push(line),
  });
  const view = await openMailroomView(new Mailroom([]), new SessionTrace(), undefined, undefined, () => "s_lead", undefined, undefined, {
    read: () => ({ mode: "ask", editable: true }), change: () => {},
    pauseScreen: async () => asked ? async () => {} : undefined,
    screenQuestion: () => asked ? { agent: asked.agent, program: asked.name, path: asked.app } : undefined,
    screenBack: () => back,
    answerApp: async (agent, answer) => { if (!asked || asked.agent !== agent) return false; await question.onBoard(asked, answer); return true; },
  });
  t.after(() => view.close());
  const origin = new URL(view.url).origin;
  const board = async () => (await fetch(view.url + "snapshot.json", { headers: { "X-OpenWorker-Write": view.writeKey } })).json();
  const post = (body, confirm) => fetch(view.url + "api/screen-access/answer", { method: "POST", body: JSON.stringify(body),
    headers: { Origin: origin, "Content-Type": "application/json", "X-OpenWorker-Write": view.writeKey, ...(confirm ? { "X-OpenWorker-Confirm": confirm } : {}) } });
  const onBoard = async (body) => {
    const first = await (await post(body)).json();
    await new Promise((done) => setTimeout(done, CONFIRM_WAIT_MS + 50));
    return post(body, first.confirm);
  };
  const ask = () => { asked = { agent: "ada", worker: true, app: "c:\\apps\\notepad.exe", name: "notepad.exe" }; back = undefined; said.length = 0; shown = ""; };
  const menuOpen = () => until(() => /Always allow notepad\.exe/.test(shown));

  // 1. Answered on the Board while the terminal menu is open: the menu closes and the terminal says what was answered.
  ask();
  let terminal = question.onTerminal("ada", true, asked);
  await menuOpen();
  assert.deepEqual((await board()).screenQuestion, { agent: "ada", program: "notepad.exe", path: "c:\\apps\\notepad.exe" });
  assert.equal((await onBoard({ agent: "ada", answer: "always" })).status, 200);
  await terminal; // the menu was closed by the Board, not by a key
  assert.deepEqual(settled, [["ada", "c:\\apps\\notepad.exe", "always"]], "passed on once, not twice");
  assert.deepEqual(said.slice(-2), ["notepad.exe is allowed from now on (answered on the Board).",
    "ada has the screen again. Keep your hands off the keyboard and mouse until it is done. Ctrl+Alt+Escape stops it."]);
  assert.equal((await board()).screenQuestion, undefined);
  // The prompt is free again: the next question's menu takes keys.
  // 2. Answered on the terminal: the Board's question goes away, and a late Board answer is refused.
  ask(); settled.length = 0;
  terminal = question.onTerminal("ada", true, asked);
  await menuOpen();
  assert.equal((await board()).screenQuestion.agent, "ada");
  const lateStep = await (await post({ agent: "ada", answer: "deny" })).json(); // the Board's dialog is open
  input.write("\r"); // Enter on the first choice: allow for this session
  await terminal;
  assert.deepEqual(settled, [["ada", "c:\\apps\\notepad.exe", "session"]]);
  assert.equal(said.at(-2), "notepad.exe is allowed for this session.");
  const after = await board();
  assert.equal(after.screenQuestion, undefined, "gone from the Board");
  assert.equal(after.screenBack, "ada");
  await new Promise((done) => setTimeout(done, CONFIRM_WAIT_MS + 50));
  const late = await post({ agent: "ada", answer: "deny" }, lateStep.confirm);
  assert.equal(late.status, 409);
  assert.match((await late.json()).error, /no longer open/);
  assert.equal(settled.length, 1, "the terminal's answer stands");
  // 3. Denied on the Board while the menu is open: closed, and no hand-back line.
  ask(); settled.length = 0;
  terminal = question.onTerminal("ada", true, asked);
  await menuOpen();
  assert.equal((await onBoard({ agent: "ada", answer: "deny" })).status, 200);
  await terminal;
  assert.equal(said.at(-1), "notepad.exe was not allowed (answered on the Board).");
  assert.equal((await board()).screenBack, undefined);
  // 4. Answered on the Board while the terminal shows no menu (it is busy with something else): one line is printed.
  ask(); settled.length = 0;
  assert.equal((await onBoard({ agent: "ada", answer: "session" })).status, 200);
  assert.deepEqual(said, ["notepad.exe is allowed for this session (answered on the Board).",
    "ada has the screen again. Keep your hands off the keyboard and mouse until it is done. Ctrl+Alt+Escape stops it."]);
  // 5. Escape on the terminal is a no, and the Board's question goes away too.
  ask(); settled.length = 0;
  terminal = question.onTerminal("ada", true, asked);
  await menuOpen();
  input.write("q");
  await terminal;
  assert.deepEqual(settled, [["ada", "c:\\apps\\notepad.exe", "deny"]]);
  assert.equal((await board()).screenQuestion, undefined);
});

const engine = { skip: skipWithoutHost || (process.platform !== "win32" && "Computer use needs Windows"), timeout: 120_000 };
const solo = (s, lines, args = []) => cli(["solo", ...args], { cwd: s.work, env: s.env, input: lines.join("\n") + "\n" });

test("a session: /computer-use needs the opt-in, and piped input can never agree", engine, async (t) => {
  // Without --computer-use the Lead does not list the tool and the command says how to switch it on.
  const off = await solo(await sandbox(t), ["/help", "/computer-use status", "/computer-use view", "/exit"]);
  assert.equal(off.code, 0, off.stderr);
  assert.doesNotMatch(off.stdout, /\/computer-use view\|control/);
  assert.equal(off.stdout.match(/Computer use is off for the Lead\. Start owteams with --computer-use/g)?.length, 2, off.stdout);

  const s = await sandbox(t);
  const on = await solo(s, [
    "/help", "/computer-use", "/computer-use view 10", "/computer-use control", "/computer-use status",
    "/computer-use off", "/computer-use view ada", "/computer-use sideways", "/computer-use view 0", "/exit",
  ], ["--computer-use"]);
  assert.equal(on.code, 0, on.stderr);
  assert.match(on.stdout, /\/computer-use view\|control \[MINUTES\]/);
  // The question is shown in full, then refused because nobody at a terminal answered.
  assert.match(on.stdout, /The agent "OpenWorker" wants to view your computer\./);
  assert.match(on.stdout, /The agent "OpenWorker" wants to control your computer\./);
  assert.match(on.stdout, /each program you allow: you are asked once/);
  assert.equal(on.stdout.match(/Screen access was not given: the answer has to come from a terminal\./g)?.length, 2, on.stdout);
  // So access stayed off throughout.
  assert.equal(on.stdout.match(/Screen: OpenWorker · off/g)?.length, 3, on.stdout);
  assert.doesNotMatch(on.stdout, /can view|can control/);
  // On for another role only: the Lead is refused and nobody is listed.
  const roles = await solo(await sandbox(t), ["/computer-use view", "/computer-use status", "/exit"], ["--computer-use-roles", "researcher"]);
  assert.equal(roles.code, 0, roles.stderr);
  assert.match(roles.stdout, /Computer use is not switched on for the Lead\. It is on for: researcher\./);
  assert.match(roles.stdout, /Screen: off\. No agent that may use it is working\./);
  assert.doesNotMatch(roles.stdout, /wants to view your computer/);
  const bad = await solo(await sandbox(t), ["/exit"], ["--computer-use-roles", "Lead!"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr + bad.stdout, /--computer-use-roles must list role names/);
  // A worker's name needs a team.
  assert.match(on.stdout, /This session has no workers\. Leave out the worker name\./);
  assert.match(on.stdout, /Use \/computer-use view\|control \[MINUTES\] \[WORKER\]/);
  assert.match(on.stdout, /Screen access lasts from 1 to 1440 minutes\./);
});

test("a screenshot the model refused is reported in plain words", async () => {
  const { failureText } = await import("../dist/interactive.js");
  const refused = failureText({ status: "failed", failure: "failed", providerError: { category: "configuration", retryable: false, httpStatus: 404, code: "request_with_tool_image_rejected" } });
  assert.match(refused, /did not accept the screenshot \(HTTP 404\)/);
  assert.match(refused, /model that takes images/);
  // Any other failure keeps its short form.
  assert.equal(failureText({ status: "failed", failure: "failed", providerError: { category: "configuration", retryable: false, httpStatus: 404 } }), "failed, configuration, HTTP 404");
});
