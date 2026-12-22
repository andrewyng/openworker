import { Harness } from "@openworkerai/harness-sdk";
import { projectPaths } from "../dist/config.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { privateBoard, call, cli, jsonLines, plan, sandbox, shell, skipWithoutHost, until } from "./helpers.mjs";

const opts = { skip: skipWithoutHost, timeout: 120_000 };
const write = (path, content) => call("coding__write_file", { path, content });
const ask = call("ask_user", { question: "Which colour?", options: ["red", "blue"] });
/** An interactive session driven through a pipe: each line is what a person would type next. */
const session = (s, lines, args = []) => cli(args, { cwd: s.work, env: s.env, input: lines.join("\n") + "\n" });

const soloSession = (s, lines, args = []) => session(s, lines, ["solo", ...args]);

test("a session: approve once, approve always, refuse", opts, async (t) => {
  const s = await sandbox(t);
  const r = await soloSession(s, [
    plan([write("a.txt", "1"), write("b.txt", "2"), write("c.txt", "3"), shell("echo ran > d.txt")]),
    "y", // a.txt, once
    "a", // b.txt, and every later write in this session
    "maybe", // not an answer: asked again
    "n Avoid writing the generated file", // the shell command
    "/exit",
  ]);
  assert.equal(r.code, 0, r.stderr);
  for (const f of ["a.txt", "b.txt", "c.txt"]) assert.ok(existsSync(join(s.work, f)), f);
  assert.equal(existsSync(join(s.work, "d.txt")), false, "the refused command did not run");
  assert.equal((r.stdout.match(/Allow this\?/g) ?? []).length, 3, "the third write was covered by the session grant");
  assert.match(r.stdout, /Allow this\? Write a\.txt \(1 line\)\n    \+ 1\n/);
  assert.match(r.stdout, /Allow this\? \$ echo ran > d\.txt/);
  assert.match(r.stdout, /Type y, a or n\./);
  assert.match(r.stdout, /● Write c\.txt \(1 line\)\n    \+ 3\n/, "a call that was not on a card shows its content when it runs");
  assert.match(r.stdout, /Session saved\. Continue it with: owteams-cli -s [0-9a-f]{8}/);
});

