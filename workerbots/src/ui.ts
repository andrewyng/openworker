import { isApprovalDuration, type GrantRange, type ApprovalGrant } from "./timed-approvals.js";
import { avatarThemes } from "./avatar-themes.js";
import { APPROVAL_MODES, type ApprovalMode } from "./config.js";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Json, Mailroom } from "@openworkerai/harness-sdk";
import { css, page } from "./mailroom-page.js";
import { changeLeadMemory } from "./lead-memory.js";
import type { BoardDecision, LeadApprovalSettings, PendingApprovalView, SessionTrace, SessionViewSnapshot, TraceEvent } from "./trace.js";
import type { WorkBoard } from "./work-board.js";

/** How long the second step of a Board change stays closed, and how long it stays open. */
export const CONFIRM_WAIT_MS = 1500, CONFIRM_OPEN_MS = 60_000;

export async function openMailroomView(
  room: Mailroom, trace: SessionTrace, workBoard?: () => WorkBoard | undefined,
  approvals?: () => PendingApprovalView[],
  activeSession?: () => string | undefined,
  decideApproval?: (key:string,decision:BoardDecision,minutes?:number,range?:GrantRange)=>boolean,
  workerAccess?: (session:string, action:string, args:Record<string,Json>)=>Promise<Json>,
  approvalSettings?:{grants?():ApprovalGrant[];revoke?(id:string):boolean;models?:import("./board-models.js").BoardModelSettings;question?():import("./trace.js").BoardQuestion|undefined;answer?(id:string,text:string):boolean;read():LeadApprovalSettings;change(mode:ApprovalMode):void|Promise<void>;
    /** Who holds the screen, and a way to end it. The Board can end screen access, never give it. */
    screen?():import("./trace.js").ScreenAccessView|undefined;stopScreen?(worker?:string):Promise<void>;
    /**
     * When an agent controls the screen: stops every agent's clicks and keys and returns the way to let them go on.
     * A change asked for on the Board then needs a second step, so an agent that clicks the Board cannot finish one.
     */
    pauseScreen?():Promise<(()=>Promise<void>)|undefined>;screenRequests?():string[];screenWaiting?():import("./trace.js").ScreenWaitingView[];
    /**
     * The program an agent waits to be allowed, the agent that just got the screen back, and the person's answer.
     * The answer goes through the second step above like every other change: the agent is paused while it is given.
     */
    screenQuestion?():import("./trace.js").ScreenQuestionView|undefined;screenBack?():string|undefined;
    answerApp?(agent:string,answer:"session"|"always"|"deny"):Promise<boolean>},
  port = 0,
): Promise<{ url: string; writeKey?: string; close(): Promise<void> }> {
  await workBoard?.()?.restoreMocks();
  const js = readFileSync(new URL("./mailroom-client.js", import.meta.url));
  const avatarFiles = new Set(Object.entries(avatarThemes).flatMap(([theme,roles])=>roles.map(([role])=>"avatars/"+theme+"/"+role+".webp")));
  const portraits = readFileSync(new URL("../assets/agent-portraits.webp", import.meta.url));
  const route = "/" + randomBytes(24).toString("base64url") + "/";
  const writeKey = activeSession && randomBytes(24).toString("base64url");
  let expectedHost = "";
  // Changes waiting for their second step while an agent controls the screen, by what was asked.
  const confirms = new Map<string,{token:string;asked:number;release:()=>Promise<void>;timer:NodeJS.Timeout}>();
  const dropConfirm = (proof:string) => {
    const waiting = confirms.get(proof);
    if (!waiting) return;
    confirms.delete(proof);
    clearTimeout(waiting.timer);
    void waiting.release().catch(() => {});
  };
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; frame-src http://127.0.0.1:*; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    if(request.headers.host===expectedHost && request.method==="GET" && request.url?.startsWith("/openrouter-callback?")){
      const query=new URL(request.url,"http://"+expectedHost).searchParams;
      try{
        if(!approvalSettings?.models || !activeSession?.())throw Error();
        await approvalSettings.models.finishAccount(query.get("code") ?? "",query.get("state") ?? "");
        response.writeHead(200,{"Content-Type":"text/plain; charset=utf-8"}).end("Connected to OpenRouter. Return to the Board.");
      }catch{response.writeHead(400).end("Connection failed. Start OpenRouter sign-in again from Settings.");}
      return;
    }
    if (request.headers.host !== expectedHost || !request.url?.startsWith(route)) {
      response.writeHead(404).end();
      return;
    }
    const path = request.url.slice(route.length);
    if(path==="api/write-access" && request.method==="GET"){
      response.writeHead(writeKey && request.headers["x-openworker-write"]===writeKey ? 204 : 403).end();
      return;
    }
    if (path === "api/lead-memory" && request.method === "GET") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      if (!writeKey || request.headers["x-openworker-write"] !== writeKey) {
        response.writeHead(403).end(JSON.stringify({ error: "Open this Board in Operator mode." }));
        return;
      }
      const memory = workBoard?.()?.leadMemory;
      if (!memory || !activeSession?.()) {
        response.writeHead(409).end(JSON.stringify({ error: "Resume this Board to use Lead memory." }));
        return;
      }
      try { response.end(JSON.stringify(await memory.list())); }
      catch { response.writeHead(500).end(JSON.stringify({ error: "Could not load Lead memory." })); }
      return;
    }
    if (path === "api/lead-preferences" && request.method === "GET") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      if (!writeKey || request.headers["x-openworker-write"] !== writeKey) {
        response.writeHead(403).end(JSON.stringify({ error: "Open this Board in Operator mode to view Lead preferences." }));
        return;
      }
      const board = workBoard?.();
      if (!board || board.leadMemory || !activeSession?.()) {
        response.writeHead(409).end(JSON.stringify({ error: "Resume this Board in the terminal to view Lead preferences." }));
        return;
      }
      try {
        response.end(JSON.stringify(board.leadPreferences()));
      } catch {
        response.writeHead(500).end(JSON.stringify({ error: "Could not read the workspace Lead preferences." }));
      }
      return;
    }
    const agentEndpoint = /^api\/agents\/(lead|worker:[a-z][a-z0-9-]{0,39})\/messages$/.exec(path);
    const denialEndpoint=/^api\/cards\/(work-[1-9]\d*)\/denial-watch$/.exec(path);
    const cardEndpoint = /^api\/cards\/(work-[1-9]\d*)\/(assign|completion|resume|respond|plan|preview)$/.exec(path);
    if (request.method === "POST" && writeKey && (agentEndpoint || denialEndpoint || path==="api/worker-access" || path==="api/model-settings" || path==="api/question-answer" || path==="api/approval-grants/revoke" || path==="api/screen-access/stop" || path==="api/screen-access/answer" || path==="api/approval-decisions" || path === "api/board-settings" || path === "api/lead-memory" || path === "api/lead-preferences" || path === "api/procedures" || path === "api/procedures/publish" || path === "api/procedures/dismiss" || path === "api/cards" || cardEndpoint)) {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      if (request.headers.origin !== "http://" + expectedHost || request.headers["x-openworker-write"] !== writeKey) {
        response.writeHead(403).end(JSON.stringify({ error: "Open this session from the CLI to change the Board." }));
        return;
      }
      if (request.headers["content-type"] !== "application/json") { response.writeHead(415).end(); return; }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > (agentEndpoint || cardEndpoint?.[2]==="respond" ? 1450000 : 32768)) { response.writeHead(413).end(JSON.stringify({ error: "This task exceeds the request size limit." })); return; }
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        const args = JSON.parse(raw) as Record<string, Json>;
        if (!args || Array.isArray(args) || typeof args !== "object") { response.writeHead(400).end(); return; }
        // Ending screen access is always one step. Every other change needs two while an agent
        // controls the screen: the first pauses every agent, the second is accepted only after
        // CONFIRM_WAIT_MS, so keys an agent had already sent cannot give both.
        if (path !== "api/screen-access/stop" && approvalSettings?.pauseScreen) {
          const proof = createHash("sha256").update(path + "\n" + raw).digest("base64url");
          const offered = request.headers["x-openworker-confirm"];
          const waiting = confirms.get(proof);
          if (offered === "cancel") {
            dropConfirm(proof);
            response.writeHead(409).end(JSON.stringify({ error: "Not changed." }));
            return;
          }
          if (waiting && typeof offered === "string" && offered === waiting.token && Date.now() - waiting.asked >= CONFIRM_WAIT_MS) dropConfirm(proof);
          else {
            dropConfirm(proof);
            const release = await approvalSettings.pauseScreen();
            if (release) {
              if (confirms.size >= 16) dropConfirm(confirms.keys().next().value!);
              const token = randomBytes(18).toString("base64url");
              confirms.set(proof, { token, asked: Date.now(), release, timer: setTimeout(() => dropConfirm(proof), CONFIRM_OPEN_MS) });
              const asked = path === "api/screen-access/answer" ? approvalSettings.screenQuestion?.() : undefined;
              const words = args.answer === "deny" ? "Deny" : args.answer === "always" ? "Always allow" : "Allow for this session";
              response.writeHead(428).end(JSON.stringify({ confirm: token, waitMs: CONFIRM_WAIT_MS,
                error: asked && asked.agent === args.agent
                  ? `${words}: ${asked.program} for ${asked.agent}. ${asked.agent} stays paused until you confirm. Confirm this answer yourself, or cancel it.`
                  : "An agent is using your computer and is paused until you answer here. Press Confirm to make this change, or Cancel to drop it." }));
              return;
            }
            // An answer about a program is never one step: with no agent in control, no question is open.
            if (path === "api/screen-access/answer") { response.writeHead(409).end(JSON.stringify({ error: "No program question is open on this Board." })); return; }
          }
        }
        const board = workBoard?.();
        const session = activeSession?.();
        if(path==="api/model-settings"){
          if(!session || !approvalSettings?.models){response.writeHead(409).end();return;}
          if(args.action==="account-start"){
            try{const url=approvalSettings.models.startAccount("http://"+expectedHost+"/openrouter-callback");response.writeHead(200).end(JSON.stringify({url}));}
            catch{response.writeHead(400).end(JSON.stringify({error:"Account sign-in is unavailable."}));}
            return;
          }
          try {
            if(args.action==="llama-models" && typeof args.endpoint==="string") {
              const models=await approvalSettings.models.discoverLlama(args.endpoint,typeof args.key==="string"?args.key:"");
              response.writeHead(200).end(JSON.stringify({models}));return;
            }
            if(args.action==="lead" && args.limits && !approvalSettings.models.read().customLimits.includes(approvalSettings.models.read().lead.runtime))throw Error("This runtime manages its context.");
            await approvalSettings.models.change(args);response.writeHead(200).end(JSON.stringify(approvalSettings.models.read()));}
          catch(error){response.writeHead(400).end(JSON.stringify({error:error instanceof Error?error.message:"Model settings unavailable."}));}return;
        }
        if(path==="api/question-answer"){
          const ok=session && typeof args.id==="string" && typeof args.text==="string" && args.text.length<=4000 && approvalSettings?.answer?.(args.id,args.text);
          response.writeHead(ok?200:409).end(JSON.stringify({accepted:!!ok}));return;
        }
        if(path==="api/approval-grants/revoke"){
          if(!session || typeof args.id!=="string"){response.writeHead(400).end();return;}
          const revoked=approvalSettings?.revoke?.(args.id) ?? false;
          response.writeHead(revoked?200:409).end(JSON.stringify({revoked}));return;
        }
        if(path==="api/screen-access/answer"){
          // Gives no screen access: it answers, for one program, the agent that already holds the screen.
          // It reaches here only through the second step above, while every agent is paused.
          if(!session || !approvalSettings?.answerApp || !approvalSettings.pauseScreen){response.writeHead(409).end(JSON.stringify({error:"No program question is open on this Board."}));return;}
          if(typeof args.agent!=="string" || args.agent.length>64 || (args.answer!=="session" && args.answer!=="always" && args.answer!=="deny")){response.writeHead(400).end();return;}
          try{
            const answered=await approvalSettings.answerApp(args.agent,args.answer);
            response.writeHead(answered?200:409).end(JSON.stringify(answered?{answered:true}:{error:"That question is no longer open."}));
          }catch{response.writeHead(409).end(JSON.stringify({error:"That question is no longer open."}));}
          return;
        }
        if(path==="api/screen-access/stop"){
          if(!session || !approvalSettings?.stopScreen){response.writeHead(409).end(JSON.stringify({error:"Screen access is not in use on this Board."}));return;}
          // With a worker's name, only that worker's access ends: the one it holds or the one kept for its next task.
          if(args.worker!==undefined && (typeof args.worker!=="string" || !/^[A-Za-z_][\w-]{0,39}$/.test(args.worker))){response.writeHead(400).end();return;}
          try{await approvalSettings.stopScreen(args.worker as string|undefined);response.writeHead(200).end(JSON.stringify({stopped:true}));}
          catch{response.writeHead(500).end(JSON.stringify({error:"Could not end screen access. Press Ctrl+Alt+Escape."}));}
          return;
        }
        if(path==="api/approval-decisions"){
          if(!session || typeof args.key!=="string" || (args.decision!=="once" && args.decision!=="deny" && args.decision!=="session")){response.writeHead(400).end();return;}
          const minutes = args.minutes;
          if (minutes !== undefined && (args.decision !== "once" || !isApprovalDuration(minutes))) {
            response.writeHead(400).end(JSON.stringify({error:"Choose an available approval duration."}));return;
          }
          const range = args.scope;
          if(range !== undefined && (minutes === undefined || (range !== "ticket" && range !== "board"))) {
            response.writeHead(400).end(JSON.stringify({error:"Choose a ticket or Board scope."}));return;
          }
          if(args.decision==="session" && !approvals?.().some(a=>a.requestKey===args.key && a.sessionLabel)){
            response.writeHead(409).end(JSON.stringify({error:"Session approval is unavailable for this request."}));return;
          }
          if(!decideApproval?.(args.key,args.decision,minutes,range)){response.writeHead(409).end(JSON.stringify({error:"This request is no longer awaiting your decision."}));return;}
          response.writeHead(200).end(JSON.stringify({accepted:true}));return;
        }
        if (!board || !session) {
          response.writeHead(409).end(JSON.stringify({ error: "Resume this Board in the terminal before making changes." }));
          return;
        }
        if(cardEndpoint?.[2]==="preview"){
          const changed=await board.controlPreview(cardEndpoint[1]!,session,args.id,args.action).catch(()=>false);
          response.writeHead(changed?200:409).end(JSON.stringify(changed ? {ok:true} :
            {error:"Preview unavailable or the revision changed. Ask the Lead to start a fresh preview."}));
          return;
        }
        if (path === "api/worker-access") {
          if (!workerAccess || typeof args.action !== "string") { response.writeHead(400).end(); return; }
          try {
            const runtime=args.action==="role-model"?args.runtime:workBoard?.()?.workspaceSnapshot().staffing?.managed[String(args.name)]?.runtime;
            if(args.limits && (!runtime || typeof runtime!=="string" || !approvalSettings?.models?.read().customLimits.includes(runtime)))throw Error("This runtime manages its context.");
            const result = await workerAccess(session,args.action,args); response.writeHead(200).end(JSON.stringify(result)); }
          catch (error) { response.writeHead(409).end(JSON.stringify({error:error instanceof Error ? error.message : "Worker access unavailable."})); }
          return;
        }
        if (denialEndpoint) {
          if(typeof args.enabled!=="boolean"){response.writeHead(400).end();return;}
          try { board.setDenialWatch(denialEndpoint[1]!,args.enabled); response.writeHead(200).end("{}"); }
          catch(error){response.writeHead(409).end(JSON.stringify({error:error instanceof Error ? error.message : "Watch unavailable."}));}
          return;
        }
        if (agentEndpoint) {
          const agent=agentEndpoint[1]!;
          const view=args.attachment ? board.workspaceSnapshot() : undefined;
          const runtime=agent==="lead" ? trace.runtime : view?.staffing?.managed[agent.slice(7)]?.runtime;
          const result = board.messageAgent(agent,args,!view?.sandboxTeam && (runtime==="claude" || runtime==="codex" || (agent==="lead" && !runtime)));
          response.writeHead(result.status).end(JSON.stringify(result.body)); return;
        }
        if (path === "api/procedures" || path === "api/procedures/publish" || path === "api/procedures/dismiss") {
          const result = path.endsWith("/dismiss") ? board.dismissProcedure(args.request) : path.endsWith("/publish") ? board.publishProcedure(args.mode,args.revision,args.request) : board.saveProcedure(args);
          response.writeHead(result.status).end(JSON.stringify(result.body)); return;
        }
        if (path === "api/lead-memory") {
          if (!board.leadMemory) { response.writeHead(409).end(JSON.stringify({ error: "Lead memory unavailable." })); return; }
          const result = await changeLeadMemory(board.leadMemory, args);
          if (result.status === 200) await board.refreshVerification();
          response.writeHead(result.status).end(JSON.stringify(result.body));
          return;
        }
        if (path === "api/lead-preferences") {
          if (board.leadMemory) {
            response.writeHead(409).end(JSON.stringify({ error: "Use Lead memory for this Board." }));
            return;
          }
          try {
            const result = board.saveLeadPreferences(args);
            response.writeHead(result.status).end(JSON.stringify(result.body));
          } catch {
            response.writeHead(500).end(JSON.stringify({ error: "Could not save the workspace Lead preferences." }));
          }
          return;
        }
        if (path === "api/board-settings") {
          if ("approvalMode" in args) {
            if (!approvalSettings || !APPROVAL_MODES.includes(args.approvalMode as ApprovalMode)) {response.writeHead(400).end(JSON.stringify({error:"Unknown approval mode."}));return;}
            try { await approvalSettings.change(args.approvalMode as ApprovalMode); }
            catch(error){response.writeHead(409).end(JSON.stringify({error:error instanceof Error?error.message:"Approval setting unavailable."}));return;}
            response.writeHead(200).end(JSON.stringify(approvalSettings.read()));return;
          }
          const result = board.setUpdateBatchSeconds(args.updateBatchSeconds);
          response.writeHead(result.status).end(JSON.stringify(result.body)); return;
        }
        if (cardEndpoint?.[2]==="plan") {
          try {
            const turn=trace.snapshot().turns.find(t=>t.id===args.turn);
            const saved=board.attachPlan(cardEndpoint[1]!,Number(args.revision),turn);
            response.writeHead(200).end(JSON.stringify(saved));
          } catch(error) {
            response.writeHead(409).end(JSON.stringify({error:error instanceof Error?error.message:"Could not attach this plan."}));
          }
          return;
        }
        if (cardEndpoint?.[2]==="respond") {
          try {
            const saved=board.respondAsOperator(cardEndpoint[1]!,args);
            response.writeHead(200).end(JSON.stringify(saved));
          } catch(error) {
            response.writeHead(409).end(JSON.stringify({error:error instanceof Error ? error.message : "Could not save the response."}));
          }
          return;
        }
        if (cardEndpoint?.[2]==="resume") {
          try {
            const saved=board.resumeCheckpoint(cardEndpoint[1]!,Number(args.revision),session);
            response.writeHead(200).end(JSON.stringify(saved));
          } catch(error) {
            response.writeHead(409).end(JSON.stringify({error:error instanceof Error ? error.message : "Could not resume."}));
          }
          return;
        }
        const result = board.browserCommand(cardEndpoint?.[1], args, session, cardEndpoint?.[2]==="completion");
        response.writeHead(result.status).end(JSON.stringify(result.body));
      } catch { response.writeHead(400).end(JSON.stringify({ error: "Invalid Board request." })); }
      return;
    }
    if (request.method !== "GET") { response.writeHead(404).end(); return; }
    const chatFile=/^chat-files\/([a-f0-9-]{36})$/.exec(path);
    if(chatFile){
      const a=workBoard?.()?.chatAttachment(chatFile[1]!);
      if(!a){response.writeHead(404).end();return;}
      response.setHeader("Content-Disposition",(a.mediaType==="text/plain"?"attachment":"inline")+"; filename*=UTF-8''"+encodeURIComponent(a.filename));
      response.writeHead(200,{"Content-Type":a.mediaType,"Content-Length":a.body.length}).end(a.body);return;
    }
    if(avatarFiles.has(path)){
      try{const image=readFileSync(new URL("../assets/"+path,import.meta.url));response.writeHead(200,{"Content-Type":"image/webp"}).end(image);}
      catch{response.writeHead(404).end();}
      return;
    }
    const logo=/^providers\/(openai|anthropic|openrouter|fireworks|gemini|together|ollama|llamacpp|vllm)\.svg$/.exec(path);
    if(logo){try{const svg=readFileSync(new URL("../assets/"+path,import.meta.url));response.writeHead(200,{"Content-Type":"image/svg+xml"}).end(svg);}catch{response.writeHead(404).end();}return;}
    const artifactRoute = /^artifacts\/(art_[0-9a-f]{64})$/.exec(path);
    if (artifactRoute) {
      const artifact = workBoard?.()?.journal.artifact(artifactRoute[1]!);
      if (!artifact) { response.writeHead(404).end(); return; }
      response.setHeader("Content-Type", artifact.mediaType);
      if (artifact.mediaType === "application/octet-stream") {
        const filename = artifact.filename.replace(/[^a-zA-Z0-9._ -]/g, "_");
        response.setHeader("Content-Disposition", 'attachment; filename="' + filename + '"');
      }
      response.writeHead(200, {"Content-Length": artifact.body.length}).end(artifact.body);
      return;
    }
    const clip=/^videos\/([0-9a-f]{64})\.(mp4|png)$/.exec(path);
    if(clip){
      const poster=clip[2]==="png", bytes=workBoard?.()?.journal.video(clip[1]!,poster);
      if(!bytes){response.writeHead(404).end();return;}
      response.setHeader("Content-Type",poster?"image/png":"video/mp4");
      response.setHeader("Accept-Ranges","bytes");
      const range=request.headers.range;
      if(!range){response.writeHead(200,{"Content-Length":bytes.length}).end(bytes);return;}
      const match=/^bytes=(\d*)-(\d*)$/.exec(range);
      const start=match?.[1]?Number(match[1]):Math.max(0,bytes.length-Number(match?.[2]));
      const end=match?.[1] && match[2]?Math.min(bytes.length-1,Number(match[2])):bytes.length-1;
      if(!match || !(match[1]||match[2]) || !Number.isSafeInteger(start) || start>end){
        response.writeHead(416,{"Content-Range":"bytes */"+bytes.length}).end();return;
      }
      response.writeHead(206,{"Content-Range":"bytes "+start+"-"+end+"/"+bytes.length,"Content-Length":end-start+1}).end(bytes.subarray(start,end+1));
      return;
    }
    const feedback=/^feedback\/(feedback-[0-9a-f-]{36})\.png$/.exec(path);
    if(feedback){
      const png=workBoard?.()?.feedbackImage(feedback[1]!);
      if(!png){response.writeHead(404).end();return;}
      response.writeHead(200,{"Content-Type":"image/png"}).end(png);
      return;
    }
    const image=/^images\/([0-9a-f]{64})\.png$/.exec(path);
    if(image){
      const png=workBoard?.()?.journal.image(image[1]!);
      if(!png){response.writeHead(404).end();return;}
      response.setHeader("Content-Type","image/png");response.end(png);return;
    }
    const conversation=/^api\/conversations\/([a-z][a-z0-9-]{0,39}|(?:dm|group):[a-f0-9]{24})\/posts(?:\?before=([0-9]+))?$/.exec(path);
    if(conversation){
      const board=workBoard?.();
      if(!board){response.writeHead(404).end();return;}
      const before=conversation[2] ? Number(conversation[2]) : undefined;
      if(before!==undefined && !Number.isSafeInteger(before)){response.writeHead(400).end();return;}
      response.setHeader("Content-Type","application/json; charset=utf-8");
      response.end(JSON.stringify(board.journal.history(conversation[1],before)));return;
    }
    switch (path) {
      case "?operator":
      case "": response.setHeader("Content-Type", "text/html; charset=utf-8"); response.end(page); break;
      case "app.css": response.setHeader("Content-Type", "text/css; charset=utf-8"); response.end(css); break;
      case "approval-modes.js": response.setHeader("Content-Type","text/javascript; charset=utf-8"); response.end(readFileSync(new URL("./approval-modes.js",import.meta.url))); break;
      case "model-catalog.js": response.setHeader("Content-Type","text/javascript; charset=utf-8");response.end(readFileSync(new URL("./model-catalog.js",import.meta.url)));break;
      case "avatar-themes.js": response.setHeader("Content-Type","text/javascript; charset=utf-8");response.end(readFileSync(new URL("./avatar-themes.js",import.meta.url)));break;
      case "procedures.js": response.setHeader("Content-Type","text/javascript; charset=utf-8"); response.end(readFileSync(new URL("./procedures.js",import.meta.url))); break;
      case "lead-memory-client.js": response.setHeader("Content-Type", "text/javascript; charset=utf-8"); response.end(readFileSync(new URL("./lead-memory-client.js", import.meta.url))); break;
      case "lead-preferences.js": response.setHeader("Content-Type", "text/javascript; charset=utf-8"); response.end(readFileSync(new URL("./lead-preferences.js", import.meta.url))); break;
      case "artifact-target.js": response.setHeader("Content-Type","text/javascript; charset=utf-8");response.end(readFileSync(new URL("./artifact-target.js",import.meta.url)));break;
      case "artifact-viewer.js": response.setHeader("Content-Type","text/javascript; charset=utf-8");response.end(readFileSync(new URL("./artifact-viewer.js",import.meta.url)));break;
      case "app.js": response.setHeader("Content-Type", "text/javascript; charset=utf-8"); response.end(js); break;
      case "agent-portraits.webp": response.setHeader("Content-Type", "image/webp"); response.end(portraits); break;
      case "snapshot.json": {
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        const board = workBoard?.()?.workspaceSnapshot();
        const mail = room.snapshot();
        if (!writeKey || request.headers["x-openworker-write"] !== writeKey) {
          for (const context of board?.telemetry?.contexts ?? []) delete context.tools;
          for (const task of mail.tasks) {
            for (const event of task.trace ?? []) delete (event as TraceEvent).toolDetails;
          }
        }
        const snapshot: SessionViewSnapshot = { ...mail, approvals: approvals?.() ?? [], sessionTrace: trace.snapshot(), ...(approvalSettings ? {approvalSettings:approvalSettings.read(),approvalGrants:approvalSettings.grants?.() ?? [],screenAccess:approvalSettings.screen?.(),screenRequests:approvalSettings.screenRequests?.(),screenWaiting:approvalSettings.screenWaiting?.(),screenQuestion:approvalSettings.screenQuestion?.(),screenBack:approvalSettings.screenBack?.(),question:approvalSettings.question?.(),modelSettings:approvalSettings.models?.read()} : {}), ...(board ? { workBoard: board } : {}) };
        if (workBoard?.()?.leadMemory) snapshot.leadMemoryAvailable = true;
        if (snapshot.screenQuestion && (!writeKey || request.headers["x-openworker-write"] !== writeKey)) snapshot.screenQuestion = { agent: snapshot.screenQuestion.agent, program: snapshot.screenQuestion.program };
        response.end(JSON.stringify(snapshot));
        break;
      }
      default: response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not bind the mailroom view");
  }
  expectedHost = "127.0.0.1:" + address.port;
  const removeBoard=workBoard?.()?.mocks.allowBoard("http://"+expectedHost);
  return {
    url: "http://" + expectedHost + route, writeKey,
    close: () => new Promise<void>((resolve) => {
      removeBoard?.();
      for (const proof of [...confirms.keys()]) dropConfirm(proof);
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

export function launchBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open"
    : process.platform === "win32" ? "explorer.exe" : "xdg-open";
  const child = spawn(command, [url], { stdio: "ignore", detached: true, windowsHide: true });
  child.on("error", () => {}); // The terminal already provides a clickable URL.
  child.unref();
}
