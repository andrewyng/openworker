import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness } from "../dist/index.js";
const plan = (steps) => `TEST_RESOURCE_GRANTS ${JSON.stringify(steps)}`;
const call = (name, arguments_) => ({ name, arguments: arguments_ });
async function history(h, s) { return h.request("history/read", { session_id: s.id, after: 0 }); }
async function output(h, s) {
  const item = (await history(h,s)).items.map(v=>v.item).reverse().find(v=>v.type==="function_call_output");
  const result=JSON.parse(item.output); assert.notEqual(result.isError,true,JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}
async function until(fn, description, timeoutMs = 15_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail("Timed out waiting for " + description);
}
test("local callback policy and process ownership are confined to the session", { timeout: 180000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "ow-local-policy-"));
  const workspace = join(root, "work");
  await mkdir(workspace);
  const h = await Harness.start({ executable: process.env.OW_TS_TEST_HOST, stateDir: join(root, "state"), sandbox:"off", scripted:true });
  t.after(async () => { await h.shutdown(); await rm(root, { recursive:true, force:true }); });
  const probe = { description:"Read fixture", inputSchema:{type:"object",properties:{},additionalProperties:false}, execute:()=>({ok:true}) };
  await h.registerTools({namespace:"work",tools:{get:probe,other:probe}});
  const agent = h.createAgent({ name:"lead", instructions:"Test", approvals:{mode:"always"},
    tools:["work.get","work.other","coding.run_shell","coding.process_start","coding.process_stop"] });
  const s = await agent.newSession({workspace});
  await assert.rejects(s.setLocalToolPolicy(["coding.run_shell"]));
  await s.setLocalToolPolicy(["work.get"], true);
  const send = (session, name, args={}) => session.send(plan([call(name,args)]));
  assert.equal((await (await send(s,"work__get")).result()).status,"completed");
  for (const name of ["work__other","coding__run_shell"]) {
    const run = await send(s,name,name.startsWith("coding") ? {command:"echo hello"} : {});
    const {interruptions} = await run.result();
    assert.equal(interruptions[0].kind,"approval");
    await s.respond(interruptions[0],{decision:"deny"});
    await run.result();
  }
  const command = process.platform === "win32" ? "Start-Sleep -Seconds 120" : "exec sleep 120";
  const run = await send(s,"coding__process_start",{command});
  const {interruptions} = await run.result();
  await s.respond(interruptions[0],{decision:"once"});
  await run.result();
  const {process_id} = await output(h,s);
  const other = await agent.newSession({workspace});
  await other.setLocalToolPolicy(["work.get"], true);
  const foreign = await send(other,"coding__process_stop",{process_id});
  assert.equal((await foreign.result()).status,"interrupted");
  await other.cancel();
  await s.setLocalApprovalMode("auto-approve");
  assert.equal((await (await send(s,"work__get")).result()).status,"completed");
  assert.equal((await (await send(s,"coding__process_stop",{process_id})).result()).status,"completed");
  assert.equal((await output(h,s)).status,"stopped");
  const events = await h.request("event/read",{session_id:s.id,after:0});
  assert.equal(JSON.stringify(events).includes("review_started"),false);
});
test("coding files, question policy and managed process lifecycle", {
  timeout:180000,
}, async(t)=> {
  const root=await mkdtemp(join(tmpdir(),"ow-coding-ts-")); const work=join(root,"work"); await mkdir(work);
  const h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,"state"),sandbox:"off",scripted:true});
  t.after(async()=>{await h.shutdown();await rm(root,{recursive:true,force:true});});
  const definition={name:"coder",instructions:"Code.",autoSkipQuestions:true,approvals:{mode:"never"},tools:["coding.write_file","coding.process_start","coding.process_status","coding.process_stop"]};
  const a=h.createAgent(definition); const s=await a.newSession({workspace:work});
  const question=call("ask_user",{question:"Which color?",options:["blue"]});
  const run=await s.send(plan([question,call("coding__write_file",{path:"proof.txt",content:"built"})]));
  assert.equal((await run.result()).status,"completed");
  assert.equal(await readFile(join(work,"proof.txt"),"utf8"),"built");
  assert.match(JSON.stringify(await history(h,s)),/No human answer is available/);
  const ask=await a.newSession({workspace:work,autoSkipQuestions:false});
  const q=await ask.send(plan([question])); const qr=await q.result(); assert.equal(qr.status,"interrupted");
  assert.equal(qr.interruptions[0].kind,"question"); await ask.cancel();
  // Question skipping never grants a tool approval.
  const guarded=h.createAgent({...definition,name:"guarded",approvals:{mode:"always"}});
  const gs=await guarded.newSession({workspace:work});
  const gr=await gs.send(plan([question,call("coding__write_file",{path:"denied.txt",content:"no"})]));
  const r=await gr.result(); assert.equal(r.status,"interrupted"); assert.equal(r.interruptions[0].kind,"approval");
  await gs.send({type:"approval",interactionId:r.interruptions[0].id,decision:"deny"});
  assert.equal((await gr.result()).status,"completed");
  await assert.rejects(readFile(join(work,"denied.txt")));
  assert.equal(h.capabilities.coding_processes,true);
  const command=process.platform==="win32"
    ? "[Console]::WriteLine('started'); Start-Sleep -Seconds 120"
    : "echo $$ > preview.pid; printf started; exec sleep 120";
  const start=await s.send(plan([call("coding__process_start",{command,log_file:true})]));
  assert.equal((await start.result()).status,"completed");
  const launched=await output(h,s);
  const id=launched.process_id;
  await until(async()=> (await readFile(join(work,launched.log_file),"utf8")).includes("started"), "the process log");
  const status=await s.send(plan([call("coding__process_status",{process_id:id})]));
  assert.equal((await status.result()).status,"completed"); assert.equal((await output(h,s)).status,"running");
  if(process.platform==="win32") {
    const stop=await s.send(plan([call("coding__process_stop",{process_id:id})]));
    assert.equal((await stop.result()).status,"completed");
    assert.equal((await output(h,s)).status,"stopped");
    return;
  }
  const pid=Number((await readFile(join(work,"preview.pid"),"utf8")).trim());
  const old=h.pid; process.kill(old,"SIGKILL");
  // Recovery can wait for the macOS supervisor to finish cleaning up the
  // crashed host's process groups before the replacement starts accepting work.
  await until(() => {
    assert.notEqual(h.state, "unavailable", "The harness exhausted its restart attempts");
    return h.state === "ready" && h.pid !== old;
  }, "the replacement harness to become ready", 60_000);
  await until(() => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === "ESRCH") return true; throw error; }
  }, "the crashed host's preview process to exit");
  const recovered=await a.resumeSession(s.reference());
  assert.equal((await recovered.snapshot()).session.permissions.auto_skip_questions,true);
  const stale=await recovered.send(plan([call("coding__process_status",{process_id:id})]));
  assert.equal((await stale.result()).status,"completed");
  assert.match(JSON.stringify(await history(h,recovered)),/Unknown process/);
  assert.equal(await readFile(join(work,launched.log_file),"utf8"),"started");
});
