import assert from "node:assert/strict";
import { test } from "node:test";
import { link, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Mailroom } from "@openworkerai/harness-sdk";
import { WorkBoard } from "../dist/work-board.js";
import { AttemptJournal } from "../dist/attempt-journal.js";
import { claudeActivity, externalUsage } from "../dist/external-worker.js";
import { maxArtifactBytes, readEvidenceFile } from "../dist/ticket-artifacts.js";

test("invited worker uploads only bounded regular files from its evidence folder", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ow-evidence-test-")));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const data = Buffer.from([0, 172, 255]);
  const path = join(dir, "capture.png");
  await writeFile(path, data);
  assert.deepEqual(await readEvidenceFile(dir, "capture.png"), data);
  await assert.rejects(readEvidenceFile(dir, "../capture.png"));
  await assert.rejects(readEvidenceFile(dir, path));
  await writeFile(join(dir, "large"), Buffer.alloc(maxArtifactBytes + 1));
  await assert.rejects(readEvidenceFile(dir, "large"));
  if(process.platform !== "win32"){
    await symlink(path, join(dir, "alias"));
    await assert.rejects(readEvidenceFile(dir, "alias"));
    await link(path, join(dir, "linked"));
    await assert.rejects(readEvidenceFile(dir, "linked"));
  }
});

test("Claude activity pairs actions with their outcomes and projects only display metadata", () => {
  const events = [];
  const consume = claudeActivity(event => events.push(event));
  const assistant = {type:"assistant",message:{id:"message-1",content:[
    {type:"thinking",thinking:"private thinking"},
    {type:"text",text:"I’ll check the lobby."},
    {type:"tool_use",id:"read",name:"Read",input:{file_path:"/private/workspace/index.html"}},
    {type:"tool_use",id:"report",name:"mcp__openworker__work_report",input:{id:"work-1",evidence:"private argument"}},
    {type:"tool_use",id:"shell",name:"Bash",input:{command:"private command"}},
  ]}};
  consume(assistant);
  consume(assistant);
  const results = {type:"user",message:{content:[
    {type:"tool_result",tool_use_id:"shell",is_error:true,content:"private failure output"},
    {type:"tool_result",tool_use_id:"read",content:"private file text"},
    {type:"tool_result",tool_use_id:"report",content:"private result"},
  ]}};
  consume(results);
  consume(results);
  assert.deepEqual(events.map(({time,...event})=>event),[
    {kind:"tool",label:"Worker update",commentary:"I’ll check the lobby."},
    {kind:"tool",label:"coding.read_file",callId:"read",detail:"Started",fileName:"index.html"},
    {kind:"tool",label:"work.report",callId:"report",detail:"Started",cardId:"work-1"},
    {kind:"tool",label:"coding.run_shell",callId:"shell",detail:"Started"},
    {kind:"tool",label:"coding.run_shell",callId:"shell",detail:"Failed",failureReason:"The runtime reported a failure without a recognized diagnostic."},
    {kind:"tool",label:"coding.read_file",callId:"read",detail:"Finished",fileName:"index.html"},
    {kind:"tool",label:"work.report",callId:"report",detail:"Finished",cardId:"work-1"},
  ]);
  assert.doesNotMatch(JSON.stringify(events),/private/);
});

