import { skillChoices, roleAssignments, setRoleSkills } from "./skill-library.js";
import { workerRoster } from "./worker-roster.js";
import type { HumanRequest } from "./ticket-questions.js";
import { TerminalDock } from "./terminal-dock.js";
import { TimedApprovals, ticketApprovalScope } from "./timed-approvals.js";
import { providerPicker } from "./provider-picker.js";
import { BoardModelSettings } from "./board-models.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { HistoryItem, Interruption } from "@openworkerai/harness-sdk";
import { APPROVAL_MODES, approvalHelp, approvalLabels, cliHome, UsageError, type ApprovalMode, type CliConfig } from "./config.js";
import type { Approval, Conversation, Engine, Question, SessionChoice, TurnHandlers, TurnResult } from "./engine.js";
import { shortTool } from "./events.js";
import { INTERRUPTED, Prompter, type Io } from "./prompter.js";
import { formatModel, resolveModel, type ProviderSpec } from "./providers.js";
import { fileApprovalPreview } from "./file-approval.js";
import { boardSessionLabel, sessionApprovalLabel, clip, makeStyle, toolDetail, toolLine, usageLine, type Style } from "./render.js";
import { duration } from "./terminal-turn.js";
import { Screen } from "./screen.js";
import { procedureSettings } from "./procedure-settings.js";
import { guideFile, readOperatingGuide, saveOperatingGuide } from "./operating-guide.js";
import { ago, shortId, titleFrom } from "./sessions.js";
import { rmSync } from "node:fs";
import { writeJsonAtomic } from "./config.js";
import { launchBrowser, openMailroomView } from "./ui.js";
import { AllowedApps, type AppAnswer, AppQuestion, SCREEN_BACK_MS, consentChoices, consentLines, grantFor, parseComputerUse, screenIndicator, screenKeptIndicator, screenRequestLine, screenStatusLine, type ScreenStatus } from "./computer-use.js";
import { ComputerUseError } from "@openworkerai/harness-sdk";

const COMMANDS: [string, string][] = [
  ["/skill [load NAME]", "Load a conversation skill or change role assignments"],
  ["/status", "Show session, model and approval mode"],
  ["/usage", "Show tokens used in this session window"],
  ["/board [view-only | CARD | usage [CARD] | channel NAME | mcp | invite NAME | revoke NAME]", "Open the operator Board, or use /board view-only"],
  ["/attach-plan CARD", "Attach the latest completed Lead reply to a backlog ticket"],
  ["/answer CARD [TEXT]", "Reopen a pending question or send an answer"],
  ["/chat TEXT", "Message the Lead without answering a ticket question"],
  ["/board-links", "Print both Board links without opening the browser"],
  ["/worker [NAME]", "View activity, change worker approvals, add or duplicate a teammate"],
  ["/computer-use view|control [MINUTES] [WORKER]", "Let the Lead or a worker see or use this screen after you agree. Also: status, off"],
  ["/activity", "Inspect the last turn’s tools and decisions"],
  ["/help", "Show all commands"],
  ["/new", "Start a new solo session"],
  ["/settings", "Edit the workspace procedures or publish one for new tickets"],
  ["/team-operating-model [set TEXT]", "Show or replace this project’s Lead Operating Guide"],
  ["/sessions", "List this project's sessions. `/sessions 2` switches to one"],
  ["/output-limit", "Show or set output tokens per call · [provider/model] [tokens|default]"],
  ["/model", "Show the model. `/model provider/name` continues in a copy with that model"],
  ["/approvals", "Show or change approval mode. Switch a supported Lead during a turn."],
  ["/providers", "Set up a model provider and its credentials"],
  ["/compact [guidance]", "Summarize earlier conversation history"],
  ["/ui", "Open the team workspace in your browser"],
  ["/pairing start|stop|inspect CODE|accept CODE ROLE|decline CODE", "Pair a local worker"],
  ["/invite-token NAME [--role ROLE] [--ttl SECONDS]", "Invite an independently started MCP worker"],
  ["/exit", "Leave OpenWorker"],
];

export interface InteractiveOptions {
  serving?:boolean;
  boardPort?:number;
  engine: Engine;
  conversation: Conversation;
  io: Io;
  config: CliConfig;
  specs: ProviderSpec[];
  env: NodeJS.ProcessEnv;
  version: string;
  reasoning: boolean;
  /** Set when the conversation was continued rather than started. */
  resumed?: boolean;
  /** A first message given on the command line. */
  prompt?: string;
}

/** The question a turn failed with, in words a person can act on. */
export function failureText(result: TurnResult): string {
  const p = result.providerError as { category?: string; httpStatus?: number; code?: string } | undefined;
  // The engine sets this code when a request that carried a tool's screenshot is refused as a bad request.
  if (p?.code === "request_with_tool_image_rejected")
    return `the model or its provider did not accept the screenshot${p.httpStatus ? ` (HTTP ${p.httpStatus})` : ""}. Choose a model that takes images as input, then ask again`;
  const parts = [result.failure, p?.category, p?.httpStatus ? `HTTP ${p.httpStatus}` : undefined, p?.code].filter(Boolean);
  return parts.length ? parts.join(", ") : "no reason was given";
}

/** A path under the home folder, written with ~. */
export function tildePath(path: string, home = homedir()): string {
  return home && (path === home || path.startsWith(home + sep)) ? "~" + path.slice(home.length) : path;
}

/** The runtime accepts only an offered option when a question has options, and any text when it has none. */
export function pickAnswer(options: string[], reply: string): string | undefined {
  const text = reply.trim();
  if (!text) return undefined;
  if (!options.length) return text;
  if (/^\d+$/.test(text)) return options[Number(text) - 1];
  return options.find((o) => o === text) ?? options.find((o) => o.toLowerCase() === text.toLowerCase());
}

