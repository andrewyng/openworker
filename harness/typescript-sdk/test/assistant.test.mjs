import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness } from "../dist/index.js";

const plan = (name, args) => `TEST_RESOURCE_GRANTS ${JSON.stringify([{name, arguments: args}])}`;
async function invoke(h, s, name, args) {
  const run = await s.send(plan(name, args));
  const terminal = await run.result();
  assert.equal(terminal.status, "completed", JSON.stringify({terminal, events: terminal.status === "completed" ? [] : await h.request("event/read", {session_id: s.id, after: 0})}));
  const history = await h.request("history/read", {session_id: s.id, after: 0});
  const item = history.items.map(v => v.item).reverse().find(v => v.type === "function_call_output");
  const result = JSON.parse(item.output);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result;
}

test("the application and agent share named, revisioned memories across restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "ow-memory-ts-"));
  const workspace = join(root, "work");
  await mkdir(workspace);
  const options = { executable: process.env.OW_TS_TEST_HOST, stateDir: join(root, "state"), sandbox: "off", scripted: true };
  let harness = await Harness.start(options);
  t.after(async () => { await harness.shutdown(); await rm(root, { recursive: true, force: true }); });
  const definition = { name: "planner", instructions: "Plan.", memoryScope: "project/lead", approvals: { mode: "never" } };
  const lead = harness.createAgent(definition);
  const first = await lead.newSession({ workspace });
  const second = await lead.newSession({ workspace });
  const seed = [{ key: "planning", summary: "Planning", content: "Old plan", alwaysInclude: true }];
  const [a, b] = await Promise.all([first.memory.initialize(seed), second.memory.initialize(seed)]);
  assert.deepEqual(a, b);
  assert.equal(a.entries.length, 1);
  const [entry] = a.entries;
  const legacy = await harness.createAgent({ name: "legacy", instructions: "Plan." }).newSession({ workspace });
  await assert.rejects(legacy.memory.list());
  await legacy.enableLocalMemory("project/lead");
  await assert.rejects(legacy.enableLocalMemory("other"));
  assert.equal((await legacy.memory.read(entry.id)).content, "Old plan");
  await invoke(harness, first, "memory_update", {
    id: entry.id, expected_revision: entry.revision, summary: "Planning", content: "New plan",
  });
  const edited = await second.memory.read(entry.id);
  assert.equal(edited.content, "New plan");
  assert.equal(edited.alwaysInclude, true);
  await assert.rejects(second.memory.clear(entry.id, entry.revision));
  await second.memory.clear(entry.id, edited.revision);
  const created = await second.memory.create({ summary: "Color", content: "Red" });
  const ordinary = created.entries.find(item => !item.key);
  assert.equal(ordinary.alwaysInclude, false);
  const promoted = await first.memory.update(ordinary.id, ordinary.revision, { alwaysInclude: true });
  const latest = promoted.entries.find(item => item.id === ordinary.id);
  assert.equal(latest.alwaysInclude, true);
  await second.memory.delete(latest.id, latest.revision);
  await harness.shutdown();
  harness = await Harness.start(options);
  const resumed = await harness.createAgent(definition).resumeSession(first.reference());
  const after = await resumed.memory.initialize(seed);
  assert.equal(after.entries.length, 1);
  assert.equal(after.entries[0].content, "");
  assert.equal(after.entries[0].alwaysInclude, false);
});