test("acknowledged mutes survive reopening, retain history, and release to one summary per channel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ow-mute-"));
  const file = join(dir, "board.json");
  let release;
  const room = new Mailroom({
    name: "coder",
    run: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  let board;
  const open = () =>
    new WorkBoard(
      file,
      room,
      { coder: "worker" },
      () => true,
      () => {},
    );
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  let seq = 0;
  const call = (actor, tool, args = {}, id = String(++seq)) =>
    board.execute(actor, tool, args, { sessionId: "session", turnId: "turn", callId: id });
  const lead = { role: "lead" };
  try {
    board = open();
    const item = call(lead, "create", { title: "Review recovery", criteria: "Test it", mute_channels: true }).item;
    call(lead, "assign", { id: item.id, revision: 1, worker: "coder" });
    await tick();
    const task = room.snapshot().tasks[0];
    const worker = { role: "worker", name: "coder", taskId: task.id };
    assert.match(task.text, /work.mute_channel/);
    const muted = () => board.workspaceSnapshot().telemetry.attempts[0].muted;
    assert.deepEqual(muted(), []);
    const steer = [];
    const listen = () =>
      board.watchChannel(task.assignmentRef, async (text, id) => {
        steer.push({ text, id });
        return { accepted: true, delivered: true };
      });
    listen();
    call(worker, "mute_channel", { channel: "handoffs" }, "mute-1");
    call(lead, "post_channel", { channel: "handoffs", text: "receipt-1" }, "post-1");
    call(lead, "post_channel", { channel: "handoffs", text: "receipt-1" }, "post-1");
    call(lead, "post_channel", { channel: "general", text: "unmuted notice" });
    await tick();
    assert.deepEqual(
      steer.map((n) => n.text),
      ["Team channel #general · lead: unmuted notice"],
    );
    assert.equal(call(worker, "read_channel", { channel: "handoffs" }).posts.length, 1);
    assert.deepEqual(muted(), ["handoffs"]);
    board.close();
    board = open();
    listen();
    await tick();
    assert.deepEqual(muted(), ["handoffs"]);
    call(lead, "post_channel", { channel: "handoffs", text: "receipt-2" });
    call(lead,"post_channel",{channel:"handoffs",text:"receipt-3"});
    assert.equal(call(worker, "get", { id: item.id }).channelUpdates, undefined);
    const result = call(worker, "unmute_channel", { channel: "handoffs" }, "unmute-1");
    assert.deepEqual(result.channelUpdates, [{ channel: "handoffs", unread: 2 }]);
    assert.deepEqual(call(worker, "unmute_channel", { channel: "handoffs" }, "unmute-1"), result);
    assert.deepEqual(call(worker, "mute_channel", { channel: "handoffs" }, "mute-1").muted, true);
    assert.deepEqual(muted(), [], "a replay must not reinstate the old mute");
    call(worker, "mute_channel");
    call(lead, "post_channel", { channel: "general", text: "held until release" });
    release({ status: "failed", text: "retry needed" });
    await tick();
    assert.deepEqual(muted(), []);
    assert.equal(board.workspaceSnapshot().telemetry.attempts[0].outcome, "failed");
    const current = call(lead, "get", { id: item.id }).item;
    call(lead, "assign", { id: item.id, revision: current.revision, worker: "coder" });
    await tick();
    const next = { ...worker, taskId: room.snapshot().tasks[1].id };
    assert.match(call(worker, "unmute_channel").error, /ended/);
    assert.deepEqual(call(next, "get", { id: item.id }).channelUpdates, [{ channel: "general", unread: 1 }]);
    release({ status: "failed", text: "finished fixture" });
    await tick();
  } finally {
    board?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("one reviewer session across cards uses per-attempt baselines and deduplicates replay after restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ow-attempts-"));
  const file = join(dir, "board.json");
  let journal = new AttemptJournal(file);
  const usage = (input, output, cached = 0) => ({ input, output, cached });
  const sample = (ref, id, value, baseline = false) =>
    journal.cumulative(ref, "shared-reviewer", id, null, value, baseline);
  const open = (ref, card, source) =>
    journal.start({
      id: card,
      assignmentRef: ref,
      revision: 1,
      assignee: source ? "Finch" : "Aster",
      verifies: source,
    });
  try {
    open("a", "work-1");
    journal.record("a", "implementation", "1", "t1", usage(10000, 2400));
    journal.finish("a", "review");
    open("r", "work-2", "work-1");
    sample("r", "baseline", usage(22000, 2000), true);
    sample("r", "receipt", usage(23750, 2350, 600));
    journal.finish("r", "review");
    open("b", "work-1");
    journal.record("b", "followup", "1", "t2", usage(3200, 700));
    journal.finish("b", "review");
    open("r2", "work-4", "work-3");
    sample("r2", "without baseline", usage(24200, 2800));
    sample("r2", "next", usage(24400, 2830));
    journal.finish("r2", "review");
    journal.close();
    journal = new AttemptJournal(file);
    sample("r", "receipt", usage(23750, 2350, 600));
    journal.record("a", "implementation", "1", "t1", usage(10000, 2400));
    const result = journal.snapshot();
    assert.deepEqual(result.byCard["work-1"], { implementation: 16300, review: 2100, measured: 3, partial: false });
    assert.equal(result.byCard["work-2"].review, 2100);
    assert.deepEqual(result.byCard["work-3"], { implementation: 0, review: 230, measured: 1, partial: true });
    assert.equal(result.totals.tokens, 18630);
    assert.equal(result.attempts.filter((a) => a.card === "work-1").length, 2);
  } finally {
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("vendor receipts normalize cached input within the total and ignore duplicate reporting levels", () => {
  assert.deepEqual(
    externalUsage("claude", {
      type: "result",
      usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 5 },
    }),
    { input: 16, output: 5, cached: 4 },
  );
  assert.equal(
    externalUsage("claude", { type: "assistant", usage: { input_tokens: 10, output_tokens: 5 } }),
    undefined,
  );
  assert.deepEqual(
    externalUsage("codex", {
      type: "turn.completed",
      usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 5 },
    }),
    { input: 10, output: 5, cached: 4 },
  );
  assert.deepEqual(
    externalUsage("opencode", {
      type: "step_finish",
      part: { id: "step", tokens: { input: 10, output: 3, reasoning: 2, cache: { read: 4, write: 2 } } },
    }),
    { input: 16, output: 5, cached: 4 },
  );
  assert.equal(externalUsage("codex", { type: "turn.completed", usage: {} }), undefined);
});

test("a resumed session reports attached skills without losing its last context measurement", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ow-inspector-"));
  const file = join(dir, "board.json");
  let journal = new AttemptJournal(file);
  t.after(async () => { journal.close(); await rm(dir, {recursive:true,force:true}); });
  const bind = (id, skills, tools) => journal.bindContext("lead", {
    id, snapshot:async () => ({session:{compaction_config:{context_window:1000},skills,tool_policy:{tools}}})
  }, {request:async () => ({skills:[{name:"review",description:"Review a submission",source:"coworker_bundle"}]})});
  await bind("first", undefined, {work__assign:{internal:"private"},coding__read_file:{}});
  assert.equal(journal.snapshot().contexts[0].skills, undefined);
  journal.native(null, {sessionId:"first",event:{type:"model_usage",event_id:5,turn_id:"turn",data:{input_tokens:200,output_tokens:12}}});
  journal.close();
  journal = new AttemptJournal(file);
  await bind("first", ["review"]);
  const current = journal.snapshot().contexts[0];
  assert.equal(current.used,212);
  assert.deepEqual(current.tools,["coding__read_file","work__assign"]);
  const compact=(id,manual=false)=>journal.native(null,{sessionId:"first",
    event:{type:"compacted",event_id:id,data:{manual,estimatedTokensAfter:100}}});
  compact(6);
  compact(6);
  compact(4);
  assert.equal(journal.snapshot().contexts[0].compactions,1);
  assert.equal(journal.snapshot().contexts[0].used,100);
  journal.recordCompaction("first",55);
  compact(7,true);
  assert.equal(journal.snapshot().contexts[0].used,55);
  assert.equal(journal.snapshot().contexts[0].compactions,2);
  assert.deepEqual(current.skills,[{name:"review",description:"Review a submission",source:"coworker_bundle"}]);
  await bind("second", []);
  assert.deepEqual(journal.snapshot().contexts[0].skills,[]);
  assert.equal(journal.snapshot().contexts[0].tools,undefined);
  assert.equal(journal.snapshot().contexts[0].compactions,undefined);
  assert.equal(journal.snapshot().contexts[0].used,null);
  await bind("third", undefined);
  assert.equal(journal.snapshot().contexts[0].skills,undefined);
});

