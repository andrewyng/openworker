import { McpOverAcpProvider, type McpMessageParams, type McpServerRegistration } from "@agentclientprotocol/sdk/unstable";
import type { ApprovalMode } from "./config.js";
import type { ModelRef, ProviderSpec } from "./providers.js";
import { openManagedTransport } from "./managed-transport.js";
import type { OpenShellSession } from "./openshell.js";
import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, type McpServer, type NewSessionResponse, type PromptResponse, type SessionUpdate, type SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk";
import { VendorSessionMissing, UsageError } from "./config.js";
import { activityEdit, commandDetails, commandTarget, failureReason, toolTarget, type ActivityDetails, type TraceEvent } from "./trace.js";
import { workerEnv } from "./external-worker.js";
import { localWorkerExecutable } from "./worker-runtime.js";

export const acpExecutable = (runtime:"claude"|"codex") => runtime === "claude" ? "claude-agent-acp" : "codex-acp";

export type NativeLeadOptions = {limits?:import("./output-limits.js").OutputBudget;model:ModelRef;provider:ProviderSpec;keyless:boolean;approvalMode?:ApprovalMode;reviewer?:ModelRef};

type AcpTurn = {
  native?: NativeLeadOptions;
  runtime:"claude"|"codex"|"openworker"|"agy"; role:"lead"|"worker"; workspace:string; url:string;
  target?:OpenShellSession; instructions:string; prompt:string; model?:string; resume?:string;
  claudeAutoReview?:boolean; codexAutoReview?:boolean;
  signal:AbortSignal; env:NodeJS.ProcessEnv;
  ready(id:string):void; record(event:TraceEvent):void;
  confirm(title:string, detail:string, signal:AbortSignal):Promise<boolean>;
};

function publicTool(title:string, kind?:string) {
  const board = /^(?:mcp__openworker__|openworker[./_: ]+|MCP Tool )?(coding|work|workspace|team|browser|mailroom)[._]+([a-z_]+)$/i.exec(title);
  if(board)return board[1]+"."+board[2];
  const kinds:Record<string,string>={read:"coding.read_file",edit:"coding.edit_file",execute:"coding.run_shell",search:"coding.search_files",fetch:"browser.fetch"};
  return (kind && kinds[kind]) || "runtime.tool";
}