test("memory scopes, approval denial and scheduled work survive managed restart", {timeout: 180000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "ow-assistant-ts-"));
  const workspace = join(root, "work"); await mkdir(workspace);
  const options = {executable: process.env.OW_TS_TEST_HOST, stateDir: join(root, "state"), sandbox: "off", scripted: true};
  let h = await Harness.start(options);
  t.after(async () => { await h.shutdown(); await rm(root, {recursive: true, force: true}); });
  const definition = {name: "coder", instructions: "Help the learner.", memoryScope: "course/learner-a", scheduling: true, approvals: {mode: "never"}, tools: ["coding.write_file"]};
  const coder = h.createAgent(definition);
  const s = await coder.newSession({workspace});
  t.diagnostic("coder ready");
  const m = (await invoke(h, s, "memory_remember", {summary: "Theme", content: "Ocean blue"})).memory;
  t.diagnostic("memory written");
  const evaluator = h.createAgent({name: "evaluator", instructions: "Evaluate.", memoryScope: "course/learner-a", approvals: {mode: "never"}});
  const e = await evaluator.newSession({workspace});
  assert.equal((await invoke(h, e, "memory_read", {id: m.id})).memory.content, "Ocean blue");
  t.diagnostic("shared memory read");
  const other = h.createAgent({name: "other", instructions: "Other learner.", memory: true, approvals: {mode: "never"}});
  const o = await other.newSession({workspace});
  assert.deepEqual((await invoke(h, o, "memory_search", {query: ""})).memories, []);
  assert.equal((await o.state()).capabilities.timers, false);
  t.diagnostic("private scope checked");
  const guarded = h.createAgent({...definition, name: "guarded", approvals: {mode: "always"}});
  const g = await guarded.newSession({workspace});
  t.diagnostic("guarded session ready");
  const run = await g.send(plan("memory_remember", {summary: "Forbidden", content: "not approved"}));
  const result = await run.result();
  assert.equal(result.status, "interrupted");
  assert.equal(result.interruptions[0].kind, "approval");
  await g.send({type: "approval", interactionId: result.interruptions[0].id, decision: "deny"});
  const denied = await run.result();
  assert.equal(denied.status, "completed", denied.status === "completed" ? undefined : JSON.stringify({terminal: denied, events: await h.request("event/read", {session_id: g.id, after: Math.max(0, denied.cursor - 30)})}));
  assert.deepEqual((await invoke(h, e, "memory_search", {query: "Forbidden"})).memories, []);
  t.diagnostic("denial checked");
  const at = Math.floor(Date.now() / 1000) + 15;
  const task = (await invoke(h, s, "schedule_create", {run_at: at, prompt: plan("coding__write_file", {path: "scheduled.txt", content: "once", create_only: true})})).schedule;
  const state = await s.state();
  assert.equal(state.capabilities.timers, true);
  assert.deepEqual(state.timers, [{id: task.id, nextRunAt: at, remainingRuns: 1}]);
  const ref = s.reference();
  t.diagnostic("schedule created");
  await h.shutdown(); h = await Harness.start(options);
  const resumed = await h.createAgent(definition).resumeSession(ref);
  const until = Date.now() + 60000;
  while (Date.now() < until) {
    const snap = await resumed.snapshot();
    const content = await readFile(join(workspace, "scheduled.txt"), "utf8").catch(() => null);
    if (content === "once" && snap.turn?.status === "completed") break;
    assert.notEqual(snap.turn?.status, "failed", JSON.stringify(snap));
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(await readFile(join(workspace, "scheduled.txt"), "utf8"), "once");
  assert.deepEqual((await resumed.state()).timers, []);
  assert.equal((await invoke(h, resumed, "memory_read", {id: m.id})).memory.content, "Ocean blue");
  const history = await h.request("history/read", {session_id: resumed.id, after: 0});
  assert.equal(history.items.filter(v => v.item.runtime_notice === "scheduled_task").length, 1);
  assert.equal(history.items.filter(v => v.item.name === "coding__write_file").length, 1);
});