test("group and DM transcripts are durable, scoped to agent membership, and safe to observe", async t => {
  const dir=await mkdtemp(join(tmpdir(),"ow-team-rooms-"));
  const roles={aster:"builder",finch:"reviewer",vale:"researcher"};
  const room=new Mailroom(Object.keys(roles).map(name=>({name,run:async()=>new Promise(()=>{})})));
  const open=()=>new WorkBoard(join(dir,"board.json"),room,roles,()=>true,()=>{});
  let board=open(),seq=0;
  t.after(async()=>{board.close();await rm(dir,{recursive:true,force:true});});
  const call=(actor,name,args,id=String(++seq))=>board.execute(actor,name,args,{sessionId:"s",turnId:"t",callId:id});
  const lead={role:"lead"};
  assert.deepEqual(board.workspaceSnapshot().rooms.map(r=>r.title),["#common","#celebration"]);
  const actors={};
  for(const name of Object.keys(roles)){
    const {item}=call(lead,"create",{title:name,criteria:"ok"});
    call(lead,"assign",{id:item.id,revision:1,worker:name});
    await new Promise(resolve=>setImmediate(resolve));
    actors[name]={role:"worker",name,taskId:room.snapshot().tasks.find(t=>t.worker===name).id};
  }
  const {aster,finch,vale}=actors;
  const dm=call(aster,"open_conversation",{members:["finch"]});
  assert.equal(call(finch,"open_conversation",{members:["aster"]}).id,dm.id);
  const group=call(lead,"open_conversation",{title:"Review circle",members:["aster","finch"]});
  assert.equal(call(aster,"open_conversation",{title:"Review circle",members:["lead","finch"]}).id,group.id);
  const post=call(aster,"post_channel",{channel:dm.id,text:"Which receipt?"},"dm-post");
  assert.equal(call(aster,"post_channel",{channel:dm.id,text:"Which receipt?"},"dm-post").id,post.id);
  call(lead,"post_channel",{channel:group.id,text:"Check both export receipts."});
  assert(!call(vale,"list_conversations",{}).rooms.some(r=>r.id===dm.id || r.id===group.id));
  for(const op of ["read_channel","post_channel","react"])
    assert.match(call(vale,op,{channel:dm.id,text:"x",post:post.id,emoji:"🎉"}).error,/membership/);
  assert.match(call(lead,"read_channel",{channel:dm.id}).error,/membership/);
  assert.equal(board.journal.history(dm.id)[0].text,"Which receipt?");
  const delivery=call(finch,"list_conversations",{}).channelUpdates;
  assert.deepEqual(new Set(delivery.map(p=>p.channel)),new Set([group.id,dm.id]));
  assert.equal(call(vale,"list",{}).channelUpdates,undefined);
  call(finch,"react",{channel:dm.id,post:post.id,emoji:"🎉"});
  call(finch,"react",{channel:dm.id,post:post.id,emoji:"🎉"});
  board.close();board=open();
  assert.deepEqual(board.journal.history(dm.id)[0].reactions,[{emoji:"🎉",count:1}]);
  assert.deepEqual(board.workspaceSnapshot().rooms.find(r=>r.id===group.id).members,["aster","finch","lead"]);
});

