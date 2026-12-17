import type {ApprovalMode} from "./config.js";
import { inspectLeadFile } from "./git-team.js";
import { randomUUID } from "node:crypto";
import type { ApplicationTool, ApplicationTools, Json } from "@openworkerai/harness-sdk";
import { buildAgent } from "./agent.js";
import { runAcp } from "./acp.js";
import { runCodexLead } from "./codex-lead.js";
import { runExternalWorker, workerEnv } from "./external-worker.js";
import type { TurnHandlers, Usage } from "./engine.js";
import type { OpenShellSession } from "./openshell.js";
import type { CliTeam } from "./team.js";
import type { SessionTrace, TraceEvent } from "./trace.js";
import { boardToolNames, workTools, type WorkBoard } from "./work-board.js";

// These operations have no human decision in the local managed Lead's ask policy.
// Newly added capabilities take the approval path until deliberately classified.
const routine = new Set([
  "work.request_input", "work.set_completion", "work.plan_milestones", "work.update_milestone", "work.complete_milestone", "work.revise_milestones",
  "work.read_attachment","workspace.read_file","workspace.git_diff","work.list", "work.get", "work.create", "work.assign", "work.verify", "work.review", "work.close_attempt",
  "work.choose_procedure", "work.comment", "work.report", "work.recover_submission", "work.list_conversations", "work.open_conversation", "work.read_channel",
  "work.post_channel", "work.react", "work.snooze_updates", "work.resume_updates", "team.personas",
]);

const readOnly = new Set(["work.read_attachment","workspace.read_file","workspace.git_diff","work.get", "work.list", "work.list_conversations", "team.personas"]);

type LeadTurn = {
  limits?:import("./model-limits.js").ModelLimits;model?:string;approvalMode?:ApprovalMode; target?:OpenShellSession; protocol?: "acp" | "app-server";native?:import("./acp.js").NativeLeadOptions;runtime: "claude" | "codex" | "openworker"; team: CliTeam; board: WorkBoard; session: string; turn: string; workspace: string;
  signal: AbortSignal; trace: SessionTrace; handlers: TurnHandlers; env: NodeJS.ProcessEnv;
  cancel(): void;
  resume?: string; saveSession(id: string, model?:string): void; onReady(): void; granted: Set<string>;
};