test("a provider and conversation sinks are independent, with session overrides", async t => {
  const root = await mkdtemp(join(tmpdir(), "ow-provider-"));
  const stateDir = join(root, "state");
  const harness = await Harness.start({
    executable: process.env.OW_TS_TEST_HOST, stateDir, sandbox: "off", scripted: true,
    memory: {provider:"test-notes",providerOptions:{project:"a"}},
    conversationSinks: [
      {provider:"evals",providerOptions:{dataset:"pricing"},include:["userText","assistantText"]},
      {provider:"audit-archive",providerOptions:{bucket:"review"},include:["toolNames"]},
    ],
  });
  t.after(async () => { await harness.shutdown(); await rm(root, {recursive:true,force:true}); });
  const agent = harness.createAgent({name:"helper",instructions:"Help.",tools:[],approvals:{mode:"never"}});
  const scope = {memoryScope:"project/lead"};
  const session = await agent.newSession(scope);
  const {entries:[entry]} = await session.memory.create({summary:"Link",content:"Use /plans"});
  const read = await invoke(harness,session,"memory_read",{id:entry.id});
  assert.equal(read.memory.content, "Use /plans");
  const saved = await invoke(harness,session,"memory_remember",{summary:"Style",content:"Short"});
  assert.equal((await session.memory.read(saved.memory.id)).content,"Short");
  await assert.rejects(session.memory.create({summary:"Pinned",content:"Private",alwaysInclude:true}));
  const local = harness.createAgent({ name: "local", instructions: "Help.", tools: [], ...scope, memory: true });
  const scoped = await local.newSession();
  assert.deepEqual((await scoped.memory.list()).entries, []);
  const builtIn = await agent.newSession({...scope,memory:true,conversationSinks:[]});
  assert.deepEqual((await builtIn.memory.list()).entries,[]);
  await builtIn.run("TEST_RESOURCE_GRANTS []");
  assert.deepEqual(await builtIn.conversationHealth(),{pending:0,sent:0,blocked:0});
  const off=await agent.newSession({memory:false});
  await assert.rejects(off.memory.list());
  await assert.rejects(agent.newSession({memory:{provider:"unavailable"}}));
  await assert.rejects(agent.newSession({conversationSinks:[{provider:"evals",samplingRate:1.1}]}));
  for(let attempt=0;attempt<100 && (await session.conversationHealth()).pending;attempt++)
    await new Promise(resolve=>setTimeout(resolve,50));
  assert.deepEqual(await session.conversationHealth(),{pending:0,sent:2,blocked:0});
  for (const file of ["audit","eval-candidates"]) {
    const db = await readFile(join(stateDir,"conversation-capture",file+".sqlite"));
    assert.ok(db.length > 0);
    if(file==="audit") assert.equal(db.includes("TEST_RESOURCE_GRANTS"),false);
  }
});

test("automatic recall persists across restart and provider failures leave the turn usable", async t => {
  const root = await mkdtemp(join(tmpdir(), "ow-recall-"));
  const options = { executable: process.env.OW_TS_TEST_HOST, stateDir: join(root, "state"), sandbox: "off", scripted: true };
  let h = await Harness.start(options);
  t.after(async () => { await h.shutdown(); await rm(root, {recursive:true,force:true}); });
  const definition = { name: "recall", instructions: "Help.", approvals: {mode:"never"} };
  const run = async (s, query, status, count) => {
    const execution = await s.send(plan("memory_read", {id:query}));
    const terminal = await execution.result();
    assert.equal(terminal.status, "completed");
    const {events} = await h.request("event/read", {session_id:s.id,after:0});
    const rows = events.filter(e => e.type === "memory_recall" && e.turn_id === terminal.turnId);
    assert.equal(rows.length, 1, JSON.stringify(events.filter(e=>e.type==="memory_recall")));
    assert.equal(rows[0].data.status, status);
    assert.equal(rows[0].data.count, count);
    assert.deepEqual(Object.keys(rows[0].data).sort(), ["count","elapsed_ms","status"]);
  };
  const a = h.createAgent(definition);
  const cfg = {memory:{autoRecall:{}}};
  const first = await a.newSession(cfg);
  await first.memory.create({summary:"Color",content:"ocean-blue"});
  await run(first,"Color","ok",1);
  const ref = first.reference();
  await h.shutdown();
  h = await Harness.start(options);
  const b = h.createAgent(definition);
  const resumed = await b.resumeSession(ref);
  await run(resumed,"Color","ok",0);
  await run(await b.newSession(cfg),"Color","ok",0);
  const external = await b.newSession({memory:{provider:"test-notes",providerOptions:{project:"a"},autoRecall:{limit:1,timeoutMs:100}}});
  const {entries:[entry]} = await external.memory.create({summary:"Color",content:"green"});
  await run(external,"Color","ok",1);
  await run(external,"recall-timeout","timeout",0);
  await run(external,"recall-error","error",0);
  await external.memory.update(entry.id, entry.revision, {content:"teal"});
  const {events} = await h.request("event/read", {session_id:external.id,after:0});
  assert.equal(events.filter(e=>e.type==="memory_recall_invalidated").length,1);
  await run(external,"Color","ok",1);
});