test("ticket and channel screenshot links survive restart, stay board-scoped and share once on retry",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"ow-images-"));
  const file=join(dir,"board.json");
  let journal=new AttemptJournal(file);
  const other=new AttemptJournal(join(dir,"other.json"));
  t.after(async()=>{journal.close();other.close();await rm(dir,{recursive:true,force:true});});
  const bytes=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH7kAAAAASUVORK5CYII=","base64");
  const id=journal.saveCapture(bytes,["work-5","work-3"],"Game over","maker","ref");
  const artifact = {id:"art_"+"e".repeat(64),card:"work-5",filename:"test.log",caption:"Test log",
    mediaType:"application/octet-stream",agent:"maker",assignmentRef:"work-5/2",sha:"ref",time:new Date().toISOString()};
  const fileBytes = Buffer.from("Checked.");
  assert.deepEqual(journal.saveArtifact(artifact,fileBytes),artifact);
  assert.deepEqual(journal.saveArtifact({...artifact,caption:"Duplicate action"},Buffer.alloc(1)),artifact);
  assert.equal(other.artifact(artifact.id),undefined);
  assert(other.image(id)===undefined);
  assert(journal.shareCapture("other","other","common",id,"look","x").error);
  const post=journal.shareCapture("maker","maker","common",id,"Game over","y");
  assert.deepEqual(journal.shareCapture("maker","maker","common",id,"Game over","y"),post);
  journal.close();journal=new AttemptJournal(file);
  assert.deepEqual(journal.image(id),bytes);
  assert.deepEqual(journal.artifact(artifact.id).body,fileBytes);
  assert.deepEqual(journal.ticketArtifacts(),[artifact]);
  assert.equal(journal.ticketImages().length,2);
  assert.deepEqual(journal.history("common")[0].screenshots,[{id,caption:"Game over"}]);
});

test("promo clips retain one asset across a ticket, a channel retry and restart",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"ow-promo-"));
  const file=join(dir,"board.json");
  let journal=new AttemptJournal(file);
  const other=new AttemptJournal(join(dir,"other.json"));
  t.after(async()=>{journal.close();other.close();await rm(dir,{recursive:true,force:true});});
  const clip={body:Buffer.from("sample media"),poster:Buffer.from("poster"),seconds:15};
  const id=journal.saveVideo(clip,"work-11","Dodge the traffic","arcade-studio","abc123");
  assert.equal(other.video(id),undefined);
  assert.ok(journal.shareVideo("other","celebration",id,"Watch","x").error);
  const post=journal.shareVideo("arcade-studio","celebration",id,"Watch","y");
  assert.deepEqual(journal.shareVideo("arcade-studio","celebration",id,"Watch","y"),post);
  journal.close();journal=new AttemptJournal(file);
  assert.deepEqual(journal.video(id),clip.body);
  assert.deepEqual(journal.video(id,true),clip.poster);
  assert.deepEqual(journal.ticketVideos().map(v=>[v.id,v.card,v.revision]),[[id,"work-11","abc123"]]);
  assert.deepEqual(journal.history("celebration").map(p=>p.videos),[[{id,caption:"Dodge the traffic",seconds:15}]]);
});

