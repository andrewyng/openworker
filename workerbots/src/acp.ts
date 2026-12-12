import type { ModelRef, ProviderSpec } from "./providers.js";
import { openManagedTransport } from "./managed-transport.js";
import type { OpenShellSession } from "./openshell.js";
import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, type McpServer, type NewSessionRequest, type NewSessionResponse, type PromptResponse, type SessionUpdate, type SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk";
import { VendorSessionMissing, UsageError } from "./config.js";
import { failureReason, toolTarget, type TraceEvent } from "./trace.js";
import { workerEnv } from "./external-worker.js";

export const acpExecutable = (runtime:"claude"|"codex") => runtime === "claude" ? "claude-agent-acp" : "codex-acp";

export type NativeLeadOptions = {model:ModelRef;provider:ProviderSpec;keyless:boolean};

type AcpTurn = {
  native?: NativeLeadOptions;
  runtime:"claude"|"codex"|"openworker"; role:"lead"|"worker"; workspace:string; url:string;
  target?:OpenShellSession; instructions:string; prompt:string; model?:string; resume?:string;
  claudeAutoReview?:boolean; codexAutoReview?:boolean;
  signal:AbortSignal; env:NodeJS.ProcessEnv;
  ready(id:string):void; record(event:TraceEvent):void;
  confirm(title:string, detail:string, signal:AbortSignal):Promise<boolean>;
};

function publicTool(title:string, kind?:string) {
  const board = /^(?:mcp__openworker__|openworker[./_: ]+)?(work|workspace|team|browser|mailroom)[._]([a-z_]+)$/i.exec(title);
  if(board)return board[1]+"."+board[2];
  const kinds:Record<string,string>={read:"coding.read_file",edit:"coding.edit_file",execute:"coding.run_shell",search:"coding.search_files",fetch:"browser.fetch"};
  return (kind && kinds[kind]) || "runtime.tool";
}

export async function runAcp(input:AcpTurn):Promise<string> {
  input.signal.throwIfAborted();
  const autoReview = input.runtime==="claude" && input.role==="worker" && input.claudeAutoReview===true;
  let autoReviewFallback=false;
  const env = input.runtime==="openworker" ? {} : workerEnv(input.runtime,input.target ? {} : input.env);
  if (input.runtime === "codex") env.CODEX_CONFIG = JSON.stringify({
    ...(input.model ? {model:input.model} : {}), approval_policy:"on-request", approvals_reviewer:input.codexAutoReview && input.role==="worker"?"auto_review":"user",
    sandbox_mode:input.role==="lead"?"read-only":"workspace-write",
    features:{shell_tool:input.role!=="lead",multi_agent:false,plugins:false,apps:false},
    developer_instructions:input.instructions,
  });
  const binary=input.runtime==="openworker" ? "node" : acpExecutable(input.runtime);
  if(input.runtime==="openworker" && (!input.target || !input.native?.provider || input.role!=="lead"))throw new UsageError("Native ACP requires an OpenShell Lead and a configured model.");
  const native=input.native && input.target ? {...input.native,executable:input.target.executable,stateDir:input.target.stateDir+"/acp-lead"} : undefined;
  const transport=await openManagedTransport(binary,input.workspace,env,input.url,input.signal,input.target,[],native);
  const {child}=transport;
  let session:string|undefined, live=false, prose="";
  const calls = new Map<string,{label:string;done:boolean}>();
  const app = new ClientApp();
  function flush() {
    if (!prose.trim()) return;
    input.record({kind:"tool",label:"Agent update",time:new Date().toISOString(),commentary:prose.slice(0,8192)});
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
      if (!prior) input.record({kind:"tool",callId:id,label,time,...toolTarget(label,update.rawInput),detail:"Started"});
      const done=update.status==="completed" || update.status==="failed";
      if (done) input.record({kind:"tool",callId:id,label,time,...toolTarget(label,update.rawInput),...(update.status==="failed"?{failureReason:failureReason(update.rawOutput)}:{}),detail:update.status==="completed"?"Finished":"Failed"});
      calls.set(id,{label,done});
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
    const approved=!!allow && await input.confirm(call.title ?? "Agent tool request",detail,AbortSignal.any([signal,input.signal]));
    const decision=approved ? allow : options.find(o=>o.kind==="reject_once");
    return decision && !signal.aborted && !input.signal.aborted ? {outcome:{outcome:"selected",optionId:decision.optionId}} : {outcome:{outcome:"cancelled"}};
  });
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
    if(init.protocolVersion!==1 || !init.agentCapabilities?.mcpCapabilities?.http)
      throw new UsageError("The selected adapter must support ACP v1 and HTTP MCP servers.");
    const mcpServers:McpServer[]=[{type:"http",name:"openworker",url:transport.url,headers:[]}];
    const settings=input.runtime==="openworker" ? {_meta:{openworkerInstructions:input.instructions}} : input.runtime==="claude" ? {_meta:{claudeCode:{options:{
      strictMcpConfig:true,settingSources:["user"],permissionMode:"default",
      ...(input.model?{model:input.model}:{}),...(input.role==="lead"?{tools:[]}:{}),
      systemPrompt:input.instructions,
    }}}} : {};
    const params:NewSessionRequest={cwd:input.workspace,mcpServers,...settings};
    if (input.resume) {
      if (!init.agentCapabilities.loadSession) throw new VendorSessionMissing("This adapter cannot reload the saved session.");
      try {
        await connection.agent.request("session/load",{...params,sessionId:input.resume},{cancellationSignal:setup,stopWaitingOnCancel:true});
      } catch(error) {
        if ((error as {code?:number}).code===-32002) throw new VendorSessionMissing("The saved ACP session is unavailable.");
        throw error;
      }
      session=input.resume;
    } else session=(await connection.agent.request<NewSessionResponse>("session/new",params,{cancellationSignal:setup,stopWaitingOnCancel:true})).sessionId;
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
    const result=await connection.agent.request<PromptResponse>("session/prompt",{sessionId:session,prompt:[{type:"text",text:input.prompt}]},{cancellationSignal:input.signal,stopWaitingOnCancel:true});
    input.signal.throwIfAborted();
    if (autoReviewFallback) throw new UsageError("Claude Code could not complete this assignment using auto review alone. Check the ticket before retrying.");
    if(result.stopReason!=="end_turn") throw new UsageError("ACP turn stopped: "+result.stopReason);
    return prose.trim();
  } catch(error) {
    if (input.signal.aborted || error instanceof UsageError) throw error;
    if ((error as {code?:number}).code===-32000) throw new UsageError("The ACP adapter requires a model login.");
    throw new UsageError("The ACP adapter disconnected or rejected the request. Check the adapter and its model login.");
  } finally {
    live=false;
    input.signal.removeEventListener("abort",cancel);
    if (cancellation) await Promise.race([cancellation,new Promise<void>(resolve=>setTimeout(resolve,500).unref())]);
    transport.close();connection.close();
  }
}
