// The CLI bundles this entry point and starts it inside the Lead's OpenShell sandbox.
// Only the sandbox-side adapter opens the native Rust session.
import { Harness, type ApplicationTools, type Json, type Session } from "@openworkerai/harness-sdk";
import { AgentApp, ndJsonStream } from "@agentclientprotocol/sdk";
import { createHash, randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import type { NativeLeadOptions } from "./acp.js";

const config = JSON.parse(process.argv[2]!) as NativeLeadOptions & { executable:string; stateDir:string };
const { model, provider }=config;
const keyEnv=config.keyless ? undefined : provider.keyEnv;
const app=new AgentApp();
let harness:Harness|undefined, session:Session|undefined, busy=false, instructions="";
let initStarted=false;
app.onRequest("initialize",()=>({protocolVersion:1,agentInfo:{name:"openworker",version:"1"},
  agentCapabilities:{loadSession:true,mcpCapabilities:{http:true}}}));

async function open(params:{cwd:string;mcpServers:unknown[];_meta?:Record<string,unknown>|null}, saved?:string) {
  if(initStarted)throw Error("Session already bound");
  initStarted=true;
  const server=params.mcpServers[0] as {type:string;name:string;url:string}|undefined;
  if(params.mcpServers.length!==1 || server?.type!=="http" || server.name!=="openworker" ||
     !/^http:\/\/127\.0\.0\.1:\d+\/[\da-f-]{36}$/.test(server.url))throw Error("Expected the scoped Board MCP endpoint");
  instructions=String(params._meta?.openworkerInstructions??"");
  const rpc=async(method:string, args:unknown, id:string, signal?:AbortSignal)=>{
    const response=await fetch(server.url,{method:"POST",redirect:"error",signal,headers:{"content-type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",id,method,params:args})});
    if(!response.ok)throw Error("Board MCP unavailable");
    const data=await response.json() as {id:string;error?:unknown;result:any};
    if(data.id!==id || data.error)throw Error("Board MCP rejected the request");
    return data.result;
  };
  await rpc("initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"openworker",version:"1"}},randomUUID());
  const {tools}=await rpc("tools/list",{},randomUUID());
  harness=await Harness.start({executable:config.executable,stateDir:config.stateDir,insideOpenShell:true,sandbox:"off",
    inheritEnv:[...(keyEnv?[keyEnv]:[]),...["SSL_CERT_FILE","NODE_EXTRA_CA_CERTS"].filter(k=>process.env[k])],restart:{maxRestarts:0}});
  await harness.setModelProvider({name:provider.id,api:provider.api,baseUrl:provider.baseUrl,
    ...(keyEnv?{credentials:{apiKeyEnv:keyEnv,storage:"memory"}}:{})});
  const groups=new Map<string,ApplicationTools>(),names:string[]=[];
  for(const tool of tools as {name:string;description:string;inputSchema:Json}[]) {
    const match=/^(work|team|workspace|mailroom)_([a-z][a-z0-9_]*)$/.exec(tool.name);
    if(!match)throw Error("Unknown Board tool");
    const namespace=match[1]!,name=match[2]!;
    const group=groups.get(namespace)??{namespace,tools:{}};
    group.tools[name]={description:tool.description,inputSchema:tool.inputSchema,async execute(args,context){
      const result=await rpc("tools/call",{name:tool.name,arguments:args},context.callId,context.signal);
      const content=result.content?.find((block:{type:string})=>block.type==="text");
      if(!content)throw Error("Missing Board tool result");
      return JSON.parse(content.text) as Json;
    }};
    groups.set(namespace,group);names.push(namespace+"."+name);
  }
  for(const group of groups.values())await harness.registerTools(group);
  const agentName="ow-acp-lead-"+createHash("sha256").update(names.sort().join(",")).digest("hex").slice(0,12);
  // All exposed operations are executed and authorized by the host Board.
  const agent=harness.createAgent({name:agentName,instructions:"You are the OpenWorker engineering team Lead.",tools:names,
    builtinTools:{askUser:false,readHistory:true},approvals:{mode:"never"}});
  await agent.ready();
  session=saved ? await harness.resume({session_id:saved,agent:agentName}) : await agent.newSession({workspace:params.cwd,model});
  return session.id;
}
app.onRequest("session/new",async({params})=>({sessionId:await open(params)}));
app.onRequest("session/load",async({params})=>{await open(params,params.sessionId);return {};});
app.onNotification("session/cancel",async({params})=>{if(session?.id===params.sessionId)await session!.cancel();});
app.onRequest("session/prompt",async({params})=>{
  if(!session || params.sessionId!==session.id || busy)throw Error("Session unavailable");
  busy=true;
  try {
    const text=params.prompt.map(block=>{if(block.type!=="text")throw Error("Expected text");return block.text;}).join("\n");
    const stream=await session.runStreamed(text,{instructionAddendum:instructions,limits:config.limits});
    for await(const event of stream){
      const s=event.summary;
      if(s?.type==="tool_started" || s?.type==="tool_finished"){
        const label=s.qualifiedName??s.tool;
        await connection.client.notify("session/update",{sessionId:session.id,update:s.type==="tool_started"
          ? {sessionUpdate:"tool_call",toolCallId:s.callId,title:label,status:"in_progress"}
          : {sessionUpdate:"tool_call_update",toolCallId:s.callId,status:"completed"}});
      }
    }
    const result=await stream.result();
    if(result.status==="cancelled")return {stopReason:"cancelled"};
    if(result.status!=="completed")throw Error("Native turn "+result.status+"; inspect the Board before retrying");
    await connection.client.notify("session/update",{sessionId:session.id,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:result.finalOutput??""}}});
    return {stopReason:"end_turn"};
  }finally{busy=false;}
});
const connection=app.connect(ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
process.stdin.once("end",()=>{void harness?.shutdown();});