test("worker assignment history preserves A → B → A and ticket reports across restart",async () => {
  const dir = await mkdtemp(join(tmpdir(),"ow-worker-history-"));
  const file = join(dir,"work-board.json");
  let release;
  const room = new Mailroom({name:"coder",run:()=>new Promise(resolve=>{release=resolve;})});
  const open = () => new WorkBoard(file,room,{coder:"implementer"},()=>true,()=>{});
  const tick = () => new Promise(resolve=>setImmediate(resolve));
  let board = open(), seq = 0;
  const lead = {role:"lead"};
  const call = (actor,tool,args,id=String(++seq)) => board.execute(actor,tool,args,{sessionId:"session",turnId:"turn",callId:id});
  const get = id => call(lead,"get",{id}).item;
  const assign = (id,key) => call(lead,"assign",{id,revision:get(id).revision,worker:"coder"},key);
  try {
    const a = call(lead,"create",{title:"A",criteria:"Check the changes"}).item.id;
    const b = call(lead,"create",{title:"B",criteria:"Check the changes"}).item.id;
    assert.ok(assign(a,"a-first").item);
    await tick();
    const first = room.snapshot().tasks[0];
    const worker = {role:"worker",name:"coder",taskId:first.id};
    const report = {id:a,revision:get(a).revision,outcome:"blocked",evidence:"First result"};
    assert.ok(call(worker,"report",report,"report-a").item);
    assert.ok(call(worker,"report",report,"report-a").item);
    assert.ok(assign(b,"b-first").item);
    assert.ok(call(lead,"cancel",{id:b,revision:get(b).revision}).item);
    release({status:"completed",text:"First result"});
    await tick();
    assert.ok(assign(a,"a-second").item);
    assert.ok(assign(a,"a-second").item);
    await tick();
    const history = board.workspaceSnapshot().assignments;
    assert.deepEqual(history.map(row=>row.card),[a,b,a]);
    assert.deepEqual(history[0].updates.map(row=>row.text),["First result"]);
    assert.equal(history[1].beforeStart.status,"cancelled");
    assert.equal(history[2].updates,undefined);
    assert.equal(history[2].ref,room.snapshot().tasks.at(-1).assignmentRef);
    release({status:"completed",text:"Second result"});
    await tick();
    board.close();
    board = open();
    assert.deepEqual(board.workspaceSnapshot().assignments,history);
  } finally {
    board.close();
    await rm(dir,{recursive:true,force:true});
  }
});

test("Lead token hours include only timed Lead receipts and preserve receipt deduplication",async t => {
  const dir = await mkdtemp(join(tmpdir(),"ow-lead-hours-"));
  const file = join(dir,"work-board.json");
  const now = Date.UTC(2026,10,25,1,15);
  t.mock.method(Date,"now",()=>now);
  const hour = 3_600_000;
  const start = Math.floor(now/hour)*hour;
  const counts = {input:20,output:5,cached:10};
  let journal = new AttemptJournal(file);
  try {
    journal.record(null,"lead","legacy","turn",counts);
    journal.native(null,{
      sessionId:"lead",
      event:{type:"model_usage",event_id:1,turn_id:"turn",data:{input_tokens:20,output_tokens:5,cached_input_tokens:10}},
    });
    journal.record(null,"lead","previous","turn",counts,start-1);
    journal.record(null,"lead","previous","turn",counts,start);
    journal.record(null,"lead","outside","turn",counts,start-24*hour);
    journal.start({assignmentRef:"work-1/2",id:"work-1",revision:3,assignee:"worker"});
    journal.record("work-1/2","worker","usage","turn",counts,start);
    journal.close();
    journal = new AttemptJournal(file);
    assert.deepEqual(journal.leadUsage(now),[
      {start:start-hour,tokens:25},
      {start,tokens:25},
    ]);
    assert.equal(journal.snapshot().totals.coordination,100);
  } finally {
    journal.close();
    await rm(dir,{recursive:true,force:true});
  }
});