export async function runAcp(input:AcpTurn):Promise<string> {
  input.signal.throwIfAborted();
  const detailedWorker = input.role === "worker" && input.runtime !== "openworker";
  const autoReview = input.runtime==="claude" && input.role==="worker" && input.claudeAutoReview===true;
  let autoReviewFallback=false;
  const env = input.runtime==="openworker" ? {} : workerEnv(input.runtime,input.target ? {} : input.env);
  if (input.runtime === "codex") env.CODEX_CONFIG = JSON.stringify({
    ...(input.model ? {model:input.model} : {}), approval_policy:"on-request", approvals_reviewer:input.codexAutoReview && input.role==="worker"?"auto_review":"user",
    sandbox_mode:input.role==="lead"?"read-only":"workspace-write",
    features:{shell_tool:input.role!=="lead",multi_agent:false,plugins:false,apps:false},
    developer_instructions:input.instructions,
  });
  if (input.runtime === "agy" && (input.target || input.role !== "worker"))
    throw new UsageError("Antigravity ACP requires a local worker assignment.");
  const binary = input.runtime === "openworker" ? "node"
    : input.runtime === "agy" ? localWorkerExecutable("agy", input.env)
    : acpExecutable(input.runtime);
  if (!binary) throw new UsageError("Install the Antigravity CLI (agy) on the Board host.");
  if(input.runtime==="openworker" && (!input.target || !input.native?.provider || (input.role!=="lead" && input.target?.transport!=="mxc")))throw new UsageError("Native ACP requires an OpenShell Lead and a configured model.");
  const native=input.native && input.target ? {...input.native,role:input.role,executable:input.target.executable,stateDir:input.target.stateDir+"/acp-lead"} : undefined;
  const args = input.runtime === "agy" ? ["acp", "--sandbox"] : [];
  const transport=await openManagedTransport(binary,input.workspace,env,input.url,input.signal,input.target,args,native);
  const {child}=transport;
  let session:string|undefined, live=false, prose="";
  const calls = new Map<string,{label:string;done:boolean;details?:ActivityDetails}>();
  const app = new ClientApp();
  function flush(finalReply = false) {
    if (!prose.trim()) return;
    input.record({kind:"tool",label:"Agent update",time:new Date().toISOString(),commentary:prose.slice(0,8192),...(finalReply ? {finalReply:true} : {})});
    prose="";
  }
  function observe(update:SessionUpdate) {
    if (update.sessionUpdate==="agent_message_chunk" && update.content.type==="text") {
      prose=(prose+update.content.text).slice(0,65536);
    } else if (update.sessionUpdate==="tool_call" || update.sessionUpdate==="tool_call_update") {
      if (update.kind==="think") return;
      flush();
      const id=update.toolCallId, prior=calls.get(id);
      if (prior?.done) return;
      const label=prior?.label ?? publicTool(update.title ?? "",update.kind ?? undefined);
      const time=new Date().toISOString();
      let details = prior?.details;
      if (detailedWorker) {
        const raw = update.rawInput as {command?: unknown} | undefined;
        const output = update.rawOutput as {output?: unknown; stdout?: unknown; exitCode?: unknown; exit_code?: unknown} | undefined;
        const text = update.content?.flatMap(part => part.type === "content" && part.content.type === "text" ? [part.content.text] : []).join("\n");
        const command = label === "coding.run_shell" ? commandDetails(raw?.command ?? details?.command ?? update.title,
          output?.output ?? output?.stdout ?? (text || details?.output || update.rawOutput),
          output?.exitCode ?? output?.exit_code ?? details?.exitCode) : undefined;
        const edits = update.content?.flatMap(part => {
          if (part.type !== "diff") return [];
          const edit = activityEdit(part.path, part.oldText ?? "", part.newText);
          return edit ? [edit] : [];
        }).slice(0, 3);
        details = {...details, ...command, ...(edits?.length ? {edits} : {})};
      }
      const target = details?.command && label === "coding.run_shell" ? commandTarget(details.command) : toolTarget(label,update.rawInput);
      if (!prior) input.record({kind:"tool",callId:id,label,time,...target,toolDetails:details,detail:"Started"});
      const done=update.status==="completed" || update.status==="failed";
      if (done) input.record({kind:"tool",callId:id,label,time,...target,toolDetails:details,
        ...(update.status==="failed"?{failureReason:failureReason(update.rawOutput,details?.exitCode)}:{}),detail:update.status==="completed"?"Finished":"Failed"});
      calls.set(id,{label,done,details});
    }
  }
  app.onNotification("session/update",({params})=>{
    if (live && params.sessionId===session) {
      if (autoReview && params.update.sessionUpdate==="current_mode_update" && params.update.currentModeId!=="auto")
        autoReviewFallback=true;
      observe(params.update);
    }
  });
  app.onRequest("session/request_permission",async({params,signal})=>{
    const options=params.options;
    if (!live || params.sessionId!==session || signal.aborted || input.signal.aborted)
      return {outcome:{outcome:"cancelled"}};
    if (autoReview) {
      autoReviewFallback=true;
      input.record({kind:"approval",label:"Claude auto review",time:new Date().toISOString(),detail:"Client permission requested and declined"});
      return {outcome:{outcome:"cancelled"}};
    }
    const call=params.toolCall;
    const raw=call.rawInput as Record<string,unknown>|undefined;
    const detail=[raw?.command,raw?.file_path,raw?.path,raw?.id].find((v):v is string=>typeof v==="string") ?? call.title ?? "";
    const allow=options.find(o=>o.kind==="allow_once");
    const label = calls.get(call.toolCallId)?.label ?? publicTool(call.title ?? "", call.kind ?? undefined);
    const approval = {kind:"approval" as const, label, callId:call.toolCallId};
    if (detailedWorker && allow)
      input.record({...approval,time:new Date().toISOString(),detail:"Waiting for human decision"});
    const approved=!!allow && await input.confirm(call.title ?? "Agent tool request",detail,AbortSignal.any([signal,input.signal]));
    if (detailedWorker && allow && !signal.aborted && !input.signal.aborted)
      input.record({...approval,time:new Date().toISOString(),detail:approved ? "Allowed · human" : "Denied · human"});
    const decision=approved ? allow : options.find(o=>o.kind==="reject_once");
    return decision && !signal.aborted && !input.signal.aborted ? {outcome:{outcome:"selected",optionId:decision.optionId}} : {outcome:{outcome:"cancelled"}};
  });
  const mxc=input.target?.transport==="mxc";
  const mcp=mxc ? new McpOverAcpProvider() : undefined;
  if(mcp)app.onRequest("mcp/message",(raw:unknown)=>{
    if(!raw || typeof raw!=="object" || !("serverId" in raw) || typeof raw.serverId!=="string" || !("requestId" in raw) || typeof raw.requestId!=="string" || !("method" in raw) || typeof raw.method!=="string")
      throw new UsageError("Malformed MCP over ACP request.");
    return raw as McpMessageParams;
  },mcp.handleRequest);
  let registration:McpServerRegistration|undefined;
  const connection=app.connect(ndJsonStream(Writable.toWeb(transport.stdin),Readable.toWeb(transport.stdout) as ReadableStream<Uint8Array>));
  child.once("error",()=>connection.close(new UsageError("Could not launch "+binary+".")));
  child.once("close",()=>connection.close(new UsageError("The ACP adapter exited.")));
  let cancellation:Promise<void>|undefined;
  const cancel=()=>{
    if (session) cancellation=connection.agent.notify("session/cancel",{sessionId:session}).catch(()=>{});
  };
  input.signal.addEventListener("abort",cancel,{once:true});
  try {
    const setup=AbortSignal.any([input.signal,AbortSignal.timeout(60000)]);
    const init=await connection.agent.request("initialize",{protocolVersion:1,clientCapabilities:{},
      clientInfo:{name:"openworker",version:"1"}},{cancellationSignal:setup,stopWaitingOnCancel:true});
    const capabilities=init.agentCapabilities?.mcpCapabilities as {http?:boolean;acp?:boolean}|undefined;
    if(init.protocolVersion!==1 || !(mxc?capabilities?.acp:capabilities?.http))
      throw new UsageError("The adapter does not support the Board's MCP transport.");
    if(mcp)registration=mcp.registerServer(connection.agent,{name:"openworker",
      admit(request){
        if(request.method === "tools/list")return;
        if(request.method!=="tools/call" || !live || !session || request.requireSession()!==session)request.rejectSession();
      },
      async handler({method,params,requestId,signal}){
        const response=await fetch(input.url,{method:"POST",redirect:"error",signal:AbortSignal.any([input.signal,signal]),
          headers:{"Content-Type":"application/json", ...(session ? {"Mcp-Session-Id":encodeURIComponent(session)} : {})},
          body:JSON.stringify({jsonrpc:"2.0",id:requestId,method,params})});
        if(!response.ok)throw new UsageError("The assigned Board endpoint is unavailable.");
        const rpc=await response.json() as {id:unknown;result:unknown;error?:{code:number;message:string}};
        if(rpc.id!==requestId)throw new UsageError("The Board returned a mismatched request ID.");
        return rpc.error?{error:rpc.error}:{result:rpc.result};
      }});
    const mcpServers=registration ? [registration.declaration] : [{type:"http",name:"openworker",url:transport.url,headers:[]} satisfies McpServer];
    const settings=input.runtime==="openworker" ? {_meta:{openworkerInstructions:input.instructions}} : input.runtime==="claude" ? {_meta:{claudeCode:{options:{
      strictMcpConfig:true,settingSources:["user"],permissionMode:"default",
      ...(input.model?{model:input.model}:{}),...(input.role==="lead"?{tools:[]}:{}),
      systemPrompt:input.instructions,
    }}}} : {};
    const params={cwd:input.workspace,mcpServers,...settings};
    let configuration: NewSessionResponse["configOptions"];
    if (input.resume) {
      if (!init.agentCapabilities?.loadSession) throw new VendorSessionMissing("This adapter cannot reload the saved session.");
      try {
        const loaded = await connection.agent.request<NewSessionResponse>("session/load",{...params,sessionId:input.resume},{cancellationSignal:setup,stopWaitingOnCancel:true});
        configuration = loaded?.configOptions;
      } catch(error) {
        if ((error as {code?:number}).code===-32002) throw new VendorSessionMissing("The saved ACP session is unavailable.");
        throw error;
      }
      session=input.resume;
    } else {
      const created = await connection.agent.request<NewSessionResponse>("session/new",params,{cancellationSignal:setup,stopWaitingOnCancel:true}).catch(error => {
        if (input.runtime === "agy" && (error as {code?:number}).code === -32000)
          throw new UsageError("Sign in to Antigravity on the Board host with agy, then retry the assignment.");
        throw error;
      });
      session = created.sessionId;
      configuration = created.configOptions;
    }
    if (input.runtime === "agy" && input.model) {
      const model = configuration?.find(option => option.category === "model");
      if (!model || model.type !== "select") throw new UsageError("This Antigravity version cannot select a model over ACP.");
      if (model.currentValue !== input.model) {
        const selected = await connection.agent.request<SetSessionConfigOptionResponse>("session/set_config_option",
          {sessionId: session, configId: model.id, value: input.model},
          {cancellationSignal: setup, stopWaitingOnCancel: true}).catch(() => {
          throw new UsageError("Antigravity could not select this model. Choose a model from agy models.");
        });
        if (!selected.configOptions.some(option => option.id === model.id && option.type === "select" && option.currentValue === input.model))
          throw new UsageError("Antigravity did not select the requested model.");
      }
    }
    if (autoReview) {
      let config: SetSessionConfigOptionResponse;
      try {
        config=await connection.agent.request<SetSessionConfigOptionResponse>("session/set_config_option",
          {sessionId:session,configId:"mode",value:"auto"},{cancellationSignal:setup,stopWaitingOnCancel:true});
      } catch(error) {
        if (setup.aborted || (error as {code?:number}).code===-32000) throw error;
        throw new UsageError("The Claude ACP adapter could not enable auto mode. Check the adapter version, model and organization settings.");
      }
      if (!config.configOptions.some(option=>option.id==="mode" && option.type==="select" && option.currentValue==="auto"))
        throw new UsageError("Claude Code did not enter auto mode. Check model and organization settings.");
      input.record({kind:"tool",label:"Claude auto review",time:new Date().toISOString(),detail:"ACP session confirmed auto mode"});
    }
    live=true; input.ready(session);
    const result=await connection.agent.request<PromptResponse>("session/prompt",{sessionId:session,prompt:[{type:"text",text:input.prompt}],...(mxc?{_meta:{openworkerInstructions:input.instructions}}:{})},{cancellationSignal:input.signal,stopWaitingOnCancel:true});
    input.signal.throwIfAborted();
    if (autoReviewFallback) throw new UsageError("Claude Code could not complete this assignment using auto review alone. Check the ticket before retrying.");
    if(result.stopReason!=="end_turn") throw new UsageError("ACP turn stopped: "+result.stopReason);
    const reply = prose.trim();
    if (detailedWorker) flush(true);
    else if (input.runtime === "openworker" && input.role === "worker") flush();
    return reply;
  } catch(error) {
    if (input.signal.aborted || error instanceof UsageError) throw error;
    if ((error as {code?:number}).code===-32000) throw new UsageError("The ACP adapter requires a model login.");
    throw new UsageError("The ACP adapter disconnected or rejected the request. Check the adapter and its model login.");
  } finally {
    live=false;
    input.signal.removeEventListener("abort",cancel);
    if (cancellation) await Promise.race([cancellation,new Promise<void>(resolve=>setTimeout(resolve,500).unref())]);
    transport.close();connection.close();await registration?.dispose();
  }
}
