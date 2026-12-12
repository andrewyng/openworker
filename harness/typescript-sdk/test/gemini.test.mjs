import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {Harness} from "../dist/index.js";

test("native Gemini streams, replays a signed call, and applies session context limits",{skip:!process.env.OW_TS_TEST_HOST,timeout:60000},async t=>{
  const state=await mkdtemp(join(tmpdir(),"ow-gemini-test-"));
  const requests=[];
  const server=createServer(async(req,res)=>{
    let body="";for await(const chunk of req)body+=chunk;
    requests.push({url:req.url,key:req.headers["x-goog-api-key"],body:JSON.parse(body)});
    const parts=requests.length===1?[{functionCall:{id:"call-42",name:"app__probe",args:{}},thoughtSignature:"fixture-signature"}]:[{text:"Verified."}];
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    res.end("data: "+JSON.stringify({candidates:[{content:{role:"model",parts},finishReason:"STOP"}],usageMetadata:{promptTokenCount:18,candidatesTokenCount:4}})+"\n\n");
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));let h;
  t.after(async()=>{await h?.shutdown();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(state,{recursive:true,force:true})});
  h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:state,sandbox:"off"});
  await h.setModelProvider({name:"fixture",api:"gemini",baseUrl:"http://127.0.0.1:"+server.address().port+"/v1beta",credentials:{apiKey:"local-fixture",storage:"memory"}});
  let calls=0;await h.registerTools({namespace:"app",tools:{probe:{description:"Read a fixture",inputSchema:{type:"object",properties:{}},execute:()=>{calls++;return {receipt:"fixture-value"}}}}});
  const agent=h.createAgent({name:"gemini-test",instructions:"Use the fixture tool.",tools:["app.probe"],defaultModel:{provider:"fixture",name:"gemini-test"},approvals:{mode:"never"}});
  const session=await agent.newSession({contextLimits:{contextWindow:65536,compactAtPercent:75}}),snap=await session.snapshot();
  assert.equal(snap.session.compaction_config.context_window,65536);assert.equal(snap.session.compaction_config.threshold_pct,.75);
  const result=await session.run("Read the fixture.");
  assert.equal(result.status,"completed",JSON.stringify(result));assert.equal(result.finalOutput,"Verified.");assert.equal(calls,1);
  assert.equal(requests.length,2);assert.equal(requests[0].url,"/v1beta/models/gemini-test:streamGenerateContent?alt=sse");
  assert.equal(requests[0].key,"local-fixture");assert.ok(requests[0].body.tools[0].functionDeclarations.some(f=>f.name==="app__probe"));
  const parts=requests[1].body.contents.flatMap(c=>c.parts);
  assert.equal(parts.find(p=>p.functionCall).functionCall.id,"call-42");assert.equal(parts.find(p=>p.functionResponse).functionResponse.id,"call-42");
  assert.equal(parts.find(p=>p.functionCall).thoughtSignature,"fixture-signature");assert.match(parts.find(p=>p.functionResponse).functionResponse.response.output,/fixture-value/);
});
