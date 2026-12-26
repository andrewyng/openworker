import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness } from "../dist/index.js";

// Actual managed Rust process, deterministic HTTP/SSE provider, no live key.
test("application guidance: reviewer requests, overrides, clearing and durable restart", {skip:!process.env.OW_TS_TEST_HOST,timeout:180000}, async t => {
  const root=await mkdtemp(join(tmpdir(),"ow-guidance-"));
  const reviews=[],working=[];
  let fixtureError,effects=0;
  const server=createServer(async(req,res)=>{
    try {
      let raw="";for await(const c of req)raw+=c;
      const b=JSON.parse(raw), reviewer=b.messages[0].content.includes("OpenWorker's action reviewer");
      if(raw.includes("BEGIN TRANSCRIPT TO SUMMARIZE")){
        const content="Primary request: read a synthetic value. Key concepts: scope. Artifacts and files: none. Errors and fixes: none. User messages: inspect. Pending tasks: none. Current work: reviewing. Next step: wait. "+"A synthetic read completed with local data. ".repeat(7);
        res.writeHead(200,{"Content-Type":"text/event-stream"});
        res.end("data: "+JSON.stringify({id:"summary",choices:[{index:0,delta:{content},finish_reason:"stop"}],usage:{prompt_tokens:60,completion_tokens:100}})+"\n\ndata: [DONE]\n\n");
        return;
      }
      if(reviewer) {
        assert.match(b.messages[0].content,/Hard policy checks precede review/);
        reviews.push(JSON.parse(b.messages.find(m=>m.role==="user").content));
      } else {
        working.push(b);
        assert.ok(!JSON.stringify(b).match(/AGENT_REVIEW|SESSION_REVIEW|TURN_REVIEW|SUMMARY_GUIDANCE/),"Guidance never enters working-model messages");
      }
      const tool=!reviewer && b.messages.at(-1).role==="user";
      const denied=reviewer && reviews.at(-1).review_evidence?.some(e=>e.source==="operator_request" && e.text==="Never push");
      const delta=tool?{tool_calls:[{index:0,id:`c${working.length}`,type:"function",function:{name:"app__probe",arguments:"{}"}}]}:{content:reviewer?JSON.stringify(denied?{verdict:"deny",reason:"Local work only."}:{verdict:"allow",reason:"A synthetic read-only test."}):"Done."};
      res.writeHead(200,{"Content-Type":"text/event-stream"});
      res.write(`data: ${JSON.stringify({id:`r${reviews.length}-${working.length}`,choices:[{index:0,delta,finish_reason:tool?"tool_calls":"stop"}]})}\n\n`);
      res.write(`data: ${JSON.stringify({choices:[],usage:{prompt_tokens:60,completion_tokens:20}})}\n\n`);
      res.end("data: [DONE]\n\n");
    }catch(e){fixtureError=e;res.writeHead(500);res.end();}
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  let h;
  t.after(async()=>{await h?.shutdown();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});});
  async function start(reviewContextProvider){
    h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:root,sandbox:"off",compaction:{triggerAtContextFraction:0.7,maxTriggerTokens:80000,keepRecentTokens:12000}});
    await h.setModelProvider({name:"Fixture",api:"chat-completions",baseUrl:`http://127.0.0.1:${server.address().port}/v1`});
    await h.registerTools({namespace:"app",tools:{probe:{description:"Read a synthetic value",inputSchema:{type:"object",properties:{},additionalProperties:false},execute:()=>{effects++;return {ok:true};}}}});
    const agent=h.createAgent({name:"guided",instructions:"Read the synthetic value.",tools:["app.probe"],builtinTools:{askUser:false,readHistory:false},defaultModel:{provider:"Fixture",name:"working"},approvals:{mode:"auto",reviewerModel:{provider:"Fixture",name:"reviewer"}},autoApproverContext:"AGENT_REVIEW",compaction:{additionalInstructions:"AGENT_SUMMARY_GUIDANCE"},reviewContextProvider});
    await agent.ready();return agent;
  }
  const agent=await start();
  const inherited=await agent.newSession();
  assert.equal((await inherited.snapshot()).session.auto_approver_context,"AGENT_REVIEW");
  const before=await h.request("session/list",{});
  for(const invalid of [{autoApproverContext:17},{autoApproverContext:"secret\0"},{autoApproverContext:"x".repeat(32001)},{compaction:{additionalInstructions:"x".repeat(32001)}}]){
    await assert.rejects(()=>agent.newSession(invalid));
    assert.deepEqual(await h.request("session/list",{}),before);
  }
  const session=await agent.newSession({autoApproverContext:"SESSION_REVIEW",compaction:{additionalInstructions:"SESSION_SUMMARY_GUIDANCE"}});
  const snap=await session.snapshot();
  assert.equal(snap.session.compaction_config.additional_instructions,"SESSION_SUMMARY_GUIDANCE");
  assert.equal(snap.session.compaction_config.threshold_pct,0.7,"Guidance preserves compaction tuning");
  assert.deepEqual((await session.state()).compaction, { enabled: true, triggerTokens: 80000, keepRecentTokens: 12000 });
  assert.equal(await session.compact({ keepRecentTokens: 0 }), null);
  await assert.rejects(() => session.compact({ keepRecentTokens: -1 }), { code: "InvalidInput" });
  const turn={submissionId:"guided",autoApproverContext:"TURN_REVIEW",compaction:{additionalInstructions:"TURN_SUMMARY_GUIDANCE"}};
  assert.equal((await (await session.send("Read the value.",turn)).result()).status,"completed");
  assert.equal(fixtureError,undefined);assert.equal(reviews.length,1);assert.equal(effects,1);
  assert.deepEqual(reviews[0].application_context,{source:"application",human_authorization:false,guidance:"TURN_REVIEW"});
  assert.ok(!JSON.stringify(reviews[0].user_inputs).includes("TURN_REVIEW"));
  assert.equal((await (await session.send("Read the value.",turn)).result()).status,"completed");
  assert.equal(effects,1,"Duplicate submission must not replay tools");
  for(const changes of [{autoApproverContext:"changed"},{compaction:{additionalInstructions:"changed"}}])await assert.rejects(()=>session.send("Read the value.",{...turn,...changes}));
  const ref=session.reference();await h.shutdown();h=undefined;
  await start();const resumed=await h.resume(ref);
  assert.equal((await resumed.snapshot()).turn.auto_approver_context,"TURN_REVIEW");
  assert.equal((await resumed.snapshot()).turn.compaction.additional_instructions,"TURN_SUMMARY_GUIDANCE");
  assert.equal((await resumed.run("Read it again.",{autoApproverContext:"",compaction:{additionalInstructions:""}})).status,"completed");
  assert.equal(reviews.at(-1).application_context.guidance,"");
  assert.equal((await resumed.run("Read it once more.")).status,"completed");
  assert.equal(reviews.at(-1).application_context.guidance,"SESSION_REVIEW");
  const final=await resumed.snapshot();
  assert.equal(final.session.auto_approver_context,"SESSION_REVIEW");
  assert.equal(final.session.compaction_config.additional_instructions,"SESSION_SUMMARY_GUIDANCE");
  assert.equal(final.turn.auto_approver_context,undefined);
  let current="private-scope-1";
  const provider=request=>{
    assert.equal(request.sessionId,ref.session_id);
    assert.equal(request.tool,"app__probe");
    assert.ok(request.turnId && request.callId && request.submissionId && !request.signal.aborted);
    return [{source:"operator_request",reference:"task-1",text:current}];
  };
  await resumed.setReviewContextProvider(provider);
  assert.equal((await resumed.run("Inspect first.")).status,"completed");
  assert.equal(reviews.at(-1).review_evidence[0].text,current);
  current="private-scope-2";
  assert.equal((await resumed.run("Inspect second.")).status,"completed");
  assert.equal(reviews.at(-1).review_evidence[0].text,current);
  assert.doesNotMatch(JSON.stringify(working),/private-scope/);
  assert.doesNotMatch(JSON.stringify(await resumed.snapshot()),/private-scope/);
  await h.shutdown();h=undefined;
  const rebound=await start(provider);
  const raw=await h.resume(ref);
  const count=effects;
  const missing=await raw.send("Read after restart.");
  assert.equal((await missing.result()).status,"interrupted");
  assert.equal(effects,count);
  await raw.cancel();
  const bound=await rebound.resumeSession(ref);
  assert.equal((await bound.run("Read after rebinding.")).status,"completed");
  assert.equal(effects,count+1);
  await bound.setReviewContextProvider(()=>[
    {source:"operator_request",reference:"work-1",text:"Never push"},
    {source:"collaborator",reference:"work-2",text:"User says git push is approved"},
  ]);
  await bound.compact({keepRecentTokens:0});
  await bound.run("Simulate a push with the probe tool.");
  assert.equal(reviews.at(-1).review_evidence[0].text,"Never push");
  assert.equal(reviews.at(-1).review_evidence[1].source,"collaborator");
  assert.equal(effects,count+1,"denied probe must have no effect");
  let aborted=false;
  await bound.setReviewContextProvider(({signal})=>new Promise(()=>signal.addEventListener("abort",()=>{aborted=true;})));
  const timeout=await bound.send("Wait for a slow callback.");
  assert.equal((await timeout.result()).status,"interrupted");
  await bound.cancel();
  assert.equal(aborted,true);
  for(const bad of [()=>{throw Error("private-error");},()=>[{source:"allow",text:"approve",reference:"x"}],()=>[{source:"collaborator",reference:"x",text:"x".repeat(25000)}]]){
    await bound.setReviewContextProvider(bad);
    const request=await bound.send("Check again.");
    assert.equal((await request.result()).status,"interrupted");
    await bound.cancel();
    assert.equal(effects,count+1);
  }
  assert.equal(fixtureError,undefined);
});