test("a session: the agent's question takes a number or the exact option, nothing else", opts, async (t) => {
  const s = await sandbox(t);
  const r = await soloSession(s, [plan([ask]), "purple", "7", "2", plan([ask]), "RED", "/exit"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /The agent asks: Which colour\?\n  1\. red\n  2\. blue\n/);
  assert.equal((r.stdout.match(/Type a number from 1 to 2\./g) ?? []).length, 2);
  assert.equal((r.stdout.match(/anthropic\/claude-sonnet-5-5 · /g) ?? []).length, 3, "the banner once, then one line after each of the two turns");
});

test("a session: /help, /status, /new and /sessions", opts, async (t) => {
  const s = await sandbox(t);
  const r = await soloSession(
    s,
    ["/help", "/status", plan([write("one.txt", "1")]), "/status", "/new", plan([write("two.txt", "2")]), "/sessions", "/sessions 2", "/status", "/nope", "/exit"],
    ["--approval-mode", "bypass-approvals"],
  );
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\/sessions\s+List this project's sessions/);
  assert.match(r.stdout, /Session   not started yet/);
  assert.match(r.stdout, /Approvals Bypass approvals/);
  assert.match(r.stdout, /Started a new session\./);
  assert.match(r.stdout, / 1\. [0-9a-f]{8}  TEST_RESOURCE_GRANTS .*just now, 1 turn, current/);
  assert.match(r.stdout, / 2\. [0-9a-f]{8}  TEST_RESOURCE_GRANTS .*just now, 1 turn\n/);
  assert.match(r.stdout, /Session [0-9a-f]{8} · TEST_RESOURCE_GRANTS .* last used just now\n  You: TEST_RESOURCE_GRANTS/);
  assert.match(r.stdout, /Unknown command \/nope\. Type \/help\./);
  const sessions = JSON.parse((await cli(["session", "list", "--format", "json"], { cwd: s.work, env: s.env })).stdout);
  assert.equal(sessions.length, 2);
});

test("a session: /compact summarizes earlier history and keeps the session", opts, async (t) => {
  const s = await sandbox(t);
  const r = await soloSession(s, [
    "/compact", plan([write("before.txt", "1")]), "/compact Preserve the file changes.",
    "/compact", plan([write("after.txt", "2")]), "/exit",
  ], ["--approval-mode", "bypass-approvals"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Compacted this session\./);
  assert.equal((r.stdout.match(/There is no earlier history to compact\./g) ?? []).length, 2);
  assert.equal(await readFile(join(s.work, "after.txt"), "utf8"), "2");
  const result = await cli(["session", "list", "--format", "json"], { cwd: s.work, env: s.env });
  const [saved, ...others] = JSON.parse(result.stdout);
  assert.equal(others.length, 0);
  assert.equal(saved.turns, 2);
});

test("a session: /model and /approvals continue in a copy and keep the original", opts, async (t) => {
  const s = await sandbox(t);
  const r = await soloSession(s, [
    "/model anthropic/claude-haiku-5-5", // before the first message: changed in place
    plan([write("a.txt", "1")]),
    "y",
    "/approvals bypass-approvals", // after: a copy
    plan([write("b.txt", "2")]), // no card now
    "/model",
    "/approvals",
    "/model nope/x",
    "/approvals yolo",
    "/exit",
  ]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Now using anthropic\/claude-haiku-5-5\./);
  assert.match(r.stdout, /Continuing in a copy of this session with approval mode Bypass approvals\. The original is kept\./);
  assert.equal((r.stdout.match(/Allow this\?/g) ?? []).length, 1);
  assert.match(r.stdout, /Model: anthropic\/claude-haiku-5-5/);
  assert.match(r.stdout, /Approval mode: Bypass approvals/);
  assert.match(r.stdout, /\/approvals ask · Ask me/);
  assert.match(r.stdout, /\/approvals auto-approve · Approve for me/);
  assert.match(r.stdout, /AI reviews the agent’s tool calls/);
  assert.match(r.stdout, /Unknown provider "nope"/);
  assert.match(r.stdout, /Unknown mode "yolo"/);
  assert.ok(existsSync(join(s.work, "b.txt")));
  const sessions = JSON.parse((await cli(["session", "list", "--format", "json"], { cwd: s.work, env: s.env })).stdout);
  assert.deepEqual(sessions.map((x) => [x.mode, x.model, !!x.forkedFrom]).sort(), [
    ["ask", "anthropic/claude-haiku-5-5", false],
    ["bypass-approvals", "anthropic/claude-haiku-5-5", true],
  ]);
});

test("a message on the command line starts the first turn", opts, async (t) => {
  const s = await sandbox(t);
  const r = await soloSession(s, ["/exit"], ["--approval-mode", "bypass-approvals", plan([write("first.txt", "1")])]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(existsSync(join(s.work, "first.txt")));
  assert.match(r.stdout, /› TEST_RESOURCE_GRANTS/);
});

test("-c brings a session back with a short recap", opts, async (t) => {
  const s = await sandbox(t);
  await soloSession(s, [plan([write("a.txt", "1")]), "/exit"], ["--approval-mode", "bypass-approvals"]);
  const r = await soloSession(s, [plan([write("b.txt", "2")]), "/status", "/exit"], ["-c"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Session [0-9a-f]{8} · .* · last used just now/);
  assert.match(r.stdout, /Agent: Resource fixture finished/);
  assert.match(r.stdout, /Approvals Bypass approvals/, "the session kept its mode");
  assert.ok(existsSync(join(s.work, "b.txt")), r.stdout + r.stderr);
  const [entry] = JSON.parse((await cli(["session", "list", "--format", "json"], { cwd: s.work, env: s.env })).stdout);
  assert.equal(entry.turns, 2);
});

test("a local Work board lead can inspect its linked worktree after restart", opts, async (t) => {
  const s = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", s.work, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet");
  await writeFile(join(s.work, "tracked.txt"), "initial\n");
  git("add", "tracked.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "Linked worktree fixture");
  const commit = git("rev-parse", "HEAD");
  const first = await session(s, [plan([
    call("coding__git_log", { limit: 1 }),
    write("tracked.txt", "edited in the lead worktree\n"),
  ]), "/exit"], ["--board", "--approval-mode", "bypass-approvals"]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, new RegExp(`└ ${commit} .* Linked worktree fixture`));
  assert.equal(await readFile(join(s.work, "tracked.txt"), "utf8"), "initial\n");

  const resumed = await session(s, [plan([call("coding__git_diff", { path: "tracked.txt" })]), "/exit"], ["-c"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /\+edited in the lead worktree/);
  assert.equal(git("status", "--porcelain"), "");
});

test("a session killed while it waited for approval asks again when reopened", { ...opts, skip: opts.skip || (process.platform === "win32" && "Requires a Unix SIGKILL") }, async (t) => {
  const s = await sandbox(t);
  const first = cli(["solo"], {
    cwd: s.work,
    env: s.env,
    onStdout: (text, child) => {
      if (text.includes("Allow? ") && !child.killedByTest) {
        child.killedByTest = true;
        child.kill("SIGKILL");
      }
    },
  });
  first.child.stdin.write(plan([write("later.txt", "x")]) + "\n");
  const killed = await first;
  assert.equal(killed.signal, "SIGKILL");
  assert.equal(existsSync(join(s.work, "later.txt")), false);
  // Release qualification can supply a second, compatible build for the restart.
  if (process.env.OW_TS_RESUME_TEST_HOST) s.env.OPENWORKER_EXECUTABLE = process.env.OW_TS_RESUME_TEST_HOST;
  const r = await session(s, ["y", "/exit"], ["-c"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /This session was waiting for you\./);
  assert.match(r.stdout, /Allow this\? Write later\.txt/);
  assert.equal(await readFile(join(s.work, "later.txt"), "utf8"), "x");
});

test("an unattended run pauses on a question it cannot answer, and a person answers it later", opts, async (t) => {
  const s = await sandbox(t);
  // Made by a person, so its questions are meant for a person.
  await soloSession(s, [plan([write("a.txt", "1")]), "/exit"], ["--approval-mode", "bypass-approvals"]);
  const paused = await cli(["run", "-c", "--format", "json", plan([ask, write("after.txt", "2")])], { cwd: s.work, env: s.env, input: "" });
  assert.equal(paused.code, 3, paused.stderr);
  const events = jsonLines(paused.stdout);
  assert.equal(events.find((e) => e.type === "question").answeredBy, "nobody");
  assert.equal(events.at(-1).status, "interrupted");
  assert.equal(existsSync(join(s.work, "after.txt")), false);
  const r = await session(s, ["2", "/exit"], ["-c"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /This session was waiting for you\./);
  assert.match(r.stdout, /The agent asks: Which colour\?/);
  assert.ok(existsSync(join(s.work, "after.txt")));
});

test("a session made for unattended runs says so when a person opens it", opts, async (t) => {
  const s = await sandbox(t);
  await cli(["run", "--approval-mode", "bypass-approvals", plan([write("a.txt", "1")])], { cwd: s.work, env: s.env, input: "" });
  const r = await session(s, ["/exit"], ["-c"]);
  assert.match(r.stdout, /made for unattended runs/);
});

test("a project with an AGENTS.md runs, and end of input leaves the session saved", opts, async (t) => {
  const s = await sandbox(t);
  // Whether the agent follows AGENTS.md needs a real model: see live.test.mjs.
  await writeFile(join(s.work, "AGENTS.md"), "Always use tabs.\n");
  // No /exit: the input simply ends, as it does when a terminal closes.
  const r = await soloSession(s, [plan([write("a.txt", "1")])], ["--approval-mode", "bypass-approvals"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Session saved/);
  assert.ok(existsSync(join(s.work, "a.txt")));
});

test("the workspace exposes a lead approval only while the user decision is pending", opts, async t => {
  const fixture = await sandbox(t);
  let output = "";
  const lead = cli(["solo"], { cwd: fixture.work, env: fixture.env, onStdout: value => { output = value; } });
  t.after(() => lead.child.kill());
  lead.child.stdin.write("/ui\n" + plan([write("approval.txt", "fixture")]) + "\n");
  await until(() => output.includes("Allow?"));
  const url = /Mailroom · (http:\/\/127\.0\.0\.1:\d+\/[^/]+\/)/.exec(output)[1];
  const state = async () => (await fetch(url + "snapshot.json")).json();
  const pending = (await state()).approvals;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].agent, "lead");
  assert.match(pending[0].tool, /write_file/);
  const key = privateBoard(output).key;
  const decide = (requestKey,decision,token=key)=>fetch(url+"api/approval-decisions",{method:"POST",headers:{
    Origin:new URL(url).origin,"Content-Type":"application/json","X-OpenWorker-Write":token},body:JSON.stringify({key:requestKey,decision})});
  assert.equal((await decide(pending[0].requestKey,"once","invalid")).status,403);
  assert.equal((await decide(pending[0].requestKey,"deny")).status,200);
  await until(async () => (await state()).approvals.length === 0);
  assert(!existsSync(join(fixture.work,"approval.txt")));
  lead.child.stdin.write(plan([write("allowed.txt","permitted")])+"\n");
  const next=await until(async ()=>(await state()).approvals[0]);
  assert.equal((await decide(pending[0].requestKey,"once")).status,409);
  assert.equal((await decide(next.requestKey,"once")).status,200);
  await until(()=>existsSync(join(fixture.work,"allowed.txt")));
  lead.child.stdin.end("/exit\n");
  assert.equal((await lead).code, 0);
});

test("a restarted Board offers operator access while the same approval is pending", {
  ...opts, skip: opts.skip || (process.platform === "win32" && "Requires a Unix SIGKILL"),
}, async t => {
  const s = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", s.work, ...args]);
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-qm", "seed");
  const start = args => {
    let output = "";
    const process = cli(args, { cwd:s.work, env:s.env, onStdout: text => { output = text; } });
    t.after(() => process.child.kill());
    return {process, output: () => output};
  };
  const first = start(["--board","--approval-mode","ask"]);
  first.process.child.stdin.write(plan([write("pending.txt","pending")]) + "\n");
  await until(() => first.output().includes("Allow?"));
  const {base:oldUrl,key:oldKey} = privateBoard(first.output());
  const before = (await (await fetch(oldUrl+"snapshot.json")).json()).approvals[0];
  first.process.child.kill("SIGKILL");
  assert.equal((await first.process).signal,"SIGKILL");

  if (process.env.OW_TS_RESUME_TEST_HOST) s.env.OPENWORKER_EXECUTABLE = process.env.OW_TS_RESUME_TEST_HOST;
  const resumed = start(["-c"]);
  await until(() => resumed.output().includes("Allow?"));
  const {base:url,key} = privateBoard(resumed.output());
  assert.notEqual(key,oldKey);
  const state = async () => (await (await fetch(url+"snapshot.json")).json()).approvals;
  assert.equal((await state())[0].requestKey,before.requestKey);
  resumed.process.child.stdin.write("/board\n");
  await until(() => resumed.output().split(url).length === 3);
  assert.equal((await state())[0].requestKey,before.requestKey);
  assert.equal(existsSync(join(s.work,"pending.txt")),false);

  const deny = credential => fetch(url+"api/approval-decisions",{method:"POST",headers:{
    Origin:new URL(url).origin,"Content-Type":"application/json","X-OpenWorker-Write":credential,
  },body:JSON.stringify({key:before.requestKey,decision:"deny"})});
  assert.equal((await deny(oldKey)).status,403);
  assert.equal((await deny(key)).status,200);
  await until(async () => (await state()).length === 0);
  resumed.process.child.stdin.end("/exit\n");
  assert.equal((await resumed.process).code,0);
});

test("a browser triage request steers the active Lead and a later request wakes it", opts, async t => {
  const s = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", s.work, ...args]);
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-qm", "seed");
  let started = false;
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const inputs = [];
  let rosterTurnStarted=false,releaseRoster;
  const rosterGate=new Promise(resolve=>{releaseRoster=resolve;});
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    inputs.push(JSON.parse(Buffer.concat(chunks)).input);
    const first = inputs.length === 1;
    if (first) { started = true; await hold; }
    let heldForRoster=false;
    if(!rosterTurnStarted && inputs.at(-1).some(e=>e.role==="user" && JSON.stringify(e.content).includes("Watch roster while working"))){
      rosterTurnStarted=true;heldForRoster=true;await rosterGate;
    }
    const output = first || heldForRoster ? { type: "function_call", name: "work__list", call_id: randomUUID(), arguments: "{}" }
      : { type: "message", role: "assistant", content: [{type:"output_text", text:"Triage update received."}] };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ type:"response.completed", response:{status:"completed", output:[output]} }) + "\n\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  let log = "";
  const lead = cli(["mode=team", "-m", "openai/fixture", "--approval-mode", "bypass-approvals"], {
    cwd: s.work, env: { ...s.env, OPENWORKER_CLI_SCRIPTED:"", OPENAI_API_KEY:"local-fixture", OPENAI_BASE_URL:"http://127.0.0.1:" + provider.address().port + "/v1" },
    onStdout: output => { log = output; },
  });
  t.after(() => { release(); releaseRoster(); lead.child.kill(); provider.closeAllConnections(); provider.close(); });
  lead.child.stdin.write("/board\n");
  const url = new URL(await until(() => privateBoard(log)?.url));
  const snapshot = async () => (await fetch(new URL("snapshot.json",url))).json();
  const create = async title => {
    const result = await fetch(new URL("api/cards",url), { method:"POST",
      headers:{ Origin:url.origin, "Content-Type":"application/json", "X-OpenWorker-Write":url.hash.slice(7) },
      body:JSON.stringify({requestId:randomUUID(), title, route:"lead", note:"Read the latest revision."}) });
    assert.equal(result.status,201);
  };
  const sendMessage = async text => {
    const response=await fetch(new URL("api/agents/lead/messages",url),{method:"POST",
      headers:{ Origin:url.origin, "Content-Type":"application/json", "X-OpenWorker-Write":url.hash.slice(7) },
      body:JSON.stringify({requestId:randomUUID(),text})});
    assert.equal(response.status,201);
  };
  const operatorPost=async(path,body)=>{
    const response=await fetch(new URL(path,url),{method:"POST",headers:{Origin:url.origin,"Content-Type":"application/json","X-OpenWorker-Write":url.hash.slice(7)},body:JSON.stringify(body)});
    assert.equal(response.status,200);
  };
  await operatorPost("api/board-settings",{updateBatchSeconds:0});
  assert.equal(inputs.length, 0);
  lead.child.stdin.write("Check the Board.\n");
  await until(() => started);
  await sendMessage("Check the touch controls while you work.");
  await create("Check restart behavior");
  assert.equal((await snapshot()).workBoard.items[0].triage, "pending");
  release();
  await until(async () => (await snapshot()).sessionTrace.turns[0]?.status === "completed");
  assert.equal((await snapshot()).sessionTrace.turns.length, 1);
  assert.equal((await snapshot()).workBoard.items[0].triage, "delivered");
  assert.match(log, /Work board update delivered to the active turn/);
  assert(inputs[1].some(entry => JSON.stringify(entry.content ?? "").includes("User requested triage for work-1")));
  await create("Review the offline reservation");
  await until(async () => (await snapshot()).workBoard.items[1]?.triage === "delivered");
  await until(async () => (await snapshot()).sessionTrace.turns.length === 2);
  await until(async () => (await snapshot()).sessionTrace.turns[1]?.status === "completed");
  await sendMessage("Summarize the arcade test now.");
  await until(async()=> (await snapshot()).sessionTrace.turns[2]?.status === "completed");
  const messages=(await snapshot()).workBoard.agentMessages;
  assert.deepEqual(messages.map(m=>m.delivery),["turn","turn"]);
  assert(inputs[1].some(entry=>JSON.stringify(entry.content ?? "").includes("Check the touch controls while you work.")));
  assert(inputs.at(-1).some(entry=>JSON.stringify(entry.content ?? "").includes("Summarize the arcade test now.")));
  await sendMessage("Watch roster while working");
  await until(()=>rosterTurnStarted);
  await operatorPost("api/worker-access",{action:"pause",name:"implementer-1",revision:0});
  // Wait for the persisted batch to be eligible before releasing the current model request.
  const stateDir=projectPaths(s.home,s.work).dir;
  const boardPath=join(stateDir,(await readdir(stateDir)).find(name=>/^work-board-s_.+\.json$/.test(name)));
  await until(async()=>{const state=JSON.parse(await readFile(boardPath,"utf8"));return state.notices.some(n=>n.text.includes("implementer-1 is paused."));});
  releaseRoster();
  await until(async()=>{
    const turn=(await snapshot()).sessionTrace.turns[3];
    if(turn?.status==="failed" || turn?.status==="interrupted")assert.fail("Roster turn ended: "+turn.status+" "+turn.error);
    return turn?.status==="completed";
  },40000);
  assert(inputs.at(-1).some(entry=>entry.role==="user" && JSON.stringify(entry.content).includes("implementer-1 is paused.")));
  await operatorPost("api/worker-access",{action:"resume",name:"implementer-1",revision:1});
  await until(async()=> (await snapshot()).sessionTrace.turns[4]?.status === "completed");
  assert(inputs.at(-1).some(entry=>entry.role==="user" && JSON.stringify(entry.content).includes("implementer-1 resumed and can take assignments.")));
  lead.child.stdin.end("/exit\n");
  assert.equal((await lead).code, 0);
});

test("team startup keeps one Lead and reloads the host Operating Guide after restart", opts, async t => {
  const f = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", f.work, ...args]);
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-qm", "seed");
  // Exercise an upgrade. The prior release pinned both descriptors in the runtime catalog.
  const harness = await Harness.start({ executable: f.env.OPENWORKER_EXECUTABLE,
    stateDir: projectPaths(f.home, f.work).stateDir, scripted: true, sandbox: "off" });
  const string = { type: "string" };
  const schema = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
  try {
    await harness.registerTools({ namespace: "work", tools: { verify: {
      description: "Create a verification card for a source card. It can start once the exact commit is submitted and the source is in review.",
      inputSchema: schema({ mute_channels: { type: "boolean", description: "Ask the worker to mute ordinary channel updates during this assignment." },
        role: string, source: string, title: string, criteria: string, description: string }, ["source", "title", "criteria"]), execute: () => ({}),
    } } });
    await harness.registerTools({ namespace: "workspace", tools: { integrate: {
      description: "Fast-forward the local team branch to the exact independently verified submission.",
      inputSchema: schema({ id: string, revision: { type: "integer" } }, ["id", "revision"]), execute: () => ({}),
    } } });
  } finally {
    await harness.shutdown();
  }
  const first = await session(f, ["/team-operating-model", "/team-operating-model set Builder reviews both games.",
    "/new", "/compact", "/exit"]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /ask them to verify it/);
  assert.match(first.stdout + first.stderr, /Board keeps its Lead/);
  assert.equal(await readFile(join(f.work, "TEAM_OPERATING_GUIDE.md"), "utf8"), "Builder reviews both games.\n");
  const list = async () => JSON.parse((await session(f, [], ["session", "list", "--format", "json"])).stdout);
  const [lead] = await list();
  await soloSession(f, ["Hello", "/exit"]);
  const solo = (await list()).find(entry => !entry.boardRoles);
  assert.ok(solo);
  const resumed = await session(f, ["/team-operating-model", "/model anthropic/other", "/exit"], ["mode=team"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /Builder reviews both games/);
  assert.deepEqual((await list()).filter(entry => entry.boardRoles).map(entry => entry.id), [lead.id]);
  const soloResume = await soloSession(f, ["/status","/exit"], ["-c"]);
  assert.match(soloResume.stdout,new RegExp(solo.id.slice(2,10)));
  assert.notEqual((await soloSession(f, [], ["--session", lead.id])).code,0);
  const explicitTeam = await session(f, ["/status","/exit"], ["team"]);
  assert.equal(explicitTeam.code,0,explicitTeam.stderr);
  assert.match(explicitTeam.stdout,new RegExp(lead.id.slice(2,10)));
  const fork = await session(f, [], ["--session", lead.id, "--fork"]);
  assert.notEqual(fork.code, 0);
  assert.match(fork.stderr, /Board keeps its Lead/);
});

test("Board chat resumes its managed Claude Lead without a native provider key", opts, async t => {
  const f = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", f.work, ...args]);
  git("init","-q");
  git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","--allow-empty","-qm","seed");
  const binary = join(f.root,"claude");
  await copyFile(new URL("./fixtures/managed-lead.cjs",import.meta.url),binary);
  await chmod(binary,0o700);
  delete f.env.ANTHROPIC_API_KEY;
  f.env.PATH = f.root + ":" + f.env.PATH;

  async function openTeam(args) {
    let output = "";
    const child = cli(["mode=team", ...args],{cwd:f.work,env:f.env,onStdout:text=>{output=text;}});
    t.after(()=>child.child.kill());
    child.child.stdin.write("/board\n");
    const {base:url,key} = await until(()=>privateBoard(output));
    return {child, state:async()=>(await fetch(url+"snapshot.json")).json(),
      post:(path,body)=>fetch(url+"api/"+path,{method:"POST",headers:{origin:new URL(url).origin,
        "content-type":"application/json","x-openworker-write":key},body:JSON.stringify(body)})};
  }
  const first = await openTeam(["--lead-runtime","claude"]);
  const requestId = randomUUID();
  assert.equal((await first.post("agents/lead/messages",{requestId,text:"Create the card"})).status,201);
  const original = await until(async()=>{const s=await first.state();return s.sessionTrace.turns[0]?.result && s;});
  assert.equal(original.sessionTrace.turns[0].submissionId,"chat-"+requestId);
  assert.equal(original.workBoard.items.length,1);
  assert.equal(original.workBoard.leadActivity[0].turn, original.sessionTrace.turns[0].id);
  first.child.child.stdin.end("/exit\n");
  assert.equal((await first.child).code,0);

  const second = await openTeam([]);
  assert.equal((await second.state()).sessionTrace.runtime,"claude");
  assert.equal((await second.post("agents/lead/messages",{requestId:randomUUID(),text:"Cancel the card"})).status,201);
  const approval = await until(async()=>(await second.state()).approvals[0]);
  assert.equal(approval.tool,"work.cancel");
  assert.equal((await second.post("approval-decisions",{key:approval.requestKey,decision:"deny"})).status,200);
  const final = await until(async()=>{const s=await second.state();return s.sessionTrace.turns[1]?.result && s;});
  assert.equal(final.sessionTrace.turns[1].result,"Cancellation denied.");
  assert.equal(final.workBoard.items[0].status,"backlog");
  second.child.child.stdin.end("/exit\n");
  assert.equal((await second.child).code,0);
});

test("managed Lead restart reconciles a committed review after losing the final vendor reply", opts, async t => {
  const f = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", f.work,...args]);
  git("init","-q");git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","--allow-empty","-qm","seed");
  await copyFile(new URL("./fixtures/managed-lead.cjs",import.meta.url),join(f.root,"claude"));
  await chmod(join(f.root,"claude"),0o700);
  f.env.PATH=f.root+":"+f.env.PATH;
  const paths=projectPaths(f.home,f.work);
  const start=()=>cli(["mode=team","--lead-runtime","claude"],{cwd:f.work,env:f.env});
  const first=start();
  t.after(()=>first.child.kill());
  first.child.stdin.write("interrupt-after-review\n");
  const state=await until(async()=>{
    try {
      const id=JSON.parse(await readFile(paths.indexFile))[0].id;
      const board=JSON.parse(await readFile(join(paths.dir,"work-board-"+id+".json")));
      return board.items.length===2 && id;
    }catch{return false;}
  });
  first.child.kill("SIGKILL");
  assert.equal((await first).signal,"SIGKILL");
  const second=start();
  t.after(()=>second.child.kill());
  await until(async()=>JSON.parse(await readFile(join(paths.dir,"trace-"+state+".json"))).turns.at(-1)?.result==="Recovered existing review work-2.");
  second.child.stdin.end("/exit\n");assert.equal((await second).code,0);
  const board=JSON.parse(await readFile(join(paths.dir,"work-board-"+state+".json")));
  assert.equal(board.items.filter(card=>card.verifies==="work-1").length,1);
  assert.equal(board.notices.length,0);
});

test("managed Lead ignores a replayed delivery and recovers a missing vendor session from the Board", opts, async t=>{
  const f=await sandbox(t);
  const git=(...args)=>execFileSync("git",["-C",f.work,...args]);
  git("init","-q");git("-c","user.name=Fixture","-c","user.email=test@localhost","commit","--allow-empty","-qm","seed");
  await copyFile(new URL("./fixtures/managed-lead.cjs",import.meta.url),join(f.root,"claude"));
  await chmod(join(f.root,"claude"),0o700);f.env.PATH=f.root+":"+f.env.PATH;
  const paths=projectPaths(f.home,f.work), flags=["mode=team","--lead-runtime","claude"];
  const first=cli(flags,{cwd:f.work,env:f.env});t.after(()=>first.child.kill());
  first.child.stdin.write("Create the arcade ticket.\n");
  const id=await until(async()=>{
    try{const id=JSON.parse(await readFile(paths.indexFile))[0].id;
      return JSON.parse(await readFile(join(paths.dir,"trace-"+id+".json"))).turns.at(-1)?.result==="Created work-1." && id;}
    catch{return false;}
  });
  first.child.stdin.end("/exit\n");assert.equal((await first).code,0);
  const boardFile=join(paths.dir,"work-board-"+id+".json"),traceFile=join(paths.dir,"trace-"+id+".json");
  const saved=JSON.parse(await readFile(boardFile)),trace=JSON.parse(await readFile(traceFile));
  trace.turns[0].submissionId="board-original-delivery";
  saved.notices.push({id:"board-original-delivery",text:"Replayed delivery from the previous turn."});
  await writeFile(boardFile,JSON.stringify(saved));await writeFile(traceFile,JSON.stringify(trace));
  const second=cli(flags,{cwd:f.work,env:f.env});t.after(()=>second.child.kill());
  second.child.stdin.write("vendor-session-missing\n");
  await until(async()=>JSON.parse(await readFile(traceFile)).turns.at(-1)?.result==="Restored from Board with one existing ticket.");
  second.child.stdin.end("/exit\n");assert.equal((await second).code,0);
  const final=JSON.parse(await readFile(boardFile)),turns=JSON.parse(await readFile(traceFile)).turns;
  assert.equal(turns.length,2);assert.equal(final.notices.length,0);assert.equal(final.items.length,1);
  assert.ok(turns[1].messages.some(message=>message.text.includes("saved vendor session was unavailable")));
});

test("a legacy runtime without local tool policy still supports timed ticket approvals", opts, async t => {
  const s = await sandbox(t);
  s.env.NODE_OPTIONS = "--import=" + new URL("./fixtures/previous-policy.mjs", import.meta.url).href;
  const git = (...args) => execFileSync("git", ["-C", s.work, ...args]);
  git("init","-q");
  git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","--allow-empty","-qm","seed");
  let log = "";
  const lead = cli(["--board","--approval-mode","ask"],{
    cwd:s.work,env:s.env,onStdout:value=>{log=value;},
  });
  t.after(()=>lead.child.kill());
  lead.child.stdin.write("/board\n");
  const url = new URL(await until(()=>privateBoard(log)?.url));
  const snapshot = async ()=>(await fetch(new URL("snapshot.json",url))).json();
  const post = (path,body,key=url.hash.slice(7))=>fetch(new URL("api/"+path,url),{method:"POST",
    headers:{Origin:url.origin,"X-OpenWorker-Write":key,"Content-Type":"application/json"},body:JSON.stringify(body)});
  const setMode = async mode=>{
    const response=await post("board-settings",{approvalMode:mode});
    assert.equal(response.status,200,await response.clone().text());
    assert.equal((await response.json()).mode,mode);
  };
  assert.equal((await snapshot()).approvalSettings.editable,true);
  assert.equal((await post("board-settings",{approvalMode:"ask"},"viewer")).status,403);
  await setMode("auto-approve");
  for(const title of ["First","Second"])
    assert.equal((await post("cards",{requestId:randomUUID(),title,route:"none"})).status,201);
  const read=id=>call("work__get",{id});
  lead.child.stdin.write(plan([read("work-1"),read("work-1"),read("work-2"),read("work-2"),read("work-1")])+"\n");
  const first=await until(async()=>(await snapshot()).approvals[0]);
  assert.equal(first.timedScope,"Read ticket · work-1");
  assert.equal((await snapshot()).approvalSettings.duringTurn,false);
  assert.equal((await post("board-settings",{approvalMode:"ask"})).status,409);
  assert.equal((await post("board-settings",{approvalMode:"bypass-approvals"})).status,409);
  assert.equal((await post("approval-decisions",{key:first.requestKey,decision:"once",minutes:31})).status,400);
  assert.equal((await post("approval-decisions",{key:first.requestKey,decision:"once",minutes:30})).status,200);
  const second=await until(async()=>{
    const row=(await snapshot()).approvals[0];
    return row && row.requestKey!==first.requestKey && row;
  });
  assert.equal(second.timedScope,"Read ticket · work-2");
  assert.match(log,/Allowed by timed approval/);
  assert.equal((await post("approval-decisions",{key:second.requestKey,decision:"once",minutes:60,scope:"other"})).status,400);
  assert.equal((await post("approval-decisions",{key:second.requestKey,decision:"once",minutes:60,scope:"board"})).status,200);
  await until(async()=>(await snapshot()).sessionTrace.turns.at(-1)?.status==="completed");
  const grants=(await snapshot()).approvalGrants;
  assert.deepEqual(grants.map(g=>[g.range,g.minutes]),[["ticket",30],["board",60]]);
  const [ticket,wide]=grants;
  assert.ok(wide.expiresAt>Date.now()+59*60_000);
  assert.equal((await post("approval-grants/revoke",{id:ticket.id},"viewer")).status,403);
  assert.equal((await post("approval-grants/revoke",{id:ticket.id})).status,200);
  // Neither ticket now has a narrow grant. The board grant covers both.
  const turns=(await snapshot()).sessionTrace.turns.length;
  lead.child.stdin.write(plan([read("work-1"),read("work-2")])+"\n");
  await until(async()=>{
    const state=await snapshot();
    return state.sessionTrace.turns.length>turns && state.sessionTrace.turns.at(-1).status==="completed";
  });
  assert.equal((await post("approval-grants/revoke",{id:wide.id})).status,200);
  assert.deepEqual((await snapshot()).approvalGrants,[]);
  lead.child.stdin.write(plan([read("work-2")])+"\n");
  const again=await until(async()=>(await snapshot()).approvals[0]);
  assert.equal(again.timedScope,"Read ticket · work-2");
  assert.equal((await post("approval-decisions",{key:again.requestKey,decision:"deny"})).status,200);
  await until(async()=>(await snapshot()).sessionTrace.turns.at(-1)?.status==="completed");
  lead.child.stdin.end("/exit\n");
  assert.equal((await lead).code,0);
  const resumed=await session(s,["/status","/exit"],["-c"]);
  assert.equal(resumed.code,0,resumed.stderr);
  assert.match(resumed.stdout,/Approvals\s+Approve for me/);
});

test("a changed Lead explains how to start fresh and preserves the saved Board", opts, async t => {
  const s = await sandbox(t);
  const fixture = new URL("./fixtures/previous-lead-instructions.mjs", import.meta.url);
  const previous = { ...s, env: { ...s.env, NODE_OPTIONS: "--import=" + fixture.href } };
  const first = await session(previous, ["/status", "/exit"], ["--approval-mode", "ask"]);
  assert.equal(first.code, 0, first.stderr);
  const id = first.stdout.match(/Continue it with: owteams-cli -s ([0-9a-f]{8})/)?.[1];
  assert.ok(id, first.stdout);
  for (const args of [[], ["-s", id]]) {
    const next = await session(s, ["/exit"], args);
    assert.notEqual(next.code, 0);
    assert.match(next.stderr, /Lead definition changed.*Start fresh.*OW_HOME/);
    assert.doesNotMatch(next.stderr, /ow-coder-|use a new agent name/);
  }
  const original = await session(previous, ["/status", "/exit"]);
  assert.equal(original.code, 0, original.stderr);
  assert.match(original.stdout, new RegExp("Session +" + id));
  assert.match(original.stdout, /Approvals +Ask me/);
});

test("a local Lead resumes its conversation and asks again for a changed Board tool",opts,async t=>{
  const s=await sandbox(t);
  const git=(...args)=>execFileSync("git",["-C",s.work,...args]);
  git("init","-q");
  git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","--allow-empty","-qm","seed");
  async function launch(args,env) {
    let log="";
    const proc=cli(args,{cwd:s.work,env,onStdout:text=>{log=text;}});
    t.after(()=>proc.child.kill());
    proc.child.stdin.write("/board\n");
    const url=new URL(await until(()=>privateBoard(log)?.url));
    const state=async()=>(await fetch(new URL("snapshot.json",url))).json();
    const pending=()=>until(async()=>(await state()).approvals[0]);
    const done=()=>until(async()=>{
      const snap=await state();return snap.sessionTrace.turns.at(-1)?.status==="completed" && !snap.approvals.length && snap;
    });
    return {proc,state,pending,done,send:line=>proc.child.stdin.write(line+"\n")};
  }
  const create=title=>call("work__create",{title,criteria:"Check once"});
  const first=await launch(["--board","--approval-mode","auto-approve"],{
    ...s.env,NODE_OPTIONS:["previous-policy","previous-create-tool"].map(name=>
      "--import="+new URL("./fixtures/"+name+".mjs",import.meta.url).href).join(" "),
  });
  first.send(plan([create("First ticket"),call("work__list",{})]));
  const granted=await first.pending();
  assert.equal(granted.tool,"work__create");
  first.send("a");
  await until(async()=>(await first.state()).approvals[0]?.tool==="work__list");
  first.send("a");
  const before=await first.done();
  assert.equal(before.workBoard.items.length,1);
  first.proc.child.stdin.end("/exit\n");assert.equal((await first.proc).code,0);
  const next=await launch(["-c"],s.env);
  const history=(await next.state()).sessionTrace.turns;
  assert.deepEqual(history.map(t=>t.id),before.sessionTrace.turns.map(t=>t.id));
  next.send(plan([call("work__list",{}),create("Second ticket")]));
  const fresh=await next.pending();
  assert.equal(fresh.tool,"work__create","unchanged list grant still applies");
  assert.equal(fresh.requestKey.split("/")[0],granted.requestKey.split("/")[0],"same Lead session");
  assert.notEqual(fresh.requestKey,granted.requestKey);
  assert.equal((await next.state()).workBoard.items.length,1,"no side effect before fresh consent");
  next.send("y");
  const after=await next.done();
  assert.deepEqual(after.workBoard.items.map(t=>t.title),["First ticket","Second ticket"]);
  next.proc.child.stdin.end("/exit\n");assert.equal((await next.proc).code,0);
});

test("native Lead retains role and personal skills across CLI resume and refresh", opts, async t => {
  const s = await sandbox(t);
  const { mkdir } = await import("node:fs/promises");
  const install = async (root, name, body) => {
    const folder = join(root, ".agents", "skills", name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "SKILL.md"), body);
  };
  await install(s.work, "game", "GAME-FIRST");
  await install(s.work, "unused", "UNASSIGNED-FILE");
  await install(s.home, "review", "PERSONAL-REVIEW");
  await writeFile(join(s.work, ".agents", "skill-roles.yaml"), "roles:\n  lead: [game]\n");
  const requests = [];
  const contract = JSON.parse(await readFile(new URL("../../harness/runtime/src/contracts/compaction.json", import.meta.url), "utf8"));
  const summary = contract.cases.find(c => c.op === "quality" && c.expected).text;
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    if (request.tools?.length) requests.push(request);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({type:"response.completed",response:{status:"completed",
      output:[{type:"message",role:"assistant",content:[{type:"output_text",text: request.tools?.length ? "Received." : summary}]}]}}) + "\n\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const env = {...s.env, HOME:s.home, OPENWORKER_CLI_SCRIPTED:"", OPENAI_API_KEY:"local-fixture", OPENAI_BASE_URL:"http://127.0.0.1:" + provider.address().port + "/v1"};
  const run = async (args, lines) => {
    const r = await cli(args, {cwd:s.work, env, input:lines.join("\n") + "\n"});
    assert.equal(r.code, 0, r.stderr + r.stdout);
    return r;
  };
  await run(["mode=team", "-m", "openai/fixture"], ["Hello", "/output-limit 32768", "/skill load review", "Second", "/output-limit openai/other 4096", "Third", "/exit"]);
  const sessions = JSON.parse((await run(["session","list","--format","json"], [])).stdout);
  assert.equal(sessions.length, 1);
  await install(s.work,"game","GAME-SECOND");
  await run(["mode=team","-s",sessions[0].id], ["Fourth","/output-limit default","/team-operating-model set Use the edited guide.", "Fifth", "/compact", "Sixth", "/exit"]);
  assert.equal(requests.length, 6);
  assert.deepEqual(requests.map(r => r.max_output_tokens), [16384, 32768, 32768, 32768, 16384, 16384]);
  for (const [i, request] of requests.entries()) {
    const texts = request.input.map(x => JSON.stringify(x.content));
    for (const [marker, n] of [["GAME-FIRST",Number(i<5)],["PERSONAL-REVIEW",Number(i>0)],["GAME-SECOND",Number(i>=3)],["UNASSIGNED-FILE",0]]) {
      assert.equal(texts.filter(text => text?.includes(marker)).length, n, marker+" on turn "+i);
    }
    assert.equal(texts.filter(text => text?.includes("Team Operating Guide for the Lead")).length,i === 4 ? 2 : 1);
    assert.equal(texts.filter(text => text?.includes("Use the edited guide.")).length, Number(i >= 4));
    assert.equal(texts.filter(text => text?.includes("Operator-selected procedure for new tickets")).length,1);
    assert.deepEqual(request.input.at(-1), {role:"user",content:["Hello","Second","Third","Fourth","Fifth","Sixth"][i]});
  }
  assert.ok(requests.at(-1).input.some(row => String(row.content).includes("<compacted-history>")));
  assert.equal(existsSync(join(s.work,".git")),false);
});

test("the reviewer receives operator fields on idle and mid-turn Board triage",opts,async t=>{
  const f=await sandbox(t);
  const reviews=[];
  let step=0,waiting=false,release,triageStep;
  const gate=new Promise(r=>{release=r;});
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const part of req)chunks.push(part);
    const body=JSON.parse(Buffer.concat(chunks));
    let output;
    const say=text=>({type:"message",role:"assistant",content:[{type:"output_text",text}]});
    const tool=(name,args)=>({type:"function_call",name,call_id:randomUUID(),arguments:JSON.stringify(args)});
    if(body.text?.format?.name==="action_verdict"){
      reviews.push(JSON.stringify(body.input));
      output=say(JSON.stringify({verdict:"allow",reason:"Synthetic path check."}));
    }else{
      step++;
      if(step===4){waiting=true;await gate;}
      // Creating a card queues a notice. The in-flight model request cannot
      // know its ID until the runtime delivers that notice on a later step.
      if(step===1){
        output=tool("work__get",{id:"work-1"});
      }else if(step>=4 && !triageStep){
        const delivered=body.input.some(row=>row.role==="user" &&
          JSON.stringify(row.content).includes("User requested triage for work-2"));
        if(delivered)triageStep=step;
        output=delivered?tool("work__get",{id:"work-2"}):tool("work__list",{});
      }else if(step===2 || (triageStep && step===triageStep+1)){
        output=tool("coding__run_shell",{command:process.platform==="win32"?"Get-Location":"pwd"});
      }else{
        output=say("Scope checked.");
      }
    }
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end("data: "+JSON.stringify({type:"response.completed",response:{status:"completed",output:[output]}})+"\n\n");
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  let output="";
  await writeFile(join(f.home,"config.json"),JSON.stringify({providers:[{id:"fixture",api:"responses",
    baseUrl:"http://127.0.0.1:"+server.address().port+"/v1",apiKeyEnv:"FIXTURE_API_KEY"}]}));
  delete f.env.ANTHROPIC_API_KEY;
  delete f.env.OPENWORKER_CLI_SCRIPTED;
  const lead=cli(["-m","fixture/model","--approval-mode","auto-approve"],{
    cwd:f.work,env:{...f.env,OW_HOME:f.home,FIXTURE_API_KEY:"fixture-only"},onStdout:s=>{output=s;}});
  t.after(()=>{release();lead.child.kill();server.closeAllConnections();server.close();});
  lead.child.stdin.write("/board-links\n");
  const board=await until(async()=>{
    if(lead.child.exitCode!==null)throw Error((await lead).stderr);
    return privateBoard(output);
  },40000);
  async function create(n){
    const response=await fetch(new URL("api/cards",board.url),{method:"POST",
      headers:{Origin:new URL(board.url).origin,"Content-Type":"application/json","X-OpenWorker-Write":board.key},
      body:JSON.stringify({requestId:randomUUID(),route:"lead",title:"Title"+n,description:"Details"+n,criteria:"Criteria"+n,note:"Note"+n})});
    assert.equal(response.status,201);
  }
  await create(1);
  await until(()=>output.includes("Scope checked."));
  lead.child.stdin.write("Check the path.\n");
  await until(()=>waiting);
  await create(2);
  release();
  await until(()=>triageStep && step>=triageStep+2,40000);
  assert.match(output,/Work board update delivered to the active turn/);
  assert.equal(reviews.length,2);
  reviews.forEach((input,i)=>{
    assert.match(input,/operator_request/);
    for(const field of ["Title","Details","Criteria","Note"])assert.ok(input.includes(field+(i+1)),`Missing ${field} for work-${i+1}`);
  });
  assert.doesNotMatch(reviews[0],/direct_user/);
  assert.doesNotMatch(reviews[1],/Criteria1|Details1/);
  lead.child.stdin.end("/exit\n");
  assert.equal((await lead).code,0);
});

test("serve validates the requested Board port before starting",async t=>{
  const s=await sandbox(t);
  for (const argv of [["serve","--port","65536"],["serve","--port","1e3"],["team","--port","7450"]]) {
    const result=await cli(argv,{cwd:s.work,env:s.env,input:""});
    assert.notEqual(result.code,0);
    assert.match(result.stderr,/--port.*serve/);
  }
});

test("serve handles decisions without stdin and restores the Board on a fixed port",{
  ...opts,skip:skipWithoutHost || process.platform==="win32",
},async t=>{
  const s=await sandbox(t);
  const launch=async args=>{
    let output="";
    const proc=cli(["serve",...args],{cwd:s.work,env:s.env,input:"",onStdout:value=>{output=value;}});
    t.after(()=>{if(proc.child.exitCode===null)proc.child.kill();});
    const board=await until(async()=>{
      if (proc.child.exitCode!==null) throw Error((await proc).stderr);
      return privateBoard(output);
    },40000);
    const origin=new URL(board.base).origin;
    assert.equal(new URL(origin).hostname,"127.0.0.1");
    const links=output.match(/^Private operator link saved in (.+)$/m)[1];
    const state=async()=> (await fetch(board.base+"snapshot.json")).json();
    const post=(api,body,key=board.key)=>fetch(board.base+"api/"+api,{method:"POST",headers:{
      Origin:origin,"X-OpenWorker-Write":key,"Content-Type":"application/json"},body:JSON.stringify(body)});
    const stop=async()=>{
      proc.child.kill("SIGTERM");
      const result=await proc;
      assert.equal(result.code,0,result.stderr);
      assert.equal(existsSync(links),false);
      assert.equal((result.stdout+result.stderr).includes(board.key),false);
      assert.equal((result.stdout+result.stderr).includes(board.base),false);
    };
    return {board,state,post,stop};
  };
  const first=await launch(["--approval-mode","ask"]);
  const port=new URL(first.board.base).port;
  const task={requestId:randomUUID(),title:"Verify the Spark build",route:"none"};
  assert.equal((await first.post("cards",task,"viewer")).status,403);
  assert.equal((await first.post("cards",task)).status,201);
  const message={requestId:randomUUID(),text:plan([ask,write("headless.txt","verified")])};
  assert.equal((await first.post("agents/lead/messages",message)).status,201);
  const question=await until(async()=>(await first.state()).question);
  assert.equal((await first.post("question-answer",{id:question.id,text:"red"})).status,200);
  const pending=await until(async()=>(await first.state()).approvals[0]);
  assert.match(pending.tool,/write_file/);
  assert.equal((await first.post("approval-decisions",{key:pending.requestKey,decision:"once"})).status,200);
  await until(async()=>(await first.state()).sessionTrace.turns.at(-1)?.status==="completed");
  await first.stop();

  const second=await launch(["--port",port]);
  assert.equal(new URL(second.board.base).port,port);
  assert.equal(first.board.key===second.board.key,false);
  assert.equal((await second.post("cards",task,first.board.key)).status,403);
  const restored=await second.state();
  assert.deepEqual(restored.workBoard.items.map(c=>c.title),[task.title]);
  assert.equal(restored.approvals.length,0);
  await second.stop();
});