export async function runManagedLead(input: LeadTurn, text: string, guide: string, usage: Usage): Promise<string> {
  const { team, board, signal, handlers } = input;
  let pendingComment: string | undefined;
  const record = (event: TraceEvent) => {
    input.trace.managedActivity(input.turn, event);
    if(event.kind==="approval" && event.detail?.includes("Codex reviewer")){
      handlers.onEvent({type:"decision",tool:event.label,origin:"Codex reviewer",verdict:event.detail.startsWith("Allowed")?"allow":"deny"});return;
    }
    if (event.commentary) { pendingComment = event.commentary; return; }
    if (event.kind !== "tool" || !event.callId) return;
    if (event.detail === "Started") {
      if (pendingComment) handlers.onEvent({ type: "notice", text: pendingComment });
      pendingComment = undefined;
      handlers.onEvent({ type: "tool_start", tool: event.label, callId: event.callId,
        args: event.cardId ? { id: event.cardId } : event.fileName ? {path:event.fileName} : event.workerName ? {name:event.workerName} : {} });
    } else if (event.detail === "Finished" || event.detail === "Failed") {
      handlers.onEvent({ type: "tool_end", tool: event.label, callId: event.callId,
        ok: event.detail === "Finished", executed: true, output: "" });
    }
  };
  const work: ApplicationTools = { namespace: "work", tools: {} };
  for (const name of boardToolNames("lead")) {
    const { description, properties, required } = workTools[name];
    work.tools[name] = { description, inputSchema: { type: "object", properties, required, additionalProperties: false },
      execute: (args, context) => board.execute({ role: "lead" }, name, args, context) as Json };
  }
  const registered = new Map<string, { qualified: string; tool: ApplicationTool }>();
  for (const group of [work, ...team.leadTools()]) {
    for (const [name, tool] of Object.entries(group.tools)) {
      registered.set(group.namespace + "_" + name, { qualified: group.namespace + "." + name, tool });
    }
  }
  if (!input.target && registered.has("workspace_checkout")) {
    for (const [name,description] of [
      ["read_file","Read the committed text of a tracked file in the local Lead checkout at HEAD."],
      ["git_diff","Show the patch for a single file introduced by HEAD in the local Lead checkout."],
    ] as const) {
      registered.set("workspace_"+name,{qualified:"workspace."+name,tool:{
        description,inputSchema:{type:"object",properties:{path:{type:"string"}},required:["path"],additionalProperties:false},
        execute:async(args,ctx)=>inspectLeadFile(await team.inspectionDirectory(team.leadRoom(input.session)!,input.workspace),args.path,name==="git_diff",ctx.signal),
      }});
    }
  }
  const tools = Array.from(registered, ([name, { qualified, tool }]) => ({
    name, description: tool.description, inputSchema: tool.inputSchema,
    ...(readOnly.has(qualified) ? {annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}} : {}),
  }));
  const mode = input.approvalMode ?? "ask";
  const vendorPolicy=input.runtime==="codex" && !input.target && input.protocol!=="acp" && mode!=="ask";
  const reviewed=new Map<string,string[]>();
  // Compare structured arguments across the vendor notification and MCP request.
  const canonical=(value:Json):string => JSON.stringify(value,(_key,part)=>part && typeof part==="object" && !Array.isArray(part)
    ? Object.fromEntries(Object.entries(part).sort(([a],[b])=>a.localeCompare(b))) : part);
  let decisionPending = false;
  const endpoint = await team.mcp!.assignmentUrl(tools, async (name, args, callId, connection) => {
    const signal = AbortSignal.any([input.signal, connection]);
    signal.throwIfAborted();
    const { qualified, tool } = registered.get(name)!;
    const durableMerge = qualified === "workspace.integrate" && typeof args.id === "string" &&
      board.snapshot().items.find(item=>item.id===args.id)?.procedure?.mode!==2;
    if (durableMerge) {
      try {
        const decision = board.authorizeLeadMerge(args.id as string, args.revision, input.session, input.turn);
        if (decision !== true) return decision;
      } catch (error) { return {error:error instanceof Error ? error.message : "Check the current ticket."}; }
    }
    const codexWrite = input.runtime === "codex" && !readOnly.has(qualified);
    const reviewKey=canonical(args), permits=reviewed.get(name), match=permits?.indexOf(reviewKey) ?? -1;
    const ownerOperation=qualified==="workspace.integrate" || qualified==="workspace.finish_merge";
    const autoAllowed=vendorPolicy && !ownerOperation && (mode==="bypass-approvals" || (match>=0 && mode==="auto-approve"));
    if (match>=0) permits!.splice(match,1);
    const localSetup = !input.target && ["team.spawn", "workspace.prepare", "workspace.checkout"].includes(qualified);
    if (!durableMerge && !autoAllowed && (codexWrite || !(routine.has(qualified) || localSetup)) && (ownerOperation || !input.granted.has(qualified))) {
      if (decisionPending) return { error: "Another decision is pending. Wait for it before requesting another action." };
      decisionPending = true;
      const id = randomUUID();
      const decisionEvent = (detail: string) => input.trace.managedActivity(input.turn, {
        kind: "approval", label: qualified, detail, callId: id, time: new Date().toISOString(),
      });
      try {
        decisionEvent("Waiting for human decision");
        const decision = await handlers.onApproval({ kind: "approval", tool: qualified, arguments: args,
          id, session_id: input.session, agent: "lead" },undefined,undefined,{signal});
        signal.throwIfAborted();
        if (decision === "cancel") input.cancel();
        signal.throwIfAborted();
        decisionEvent(decision === "once" || decision === "session" ? "Allowed by owner" : "Denied by owner");
        if (decision !== "once" && decision !== "session") return { error: "The owner did not authorize this action." };
        if (decision === "session" && !ownerOperation) input.granted.add(qualified);
      } finally { decisionPending = false; }
    }
    return await tool.execute(args, { qualifiedName: qualified, sessionId: input.session, turnId: input.turn,
      workspace: input.workspace, signal, callId, progress: async () => {} }) as Json;
  });
  let reply = "";
  const definition = buildAgent({ mode: "ask", mailroomRole: "lead", multipleWorkers: true, boardLead: true, gitTeam: input.target ? "openshell" : "local" });
  try {
    const instructions = [definition.instructions, guide].filter(Boolean).join("\n\n");
    if (input.protocol === "acp") {
      return await runAcp({native:input.native,runtime:input.runtime,target:input.target, role:"lead",workspace:input.workspace,url:endpoint.url,
        instructions,prompt:text,resume:input.resume,signal,env:input.env,record,
        model:input.model ?? (input.runtime==="codex"?input.env.OPENWORKER_CODEX_MODEL:undefined),
        ready(id){input.saveSession(id);input.onReady();},
        async confirm(title,detail,requestSignal) {
          if (decisionPending || requestSignal.aborted) return false;
          decisionPending=true;
          try {
            const decision=await handlers.onApproval({kind:"approval",id:randomUUID(),session_id:input.session,agent:"lead",
              tool:title,arguments:{request:detail}},undefined,undefined,{signal:requestSignal,onceOnly:true});
            return !requestSignal.aborted && decision==="once";
          } finally {decisionPending=false;}
        }});
    }
    if (input.runtime === "codex") {
      return await runCodexLead({limits:input.limits,approvalMode:vendorPolicy ? mode : "ask",
        reviewed(name,args){
          const permits=reviewed.get(name) ?? [];
          permits.push(canonical(args));reviewed.set(name,permits);
        },target:input.target,workspace:input.workspace,url:endpoint.url,prompt:text,instructions,resume:input.resume,
        model:input.model ?? input.env.OPENWORKER_CODEX_MODEL,env:workerEnv("codex",input.env),signal,onReady(id,model){input.saveSession(id,model);input.onReady();},
        onEvent:record,
        async confirm(message) {
          // An elicitation is merely permission to reach this private MCP endpoint.
          // The endpoint checks the actual arguments, review receipt and merge policy.
          const asked=/^Allow the openworker MCP server to run tool "([a-z_]+)"\?$/.exec(message)?.[1];
          if (vendorPolicy && asked && registered.has(asked)) return true;
          if (decisionPending || signal.aborted) return false;
          decisionPending = true;
          try {
            const answer = await handlers.onApproval({kind:"approval",tool:"Codex Board request",
              id:randomUUID(),session_id:input.session,agent:"lead",arguments:{message:message.slice(0,2048)}},undefined,undefined,{signal,onceOnly:true});
            if (answer === "cancel") input.cancel();
            return !signal.aborted && (answer === "once" || answer === "session");
          } finally { decisionPending = false; }
        }});
    }
    await runExternalWorker("claude", input.workspace, endpoint.url, text, {
      signal, waiting() {}, record,
    }, input.env, input.model, input.target, (_event, counts) => {
      board.journal.record(null, input.session, input.turn, input.turn, counts, Date.now());
      usage.inputTokens = counts.input;
      usage.outputTokens = counts.output;
      usage.cachedInputTokens = counts.cached ?? 0;
    }, {
      instructions,
      resume: input.resume, onSession: input.saveSession, onReady: input.onReady,
      onReply(text) { reply = text; },
    },false,input.limits);
    return reply;
  } finally { endpoint.close(); }
}
