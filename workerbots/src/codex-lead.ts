import { codexLimits, type ModelLimits } from "./model-limits.js";
import { connectCodex, boardRpc } from "./codex-connection.js";
import type { OpenShellSession } from "./openshell.js";
import { WorkerDisconnected } from "./external-worker.js";
import { VendorSessionMissing, UsageError } from "./config.js";
import { activityPreview, commandDetails, commandTarget, failureReason, toolTarget, type TraceEvent } from "./trace.js";
import type { Json } from "@openworkerai/harness-sdk";

type Fields = Record<string, Json>;
function fields(value: Json | undefined): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

type CodexTurn = {
  limits?:ModelLimits;
  approvalMode?:import("./config.js").ApprovalMode;
  reviewed?(name:string,args:Json):void;
  worker?:boolean; target?:OpenShellSession; workspace: string; url: string; prompt: string; instructions: string; resume?: string;
  model?: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
  onReady(session: string, model?:string): void;
  onEvent(event: TraceEvent): void;
  confirm(message: string): Promise<boolean>;
};

/** Drive a Codex thread over stdio or its OpenShell gateway service. */
export async function runCodexTurn(input: CodexTurn): Promise<string> {
  input.signal.throwIfAborted();
  const transport=await connectCodex(input.workspace,input.env,input.url,input.signal,input.target);
  if (input.signal.aborted) {transport.close();input.signal.throwIfAborted();}
  const gateway=!!input.target?.appServerUrl;
  const lifetime=new AbortController();
  const signal=AbortSignal.any([input.signal,lifetime.signal]);
  const autoLead=!input.worker && input.approvalMode==="auto-approve";
  const mcpItems=new Map<string,{tool:string;args:Json}>();
  const approvedItems=new Map<string,string>();
  const releasedItems=new Set<string>();
  function release(id:string) {
    const item=mcpItems.get(id);
    if (item && !releasedItems.has(id) && item.tool===approvedItems.get(id)) {
      releasedItems.add(id);
      input.reviewed?.(item.tool,item.args);
      approvedItems.delete(id);mcpItems.delete(id);
    }
  }
  const toolNames=new Set<string>();
  const handled=new Map<string,Promise<Fields>>();
  let turnId:string|undefined;
  let startingTurn=false;
  let id = 0;
  let threadId: string | undefined;
  let lastText = "";
  let stopped: Error | undefined;
  const pending = new Map<number, {method: string; resolve(value: Fields): void; reject(err: Error): void}>();
  let finish!: (text: string) => void, fail!: (error: Error) => void;
  const done = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
  // A failed handshake can terminate before the turn result is awaited.
  void done.catch(() => {});
  const stop = (error: Error) => {
    if (stopped) return;
    stopped = error;
    for (const call of pending.values()) call.reject(error);
    pending.clear();
    fail(error);
  };
  const send = (value: Fields) => { if (!stopped) transport.write(value); };
  const cancel = () => {
    if (gateway && threadId && turnId && !stopped) send({id:++id,method:"turn/interrupt",params:{threadId,turnId}});
    stop(new UsageError("Codex turn stopped."));transport.close();
  };
  input.signal.addEventListener("abort",cancel,{once:true});
  const request = (method: string, params: Fields) => new Promise<Fields>((resolve, reject) => {
    if (stopped) return reject(stopped);
    pending.set(++id, {method, resolve, reject});
    send({id, method, params});
  });
  async function handle(message: Fields) {
    if (!message.method && typeof message.id === "number") {
      const call = pending.get(message.id);
      pending.delete(message.id);
      const messageText=fields(message.error).message;
      if (call?.method==="thread/resume" && typeof messageText==="string" && /(?:no rollout found|(?:thread|session).*not found|unknown thread)/i.test(messageText))
        call.reject(new VendorSessionMissing("The saved Codex thread is unavailable."));
      else if (message.error) call?.reject(new UsageError("Codex rejected " + call.method + ". Check the local Codex configuration."));
      else call?.resolve(fields(message.result));
      return;
    }
    const params = fields(message.params);
    if (message.id !== undefined) {
      if (gateway && message.method==="item/tool/call") {
        const name=params.tool, callId=params.callId;
        if (!turnId || params.turnId!==turnId || params.threadId!==threadId || params.namespace ||
            typeof name!=="string" || !toolNames.has(name) || typeof callId!=="string" ||
            !params.arguments || typeof params.arguments!=="object" || Array.isArray(params.arguments)) {
          send({id:message.id,error:{code:-32602,message:"No such tool for this turn."}});return;
        }
        let result=handled.get(callId);
        if (!result) {
          const event={kind:"tool" as const,label:name.replace("_","."),callId,...toolTarget(name,params.arguments)};
          input.onEvent({...event,time:new Date().toISOString(),detail:"Started"});
          result=boardRpc(input.url,"tools/call",{name,arguments:params.arguments},callId,signal).then(reply=>{
            const content=Array.isArray(reply.content)?reply.content:[];
            const contentItems=content.map(fields).map(part=>({type:"inputText",text:String(part.text??"")}));
            return {success:!reply.isError,contentItems};
          }).catch(()=>({success:false,contentItems:[{type:"inputText",text:"Board request failed. Check ticket state before retrying."}]}))
            .then(reply=>{input.onEvent({...event,time:new Date().toISOString(),detail:reply.success?"Finished":"Failed"});return reply;});
          handled.set(callId,result);
        }
        send({id:message.id,result:await result});return;
      }
      if (message.method === "mcpServer/elicitation/request") {
        const simple = params.mode === "form" && !Object.keys(fields(fields(params.requestedSchema).properties)).length;
        const allowed = params.threadId === threadId && threadId && params.serverName === "openworker" && simple &&
          typeof params.message === "string" && await input.confirm(params.message);
        send({id:message.id,result:{action:allowed?"accept":"decline",content:allowed?{}:null,_meta:null}});
      } else {
        send({id:message.id,error:{code:-32601,message:"This managed Lead supports only Board approval requests."}});
      }
      return;
    }
    if (!threadId || params.threadId !== threadId) return;
    if (message.method==="turn/started" && startingTurn && !turnId && typeof fields(params.turn).id==="string")
      turnId=fields(params.turn).id as string;
    if (gateway && params.turnId && params.turnId!==turnId) return;
    const item = fields(params.item);
    const time = new Date().toISOString();
    if (autoLead && turnId && params.turnId===turnId) {
      if (message.method==="item/started" && item.type==="mcpToolCall" && item.server==="openworker" &&
          typeof item.id==="string" && typeof item.tool==="string" && item.arguments && typeof item.arguments==="object") {
        mcpItems.set(item.id,{tool:item.tool,args:item.arguments}); release(item.id);
      }
      if (message.method==="item/autoApprovalReview/completed") {
        const action=fields(params.action), review=fields(params.review);
        if (action.type==="mcpToolCall" && action.server==="openworker" && typeof action.toolName==="string" && typeof params.targetItemId==="string") {
          if(review.status==="approved" && params.decisionSource==="agent"){
            approvedItems.set(params.targetItemId,action.toolName);release(params.targetItemId);
          }
          input.onEvent({kind:"approval",time,callId:params.targetItemId,label:action.toolName.replace("_","."),
            detail:review.status==="approved"?"Allowed · Codex reviewer":review.status==="denied"?"Denied · Codex reviewer":"Review incomplete"});
        }
      }
    }
    if (message.method === "item/completed" && item.type === "agentMessage" && typeof item.text === "string") {
      if (item.phase === "commentary") input.onEvent({kind:"tool",label:input.worker?"Worker update":"Lead update",time,commentary:item.text.slice(0,8192)});
      else lastText = item.text;
    }
    if (item.type === "mcpToolCall" && item.server === "openworker" && typeof item.tool === "string" && typeof item.id === "string" &&
        (message.method === "item/started" || message.method === "item/completed")) {
      input.onEvent({kind:"tool",label:item.tool.replace("_","."),callId:item.id,time,...toolTarget(item.tool,item.arguments),
        detail:message.method === "item/started" ? "Started" : item.status === "completed" ? "Finished" : "Failed"});
    }
    if ((item.type==="commandExecution" || item.type==="fileChange") && typeof item.id==="string" &&
        (message.method==="item/started" || message.method==="item/completed")) {

      const actions=Array.isArray(item.commandActions) ? item.commandActions.map(fields) : [];
      const action=actions.length===1 ? actions[0] : undefined;
      const label=item.type==="fileChange" ? "coding.apply_patch" : action?.type==="read" ? "coding.read_file"
        : action?.type==="listFiles" ? "coding.list_files" : action?.type==="search" ? "coding.search_files" : "coding.run_shell";
      const changes = Array.isArray(item.changes) ? item.changes.map(fields) : [];
      const patch = input.worker && item.type === "fileChange" && message.method === "item/completed"
        ? activityPreview(changes.map(change => change.diff).filter(diff => typeof diff === "string").join("\n")) : undefined;
      const details = input.worker && item.type === "commandExecution" ? commandDetails(item.command, item.aggregatedOutput, item.exitCode)
        : patch ? {patch} : undefined;
      input.onEvent({kind:"tool",label,time,callId:item.id,...toolTarget(label,action ?? changes[0]),toolDetails:details,...(label==="coding.run_shell"?commandTarget(item.command):{}),
        ...(message.method==="item/completed" && (item.status!=="completed" || item.exitCode)?{failureReason:failureReason(item.aggregatedOutput,item.exitCode)}:{}),
        detail:message.method==="item/started" ? "Started" : item.status==="completed" && !item.exitCode ? "Finished" : "Failed"});
    }
    if (message.method === "turn/completed") {
      if (gateway && (!turnId || fields(params.turn).id!==turnId)) return;
      if (fields(params.turn).status === "completed") {
        const reply = input.worker ? activityPreview(lastText) : undefined;
        if (reply) input.onEvent({kind:"tool",label:"Worker update",time,commentary:reply,finalReply:true});
        finish(lastText);
      }
      else {
        const diagnostic = String(fields(fields(params.turn).error).message ?? fields(params.turn).status);
        const reason = /model.*(not|unavailable|unsupported)|unsupported.*model/i.test(diagnostic) ? "The selected Codex model is unavailable."
          : /auth|login|credential|401/i.test(diagnostic) ? "Check the local Codex login."
          : /quota|limit|usage|429/i.test(diagnostic) ? "Codex reported a usage limit."
          : /websocket|connect|stream|network/i.test(diagnostic) ? "The Codex provider connection failed."
          : "Check the local Codex runtime.";
        stop(new UsageError("The managed Codex turn did not complete. " + reason));
      }
    }
  }
  transport.listen(line => {
    try { void handle(JSON.parse(line)).catch(() => stop(new UsageError("Could not process the Codex session event."))); }
    catch { stop(new UsageError("Codex returned invalid protocol data.")); }
  },()=>stop(gateway && startingTurn ? new WorkerDisconnected("Lost the Codex service connection. Check the ticket before retrying.") :
    new UsageError("Codex disconnected before confirming the turn.")));
  const setupTimeout = setTimeout(() => stop(new UsageError("Codex did not initialize its Board session in time.")),60000).unref();
  try {
    await request("initialize",{clientInfo:{name:"openworker",title:"OpenWorker",version:"1"},capabilities:gateway || autoLead?{experimentalApi:true}:{}});
    send({method:"initialized"});
    const settings = await request("config/read",{cwd:input.workspace});
    const servers: Fields = {};
    for (const name of Object.keys(fields(fields(settings.config).mcp_servers))) servers[name] = {enabled:false};
    if (!gateway) servers.openworker = {url:transport.boardUrl,enabled:true};
    const params: Fields = { cwd:input.workspace, developerInstructions:input.instructions, sandbox:input.worker?"workspace-write":"read-only",
      approvalPolicy:"on-request", approvalsReviewer:autoLead || (gateway && input.worker)?"auto_review":"user", config:{...codexLimits(input.limits),mcp_servers:servers,...(gateway?{features:{shell_tool:!!input.worker,multi_agent:false,apps:false,plugins:false}}:{})} };
    if (gateway) {
      const catalog=await boardRpc(input.url,"tools/list",{},"catalog",signal);
      if (!Array.isArray(catalog.tools)) throw new UsageError("Missing Board assignment tools.");
      const definitions=catalog.tools.map(fields).map(t=>{
        if (typeof t.name!=="string" || !t.inputSchema || typeof t.description!=="string") throw new UsageError("Invalid Board tool definition.");
        toolNames.add(t.name);
        return {type:"function",name:t.name,description:t.description,inputSchema:t.inputSchema,deferLoading:false};
      });
      if (!input.resume) params.dynamicTools=definitions;
    }
    if (input.model) params.model = input.model;
    const reply = input.resume ? await request("thread/resume",{...params,threadId:input.resume,excludeTurns:true}) : await request("thread/start",params);
    if(autoLead && reply.approvalsReviewer!=="auto_review") throw new UsageError("Codex did not confirm its built-in reviewer. Check the installed Codex version and policy.");
    const identity = fields(reply.thread).id;
    if (typeof identity !== "string" || !identity || (input.resume && identity !== input.resume)) throw new UsageError("Unexpected managed Codex session.");
    threadId = identity;
    startingTurn=true;
    const started=await request("turn/start",{threadId,input:[{type:"text",text:input.prompt}]});
    if (typeof fields(started.turn).id==="string") turnId=fields(started.turn).id as string;
    clearTimeout(setupTimeout);
    input.onReady(threadId,typeof reply.model==="string" ? reply.model : undefined);
    return await done;
  } finally {
    clearTimeout(setupTimeout);
    input.signal.removeEventListener("abort",cancel);
    lifetime.abort();
    transport.close();
  }
}

export { runCodexTurn as runCodexLead };