export async function interactive(options: InteractiveOptions): Promise<number> {
  const { engine, io } = options;
  const style: Style = makeStyle(io.color);
  const rich = io.isTTY && process.env.TERM !== "dumb";
  const dock = rich ? new TerminalDock(io.output as NodeJS.WriteStream,style) : undefined;
  const screen = new Screen(dock ?? io.output, { style, spinner: rich, reasoning: options.reasoning, conversation: rich,
    artifactUrl: id=>{
      const view=views.get(conversation.mailroom);
      if(view && conversation.workBoard?.journal.artifact(id))
        return view.url+(view.writeKey?"?operator":"")+"#artifact/"+id;
      return conversation.workBoard?.mocks.url(id);
    } });
  const teamOnly = ["/attach-plan","/answer","/chat","/settings","/board","/board-links", "/pairing", "/invite-token", "/team-operating-model"];
  const commands = COMMANDS.filter(([signature]) => {
    const name = signature.split(" ")[0]!;
    if (name === "/skill") return !!engine.options.boardRoles && !engine.options.leadRuntime && !engine.options.harnessProtocol;
    if (teamOnly.includes(name)) return Boolean(engine.options.boardRoles);
    if (name === "/worker") return Boolean(engine.team);
    if (name === "/computer-use") return !!engine.options.computerUse && !engine.computerUseUnavailable;
    if (name === "/new") return !engine.options.boardRoles;
    if (name === "/activity") return rich;
    return true;
  });
  let conversation = options.conversation;
  const prompter = new Prompter(io, engine.options.paths.historyFile, commands, dock,
    engine.options.boardRoles ? () => conversation.workBoard?.ticketReferences() ?? [] : undefined);
  let lastInterrupt = 0;
  let readingMessage = false;
  let workerWake = false;
  const views = new Map<Conversation["mailroom"], Awaited<ReturnType<typeof openMailroomView>>>();

  const say = (text = ""): void => screen.line(text);
  const preview = (text: string, indent: number, max: number) => rich
    ? clip(text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1"), Math.max(12, Math.min(max, ((io.output as NodeJS.WriteStream).columns || 80) - indent - 1)))
    : clip(text, max);

  const modeLabel=()=>approvalLabels[conversation.approvalMode];
  const nextInputs:string[]=[];
  let modeSwitch: { mode: ApprovalMode; done: Promise<void> } | undefined;
  let turnHint: string | undefined;
  function modeStatus(){
    if(modeSwitch)return "Switching to "+approvalLabels[modeSwitch.mode]+"…";
    const canSwitch = turnHint ? conversation.canChangeLeadApprovalDuringTurn : conversation.canChangeLeadApprovalMode;
    return modeLabel()+(canSwitch ? " · Shift+Tab to switch" : "");
  }
  function approvalStatus(){
    const lead = turnHint && activeApproval?.agent==="lead" && conversation.canChangeLeadApprovalDuringTurn;
    return (lead ? modeStatus()+" for future calls" : modeLabel())+" · ↑↓ or number · Enter to confirm · Esc cancels";
  }
  function refreshMode(){
    if(turnHint)prompter.updateStatus(modeStatus()+turnHint,approvalStatus());
    else if(readingMessage)prompter.updateStatus(idleStatus());
  }
  // Bind replies to the revision displayed at the prompt. A later Board update
  // must never reinterpret a draft as an answer to a different question.
  type TicketQuestion = {id:string;revision:number;request:HumanRequest};
  let questions: TicketQuestion[] = [];
  let pickingTicket=false;
  const deferred=new Set<string>();
  const answerDrafts=new Map<string,string>();
  const requestKey=({id,request}:TicketQuestion)=>request.questionId ?? id+"/"+request.at;
  const answerTicket = ({id,revision,request}:TicketQuestion, note:string) => {
    const board=conversation.workBoard;
    if (!board) throw new UsageError("No active Board.");
    board.respondAsOperator(id,{revision,...(request.questionId?{questionId:request.questionId}:{}),action:"answer",note});
    say(style.dim("Answered · "+id));
  };
  async function pickTicket(ticket:TicketQuestion){
    const {id,request}=ticket;
    const key=requestKey(ticket);
    const options=request.choices ?? [];
    const hasCustom=/^(something else|other|type your answer)( — |$)/i.test(options.at(-1) ?? "");
    deferred.add(key);
    pickingTicket=true;
    try {
      const reply=await prompter.ask("Answer "+id+" › ",{
        status:"Answer "+id,choices:hasCustom ? options : [...options,"Type your answer"],initial:answerDrafts.get(key),
        approval:{title:request.by+" · "+id,path:"",
          details:[request.prompt,...(request.defaultAnswer?["Continuing with "+request.defaultAnswer]:[])],
          question:{custom:true,ticket:true,recommended:request.recommended}},
      });
      if(reply===null)return false;
      if(reply!==INTERRUPTED){
        try { answerTicket(ticket,reply);answerDrafts.delete(key); }
        catch(error){answerDrafts.set(key,reply);say(style.red((error as Error).message));}
      }else if(prompter.savedTicketAnswer)answerDrafts.set(key,prompter.savedTicketAnswer);
      else answerDrafts.delete(key);
      return true;
    }finally{pickingTicket=false;}
  }
  // What the footer shows about screen access: the last status read, with its end time.
  let screenHeld: { agent: string; worker: boolean; status: ScreenStatus; until: number } | undefined;
  /** The other agents that have access now. */
  let screenOthers: NonNullable<typeof screenHeld>[] = [];
  let screenRead = 0;
  const screenAgent = () => conversation.workBoard ? "Lead" : "OpenWorker";
  /** The Lead and every worker that is working, each with its screen access. One agent holds it at a time. */
  async function readScreens(): Promise<[string, ScreenStatus, boolean][]> {
    const all: [string, ScreenStatus, boolean][] = [];
    // The Lead is left out when computer use is switched on for other roles only.
    const leadIn = !!engine.computerUseOff || !engine.screenOff;
    if (leadIn) all.push([screenAgent(), await (await conversation.screen()).status(), false]);
    for (const name of engine.team?.screenWorkers(conversation.mailroom) ?? []) {
      try { all.push([name, await (await engine.team!.workerScreen(conversation.mailroom, name)).status(), true]); }
      catch (error) {
        // The worker finished in the meantime, or its saved session predates computer use.
        if (!(error instanceof UsageError) && !(error instanceof ComputerUseError)) throw error;
      }
    }
    // Several agents may have access; one is on the screen at a time. The footer and the Board
    // lead with the one that is on it now, or else the first that has access.
    const on = all.findIndex(([, status]) => status.enabled && status.using);
    const index = on >= 0 ? on : all.findIndex(([, status]) => status.enabled), held = all[index];
    const seen = ([agent, status, worker]: [string, ScreenStatus, boolean]) => ({ agent, worker, status, until: Date.now() + (status.secondsLeft ?? 0) * 1000 });
    screenHeld = held ? seen(held) : undefined;
    screenOthers = all.filter((one, at) => at !== index && one[1].enabled).map(seen);
    screenRead = Date.now();
    const asking = all.find(([, status]) => status.appRequest);
    screenAsk = asking ? { agent: asking[0], worker: asking[2], ...asking[1].appRequest! } : undefined;
    return all;
  }
  // The program question that waits for the person, and the agent that just got the screen back.
  // The Board shows both: a person who watches the Board does not see the terminal.
  let screenAsk: { agent: string; worker: boolean; app: string; name: string } | undefined;
  let screenBack: { agent: string; until: number } | undefined;
  /** Passes on the person's answer about a program, from the terminal or from the Board. */
  async function settleApp(agent: string, worker: boolean, app: string, answer: AppAnswer): Promise<void> {
    const access = worker ? await engine.team!.workerScreen(conversation.mailroom, agent) : await conversation.screen();
    await access.answerApp(app, answer !== "deny");
    if (answer === "deny") { screenAsk = undefined; return; }
    allowedApps.allow(app, answer === "always");
    screenBack = { agent, until: Date.now() + SCREEN_BACK_MS };
    screenAsk = undefined;
  }
  // The programs the person allowed: "always" from the file, "this session" until owteams exits.
  const allowedApps = new AllowedApps(cliHome(options.env));
  if (engine.team) engine.team.screenApps = () => allowedApps.list();
  // One question is on the terminal at a time: an approval, an agent's question or a program to allow.
  let asking: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(run: () => Promise<T>): Promise<T> => {
    const next = asking.then(run, run);
    asking = next.catch(() => {});
    return next;
  };
  /**
   * While a question waits for the person, no agent may click or type: the
   * answer must come from the person, not from an agent that holds the screen.
   * Every agent is told, with or without access, because access kept for a
   * worker can start while the question is open. Returns the way to end it.
   */
  async function pauseScreens(): Promise<() => Promise<void>> {
    const paused: { resume(): Promise<unknown> }[] = [];
    if (!engine.computerUseOff) {
      const room = conversation.mailroom;
      const agents: (() => Promise<{ pause(): Promise<unknown>; resume(): Promise<unknown> }>)[] = [];
      if (!engine.screenOff && conversation.id) agents.push(() => conversation.screen());
      for (const name of engine.team?.screenWorkers(room) ?? []) agents.push(() => engine.team!.workerScreen(room, name));
      for (const open of agents) {
        // An agent that started without the tool has nothing to pause.
        try { const agent = await open(); await agent.pause(); paused.push(agent); } catch {}
      }
    }
    return async () => { for (const agent of paused) await agent.resume().catch(() => {}); };
  }
  // The same question is on the terminal and on the Board; the first answer closes the other.
  const appQuestion = new AppQuestion({
    choose: (labels) => prompter.choose(labels, 0),
    closeMenu: () => prompter.withdrawApproval(),
    settle: settleApp,
    say,
  });
  let appsWaiting = false;
  /** Asks the person about each program an agent wants to use and has no answer for. */
  async function answerApps(): Promise<void> {
    appsWaiting = false;
    const room = conversation.mailroom;
    for (const [agent, status, worker] of await readScreens().catch(() => [])) {
      const request = status.appRequest;
      if (!request) continue;
      screen.pauseWork();
      screen.settle();
      try {
        await appQuestion.onTerminal(agent, worker, request);
      } catch (error) {
        if (!(error instanceof UsageError) && !(error instanceof ComputerUseError)) throw error;
        // Access ended, or the question was withdrawn, while the person was reading it.
        say(style.dim("That question is no longer open."));
      }
      screen.resumeWork();
    }
    await readScreens().catch(() => {});
  }
  /** Looks for a program question while an agent has control, and puts it on the terminal. */
  let appWatchBusy = false;
  const appWatch = engine.computerUseOff ? undefined : setInterval(() => {
    if (appWatchBusy || !screenHeld?.status.input) return;
    appWatchBusy = true;
    void readScreens().then((screens) => {
      if (!screens.some(([, status]) => status.appRequest)) return;
      if (readingMessage) { appsWaiting = true; wakePrompt(); }
      else if (conversation.busy && !activeApproval && !activeQuestion && !appsWaiting) {
        appsWaiting = true;
        void oneAtATime(answerApps).catch(() => { appsWaiting = false; });
      }
    }).catch(() => {}).finally(() => { appWatchBusy = false; });
  }, 1000);
  appWatch?.unref();
  /** Ends screen access for the Lead and every worker that is working. */
  async function endScreens(): Promise<void> {
    const room = conversation.mailroom;
    if (engine.computerUseOff || !engine.screenOff) await (await conversation.screen()).disable();
    for (const name of engine.team?.screenWorkers(room) ?? [])
      await engine.team!.workerScreen(room, name).then((access) => access.disable()).catch(() => {});
  }
  /** What the Board shows. Asks the engine again every few seconds while someone holds the screen. */
  function screenView(): import("./trace.js").ScreenAccessView | undefined {
    if (!screenHeld) return undefined;
    if (Date.now() - screenRead > 2000) {
      screenRead = Date.now();
      void readScreens().then(() => { if (readingMessage) prompter.updateStatus(idleStatus()); }).catch(() => {});
    }
    if (screenHeld.until <= Date.now()) return undefined;
    const view = ({ agent, worker, status, until }: NonNullable<typeof screenHeld>) => ({
      agent: worker ? "worker:" + agent : "lead", name: agent, input: status.input, forSession: !!status.forSession, expiresAt: until,
      ...(status.using ? { using: true } : {}), ...(status.waiting ? { waiting: true } : {}),
    });
    const others = screenOthers.filter((other) => other.until > Date.now()).map(view);
    return { ...view(screenHeld), ...(others.length ? { others } : {}) };
  }
  function screenFooter(): string {
    if (!screenHeld) return "";
    const secondsLeft = Math.max(0, Math.round((screenHeld.until - Date.now()) / 1000));
    if (!secondsLeft) { screenHeld = undefined; return ""; }
    // The others follow, short: who else may use the screen, and who waits for it.
    const others = screenOthers.filter((other) => other.until > Date.now()).map((other) =>
      `${other.agent} can ${other.status.input ? "control" : "view"}` + (other.status.waiting ? " (waiting for the screen)" : ""));
    return screenIndicator(screenHeld.agent, { ...screenHeld.status, secondsLeft }) + (others.length ? " · also: " + others.join(", ") : "");
  }
  /** Screen access kept for workers that are not using it now. */
  const keptScreens=()=>(engine.team?.screenWaiting(conversation.mailroom) ?? []).filter(kept=>screenHeld?.agent!==kept.name && kept.expiresAt>Date.now());
  function idleStatus(){
    if(questions.length)return questions.length+" pending · /answer "+questions[0]!.id+" · F2 Board";
    const parts=[modeStatus()];
    const held=screenFooter();
    if(held)parts.unshift(held);
    // Access given to a worker that is between tasks: nobody holds the screen, and it is still given.
    for(const kept of keptScreens())parts.unshift(screenKeptIndicator(kept.name,kept.input,kept.forSession,Math.round((kept.expiresAt-Date.now())/1000)));
    // A worker that needs the screen cannot ask in words: say it here, with the command.
    for(const name of engine.team?.screenRequests(conversation.mailroom) ?? [])if(!screenOthers.some(other=>other.agent===name) && screenHeld?.agent!==name)parts.unshift(screenRequestLine(name));
    parts.push(conversation.workBoard?"Lead":"OpenWorker",conversation.statusModel.replace(/ \(.*?\)$/,""));
    if(engine.team){
      const tasks=conversation.mailroom.snapshot().tasks;
      const busy=new Set(tasks.filter(t=>["running","queued","waiting"].includes(t.status)).map(t=>t.worker));
      if(busy.size)parts.push(busy.size+" working");
      const pending=engine.team.approvalsFor(conversation.mailroom).length;
      if(pending)parts.push(pending+" awaiting approval");
    }
    if(engine.options.boardRoles) parts.push("F2 Board");
    return parts.join(" · ");
  }
  function switchFromTerminal(mode: ApprovalMode){
    if(modeSwitch)return;
    void changeApprovalMode(conversation,mode).catch(error=>say(style.red(error.message)));
  }
  prompter.onCycleMode=()=>{
    if (turnHint) {
      if (!conversation.canChangeLeadApprovalDuringTurn || (activeApproval && activeApproval.agent!=="lead")) return;
    } else if (!readingMessage || !conversation.canChangeLeadApprovalMode) return;
    switchFromTerminal(conversation.approvalMode==="ask" ? "auto-approve" : "ask");
  };
  const modelManagers=new WeakMap<Conversation,BoardModelSettings>();
  function modelsFor(c:Conversation){let settings=modelManagers.get(c);if(!settings){settings=new BoardModelSettings(engine,c);modelManagers.set(c,settings);}return settings;}
  let activeQuestion:import("./trace.js").BoardQuestion|undefined;

  const timedApprovals = new WeakMap<Conversation["mailroom"],TimedApprovals>();
  async function changeApprovalMode(target:Conversation, mode:ApprovalMode) {
    if (modeSwitch) throw new UsageError("An approval mode change is in progress.");
    const change = target.setLeadApprovalMode(mode);
    // The initiating caller reports errors. New turns wait for either outcome.
    modeSwitch = {mode, done: change.catch(()=>{})};
    refreshMode();
    try {
      await change;
      timedApprovals.delete(target.mailroom);
    } finally {
      modeSwitch=undefined;
      refreshMode();
    }
  }
  let activeApproval: {reviewReason?:string; sessionLabel?:string; scope?:ReturnType<typeof ticketApprovalScope>; key:string; room:Conversation["mailroom"]; agent:string; tool:string; summary:string; arguments:Approval["arguments"]; signal?:AbortSignal} | undefined;

  async function workspaceView() {
    const conversationForView = conversation;
    const room = conversationForView.mailroom;
    let view = views.get(room);
    if (!view) {
      view = await openMailroomView(room, conversationForView.trace, () => conversationForView.workBoard, () => {
        const queued = engine.team?.approvalsFor(room) ?? [];
        const active = activeApproval;
        if (active?.room !== room || active.signal?.aborted) return queued;
        const pending = queued.find(row => row.requestKey === active.key);
        return [...queued.filter(row => row !== pending), {
          agent: active.agent, tool: active.tool, taskId: pending?.taskId,
          turnId: pending?.turnId ?? (active.agent === "lead" ? conversationForView.trace.snapshot().turns.at(-1)?.id : undefined),
          requestKey: active.key, reviewReason:active.reviewReason, sessionLabel: active.sessionLabel, timedScope:active.scope?.label, timedTicket:active.scope?.ticket, summary: active.summary, arguments: active.arguments,
        }];
      }, () => conversation.mailroom === room ? conversation.id : undefined, (key, decision, minutes, range) => {
        const active = activeApproval;
        if (active?.key === key && active.room === room && !active.signal?.aborted) {
          if (minutes !== undefined && (!active.scope || decision !== "once")) return false;
          if (decision === "session" && !active.sessionLabel) return false;
          if (!prompter.answerApproval(decision === "once" ? "y" : decision === "session" ? "a" : "n")) return false;
          if (minutes !== undefined && active.scope) {
            const grants = timedApprovals.get(room) ?? new TimedApprovals();
            grants.allow(active.scope, minutes, range);
            timedApprovals.set(room, grants);
          }
          return true;
        }
        if (minutes !== undefined) return false;
        return engine.team?.decideApproval(room, key, decision) ?? false;
      }, engine.team?.workerAccess.bind(engine.team), {
        models:modelsFor(conversationForView),
        grants:()=>timedApprovals.get(room)?.list() ?? [],
        revoke:id=>timedApprovals.get(room)?.revoke(id) ?? false,
        question:()=>conversation.mailroom===room?activeQuestion:undefined,
        answer:(id,text)=>{
          if (!activeQuestion || activeQuestion.id !== id || Buffer.byteLength(text) > 4000) return false;
          const answer = pickAnswer(activeQuestion.options,text) ?? (activeQuestion.custom && text.trim());
          return !!answer && prompter.answerApproval(answer);
        },
        screen:()=>conversation.mailroom===room ? screenView() : undefined,
        // Read again at every grant, so this is current. View-only access changes nothing on the Board.
        // The second step keeps an agent that controls the screen from changing the Board with its own
        // clicks. The Lead between its turns runs nothing and cannot click, so nothing is asked then.
        // A worker holds the screen only while it works.
        pauseScreen:async()=>conversation.mailroom===room && screenHeld?.status.input && screenHeld.until>Date.now()
          && (screenHeld.worker || !readingMessage || screenAsk) ? pauseScreens() : undefined,
        screenRequests:()=>(engine.team?.screenRequests(room) ?? []).filter(name=>screenHeld?.agent!==name),
        // Kept for a worker's next task. The one that holds the screen now is shown as holding it.
        screenWaiting:()=>(engine.team?.screenWaiting(room) ?? []).filter(kept=>screenHeld?.agent!==kept.name),
        // The Board that may answer shows the path too; ui.ts leaves it out for a Board that only reads.
        screenQuestion:()=>conversation.mailroom===room && screenAsk ? {agent:screenAsk.agent,program:screenAsk.name,path:screenAsk.app} : undefined,
        screenBack:()=>conversation.mailroom===room && screenBack && screenBack.until>Date.now() ? screenBack.agent : undefined,
        answerApp:async(agent,answer)=>{
          const asked=conversation.mailroom===room ? screenAsk : undefined;
          if(!asked || asked.agent!==agent)return false;
          await appQuestion.onBoard(asked,answer);
          await readScreens().catch(()=>{});
          return true;
        },
        stopScreen:async(worker)=>{
          if(conversation.mailroom!==room)throw new UsageError("This Board is not the active session.");
          if(worker)await (await engine.team!.workerScreen(room,worker)).disable();
          else await endScreens();
          await readScreens();
          if(readingMessage)prompter.updateStatus(idleStatus());
        },
        read:()=>({
          mode:conversationForView.approvalMode,editable:conversationForView.canChangeLeadApprovalMode,
          busy:conversationForView.busy,duringTurn:conversationForView.canChangeLeadApprovalDuringTurn,
        }),
        change:mode=>changeApprovalMode(conversationForView,mode),
      },options.boardPort);
      views.set(room, view);
    }
    return view;
  }

  const privateLinksPath=join(engine.options.paths.dir,"board-links.json");
  let wroteLinks=false;
  function savePrivateLinks(viewer:string, operator:string) {
    writeJsonAtomic(privateLinksPath,{viewer,operator});
    wroteLinks=true;
  }

  async function showWorkspace(label: string, open: boolean, destination?: "work" | "approvals" | `task/${string}`, silent=false) {
    const view = await workspaceView();
    const viewer = view.url + (destination ? "#" + destination : "");
    const url = view.writeKey ? view.url + "#write=" + view.writeKey + (destination ? "&view=" + destination : "") : viewer;
    if (!silent) {
      say(label + " · " + (io.isTTY ? url : viewer));
      if (!io.isTTY && view.writeKey) {
        savePrivateLinks(viewer, url);
        say("Private operator link saved in " + privateLinksPath);
      }
    }
    if (open && io.isTTY) launchBrowser(url);
  }

  async function printLinks() {
    const view = await workspaceView();
    const viewer = view.url + "#work";
    const operator = view.writeKey ? view.url + "#write=" + view.writeKey + "&view=lead" : undefined;
    const terminal = options.serving ? (process.stdout.isTTY ? process.stdout : process.stderr.isTTY ? process.stderr : undefined) : io.isTTY ? io.output : undefined;
    const line = options.serving ? (text:string) => (terminal ?? process.stdout).write(text + "\n") : say;
    // Neither capability URL belongs in a service manager's log.
    if (options.serving && !terminal) line("Board listening on " + new URL(viewer).origin);
    else line("Viewer · Work board  " + viewer);
    if (operator) {
      if (terminal) line("Private operator · Lead chat  " + operator);
      else {
        savePrivateLinks(viewer, operator);
        line("Private operator link saved in " + privateLinksPath);
      }
    }

  }
  const handlers: TurnHandlers = {
    onEvent: (event) => screen.event(event),
    onApproval: async (approval: Approval, worker, room, options) => {
      if (options?.signal?.aborted) return "cancel";
      const approvalRoom = room ?? conversation.mailroom;
      const scope = !options?.onceOnly && !worker && approval.session_id === conversation.id
        ? ticketApprovalScope(approval) : undefined;
      if (scope && timedApprovals.get(approvalRoom)?.allows(scope)) {
        say(style.dim("Allowed by timed approval · " + scope.label));
        return "once";
      }
      screen.pauseWork();
      screen.settle();
      const tool = shortTool(approval.tool);
      const action = toolLine(tool, approval.arguments);
      const panel = await fileApprovalPreview(tool, approval.arguments, rich ? options?.localWorkspace : undefined);
      const reason=approval.reviewReason && "Reviewer · "+approval.reviewReason;
      if(reason)panel.details=[reason,"",...panel.details];
      if (worker) panel.title = worker + " · " + panel.title;
      if (!rich) {
        say();
        if(reason)say(style.dim(reason));
        if (worker) say(style.dim(`Worker · ${worker}`));
        say(`${style.yellow("Allow this?")} ${style.bold(action)}`);
        for (const line of toolDetail(tool, approval.arguments, style)) say("    " + line);
      }
      const recordAnswer = (answer: "once" | "session" | "deny") => {
        if (!rich) return;
        const label = action.replace(/^\$ /, "");
        const scope = answer === "once" ? "allowed once" : "allowed for this session";
        if (answer !== "deny" && tool === "run_shell" && !worker && screen.rememberShellApproval(approval.id, label, scope)) return;
        const verb = answer === "deny" ? "Denied" : answer === "once" ? "Allowed once" : "Allowed for this session";
        say(style.dim("  ↳ " + [verb, worker, label].filter(Boolean).join(" · ")));
      };
      screen.rememberCard(tool, approval.arguments);
      const choices=options?.onceOnly ? ["Allow once","Don’t allow"] :
        ["Allow once",sessionApprovalLabel(tool),"Don’t allow"];
      if(!rich)say(style.dim(options?.onceOnly?"  y = allow once    n = deny":"  y = yes, once    a = yes, always for this tool in this session    n = no (or n <reason>)"));
      const requestKey = approval.session_id + "/" + approval.id;
      const withdraw = () => { if (activeApproval?.key === requestKey) prompter.withdrawApproval(); };
      options?.signal?.addEventListener("abort",withdraw,{once:true});
      activeApproval={reviewReason:approval.reviewReason,sessionLabel:boardSessionLabel(approval.tool,options?.onceOnly),scope,key:requestKey, signal:options?.signal, room:room ?? conversation.mailroom, agent:worker?"worker:"+worker:"lead",tool:approval.tool,
        summary:toolLine(tool,approval.arguments),arguments:approval.arguments};
      try {
      if (conversation.workBoard && activeApproval.room === conversation.mailroom && !views.has(conversation.mailroom)) {
        try { await showWorkspace("Work board", false, "approvals",rich); }
        catch (error) { say(style.dim("Could not open the Work board: " + (error as Error).message)); }
      }
      for (;;) {
        if (options?.signal?.aborted) return "cancel";
        const reply = await prompter.ask("  Allow? ",rich?{
          status:approvalStatus(),choices, approval:panel,
        }:{});
        if (reply === null || reply === INTERRUPTED) return "cancel";
        // Apply any pending switch before an answer resumes the tool queue.
        await modeSwitch?.done;
        if(/^\/worker(?:\s|$)/.test(reply.trim())){
          try{await command(reply.trim());}catch(error){say(error instanceof Error?error.message:"Worker unavailable.");}
          continue;
        }
        if (reply.trim() === "/board" || reply.trim() === "/ui") {
          try { await showWorkspace("Work board", true, "approvals"); }
          catch (error) { say(style.dim("Could not open the Work board: " + (error as Error).message)); }
          continue;
        }
        const refusal = new RegExp("^(?:n|no|"+choices.length+")\\s+(.+)$","i").exec(reply.trim())?.[1];
        if (refusal) {
          if (Buffer.byteLength(refusal) > 2048) {
            say(style.dim("Use a reason of at most 2,048 bytes."));
            continue;
          }
          screen.resumeWork();
          recordAnswer("deny");
          return { deny: refusal };
        }
        const key = reply.trim().toLowerCase();
        const decision = ["y", "yes", "1"].includes(key) ? "once" : key==="2" && rich && options?.onceOnly ? "deny" : ["a", "always", "2"].includes(key) ? "session" : ["n", "no", "3"].includes(key) ? "deny" : undefined;
        if (decision === "session" && options?.onceOnly) continue;
        if (decision) {
          recordAnswer(decision);
          screen.resumeWork();
          return decision;
        }
        say(style.dim(rich ? "Choose a number, or type n followed by a reason." : "  Type y, a or n."));
      }
      } finally {options?.signal?.removeEventListener("abort",withdraw); activeApproval=undefined;}
    },
    onQuestion: async (question: Question, worker) => {
      screen.pauseWork();
      screen.settle();
      const custom = !question.options.length || engine.harness.capabilities.custom_question_answers === true;
      if (!rich) {
        say();
        if (worker) say(style.dim(`Worker · ${worker}`));
        say(`${style.yellow("The agent asks:")} ${question.question}`);
      }
      activeQuestion={id:randomUUID(),agent:worker?"worker:"+worker:"lead",text:question.question,options:question.options,custom};
      try {
      if(!rich){
        question.options.forEach((o, i) => say(`  ${i + 1}. ${o}`));
        if (question.options.length) say(style.dim("  Type the number of your choice."));
      }
      for (;;) {
        const reply = await prompter.ask("  Answer: ",rich ? {
          status:"↑↓ navigate · Enter to answer · Esc to cancel",
          choices:[...question.options, ...(custom ? [question.options.length ? "Type something else" : "Type your answer"] : [])],
          approval:{
            title:worker ?? (engine.options.boardRoles ? "Lead" : "Agent"),
            path:"",details:question.question.split("\n"),
            question:{custom},
          },
        } : {});
        if (reply === null || reply === INTERRUPTED) return { cancel: true };
        const answer = rich ? reply.trim() || undefined : pickAnswer(question.options, reply);
        if (answer === undefined) {
          if (reply.trim()) say(style.dim(`  Type a number from 1 to ${question.options.length}.`));
          continue;
        }
        if (rich) {
          say(style.dim("  Answered · " + question.question.replace(/\s+/g," ") + " → " + answer.replace(/\s+/g," ")));
        }
        screen.resumeWork();
        return rich && question.options.length && !question.options.includes(answer) ? {customAnswer: answer} : answer;
      }
      } finally {activeQuestion=undefined;}
    },
  };
  // No agent clicks or types while the person is asked something, and one question shows at a time.
  const askApproval = handlers.onApproval, askQuestion = handlers.onQuestion;
  handlers.onApproval = (...args) => oneAtATime(async () => {
    const resume = await pauseScreens();
    try { return await askApproval(...args); } finally { await resume(); }
  });
  handlers.onQuestion = (...args) => oneAtATime(async () => {
    const resume = await pauseScreens();
    try { return await askQuestion(...args); } finally { await resume(); }
  });
  const wakePrompt = () => {
    if(pickingTicket){prompter.withdrawApproval();return;}
    if (readingMessage && prompter.wakeIdle()) workerWake = true;
  };
  if (engine.team) {
    engine.team.onWaiting = wakePrompt;
    // Access kept for a worker may just have started: read it, so its program questions are seen.
    engine.team.onScreenRequest = () => { void readScreens().catch(() => {}).then(() => { if (readingMessage) prompter.updateStatus(idleStatus()); }); };
    engine.team.onBoardAttention = (board) => {
      if (board !== conversation.workBoard) return;
      if (conversation.busy) conversation.steerFromBoard();
      else wakePrompt();
    };
  }

  const report = (result: TurnResult): void => {
    screen.stopWork();
    screen.settle();
    if (result.status === "completed") {
      if (rich) {
        const done = new Date().toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
        const details = screen.details.length ? " · Ctrl+O for details" : "";
        say();
        say(style.dim(`  Worked for ${duration(result.ms)} · done ${done}${details}`));
      } else {
        say(style.dim(usageLine(conversation.runtimeLabel, result.usage, result.ms)));
      }
    }
    else if (result.status === "cancelled") say(style.yellow("Stopped."));
    else if (result.status === "interrupted") say(style.yellow("The turn is paused."));
    else say(style.red(`The turn failed: ${failureText(result)}`));
    say();
  };

  let stopping=false;
  let opening: Promise<unknown> | undefined;
  function liveCommand(text:string) {
    const isBoard=/^\/(?:ui|board(?:-links)?)(?:\s|$)/.test(text);
    if (isBoard && opening) return;
    if (isBoard && turnHint && !conversation.id) {
      say(style.dim("Board is starting. Try again when the Lead is ready."));
      return;
    }
    const done=command(text).catch(error=>say(style.red((error as Error).message)));
    if (isBoard) opening=done.finally(()=>{opening=undefined;});
  }
  if(engine.options.boardRoles)prompter.onBoard=()=>liveCommand("/board");

  const turn = async (run: () => Promise<TurnResult>, firstMessage?:string): Promise<void> => {
    say();
    const steering=engine.options.boardRoles && !engine.options.leadRuntime && !engine.options.harnessProtocol && engine.harness.capabilities.session_steering===true;
    const openingBoard=!!(rich && firstMessage && engine.options.boardRoles && !conversation.id);
    const early:string[]=[];
    const submit=(line:string)=>{
      const text=line.trim();
      if(!text)return;
      const board=conversation.workBoard;
      if(!board && openingBoard && !text.startsWith("/")){early.push(text);return;}
      if (conversation.canChangeLeadApprovalDuringTurn && /^\/approvals(?:\s|$)/.test(text)) {
        const mode = text.slice("/approvals".length).trim();
        if (mode==="ask" || mode==="auto-approve") switchFromTerminal(mode);
        else if (!mode) say("Approval mode: "+modeLabel());
        else say(style.dim("During a turn, use /approvals ask or /approvals auto-approve."));
        return;
      }
      if(text.startsWith("/")){
        if(/^\/(?:status|help|usage|activity|ui|board-links|board(?:\s+(?:view-only|links|usage(?:\s+work-\d+)?|work-\d+))?)$/.test(text)){
          liveCommand(text);
        } else say(style.dim("Use "+text.split(/\s/)[0]+" after this turn. It was not queued."));
        return;
      }
      if(!board){
        nextInputs.push(text);
        say(style.dim("Queued for after this turn."));return;
      }
      say((io.color?"\x1b[7m You \x1b[27m  ":"You › ")+text);
      const receipt=board.messageAgent("lead",{requestId:randomUUID(),text},false,"CLI");
      if(receipt.status!==201){
        say(style.red("error" in receipt.body ? receipt.body.error : "Could not send guidance."));
        return;
      }
      say(style.dim(steering?"Guidance saved for the Lead.":"Queued for the Lead’s next turn."));
    };
    turnHint=" · "+(steering?"Enter to steer Lead":"Enter to queue a message")+(engine.options.boardRoles?" · F2 Board":"")+" · Esc to stop";
    prompter.startBusy(modeStatus()+turnHint,submit);
    screen.startWork();
    try {
      if(openingBoard){
        await conversation.ensureCreated(titleFrom(firstMessage!));
        refreshMode();
      }
      for(const message of early.splice(0))submit(message);
      report(await run());
    } catch (e) {
      screen.stopWork();
      screen.settle();
      say(style.red(`Something went wrong: ${(e as Error).message}`));
      say();
    }finally{
      nextInputs.push(...early);
      turnHint=undefined;
      stopping=false;
      prompter.endBusy();
      await modeSwitch?.done;
    }
  };

  prompter.onInterrupt = () => {
    if (!conversation.busy || stopping) return;
    stopping=true;
    screen.line(style.dim("Stopping…"));
    void conversation.cancel();
  };
  const onSignal = (): void => prompter.interrupt();
  if (!io.isTTY) process.on("SIGINT", onSignal);

  const recap = async (): Promise<void> => {
    if (!conversation.id || !conversation.entry) return;
    say(style.dim(`Session ${shortId(conversation.id)} · ${conversation.entry.title} · last used ${ago(conversation.entry.updatedAt)}`));
    let history: HistoryItem[] = [];
    try {
      history = await engine.transcript(conversation.id);
    } catch {
      return;
    }
    const lastUser = [...history].reverse().find((h) => h.type === "user" && !h.text.startsWith("Work board update from the CLI:"));
    const lastAnswer = [...history].reverse().find((h) => h.type === "assistant");
    if (lastUser && "text" in lastUser) say(style.dim(`  You: ${preview(lastUser.text, 7, 160)}`));
    if (lastAnswer && "text" in lastAnswer) say(style.dim(`  Agent: ${preview(lastAnswer.text, 9, 240)}`));
    if (conversation.entry.autoAnswer)
      say(style.yellow("  This session was made for unattended runs, so the agent's questions are not put to you. Use /new, or --fork, for one that asks."));
    say();
  };

  const pickUp = async (): Promise<void> => {
    const pending: Interruption[] | "running" | undefined = await conversation.unfinished();
    if (!pending) return;
    say(style.dim(pending === "running" ? "This session was still working. Carrying on." : "This session was waiting for you."));
    await turn(() => conversation.continueTurn(handlers, pending));
  };

  const choiceWith = (change: Partial<SessionChoice>): SessionChoice => ({ ...conversation.choice, ...change });

  /** A new model or mode: change it in place before the first message, else continue in a copy. */
  const reconfigure = async (change: Partial<SessionChoice>, what: string): Promise<void> => {
    if (!conversation.entry) {
      conversation = engine.start(choiceWith(change));
      screen.clearDetails();
      say(`Now using ${what}.`);
      return;
    }
    conversation = await engine.fork(conversation.entry, { ...change, autoAnswer: false });
    screen.clearDetails();
    say(`Continuing in a copy of this session with ${what}. The original is kept.`);
  };

  const command = async (line: string): Promise<"exit" | void> => {
    const name = line.trim().split(/\s+/, 1)[0];
    const arg = line.trim().slice(name?.length ?? 0).trim();
    switch (name) {
      case "/attach-plan": {
        const board=conversation.workBoard;
        const card=board?.snapshot().items.find(item=>item.id===arg);
        if(!board || !card)throw new UsageError("Use /attach-plan CARD with an existing ticket.");
        const saved=board.attachPlan(arg,card.revision,conversation.trace.snapshot().turns.at(-1));
        say("Attached plan v"+saved.version+" to "+saved.id+".");
        break;
      }
      case "/answer": {
        const [id,...words]=arg.split(/\s+/);
        const ticket=questions.find(q=>q.id===id);
        if(!ticket) throw new UsageError("Use /answer CARD [TEXT] for a pending ticket question.");
        if(!words.length && rich)await pickTicket(ticket);
        else if(words.length){
          const text=arg.slice(id!.length).trim();
          const choice=/^[1-5]$/.test(text) ? ticket.request.choices?.[Number(text)-1] : undefined;
          answerTicket(ticket,choice ?? text);
        }
        else throw new UsageError("Provide an answer after the ticket ID.");
        break;
      }
      case "/chat":
        if(!arg)throw new UsageError("Use /chat TEXT.");
        await turn(()=>conversation.runTurn(arg,handlers,{reasoning:options.reasoning}),arg);
        break;
      case "/help":
        for (const [n, d] of commands) say(`  ${n.padEnd(11)} ${style.dim(d)}`);
        if (engine.options.boardRoles) say(style.dim("  Type @ in a message to find a Board ticket by ID or title."));
        say(style.dim("  End a line with \\ to keep typing on the next line. Esc or Ctrl-C stops a running turn."));
        break;
      case "/exit":
      case "/quit":
        return "exit";
      case "/providers": {
        if(engine.options.openshell)throw new UsageError("Manage this sandbox’s credentials on the OpenShell host.");
        await providerPicker(modelsFor(conversation),prompter,say);
        break;
      }
      case "/skill": {
        if (!engine.options.boardRoles || engine.options.leadRuntime || engine.options.harnessProtocol)
          throw new UsageError("Open a native WorkerBots Board to manage skills.");
        const project = engine.options.paths.workspace;
        const choices = skillChoices(project, "lead", conversation.entry?.selectedSkills);
        if (arg) {
          const match = /^load\s+(\S+)$/.exec(arg);
          if (!match) throw new UsageError("Use /skill or /skill load NAME.");
          const rows = choices.filter(s => s.available && (s.id === match[1] || s.id.split(":")[1] === match[1]));
          if (rows.length !== 1) throw new UsageError(rows.length ? "Choose a source: " + rows.map(s => s.id).join(", ") : "Skill unavailable: " + match[1]);
          await conversation.selectSkill(rows[0]!.id, true);
          say("Loaded for this Lead conversation · " + rows[0]!.id);
          break;
        }
        say("Skills");
        if (!choices.length) { say("No skills installed."); break; }
        const index = await prompter.choose(choices.map(s =>
          [s.id, s.available ? s.description : "Missing", s.assigned && "Lead role", s.selected && "This conversation"].filter(Boolean).join(" · ")), 0);
        const skill = index == null ? undefined : choices[index];
        if (!skill) break;
        const actions = [skill.selected ? "Unload from this conversation" : "Load for this conversation", "Assign to or remove from a role…"];
        const action = await prompter.choose(actions, 0);
        if (action === 0) {
          if (!skill.selected && !skill.available) throw new UsageError("Skill unavailable: " + skill.id);
          await conversation.selectSkill(skill.id, !skill.selected);
          say((skill.selected ? "Unloaded" : "Loaded") + " for this conversation · " + skill.id);
        } else if (action === 1) {
          await conversation.ensureCreated("Team skills");
          const board = conversation.workBoard!.snapshot();
          const roles = [...new Set(["lead", ...board.staffing?.presets ?? [], ...Object.keys(board.staffing?.types ?? {}), ...Object.values(board.roles)])];
          const assigned = roles.map(role => roleAssignments(project, role));
          const i = await prompter.choose(roles.map((r, j) => (assigned[j]!.includes(skill.id) ? "Remove from " : "Assign to ") + r), 0);
          if (i == null || !roles[i]) break;
          const previous = assigned[i]!;
          setRoleSkills(project, roles[i]!, previous.includes(skill.id) ? previous.filter(ref => ref !== skill.id) : [...previous, skill.id], previous);
          say("Updated skills for " + roles[i]);
        }
        break;
      }
      case "/settings": {
        if(!conversation.id && engine.options.boardRoles)await conversation.ensureCreated("Team operating procedures");
        const board=conversation.workBoard;
        if(!board)throw new UsageError("Open a team Board to configure operating procedures.");
        await procedureSettings(board,prompter,say);
        break;
      }
      case "/team-operating-model": {
        if (!engine.options.boardRoles) throw new UsageError("Open a team to view or edit its Operating Guide.");
        const workspace = engine.options.paths.workspace;
        if (arg) {
          if (!arg.startsWith("set ")) throw new UsageError("Use /team-operating-model set TEXT to replace the guide.");
          saveOperatingGuide(workspace, arg.slice(4));
        }
        say(join(workspace, guideFile) + "\n" + readOperatingGuide(workspace,conversation.workBoard?.publishedProcedure?.reviewer==="Implementer evidence"));
        break;
      }
      case "/new":
        if (engine.options.boardRoles) throw new UsageError("This Board keeps its Lead. Use /compact, or start a separate team in a fresh project folder.");
        conversation = engine.start(conversation.choice);
        screen.clearDetails();
        say("Started a new session.");
        break;
      case "/sessions":
      case "/resume": {
        const all = engine.index.list();
        if (!arg) {
          if (!all.length) say("No saved sessions in this project yet.");
          all.slice(0, 20).forEach((s, i) =>
            say(`  ${String(i + 1).padStart(2)}. ${shortId(s.id)}  ${clip(s.title, 50).padEnd(50)}  ${style.dim(`${ago(s.updatedAt)}, ${s.turns} turn${s.turns === 1 ? "" : "s"}${s.id === conversation.id ? ", current" : ""}`)}`),
          );
          if (all.length && !engine.options.boardRoles) say(style.dim("  Type /sessions and a number to switch."));
          break;
        }
        const entry = /^\d+$/.test(arg) && all[Number(arg) - 1] ? all[Number(arg) - 1]! : engine.index.find(arg);
        if (engine.options.boardRoles && entry.id !== conversation.id) throw new UsageError("This Board keeps its Lead. Use /compact for the current session.");
        if (entry.id === conversation.id) break;
        conversation = await engine.resume(entry);
        screen.clearDetails();
        await recap();
        await pickUp();
        break;
      }
      case "/output-limit": {
        const args = arg ? arg.split(/\s+/) : [];
        const named = args[0]?.includes("/");
        if (!named && engine.options.leadRuntime)
          throw new UsageError("Specify a native provider/model. External agents manage their own output.");
        const id = named ? args.shift()! : formatModel(conversation.choice.model);
        if (args.length > 1 || (args.length && args[0] !== "default" && !/^\d+$/.test(args[0]!)))
          throw new UsageError("Use /output-limit [provider/model] [tokens|default].");
        if (named) resolveModel(id, options.config, options.specs, options.env);
        if (args.length) engine.outputLimits.set(id, args[0] === "default" ? null : Number(args[0]));
        const budget = engine.outputLimits.forModel(id);
        say(budget ? id + " · " + budget.maxOutputTokensPerCall.toLocaleString("en-US") + " output tokens per call"
          : "ChatGPT plans manage their own output.");
        break;
      }
      case "/model":
        if (!arg) {
          say(`Model: ${conversation.statusModel}`);
          if (!engine.options.boardRoles) say(style.dim("  Change it with /model provider/name. `owteams-cli models <provider>` lists names."));
          break;
        }
        await reconfigure({ model: resolveModel(arg, options.config, options.specs, options.env) }, arg);
        break;
      case "/approvals": {
        if (!arg) {
          say(`Approval mode: ${modeLabel()}`);
          for (const key of APPROVAL_MODES) {
            say(`  /approvals ${key} · ${approvalLabels[key]}`);
            say(style.dim("    " + approvalHelp[key]));
          }
          break;
        }
        if (!APPROVAL_MODES.includes(arg as ApprovalMode)) throw new UsageError(`Unknown mode "${arg}". Modes: ${APPROVAL_MODES.join(", ")}`);
        const mode = arg as ApprovalMode;
        if (conversation.canChangeLeadApprovalMode) {
          await changeApprovalMode(conversation,mode);
          say("Lead approval mode: "+approvalLabels[mode]);
          break;
        }
        await reconfigure(
          { mode, ...(mode === "auto-approve" && !conversation.choice.reviewer ? { reviewer: conversation.choice.model } : {}) },
          `approval mode ${approvalLabels[mode]}`,
        );
        break;
      }
      case "/compact": {
        const status = await conversation.compact(arg || undefined);
        const messages = {
          compacted: "Compacted this session.",
          no_history: "There is no earlier history to compact.",
        };
        say(messages[status]);
        break;
      }
      case "/pairing": {
        if (!engine.team || !engine.options.boardRoles) throw new UsageError("Open a team first.");
        await conversation.ensureCreated("Team lead");
        const [action="status", code="", role="verifier"] = arg.trim().split(/ +/);
        const result = await engine.team.workerAccess(conversation.id!,action || "status",{code,role}) as Record<string,unknown>;
        if (result.url) say("Local pairing address · " + result.url);
        else if (result.name) say(String(result.name) + " · " + result.runtime);
        else say(action === "accept" ? "Worker approved. Its connector can now join." : action === "decline" ? "Request declined." : "Pairing window closed.");
        break;
      }
      case "/invite-token":
      case "/board-links":
      case "/board":
      case "/ui": {
        if (engine.options.boardRoles && !conversation.id && (!arg || arg==="links" || arg==="view-only") && (name === "/board" || name === "/board-links" || name === "/ui"))
          await conversation.ensureCreated("Work board");
        const board = conversation.workBoard;
        if (name === "/board" || name === "/board-links" || name === "/invite-token") {
          if (!engine.options.boardRoles) throw new UsageError("Start a team with --board.");
          if (!board) throw new UsageError("Send a first message to start the Work board.");
          if(name==="/board" && !arg){
            if(io.isTTY)await showWorkspace("Private operator · Work board",true,"work");
            else await printLinks();
            break;
          }
          if(name==="/board" && arg==="view-only"){
            const url=(await workspaceView()).url+"#work";
            say("Viewer · Work board  "+url);
            if(io.isTTY)launchBrowser(url);
            break;
          }
          if (name === "/board-links" || (name === "/board" && arg === "links")) {
            if (name === "/board-links" && arg) throw new UsageError("Use /board-links.");
            await printLinks();
            break;
          }
          if (name === "/board" && /^work-[1-9]\d*$/.test(arg)) {
            if (!board.snapshot().items.some(item => item.id === arg)) throw new UsageError("Choose an existing card ID.");
            await showWorkspace(arg, true, `task/${arg}`);
            break;
          }
          if (name === "/board" && /^usage(?: |$)/.test(arg)) {
            const [,cardId]=arg.split(/ +/);
            const {attempts,totals,byCard}=board.journal.snapshot();
            if (!cardId) say(`Reported usage · ${totals.tokens} tokens, including ${totals.coordination} unattributed coordination tokens.`);
            else {
              if (!board.snapshot().items.some(item=>item.id===cardId)) throw new UsageError("Choose an existing card ID.");
              const usage=byCard[cardId];
              say(!usage?.measured ? "Usage not reported." : `${cardId} · ${usage.implementation} implementation + ${usage.review} review tokens${usage.partial?" (partial)":""}`);
            }
            for (const a of attempts.filter(a=>!cardId || a.card===cardId || a.sourceCard===cardId))
              say(`${a.ref} · ${a.agent} · ${a.sourceCard?"review of "+a.sourceCard:a.phase} · ${a.observations?a.input+a.output+" tokens":"not reported"} · ${a.outcome??"running"}`);
            break;
          }
          const channel=/^channel ([a-z][a-z0-9-]{0,39})(?: (.+))?$/.exec(arg);
          if (name === "/board" && channel) {
            const [,name,text]=channel;
            if (text) throw new UsageError("Channels are read-only for the operator. Open Agents to message the Lead or a worker.");
            const posts=board.journal.history(name);
            if (!posts.length) say("No posts in #"+name);
            for (const post of posts) say(`#${post.channel} · ${post.sender} · ${post.text}`);
            break;
          }
          const invitation = /^invite ([a-z][a-z0-9-]*)(?: --role ([a-z][a-z0-9-]*))?(?: --ttl (\d+)([smh]?))?$/.exec(name === "/invite-token" ? "invite " + arg : arg);
          if (name === "/invite-token" && !invitation) throw new UsageError("Use /invite-token NAME [--role ROLE] [--ttl SECONDS].");
          if (invitation && conversation.id && engine.team) {
            const [, worker, role, ttl, unit] = invitation;
            const seconds = ttl === undefined ? 8 * 3600 : Number(ttl) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1);
            const issued = await engine.team.invite(conversation.id, worker!, role, seconds);
            say(`Worker invite for ${worker} · expires ${issued.expiresAt}`);
            if (name === "/invite-token") {
              const [endpoint, token] = issued.token.split("#");
              say(`MCP URL · ${endpoint}/mcp`);
              say(`Bearer token · ${token}`);
            } else say(issued.token);
            break;
          }
          const revoke = /^revoke ([a-z][a-z0-9-]*)$/.exec(arg);
          if (revoke && conversation.id && engine.team) {
            engine.team.revokeInvite(conversation.id, revoke[1]!);
            say(`Revoked the invitation for ${revoke[1]}.`);
            break;
          }
          if (arg === "mcp") {
            say(`Work board MCP · ${await engine.team!.mcp!.viewerUrl(board)}`);
            break;
          }
          const resumeTicket = /^resume (work-[1-9]\d*)$/.exec(arg);
          if (resumeTicket) {
            const card = board.snapshot().items.find(item=>item.id===resumeTicket[1]);
            if (!card?.canResume) throw new UsageError("Choose a stopped ticket with a saved checkpoint.");
            if (card.status==="needs_check") throw new UsageError("Verify the worker stopped, then use /worker resolve TASK stopped or /board resolve CARD stopped.");
            board.resumeCheckpoint(card.id,card.revision,conversation.id!);
            say("Resuming "+card.id+" with "+card.assignee+".");
            break;
          }
          const resolution = /^resolve (work-[1-9]\d*) (completed|stopped)$/.exec(arg);
          if (resolution) {
            const id = resolution[1]!;
            const outcome = resolution[2] as "completed" | "stopped";
            if (!board.resolveMissingTask(id, outcome))
              throw new UsageError("That card has no missing worker task to resolve. Check /worker for tracked tasks.");
            say(`Recorded ${id} as ${outcome}.`);
            break;
          }
          if (arg) throw new UsageError("Use /board, /board mcp, /board invite NAME [--role ROLE] [--ttl SECONDS], /board revoke NAME, /board resume CARD, or /board resolve CARD completed|stopped.");
        } else {
          if (arg) throw new UsageError("Use /ui to open this session's mailroom.");
        }
        await showWorkspace(name === "/board" ? "Work board" : "Mailroom", true, name === "/board" ? "work" : undefined);
        break;
      }
      case "/worker": {
        if (!engine.team) throw new UsageError("Start an OpenShell session with --openshell-worker NAME.");
        const room = conversation.mailroom;
        let [verb, target, outcome, ...extra] = arg.split(/\s+/).filter(Boolean);
        if(engine.options.boardRoles && !conversation.id)await conversation.ensureCreated("Work board");
        const snapshot = room.snapshot();
        const board=conversation.workBoard;
        const change=async(name:string,mode?:string)=>{
          const info=board?.snapshot().staffing?.managed[name];
          if(!info?.editableApprovals)throw new UsageError("This runtime manages its own approvals.");
          const next=mode ?? (info.approvalMode==="ask"?"reviewer":"manual");
          if(next!=="manual" && next!=="auto" && next!=="reviewer")throw new UsageError("Use manual (Ask me) or reviewer (Approve for me).");
          const policy = next==="manual" ? "ask" : "auto-approve";
          await engine.team!.workerAccess(conversation.id!,"approval-mode",{name,mode:policy,previous:info.approvalMode!});
          const waiting=engine.team!.approvalsFor(room).some(a=>a.agent==="worker:"+name);
          return name+" · "+approvalLabels[policy]+(waiting?" · Current request still needs a decision.":" · Applies to future calls.");
        };
        if(verb && target==="approvals" && outcome && !extra.length){say(await change(verb,outcome));break;}
        if (!verb) {
          verb=await workerRoster({team:engine.team,room,id:conversation.id!,prompt:prompter,rich,say,
            models:()=>modelsFor(conversation).read(),refreshCodex:()=>modelsFor(conversation).refreshCodex(),cycle:change});
          if(!verb)break;
        }
        if (verb && !target && room.snapshot().workers?.includes(verb)) {
          const tasks = room.snapshot().tasks.filter(task => task.worker === verb);
          say(style.bold(verb) + style.dim("  ·  " + tasks.length + (tasks.length === 1 ? " assignment" : " assignments")));
          for(const event of board?.workerControl(verb).approvalChanges ?? [])
            say("  "+event.time+" · Approvals changed to "+approvalLabels[event.mode]);
          for (const task of tasks.slice().reverse()) {
            const title = task.text.split("\n")[0]!.replace(/^Work board assignment /, "");
            say("  " + clip(title, 90) + "  " + style.dim(task.status.replaceAll("_", " ")));
            for(const event of task.trace ?? [])say(style.dim("    "+event.label));
            if (task.result) say(style.dim("    " + preview(task.result, 4, 120)));
            const id = /^work-\d+/.exec(title)?.[0];
            if (id) say(style.dim("    /board " + id));
          }
          break;
        }
        if (verb === "stop" && !outcome && !extra.length) {
          const active = snapshot.tasks.filter((task) => ["queued", "running", "waiting"].includes(task.status));
          if (!target && active.length > 1) throw new UsageError("Use /worker stop NAME to pick a worker.");
          if (target && !snapshot.workers?.includes(target)) throw new UsageError(`No worker named "${target}".`);
          const task = active.find((item) => !target || item.worker === target);
          if (!task || !(await room.stopWorker(task.worker))) say("There is no active worker task.");
          else {
            const settled = room.snapshot().tasks.find((item) => item.id === task.id);
            if (settled?.status === "cancelled") say("Worker task stopped.");
            else if (settled?.status === "needs_check") say(`Could not confirm the worker stopped. Check ${task.id} before retrying.`);
            else say(`Worker task ended with status ${settled?.status ?? "unknown"}.`);
          }
          break;
        }
        if (verb === "resolve" && target && (outcome === "completed" || outcome === "stopped") && !extra.length) {
          if (!room.resolveTask(target, outcome === "completed" ? "completed" : "cancelled"))
            throw new UsageError("That task does not need checking, or its outcome could not be saved.");
          say(`Recorded ${target} as ${outcome}.`);
          break;
        }
        throw new UsageError("Use /worker, /worker stop [NAME], or /worker resolve TASK completed|stopped.");
      }
      case "/computer-use": {
        const command = parseComputerUse(arg);
        const worker = command.action === "status" ? undefined : command.worker;
        const team = engine.team;
        if (worker && !team) throw new UsageError("This session has no workers. Leave out the worker name.");
        if (worker && engine.computerUseOff) throw new UsageError(engine.computerUseOff);
        const room = conversation.mailroom;
        try {
          if (command.action === "enable") {
            const access = worker ? await team!.workerScreen(room, worker) : await conversation.screen();
            say("");
            for (const line of consentLines(worker ?? screenAgent(), command.input)) say(line ? "  " + line : "");
            say("");
            const choices = consentChoices(command.minutes);
            // Cancelling is a no. So is input that does not come from a terminal:
            // the answer has to be given at a terminal. That stops piped input. It cannot
            // tell a person from a program that provides a terminal.
            const resume = await pauseScreens();
            let picked;
            try { picked = await prompter.choose(choices.map((choice) => choice.label), 0); }
            finally { await resume(); }
            const grant = grantFor(command, choices[picked ?? -1]?.answer ?? "deny");
            if (!grant) {
              if (worker) team!.clearScreenRequest(room, worker); // a no answers the worker's request too
              say(picked === undefined ? "Screen access was not given: the answer has to come from a terminal."
                : "Screen access was not given.");
              break;
            }
            // A worker's grant gets the allowed programs from the team.
            await access.enable(worker ? grant : { ...grant, apps: allowedApps.list(), agent: screenAgent() });
            if (worker) team!.clearScreenRequest(room, worker);
          } else if (command.action === "off") {
            if (worker) await (await team!.workerScreen(room, worker)).disable();
            else if (command.lead) await (await conversation.screen()).disable();
            else await endScreens(); // No name means everyone.
          }
          const screens = await readScreens();
          for (const [agent, status] of screens) say(screenStatusLine(agent, status));
          // Several agents may have access. They use the screen one at a time, in the order they ask.
          if (screens.filter(([, status]) => status.enabled).length > 1) say(style.dim("One agent uses the screen at a time. The others wait their turn."));
          if (!screens.length) say("Screen: off. No agent that may use it is working.");
        } catch (error) {
          if (!(error instanceof ComputerUseError)) throw error;
          if (error.reason === "tool_not_listed") throw new UsageError(worker
            ? `"${worker}" started this task without computer use. Give it the screen on its next task.`
            : "This session was started without computer use. Start a new session with --computer-use.");
          if (error.reason !== "busy") throw new UsageError(error.message);
          // Only one agent holds the screen at a time. Say which one.
          const holder = (await readScreens().catch(() => [])).find(([, status]) => status.enabled)?.[0];
          throw new UsageError(holder ? `${holder} holds the screen. End that first with /computer-use off.`
            : "Another session on this engine holds the screen. End it there first.");
        }
        break;
      }
      case "/usage":
        say(`Session tokens · ${conversation.total.inputTokens.toLocaleString("en-US")} in · ${conversation.total.outputTokens.toLocaleString("en-US")} out since this window opened`);
        break;
      case "/activity":
        if (!screen.details.length) say("No tool activity recorded for this turn.");
        for (const entry of screen.details) say("  " + entry);
        break;
      case "/status":
        say(`  Session   ${conversation.id ? `${shortId(conversation.id)} · ${conversation.entry?.title ?? ""}` : "not started yet"}`);
        say(`  Model     ${conversation.statusModel}`);
        say(`  Approvals ${modeLabel()}`);
        say(`  Folder    ${tildePath(conversation.folder)}`);
        say(`  Sandbox   ${engine.options.openshell?.name ?? "off (commands run with your own permissions)"}`);
        say(`  Tokens    ${conversation.total.inputTokens} in, ${conversation.total.outputTokens} out since this window opened`);
        break;
      default:
        say(`Unknown command ${name}. Type /help.`);
    }
  };

  try {
    const sandbox = engine.options.openshell;
    const folder = sandbox?.workspace ?? tildePath(engine.options.paths.workspace);
    if (rich) {
      say(style.dim(sandbox ? "OpenShell · " + sandbox.name : "Local session · commands run with your permissions"));
    } else {
      say(`${style.bold("OpenWorker Rust")} ${style.dim(options.version)}  ${style.dim(`${conversation.runtimeLabel} · approvals: ${modeLabel()} · ${folder}`)}`);
      say(style.dim(sandbox
        ? `Type a request, or /help. Commands run in the OpenShell sandbox ${sandbox.name}.`
        : "Type a request, or /help. Commands run with your own permissions (no sandbox)."));
    }
    say();
    if(options.serving)await printLinks();
    else if(rich && conversation.workBoard)await workspaceView();
    if (options.resumed) {
      await recap();
      await pickUp();
    }
    let pendingPrompt = options.prompt;
    const attemptedNotices = new Set<string>();
    for (;;) {
      let line: string;
      questions=[];
      if (pendingPrompt===undefined && nextInputs.length)pendingPrompt=nextInputs.shift();
      if (pendingPrompt !== undefined) {
        line = pendingPrompt;
        pendingPrompt = undefined;
        say(`${style.cyan("›")} ${line}`);
      } else {
        await engine.team?.answerWaiting(handlers);
        if (appsWaiting) await oneAtATime(answerApps);
        const board = conversation.workBoard;
        for (const ticket of board?.snapshot().items ?? []) {
          if (ticket.humanRequest?.kind==="question" && rich)continue;
          if (!ticket.humanRequest && !(ticket.humanTask && ticket.status==="assigned")) continue;
          const id=conversation.id+"/operator/"+ticket.id+"/"+(ticket.humanRequest?.at ?? ticket.revision);
          if (attemptedNotices.has(id)) continue;
          attemptedNotices.add(id);
          const reason=ticket.humanRequest ? ticket.humanRequest.kind==="review" ? "Review requested" : "Question" : "Assigned to you";
          say(style.cyan(reason+" · "+ticket.id+" · /board → For you"));
        }
        const merge = board?.pendingLeadMerges[0];
        if (board && merge && !attemptedNotices.has(merge.key)) {
          attemptedNotices.add(merge.key);
          const answer = await handlers.onApproval({kind:"approval",agent:"lead",session_id:merge.session,
            id:merge.key.slice(merge.session.length+1), tool:"workspace.integrate",
            arguments:{id:merge.card,revision:merge.revision,commit:merge.sha}},undefined,conversation.mailroom,{onceOnly:true});
          if (answer !== "cancel") board.decideLeadMerge(merge.key,answer === "once" || answer === "session" ? "once" : "deny");
          continue;
        }
        const requested=board?.pendingProcedureChoice;
        if(!options.serving && board && requested && !attemptedNotices.has(requested)){
          attemptedNotices.add(requested);
          await procedureSettings(board,prompter,say,requested);
          continue;
        }
        const notice = board?.pendingNotices().find(entry=>!attemptedNotices.has(`${conversation.id}/${entry.id}`));
        const key = notice && `${conversation.id}/${notice.id}`;
        if (board && notice && key) {
          attemptedNotices.add(key);
          if (rich && !notice.userMessage) {
            const ids = new Set(notice.text.match(/\bwork-\d+\b/g) ?? []);
            const tasks = conversation.mailroom.snapshot().tasks;
            for (const id of ids) {
              const task = [...tasks].reverse().find(t => t.text.startsWith("Work board assignment " + id + " ·"));
              if (task) say(style.dim("  " + task.worker + " · " + id + " · " + task.status.replaceAll("_", " ")));
            }
          }
          if(!rich || notice.userMessage) say(style.dim("Work board · "+notice.text));
          else if(notice.itemId && notice.text.includes("requested triage"))
            say(style.dim(notice.itemId+" · "+(board.snapshot().items.find(c=>c.id===notice.itemId)?.title ?? "New task")));
          await turn(() => conversation.runTurn(
            notice.userMessage ? notice.text : `Work board update from the CLI: ${notice.text} Check the current tickets and continue the user's existing request through completion. This update grants no new permissions or scope.`,
            handlers, { submissionId: notice.id, reasoning: options.reasoning, onStarted: () => board.acknowledge(notice.id) },
          ));
          continue;
        }
        screen.settle();
        if(board){
          for (const {id,revision,humanRequest:request} of board.snapshot().items) {
            if(request?.kind==="question")questions.push({id,revision,request});
          }
          const next=questions.find(q=>!deferred.has(requestKey(q)));
          if(rich && next && !prompter.answerDraft){
            if(!await pickTicket(next))break;
            continue;
          }
          if(questions.length>1) say(style.dim("Pending questions · "+questions.map(q=>q.id).join(", ")));
        }
        readingMessage = true;
        let typed;
        let refresh: NodeJS.Timeout | undefined;
        const unsubscribe = rich && engine.team ? conversation.mailroom.subscribe(() => {
          refresh ??= setTimeout(() => { refresh = undefined; prompter.updateStatus(idleStatus()); }, 100);
        }) : undefined;
        // The time left counts down in the footer; the engine is asked again every
        // few seconds, because the stop key ends access without telling us.
        const clock = rich ? setInterval(() => {
          if (!readingMessage || !screenHeld && !keptScreens().length) return;
          if (screenHeld && Date.now() - screenRead > 3000) {
            screenRead = Date.now();
            void readScreens().catch(() => { screenHeld = undefined; }).then(() => { if (readingMessage) prompter.updateStatus(idleStatus()); });
          } else prompter.updateStatus(idleStatus());
        }, 1000) : undefined;
        // A turn, the stop key or the clock may have ended screen access since it was last read.
        if (screenHeld) await readScreens().catch(() => { screenHeld = undefined; });
        try { typed = await prompter.ask(`${style.cyan("›")} `, { multiline: true, continuation: "  ", details:screen.details,status: rich ? idleStatus() : undefined }); }
        finally { readingMessage = false; clearTimeout(refresh); clearInterval(clock); unsubscribe?.(); }
        // A submitted draft or Board wake must not race the pending mode change.
        if (modeSwitch) await modeSwitch.done;
        if (typed === null) break;
        if (typed === INTERRUPTED) {
          if (workerWake) {
            workerWake = false;
            continue;
          }
          if (Date.now() - lastInterrupt < 2000) break;
          lastInterrupt = Date.now();
          say(style.dim("Press Ctrl-C again to exit."));
          continue;
        }
        line = typed;
      }
      const text = line.trim();
      if (!text) continue;
      if (text.startsWith("/")) {
        try {
          if ((await command(text)) === "exit") break;
        } catch (e) {
          say(style.red(e instanceof UsageError ? e.message : `That did not work: ${(e as Error).message}`));
        }
        if (rich) say();
        continue;
      }
      attemptedNotices.clear();
      await turn(() => conversation.runTurn(text, handlers, { reasoning: options.reasoning }),text);
    }
    await opening;
    if (conversation.id) {
      const resume = `owteams-cli -s ${shortId(conversation.id)}`;
      say(style.dim(engine.options.openshell
        ? `Session saved. To continue, run ${resume}.`
        : `Session saved. Continue it with: ${resume}`));
    }
    return 0;
  } finally {
    if (engine.team) {
      engine.team.onWaiting = undefined;
      engine.team.onScreenRequest = undefined;
      engine.team.onBoardAttention = undefined;
    }
    if(wroteLinks)rmSync(privateLinksPath,{force:true});
    if (!io.isTTY) process.off("SIGINT", onSignal);
    screen.stopWork();
    clearInterval(appWatch);
    prompter.close();
    await Promise.all([...views.values()].map((view) => view.close()));
  }
}
