// A protocol peer stands in for sandbox exec. The client and Board endpoint are real.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAcp } from "../dist/acp.js";
import { WorkMcp } from "../dist/work-mcp.js";

test("MXC exposes the assigned Board through ACP only during the bound turn", {skip:process.platform === "win32", timeout:20000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ow-mxc-peer-"));
  const board = new WorkMcp();
  const calls = [];
  const events = [];
  const endpoint = await board.assignmentUrl([
    {name:"work_get", description:"Read the assigned ticket", inputSchema:{type:"object",properties:{id:{type:"string"}}}},
  ], async (name,args,id) => { calls.push({name,args,id}); return {ticket:"work-5"}; });
  const oldPath = process.env.PATH;
  try {
    const peer = `#!${process.execPath}
const {createInterface}=require("node:readline");
const assert=require("node:assert/strict");
const write=v=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...v})+"\\n");
const pending=new Map();
let declaration;
function call(id,method,params,sessionId) {
  const promise=new Promise(resolve=>pending.set(id,resolve));
  write({id,method:"mcp/message",params:{serverId:declaration.serverId,requestId:id,method,sessionId,
    params:{...params,_meta:{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}});
  return promise;
}
createInterface({input:process.stdin}).on("line",async line=>{
  const m=JSON.parse(line);
  if(!m.method){pending.get(m.id)(m);pending.delete(m.id);return;}
  if(m.method==="initialize") write({id:m.id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{acp:true}}}});
  if(m.method==="session/new") {
    [declaration]=m.params.mcpServers;
    assert.equal(declaration.type,"acp"); assert.equal(declaration.url,undefined);
    const catalog=await call("discovery","tools/list",{});
    assert.equal(catalog.result.result.tools[0].name,"work_get");
    assert.ok((await call("early","tools/call",{name:"work_get"},"s_active")).error);
    write({id:m.id,result:{sessionId:"s_active"}});
  }
  if(m.method==="session/prompt"){
    assert.ok((await call("foreign","tools/call",{name:"work_get"},"s_other")).error);
    const ok=await call("read-ticket","tools/call",{name:"work_get",arguments:{id:"work-5"}},"s_active");
    const update=value=>write({method:"session/update",params:{sessionId:"s_active",update:value}});
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"I will commit the change."}});
    update({sessionUpdate:"tool_call",toolCallId:"git-1",title:"coding.process_start",status:"in_progress",rawInput:{command:"& 'C:/Git/cmd/git.exe' commit -m private-argument"}});
    update({sessionUpdate:"tool_call_update",toolCallId:"git-1",status:"completed"});
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:ok.result.result.content[0].text}});
    write({id:m.id,result:{stopReason:"end_turn"}});
  }
});`;
    await writeFile(join(directory,"openshell"),peer,{mode:0o700});
    process.env.PATH = directory + ":" + oldPath;
    const model={provider:"fixture",name:"tiny"};
    const reply=await runAcp({runtime:"openworker",role:"worker",workspace:"C:\\work\\ticket",url:endpoint.url,
      target:{transport:"mxc",id:"sandbox",name:"implementer-1",gateway:"local",gatewayWorkspace:"default",workspace:"C:\\work",executable:"C:\\bin\\openworker-harness.exe",stateDir:"C:\\work\\state"},
      native:{provider:{id:"fixture",api:"chat-completions"},model,keyless:true},instructions:"Read one ticket",prompt:"Read work-5",
      signal:AbortSignal.timeout(12000),env:{},ready(){},record(event){events.push(event)},confirm(){throw Error("unexpected approval");}});
    assert.deepEqual(JSON.parse(reply),{ticket:"work-5"});
    assert.deepEqual(events.map(e=>e.commentary ?? [e.commandName,e.detail]),[
      "I will commit the change.",["git commit","Started"],[undefined,"Finished"],reply,
    ]);
    assert.ok(!JSON.stringify(events).includes("private-argument"));
    assert.deepEqual(calls,[{name:"work_get",args:{id:"work-5"},id:JSON.stringify(["s_active","read-ticket"])}]);
  } finally {
    process.env.PATH=oldPath;
    endpoint.close();
    await board.close();
    await rm(directory,{recursive:true,force:true});
  }
});
