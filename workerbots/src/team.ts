import { isClaudeAlias } from "./model-catalog.js";
import { discoverSkills, managedDesignSkill, roleAssignments, setRoleSkills, skillChoices, skillRef } from "./skill-library.js";
import { checkpoint, needsCompaction } from "./milestones.js";
import { parseLimits, type ModelLimits } from "./model-limits.js";
import {roleCatalog} from "./role-catalog.js";
import {requiresInput} from "./ticket-questions.js";
import {roleInstructions} from "./role-skills.js";
import { runCodexTurn } from "./codex-lead.js";
import { runAcp } from "./acp.js";
import { PairingWindow } from "./pairing.js";
import { BrowserPreview,previewTool,recordTool } from "./browser-preview.js";
import { TeamPreviews } from "./team-preview.js";
import { browserTools } from "./preview-check.js";
import { askPeer, idleReply, type PeerReply } from "./peer-clarification.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Mailroom, type ApplicationTools, type Json, type Session, type MailroomState, type MailroomTask, type MailroomWorker, type MailroomWorkerControl, type OpenShellSandboxRef, type ToolContext } from "@openworkerai/harness-sdk";
import { UsageError, writeJsonAtomic, type WorkerConcurrency, type WorkerRoles } from "./config.js";
import { screenCallRefused, type ScreenStatus } from "./computer-use.js";

type ScreenGrant={input:boolean;minutes:number;forSession:boolean};
/** How long access given to an idle worker waits for its next task to start. */
const SCREEN_WAIT_MINUTES=60;
import type { Approval, Conversation, Engine, Question, SessionChoice, TurnHandlers } from "./engine.js";
import { formatModel, parseModel, type ProviderSpec } from "./providers.js";
import { boardSessionLabel } from "./render.js";
import { activityPreview, journalTrace, publicAssistantText, type BoardDecision, type PendingApprovalView, type TraceEvent } from "./trace.js";
import { WorkBoard, boardToolNames, workTools, type WorkActor, type WorkItem, type WorkerApprovalMode } from "./work-board.js";
import { WorkMcp } from "./work-mcp.js";
import { parseConnectorGrants, type ConnectorGrant } from "./connector-store.js";
import type { TeamConnectors } from "./team-connectors.js";
import { runExternalWorker, WorkerDisconnected } from "./external-worker.js";
import { isWorkerRuntime, localWorkerExecutable, workerRuntimes, type WorkerRuntime } from "./worker-runtime.js";
import { InvitedWorker } from "./invited-worker.js";
import { MergeConflict, commitReviewPaths, type GitAssignment, type GitTeam, type GitTeamRef } from "./git-team.js";
import { sandboxRef, validSandboxRef, type OpenShellSession } from "./openshell.js";
import { capabilityTags, customRole, type CustomRole, type TeamStaffing, supportsWorkerReviewer, presetWorker, teamPersonas, validWorkerName, workerPersona, type WorkerPersona } from "./team-personas.js";

// Let the model end its turn while the operator considers the ticket. A
// response may already have arrived before the provider closed the stream.
async function operatorFollowUp(board:WorkBoard, taskId:string, prior:number, control:MailroomWorkerControl) {
  if (requiresInput(board.assignment(taskId))) {
    control.waiting("Waiting for your response on the Board");
    try { await board.waitForOperator(taskId,control.signal); }
    finally { control.waiting(); }
  }
  const current=board.assignment(taskId);
  const answers=[];
  for(const reply of current?.humanHistory?.slice(prior) ?? []){
    if(reply.taskId===taskId && await board.needsWorkerFollowUp(reply))answers.push(reply);
  }
  if (!current || !answers?.length || current.report) return;
  return {
    current,
    prompt:"Continue the same assignment "+current.id+" in this checkout. Read work.get for the latest revision. "+
      "The operator responded on this ticket. Address requested changes before requesting sign-off again. "+
      "The response concerns this task only and never authorizes tools.\n"+JSON.stringify(answers),
  };
}

export type WorkerLaunch = {
  engine: Engine;
  target?: OpenShellSession;
  shared?: boolean;
};
type DynamicWorker = (name: string, persona: WorkerPersona, ref: GitTeamRef, target?: OpenShellSandboxRef) => Promise<WorkerLaunch>;
type BoundAssignment = { board: WorkBoard; actor: Extract<WorkActor, { role: "worker" }>; workspace?: GitAssignment; ref?: GitTeamRef };
type InitialControl = { approvalMode?:WorkerApprovalMode; model?:string; limits?:ModelLimits };
type Roster = { defaultWorkerApproval?:WorkerApprovalMode; migratedSkillRoles?:string[]; initialControls?:Record<string,InitialControl>; operatorAdds?:string[]; seeded?:boolean; types?:Record<string,CustomRole>; names: Record<string, WorkerPersona>; targets?: Record<string, OpenShellSandboxRef>; invited?: string[]; roleConnectors?: Record<string, ConnectorGrant[]> };
function validWorkerApproval(mode:unknown):mode is WorkerApprovalMode {
  return mode==="ask" || mode==="auto-approve";
}
type Invitation = { worker: InvitedWorker; url?: Promise<string> };
const activeTask = (task: MailroomTask) => ["queued", "running", "waiting"].includes(task.status);
// The shared runtime accepts four concurrent turns for a single agent profile.
const localProfileCapacity = 4;

function readRoster(path: string): Roster {
  try {
    const roster = JSON.parse(readFileSync(path, "utf8")) as Roster;
    if (!roster.names || Array.isArray(roster.names) || !Object.entries(roster.names).every(([name, value]) =>
      validWorkerName.test(name) && value && typeof value.role === "string"
      && (value.model === undefined || (typeof value.model === "string" && value.model.length > 0))
      && (value.runtime === undefined || isWorkerRuntime(value.runtime))
      && (value.instructions === undefined || typeof value.instructions === "string"))
      || (roster.defaultWorkerApproval!==undefined && !validWorkerApproval(roster.defaultWorkerApproval))
      || (roster.initialControls && !Object.entries(roster.initialControls).every(([name,c])=>Object.hasOwn(roster.names,name) &&
        c && (c.approvalMode===undefined || validWorkerApproval(c.approvalMode)) &&
        (c.model===undefined || typeof c.model==="string") && (!c.limits || !!parseLimits(c.limits))))
      || (roster.operatorAdds !== undefined && (!Array.isArray(roster.operatorAdds) || !roster.operatorAdds.every(name=>typeof name==="string" && Object.hasOwn(roster.names,name))))
      || (roster.types !== undefined && (!roster.types || typeof roster.types !== "object" || Array.isArray(roster.types) ||
        !Object.entries(roster.types).every(([key,type]) => validWorkerName.test(key) && !Object.hasOwn(Object.prototype,key) &&
          type && typeof type.label==="string" && typeof type.summary==="string" && typeof type.prompt==="string" &&
          Array.isArray(type.skills) && type.skills.every(skill=>typeof skill==="string") &&
          Array.isArray(type.tags) && type.tags.every(tag=>capabilityTags.some(allowed=>allowed===tag)))))
      || (roster.invited !== undefined && (!Array.isArray(roster.invited) || new Set(roster.invited).size !== roster.invited.length
        || !roster.invited.every((name) => typeof name === "string" && Object.hasOwn(roster.names, name))))
      || (roster.targets && !Object.entries(roster.targets).every(([name, target]) =>
        Object.hasOwn(roster.names, name) && validSandboxRef(target))))
      throw new Error("Invalid saved roster.");
    if (roster.roleConnectors) {
      if (Array.isArray(roster.roleConnectors) || typeof roster.roleConnectors !== "object") throw new Error("Invalid role tools.");
      for (const [role, grants] of Object.entries(roster.roleConnectors)) {
        if (!validWorkerName.test(role) || Object.hasOwn(Object.prototype, role)) throw new Error("Invalid role tools.");
        roster.roleConnectors[role] = parseConnectorGrants(grants);
      }
    }
    return roster;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { names: {} };
    throw new UsageError("Could not read this session's saved worker roster.");
  }
}

type PendingDecision = { approval?: { room: Mailroom; view: PendingApprovalView; decide?:(decision:BoardDecision)=>boolean }; answer(handlers: TurnHandlers): Promise<void> };

type Worker = {
  name: string;
  persona?: WorkerPersona;
  appServerTarget?:OpenShellSession;
  mxcTarget?:OpenShellSession;
  open(): Promise<WorkerLaunch>;
  runtime?: Promise<WorkerLaunch>;
  busy?: boolean;
  rooms: Map<string, Mailroom>;
  assignments: Map<string, BoundAssignment>;
};

function readMailroom(path: string): MailroomState | undefined {
  try {
    const state = JSON.parse(readFileSync(path, "utf8")) as MailroomState;
    if (state.version !== 1 || !Array.isArray(state.messages) || !Array.isArray(state.tasks)
      || !Array.isArray(state.assignments)
      || !state.messages.every((message) => message && Number.isSafeInteger(message.id)
        && typeof message.worker === "string" && typeof message.text === "string")
      || !state.tasks.every((task) => task && /^task-[1-9]\d*$/.test(task.id)
        && typeof task.worker === "string" && typeof task.text === "string"
        && ["queued", "running", "waiting", "completed", "failed", "cancelled", "needs_check"].includes(task.status))
      || !state.assignments.every((entry) => Array.isArray(entry) && entry.length === 2
        && /^[a-f0-9]{64}$/.test(entry[0]) && /^task-[1-9]\d*$/.test(entry[1])))
      throw Error("Invalid Mailroom journal");
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new UsageError("Could not read this session's saved Mailroom. Its journal has been preserved.");
  }
}

export class CliTeam {
  readonly previews=new TeamPreviews();
  private readonly handoffs=new WeakMap<WorkBoard,Map<string,PeerReply>>();
  private readonly rooms = new Set<Mailroom>();
  private readonly leadRooms = new Map<string, Mailroom>();
  private readonly workers: Worker[];
  private readonly staticWorkers: Worker[];
  private readonly vendorReview = new WeakMap<Mailroom,boolean>();
  setVendorWorkerReview(room:Mailroom, enabled:boolean){this.vendorReview.set(room,enabled);}
  private readonly roomChoices = new Map<Mailroom, SessionChoice>();
  private readonly workerSessions=new WeakMap<Mailroom,Map<string,Session>>();
  /** Workers on this engine that are in the middle of a task. Their screen access is live. */
  private readonly working=new WeakMap<Mailroom,Map<string,Conversation>>();
  /** Workers that tried to use the screen without access. A worker stops when refused, so the request outlives its task. */
  private readonly screenAsks=new WeakMap<Mailroom,Set<string>>();
  /**
   * Screen access a person gave a worker, kept for a task that has not started.
   * For one task it is used once. For the session each task uses it until its time runs out.
   */
  /** The programs the person allowed. Every grant of control carries them. */
  screenApps?:()=>string[];
  private allowedApps(){return this.screenApps ? {apps:this.screenApps()} : {};}
  private readonly screenKept=new WeakMap<Mailroom,Map<string,{grant:ScreenGrant;until:number}>>();
  private keptScreen(room:Mailroom,name:string){
    const kept=this.screenKept.get(room)?.get(name);
    if(kept && kept.until<=Date.now()){this.screenKept.get(room)!.delete(name);return undefined;}
    return kept;
  }
  onScreenRequest?: () => void;
  /** Set by the engine: the role switch, or `undefined` while no worker here can be given the screen. */
  computerUseSetting?: () => {roles?: string[]} | undefined;
  screenRequests(room:Mailroom):string[]{return [...(this.screenAsks.get(room) ?? [])];}
  clearScreenRequest(room:Mailroom,name:string){if(this.screenAsks.get(room)?.delete(name))this.onScreenRequest?.();}
  private async noteScreenRequest(room:Mailroom,name:string,active:Conversation){
    // A refused call while it holds the screen is an ordinary failure, not a request.
    try{if((await (await active.screen()).status()).enabled)return;}catch{return;}
    const asks=this.screenAsks.get(room) ?? new Set<string>();
    if(asks.has(name) || this.working.get(room)?.get(name)!==active)return;
    asks.add(name);this.screenAsks.set(room,asks);
    this.onScreenRequest?.();
  }
  /** The workers of this room that are on a task, or hold access for their next one. */
  screenWorkers(room:Mailroom):string[]{
    const waiting=[...(this.screenKept.get(room)?.keys() ?? [])].filter(name=>this.keptScreen(room,name));
    return [...new Set([...(this.working.get(room)?.keys() ?? []),...waiting])];
  }
  /** Screen access kept for workers whose next task has not started. The Board shows it and can drop it. */
  screenWaiting(room:Mailroom):{name:string;input:boolean;forSession:boolean;expiresAt:number}[]{
    return [...(this.screenKept.get(room)?.keys() ?? [])].flatMap(name=>{
      const kept=this.keptScreen(room,name);
      return kept ? [{name,input:kept.grant.input,forSession:kept.grant.forSession,expiresAt:kept.until}] : [];
    });
  }
  /** For the Lead: who the person gave the screen to, and that its own access says nothing about a worker's. */
  private screenFacts(room:Mailroom):NonNullable<TeamStaffing["screen"]>{
    return {
      rule:"Each agent's screen access is its own, and only the person gives it, by typing /computer-use control (or /computer-use view) in the terminal where they started owteams. It cannot be given on the Board. When you tell the person how, say that it is typed in that terminal. Yours being off says nothing about a worker's. Assign screen work to a worker listed here. A worker that is not listed can still be assigned: its computer.use call is refused and the person is then shown the command that gives it access.",
      workers:Object.fromEntries(this.screenWaiting(room).map(kept=>
        [kept.name,(kept.input?"may see and control":"may see")+" the screen "+(kept.forSession?"in each of its tasks until the time runs out":"in its next task")])),
    };
  }
  /**
   * The same facts as one paragraph for the Lead's instructions, read before every turn. A Lead
   * that only sees its own access is off refuses screen work for a worker without looking at the Board.
   */
  screenNote(room:Mailroom):string|undefined{
    if(!this.sharedLocal || !this.computerUseSetting?.())return undefined;
    const {rule,workers}=this.screenFacts(room);
    const held=Object.entries(workers).map(([name,access])=>`${name} ${access}`);
    return rule+" Do not call computer.use yourself for work the person gave to a worker, and do not refuse it because your own access is off: create the ticket and assign it. "+
      (held.length ? "The person has given the screen to: "+held.join("; ")+"." : "No worker holds screen access for its next task right now.");
  }
  /** Screen access for one worker. Only the person's answer to /computer-use reaches it. */
  async workerScreen(room:Mailroom,name:string){
    const active=this.working.get(room)?.get(name);
    if(!active){
      const persona=this.persona(room,name);
      if(!persona && !this.workers.some(worker=>worker.name===name))throw new UsageError(`There is no worker named "${name}" on this team.`);
      if(persona?.runtime)throw new UsageError(`"${name}" runs on ${persona.runtime}. Computer use is available only for workers that run on the OpenWorker engine.`);
    }
    const live=active ? await active.screen() : undefined;
    const keep=(grant:ScreenGrant)=>{
      const kept=this.screenKept.get(room) ?? new Map<string,{grant:ScreenGrant;until:number}>();
      kept.set(name,{grant,until:Date.now()+(grant.forSession?grant.minutes:SCREEN_WAIT_MINUTES)*60_000});
      this.screenKept.set(room,kept);
    };
    return {
      // A worker stops when the screen is refused, so access can be given before its task starts.
      enable:async(grant:ScreenGrant)=>{
        if(live){await live.enable({...grant,...this.allowedApps(),agent:name});if(grant.forSession)keep(grant);}
        else keep(grant);
      },
      // Only a worker that is working can be paused or hold a question about a program.
      pause:async()=>{await live?.pause();},
      resume:async()=>{await live?.resume();},
      answerApp:async(app:string,allow:boolean)=>{await live?.answerApp(app,allow);},
      disable:async()=>{this.screenKept.get(room)?.delete(name);await live?.disable();},
      status:async():Promise<ScreenStatus>=>{
        const now=live ? await live.status() : undefined;
        if(now?.enabled)return now;
        const kept=this.keptScreen(room,name);
        return kept ? {enabled:false,input:kept.grant.input,forSession:kept.grant.forSession,offReason:"next_task"} : now ?? {enabled:false,input:false,offReason:"not_enabled"};
      },
    };
  }
  private readonly policyUpdates=new Map<string,Promise<void>>();
  private async updatePolicy(key:string,action:()=>Promise<void>){
    const previous=this.policyUpdates.get(key);
    const next=(previous ?? Promise.resolve()).catch(()=>{}).then(action);
    this.policyUpdates.set(key,next);
    try {await next;} finally {if(this.policyUpdates.get(key)===next)this.policyUpdates.delete(key);}
  }
  private readonly gitRefs = new Map<Mailroom, GitTeamRef>();
  private readonly rosters = new Map<Mailroom, Roster>();
  private readonly pending: PendingDecision[] = [];
  private readonly boards = new Map<Mailroom, WorkBoard>();
  private readonly boardSubscriptions = new Map<Mailroom, () => void>();
  private readonly invitations = new Map<Mailroom, Map<string, Invitation>>();
  private readonly pairings = new Map<string, {window:PairingWindow; url:Promise<string>}>();
  readonly mcp?: WorkMcp;
  onWaiting?: () => void;
  onBoardAttention?: (board: WorkBoard) => void;
  private detectedRuntimes: WorkerRuntime[] = [];

  setNativeWorkerDefault(model:string) { this.defaultWorkerModel ??= model; }

  private detectLocalRuntimes(): void {
    this.detectedRuntimes = workerRuntimes.filter(runtime => localWorkerExecutable(runtime, this.externalWorkerEnv));
  }

  private get availableRuntimes(): WorkerRuntime[] {
    return [...new Set([...this.enabledRuntimes, ...this.detectedRuntimes])];
  }

  private get addableRuntimes(): WorkerRuntime[] {
    if (this.sharedLocal) return this.detectedRuntimes;
    return this.availableRuntimes.filter(runtime =>
      runtime !== "agy" && !!this.sandboxWorker && (this.protocol !== "app-server" || runtime === "codex"));
  }

  constructor(
    workers: Pick<Worker, "name" | "persona" | "open" | "appServerTarget" | "mxcTarget">[],
    private readonly directory: string,
    private readonly roles?: Record<string, string>,
    private readonly git?: GitTeam,
    private readonly spawnWorker?: DynamicWorker,
    private readonly sharedLocal = false,
    private readonly concurrency: WorkerConcurrency = {},
    private readonly enabledRuntimes: WorkerRuntime[] = [],
    private readonly externalWorkerEnv = process.env,
    private readonly workerRoles: WorkerRoles = {},
    private defaultWorkerModel?: string,
    private readonly sandboxWorker?: (name: string, ref: GitTeamRef, saved?: OpenShellSandboxRef, persona?: WorkerPersona) => Promise<OpenShellSession>,
    private readonly managedRoles = false,
    private readonly leadSandbox?: OpenShellSession,
    private readonly initializeProcedure = false,
    private readonly procedureDirectory?:string,
    private readonly protocol?: "acp" | "app-server",
    private readonly liveWorkerApprovals=false,
    private readonly skillProject = git?.repository.root,
    private readonly sandboxSpecs:ProviderSpec[] = [],
    readonly connectors?: TeamConnectors,
    private readonly outputLimits?: import("./output-limits.js").ModelOutputLimits,
  ) {
    this.staticWorkers = workers.map((worker) => ({ ...worker, rooms: new Map(), assignments: new Map() }));
    this.workers = [...this.staticWorkers];
    if (roles) this.mcp = new WorkMcp();
    if (this.sharedLocal && this.git) this.detectLocalRuntimes();
  }

  async inspectionDirectory(room:Mailroom, fallback:string) {
    const ref=this.gitRefs.get(room);
    if(!ref?.deferred || !this.git)return fallback;
    if(!ref.base)throw new UsageError("Call workspace.prepare before inspecting project files.");
    return this.git.integration(ref);
  }

  get count(): number { return this.workers.length; }
  hasLeadTools(room:Mailroom){
    return this.connectors?.hasActive(this.rosters.get(room)?.roleConnectors?.lead) ?? false;
  }

  leadRoom(id: string): Mailroom | undefined { return this.leadRooms.get(id); }
  board(room: Mailroom): WorkBoard | undefined { return this.boards.get(room); }

  bindLead(id: string, room: Mailroom, ref?: GitTeamRef): void {
    if (this.leadRooms.get(id) === room) return;
    if (!/^s_[a-zA-Z0-9_-]+$/.test(id)) throw new UsageError("Invalid session ID for Mailroom storage.");
    const path = join(this.directory, `mailroom-${id}.json`);
    const roles = this.roles && { ...this.roles };
    if (ref) this.gitRefs.set(room, ref);
    if (roles && ref) {
      const roster = readRoster(this.rosterPath(id));
      if (this.initializeProcedure && this.sharedLocal && this.spawnWorker && !Object.keys(roles).length &&
          !existsSync(this.rosterPath(id)) && !existsSync(path) && !existsSync(join(this.directory,`work-board-${id}.json`))) {
        roster.seeded = true;
        for (let n=1; n<=3; n++) roster.names["implementer-"+n] = presetWorker("implementer");
        roster.initialControls=Object.fromEntries(Object.keys(roster.names).map(name=>[name,{approvalMode:"auto-approve"}]));
        writeJsonAtomic(this.rosterPath(id),roster);
      }
      if (this.migrateRoleSkills(roster)) writeJsonAtomic(this.rosterPath(id), roster);
      this.rosters.set(room, roster);
      for (const [name, persona] of Object.entries(roster.names)) {
        roles[name] = persona.role;
        if (roster.invited?.includes(name)) this.addInvitedWorker(room, name, persona);
        else this.addWorker(id, room, ref, name, persona);
      }
    }
    room.restore(readMailroom(path), (state) => writeJsonAtomic(path, state));
    if (roles) {
      const canAssignOwners = !!this.spawnWorker || this.leadSandbox?.transport === "mxc";
      const board = new WorkBoard(join(this.directory, `work-board-${id}.json`), room, roles,
        (name) => !this.staticWorkers.find((worker) => worker.name === name)?.busy
          && (this.invitations.get(room)?.get(name)?.worker.online ?? true)
          && this.hasCapacity(room, name)
          && (!Object.hasOwn(this.roles!, name) || [...this.rooms].every((other) => other === room || !other.snapshot().tasks.some((task) =>
            task.worker === name && ["queued", "running", "waiting", "needs_check"].includes(task.status)))),
        () => this.onBoardAttention?.(board), !!ref, ref && ((card, worker) => this.route(id, room, ref, card, worker)),
        () => Object.fromEntries([...(this.invitations.get(room) ?? [])].map(([name, {worker}]) =>
          [name, {online: worker.online, membership:worker.membership, ...worker.reported}])), ref && this.spawnWorker ? [...new Set([...Object.keys(this.workerRoles),...Object.keys(roleCatalog),...Object.keys(this.rosters.get(room)?.types ?? {})])] : [],this.initializeProcedure && !!ref, ref && canAssignOwners ? (item,named)=>this.allocateOwners(id,room,ref,item,named) : undefined, this.procedureDirectory, this.leadSandbox, () => this.staffing(room), !!this.rosters.get(room)?.seeded && !this.workerRoles.verifier);
      this.boards.set(room, board);
      if(ref && this.sharedLocal)board.bindPreviews(id,this.previews);
      if (ref && this.sharedLocal && this.rosters.get(room)?.seeded) {
        board.provisionVerifier = () => {
          const roster = this.rosters.get(room)!;
          if (Object.values(roster.names).some(persona => persona.role === "verifier")) return;
          const persona = presetWorker("verifier");
          const mapped = this.workerRoles.verifier;
          if (mapped && mapped.runtime !== "openworker") persona.runtime = mapped.runtime;
          persona.model = mapped?.model;
          let number = 1;
          while (Object.hasOwn(roster.names,"verifier-" + number)) number++;
          this.registerMember(id, room, board, "verifier-" + number, persona);
        };
      }
      for(const name of this.rosters.get(room)?.operatorAdds ?? []) {
        const initial=this.rosters.get(room)?.initialControls?.[name];
        if(!board.workerControl(name).revision) board.changeWorker(name,"added",0,initial?.model,initial?.limits);
      }
      this.boardSubscriptions.set(room, room.subscribe(() => {
        for (const current of this.boards.values()) current.schedule();
      }));
    }
    this.leadRooms.set(id, room);
  }

  private allocateOwners(session:string,room:Mailroom,ref:GitTeamRef,card:WorkItem,named?:string){
    if (!ref.base) throw new UsageError("Call workspace.prepare before assigning project work.");
    const p=card.procedure!;
    const items=this.board(room)!.snapshot().items;
    const reserved=new Set(this.spawnWorker ? items.flatMap(item=>Object.values(item.owners??{})) : []);
    const occupied=new Set(items.filter(item=>["running","assigned","needs_check"].includes(item.status)).map(item=>item.assignee));
    const roster=this.rosters.get(room)!;
    const fresh=(role:string,override?:string)=>{
      if(override){reserved.add(override);return override}
      if (!this.spawnWorker) {
        // Named MXC workers receive a fresh session and checkout per assignment.
        const worker = this.staticWorkers.find(({name, persona}) => persona?.role === role &&
          !reserved.has(name) && this.board(room)!.acceptingWorker(name));
        if (!worker) throw new UsageError("Attach a separate " + role + " worker for the published procedure.");
        reserved.add(worker.name);
        return worker.name;
      }
      const joined=roster.invited?.find(name=>this.board(room)!.acceptingWorker(name) && !reserved.has(name) && roster.names[name]?.role===role &&
        this.invitations.get(room)?.get(name)?.worker.online);
      if(joined){reserved.add(joined);return joined}
      const available = Object.keys(roster.names).find(name => {
        const persona=roster.names[name]!, mapped=this.workerRoles[role];
        return this.board(room)!.acceptingWorker(name) && !reserved.has(name) && !roster.invited?.includes(name) && persona.role===role &&
          (!mapped || ((persona.runtime ?? "openworker")===mapped.runtime && persona.model===mapped.model)) && room.canDispatch(name) &&
          !occupied.has(name);
      });
      if (available) { reserved.add(available); return available; }
      const assigned=this.route(session,room,ref,{...card,role},undefined,true).assignee;
      if(!assigned)throw new UsageError("Could not allocate "+role);
      return assigned;
    };
    if(named && ((p.builder==="Lead") !== (named==="Lead")))throw new UsageError("Choose an implementer consistent with the published procedure.");
    const builder=p.builder==="Lead"?"Lead":fresh(card.role??"implementer",named);
    let reviewer = builder;
    if (p.reviewer === "Lead") reviewer = "Lead";
    if (p.reviewer === "Fresh agent") {
      // A managed Verifier gets an independent checkout and session for each review.
      const reusable = roster.seeded && this.sharedLocal && builder !== "Lead" &&
        p.closer === "Lead" && roster.names[builder]?.role !== "verifier";
      reviewer = reusable ? this.route(session,room,ref,{...card,role:"verifier"}).assignee! : fresh("verifier");
    }
    const closer=p.closer==="Lead"?"Lead":p.closer==="Same as implementer"?builder:p.closer==="Same as reviewer"?reviewer:fresh("closer");
    return {builder,reviewer,closer};
  }

  private route(id: string, room: Mailroom, ref: GitTeamRef, card: WorkItem, named?: string, fresh = false): Pick<WorkItem, "assignee" | "execution"> {
    const board = this.board(room)!;
    const roster = this.rosters.get(room)!;
    if (!ref.base) throw new UsageError("Call workspace.prepare before assigning project work.");
    const role = card.role ?? "worker";
    const mapped = card.role && Object.hasOwn(this.workerRoles, role) ? this.workerRoles[role] : undefined;
    const runtime = mapped?.runtime ?? "openworker";
    const model = mapped?.model ?? this.defaultWorkerModel ?? formatModel(this.roomChoices.get(room)!.model);
    if (named) {
      if (roster.invited?.includes(named)) return { assignee: named, execution: { source: "joined", runtime: "external", ...this.invitations.get(room)?.get(named)?.worker.reported } };
      const persona = this.persona(room, named);
      if (!card.owners && mapped && ((persona?.runtime ?? "openworker") !== runtime || (persona?.model ?? model) !== model))
        throw new UsageError("This managed worker does not match the card's role configuration.");
      return { assignee: named, execution: { runtime: persona?.runtime ?? "openworker", model: persona?.model ?? (persona?.runtime ? undefined : model), source: "named" } };
    }
    if (!this.spawnWorker) throw new UsageError("Select an existing worker on this fixed-roster board.");
    const state = board.snapshot();
    let name = fresh ? undefined : Object.keys(roster.names).find(name => {
      const persona = roster.names[name]!;
      return board.acceptingWorker(name) && !roster.invited?.includes(name) && persona.role === role
        && (!mapped || ((persona.runtime ?? "openworker") === runtime && (persona.model ?? model) === model)) && room.canDispatch(name)
        && !state.items.some(item => item.assignee === name && ["assigned", "running", "needs_check"].includes(item.status));
    });
    if (!name) {
      if (role === "verifier" && this.sharedLocal && roster.seeded) {
        const verifiers = Object.keys(roster.names).filter(key => roster.names[key]?.role === "verifier" && !roster.invited?.includes(key));
        if (verifiers.length >= (this.concurrency.verifier ?? localProfileCapacity)) {
          const queued = verifiers.find(key => board.acceptingWorker(key) &&
            (!mapped || ((roster.names[key]!.runtime ?? "openworker") === runtime && roster.names[key]!.model === model)));
          if (!queued) throw new UsageError("Resume a configured Verifier before assigning this review.");
          return this.route(id, room, ref, card, queued);
        }
      }
      const persona = this.rolePersona(roster,role,runtime);
      persona.model = model;
      if (runtime !== "openworker") persona.runtime = runtime;
      const prefix = role.slice(0, 32);
      let seq = 1;
      do { name = prefix + "-" + seq++; } while (Object.hasOwn(state.roles, name));
      this.registerMember(id,room,board,name,persona);
    }
    const assigned = this.persona(room,name);
    return { assignee: name, execution: { runtime:assigned?.runtime ?? "openworker", model:assigned?.model ?? (assigned?.runtime ? undefined : model), source: mapped ? "mapped" : "default" } };
  }

  private rosterPath(id: string): string { return join(this.directory, `team-${id}.json`); }

  private rolePersona(roster: Roster, role: string, runtime: string): WorkerPersona {
    const type = roster.types && Object.hasOwn(roster.types,role) ? roster.types[role] : undefined;
    if (!type) return presetWorker(role);
    return { role, instructions: runtime === "openworker" ? type.prompt : roleInstructions(type.prompt, type.skills, this.git?.repository.root) };
  }

  private workerApproval(room:Mailroom,name:string){
    return this.board(room)?.workerControl(name).approvalMode ?? this.rosters.get(room)?.initialControls?.[name]?.approvalMode;
  }

  private staffing(room:Mailroom):TeamStaffing {
    const roster=this.rosters.get(room);
    const types=Object.fromEntries(Object.entries(roster?.types ?? {}).map(([id,{prompt,...visible}])=>[id,visible]));
    const fallback=this.defaultWorkerModel ?? formatModel(this.roomChoices.get(room)!.model);
    const managedNames={...Object.fromEntries(this.staticWorkers.map(w=>[w.name,w.persona ?? {role:"worker"}])),...roster?.names};
    const managed=Object.fromEntries(Object.entries(managedNames).filter(([name])=>!roster?.invited?.includes(name))
      .map(([name,p])=>{
        const defaultModel=this.board(room)?.roleModel(p.runtime ?? "openworker",p.role) ?? p.model ?? (p.runtime ? undefined : fallback);
        const override=this.board(room)?.workerControl(name).model;
        const native=!p.runtime;
        return [name,{runtime:p.runtime ?? "openworker",model:override ?? defaultModel,defaultModel,
          ...(native || this.workerApproval(room,name) ? {approvalMode:this.workerApproval(room,name) ?? this.roomChoices.get(room)!.mode,
            editableApprovals:native && this.sharedLocal && this.liveWorkerApprovals} : {})}];
      }));
    return {types, managed, ...(this.sharedLocal && roster && this.spawnWorker ? {defaultWorkerApproval:roster.defaultWorkerApproval ?? "auto-approve"} : {}),
      routes:Object.fromEntries(Object.entries(this.workerRoles).map(([role,{runtime,model}])=>[role,{runtime,model}])), catalog:roleCatalog,presets:Object.keys(roleCatalog), tags:capabilityTags,
      runtimes:["openworker", ...this.addableRuntimes],
      ...(this.sharedLocal ? {localRuntimes: workerRuntimes} : {}),
      ...(this.sharedLocal && this.computerUseSetting?.() ? {computerUse:this.computerUseSetting()!,screen:this.screenFacts(room)} : {}),
      canAdd:!!(roster && this.spawnWorker && this.gitRefs.has(room))};
  }

  private migrateRoleSkills(roster: Roster) {
    const project = this.skillProject;
    if (!project) return false;
    let changed = false;
    for (const [role, type] of Object.entries(roster.types ?? {})) {
      if (!type.skills.length || roster.migratedSkillRoles?.includes(role)) continue;
      const library = discoverSkills(this.git?.repository.root ?? project);
      const refs = type.skills.map(name => {
        if (/^(project|personal|bundled):[a-zA-Z0-9]/.test(name)) return skillRef(name);
        if (library.has("project:" + name) || !library.has("bundled:" + name)) return skillRef("project:" + name);
        return "bundled:" + name;
      });
      setRoleSkills(project, role, refs, undefined);
      roster.migratedSkillRoles = [...roster.migratedSkillRoles ?? [], role];
      changed = true;
    }
    return changed;
  }

  private registerMember(id:string, room:Mailroom, board:WorkBoard, name:string, persona:WorkerPersona, types?:Roster["types"], announce=false, modelOverride?:string, limits?:ModelLimits, connectorTools?:ConnectorGrant[]) {
    const roster=this.rosters.get(room), ref=this.gitRefs.get(room);
    if (!roster || !ref || !this.spawnWorker) throw new UsageError("Managed workers require a dynamically staffed Git team.");
    if (!validWorkerName.test(name) || name==="lead" || Object.hasOwn(Object.prototype,name)) throw new UsageError("Choose an unused lowercase worker name.");
    if (Object.hasOwn(board.snapshot().roles,name)) throw new UsageError("That worker name already exists.");
    // Capture the default at creation so later edits never change existing workers.
    const mode=this.sharedLocal && !persona.runtime ? roster.defaultWorkerApproval ?? "auto-approve" : "auto-approve";
    const initial:InitialControl={...(supportsWorkerReviewer(persona.runtime) ? {approvalMode:mode} : {}),model:modelOverride,limits};
    const next={...roster,initialControls:{...roster.initialControls,[name]:initial},...(announce?{operatorAdds:[...roster.operatorAdds ?? [],name]}:{}),types:types ?? roster.types,names:{...roster.names,[name]:persona},
      ...(connectorTools ? { roleConnectors: { ...roster.roleConnectors, [persona.role]: connectorTools } } : {})};
    this.migrateRoleSkills(next);
    writeJsonAtomic(this.rosterPath(id), next);
    this.rosters.set(room,next);
    this.addWorker(id,room,ref,name,persona);
    board.addRole(name,persona.role);
    if(announce)board.changeWorker(name,"added",0,modelOverride,limits);
  }

  async workerAccess(id:string, action:string, args:Record<string,Json>):Promise<Json> {
    const room = this.leadRoom(id);
    const board = room && this.board(room);
    if (!board || !this.mcp) throw new UsageError("Open a team first.");
    if (action === "runtimes") {
      if (this.sharedLocal) this.detectLocalRuntimes();
      return { runtimes: ["openworker", ...this.addableRuntimes] };
    }
    const name = String(args.name ?? "");
    const role = String(args.role ?? "verifier");
    if (action.startsWith("connector-") || action === "role-tools" || action === "set-role-tools") {
      const connectors = this.connectors, roster = this.rosters.get(room!);
      if (!connectors || !roster) throw new UsageError("MCP connections are available to local native OpenWorker teams.");
      if (action.startsWith("connector-")) return connectors.change(action, args);
      if (!validWorkerName.test(role) || Object.hasOwn(Object.prototype, role) ||
          role !== "lead" && !Object.hasOwn(roleCatalog, role) && !Object.hasOwn(roster.types ?? {}, role))
        throw new UsageError("Choose an available role.");
      const current = roster.roleConnectors?.[role] ?? [];
      if (action === "role-tools") return { assigned: current, connections: connectors.connections() };
      const grants = this.roleToolChange(current, args);
      const next = { ...roster, roleConnectors: { ...roster.roleConnectors, [role]: grants } };
      writeJsonAtomic(this.rosterPath(id), next);
      this.rosters.set(room!, next);
      return { assigned: grants };
    }
    if(action==="approval-default"){
      const roster=this.rosters.get(room!);
      if(!this.sharedLocal || !this.spawnWorker || !roster)throw new UsageError("Choose a managed local team.");
      const mode=args.mode;
      if(!validWorkerApproval(mode))throw new UsageError("Choose “Ask me” or “Approve for me”.");
      if(args.previous!==(roster.defaultWorkerApproval??"auto-approve"))
        throw new UsageError("The worker default changed. Check its current setting.");
      const next={...roster,defaultWorkerApproval:mode};
      writeJsonAtomic(this.rosterPath(id),next);
      this.rosters.set(room!,next);
      return {mode};
    }
    if(action==="approval-mode"){
      const mode=args.mode;
      if(!validWorkerApproval(mode))throw new UsageError("Choose “Ask me” or “Approve for me”.");
      await this.updatePolicy(id+"/"+name,async()=>{
        const staffing=this.staffing(room!);
        if(args.applyDefault===true && mode!==staffing.defaultWorkerApproval)
          throw new UsageError("The worker default changed. Check its current setting.");
        const info=staffing.managed[name];
        if(!info?.editableApprovals)throw new UsageError("This runtime manages its own approval policy.");
        if(info.approvalMode===mode)return;
        if(info.approvalMode!==args.previous)throw new UsageError("The approval mode changed. Check its current setting.");
        const session=this.workerSessions.get(room!)?.get(name);
        if(session)await session.setLocalApprovalMode(mode,true);
        try {
          board.saveWorkerApproval(name,mode);
        } catch (error) {
          if(session && info.approvalMode) {
            // A running worker can always return to manual review if its setting cannot be saved.
            await session.setLocalApprovalMode(info.approvalMode==="auto-approve"?"auto-approve":"ask",true);
          }
          throw error;
        }
      });
      return {mode};
    }
    if(action==="role-model"){
      const types=this.staffing(room!);
      if((role!=="*" && !Object.hasOwn(roleCatalog,role) && !Object.hasOwn(types.types,role) && !Object.values(board.snapshot().roles).includes(role)) || typeof args.runtime!=="string" ||
         !types.runtimes.includes(args.runtime) || typeof args.model!=="string" || typeof args.previous!=="string")throw new UsageError("Choose a configured role and runtime.");
      if(!this.sharedLocal && args.runtime==="openworker" && args.model && args.model.split("/")[0]!==this.roomChoices.get(room!)?.model.provider)throw new UsageError("Choose the sandbox provider.");
      if(args.limits && (this.protocol==="acp" || (!this.sharedLocal && args.runtime==="openworker")))throw new UsageError("This transport manages its context settings.");
      if (isClaudeAlias(args.runtime,args.model)) throw new UsageError("Choose a versioned Claude model ID.");
      board.setRoleModel(role,args.runtime,args.model,args.previous,args.limits,args.previousLimits);return {saved:true};
    }
    if (action==="drain" || action==="pause" || action==="resume" || action==="model") {
      const revision=Number(args.revision);
      if (!["number","string"].includes(typeof args.revision) || !/^\d+$/.test(String(args.revision)) || !Number.isSafeInteger(revision)) throw new UsageError("Read the current worker settings first.");
      let model:string|undefined;
      if (action==="model") {
        const member=this.staffing(room!).managed[name];
        if (!member || typeof args.model!=="string") throw new UsageError("Choose a managed worker and a model.");
        if (isClaudeAlias(member.runtime,args.model)) throw new UsageError("Choose a versioned Claude model ID.");
        model=args.model.trim() || undefined;
        if (model && (!/^[^\s\x00-\x1f-][^\s\x00-\x1f]{0,199}$/.test(model) || (member.runtime==="openworker" && !/^[^/]+\/.+/.test(model))))
          throw new UsageError("Enter a model name. OpenWorker uses provider/model.");
        if(model && !this.sharedLocal && member.runtime==="openworker" && member.model?.split("/")[0]!==model.split("/")[0])
          throw new UsageError("Choose a model from the provider configured in this worker sandbox.");
      }
      if(args.limits && (action!=="model" || !["openworker","codex","claude"].includes(this.staffing(room!).managed[name]?.runtime ?? "") || this.protocol==="acp"))throw new UsageError("This worker manages its context settings.");
      if(args.limits && this.staffing(room!).managed[name]?.runtime==="claude" && (parseLimits(args.limits)?.contextWindow ?? 0)<100000)throw new UsageError("Claude Code needs at least 100,000 tokens.");
      return board.changeWorker(name,action,revision,model,args.limits);
    }
    if (action === "role-skills" || action === "set-role-skills") {
      const roles = this.staffing(room!);
      if (role !== "lead" && !Object.hasOwn(roleCatalog, role) && !Object.hasOwn(roles.types, role) && !Object.values(board.snapshot().roles).includes(role))
        throw new UsageError("Choose an available role.");
      const project = this.skillProject;
      if (!project) throw new UsageError("The Board needs a project directory.");
      if (action === "set-role-skills") {
        if (!Array.isArray(args.skills) || !args.skills.every(x => typeof x === "string") ||
            !Array.isArray(args.previous) || !args.previous.every(x => typeof x === "string")) throw new UsageError("Read the current role skills first.");
        setRoleSkills(project, role, args.skills as string[], args.previous as string[]);
      }
      return { skills: skillChoices(project, role), assigned: roleAssignments(project, role) };
    }
    if (!this.git) throw new UsageError("Open a Git team first.");
    if(action==="role-template"){
      const roster=this.rosters.get(room!);
      if(!roster)throw new UsageError("Open a managed team first.");
      const saved=Object.hasOwn(roster.types ?? {},role) ? roster.types![role] : undefined;
      const base=Object.hasOwn(roleCatalog,role) ? roleCatalog[role] : undefined;
      if(!saved && !base)throw new UsageError("Select an available role.");
      const project = this.skillProject ?? this.git.repository.root;
      return { prompt: saved?.prompt ?? presetWorker(role).instructions ?? "",
        skills: roleAssignments(project, role),
        availableSkills: [...discoverSkills(project).values()].map(skill => ({name:skill.id,source:skill.source})) };
    }
    if(action==="duplicate"){
      const source=String(args.source ?? "");
      const staffing=this.staffing(room!);
      if(!Object.hasOwn(staffing.managed,source))throw new UsageError("Select a managed worker to duplicate. External workers need a new invitation.");
      const persona=this.persona(room!,source) ?? presetWorker(board.snapshot().roles[source]!);
      const control=board.workerControl(source);
      this.registerMember(id,room!,board,name,{...persona},undefined,true,control.model,control.limits);
      return {name,role:persona.role};
    }
    if (action === "add") {
      const roster=this.rosters.get(room!)!;
      if (!roster) throw new UsageError("Open a managed Git team.");
      let types=roster.types;
      if (args.typeName) {
        if (!validWorkerName.test(role) || Object.hasOwn(Object.prototype,role) || Object.hasOwn(roleCatalog,role))
          throw new UsageError("Choose a new custom type name.");
        const type=customRole(args);
        if (Object.hasOwn(types ?? {},role) && (!Object.hasOwn(roster.names,name) || JSON.stringify(types![role])!==JSON.stringify(type)))
          throw new UsageError("This custom type already exists. Select it from the role list.");
        types={...types,[role]:type};
      } else if (!Object.hasOwn(roleCatalog,role) && !Object.hasOwn(types ?? {},role)) throw new UsageError("Choose an available role type.");
      const mapped=Object.hasOwn(this.workerRoles,role) ? this.workerRoles[role] : undefined;
      const runtime=args.runtime || mapped?.runtime || "openworker";
      const persona=this.rolePersona({...roster,types},role,String(runtime));
      let connectorTools: ConnectorGrant[] | undefined;
      if (args.connectorTools !== undefined) {
        if (runtime !== "openworker" || !this.connectors) throw new UsageError("Choose a local native OpenWorker runtime for role tools.");
        connectorTools = this.roleToolChange(roster.roleConnectors?.[role] ?? [], args);
      }
      if (mapped && runtime!==mapped.runtime) throw new UsageError("This role uses the configured runtime "+mapped.runtime+".");
      if (runtime!=="openworker") {
        const available = this.sharedLocal ? this.availableRuntimes : this.addableRuntimes;
        if (!isWorkerRuntime(runtime) || !available.includes(runtime))
          throw new UsageError("This worker runtime is unavailable.");
        persona.runtime=runtime;
      }
      if (isClaudeAlias(runtime,args.model)) throw new UsageError("Choose a versioned Claude model ID.");
      const model=args.model || mapped?.model;
      if (model) {
        if (typeof model!=="string" || !/^[^\s-][^\s]{0,199}$/.test(model) || (runtime==="openworker" && !/^[^/]+\/.+/.test(model)))
          throw new UsageError("Enter a valid model (provider/model for OpenWorker).");
        if (mapped && model!==mapped.model) throw new UsageError("This role uses the configured model "+mapped.model+".");
        persona.model=model;
      }
      if (args.computerUse !== undefined) {
        if (typeof args.computerUse !== "boolean") throw new UsageError("Choose whether this agent may be given the screen.");
        const setting = this.sharedLocal ? this.computerUseSetting?.() : undefined;
        if (args.computerUse && (!setting || runtime !== "openworker"))
          throw new UsageError("Computer use is available only for workers that run on the OpenWorker engine on this computer, in a session started with it switched on.");
        // Kept only where it differs from the role switch, so a later change to the switch still reaches this agent.
        if (setting && args.computerUse !== (!setting.roles || setting.roles.includes(role))) persona.computerUse = args.computerUse;
      }
      if (!roster.invited?.includes(name) && Object.hasOwn(roster.names,name) && JSON.stringify(roster.names[name])===JSON.stringify(persona))
        return {name,role,reused:true};
      this.registerMember(id,room!,board,name,persona,types,true,typeof args.model==="string" && args.model || undefined,undefined,connectorTools);
      return {name,role};
    }
    if (action === "invite") return this.invite(id,name,role,3600);
    if (action === "revoke") { this.revokeInvite(id,name); return {revoked:true}; }
    let pairing = this.pairings.get(id);
    if (!pairing && action === "start") {
      const window = new PairingWindow(async (worker,granted) => {
        if (Object.hasOwn(board.snapshot().roles,worker)) throw new UsageError("Choose an unused worker name.");
        return this.invite(id,worker,granted,3600);
      });
      pairing = {window,url:this.mcp.workerUrl(window.handle)};
      this.pairings.set(id,pairing);
    }
    if (action === "status" || action === "start") {
      if (action === "start") pairing!.window.start();
      return pairing?.window.expiresAt ? {url:await pairing.url,expiresAt:pairing.window.expiresAt} : {expiresAt:0};
    }
    if (!pairing) throw new UsageError("Open a pairing window first.");
    if (action === "stop") { pairing.window.stop(); return {closed:true}; }
    const code = String(args.code ?? "");
    if (action === "inspect") return pairing.window.inspect(code);
    if (action === "accept" || action === "decline") {
      pairing.window.decide(code,action === "accept" ? role : null);
      return {accepted:action === "accept"};
    }
    throw new UsageError("Unknown worker access action.");
  }

  async invite(id: string, name: string, role: string | undefined, seconds: number) {
    const room = this.leadRoom(id);
    const board = room && this.board(room);
    const roster = room && this.rosters.get(room);
    if (!room || !board || !roster || !this.mcp || !this.git)
      throw new UsageError("Start a Git Work board session before inviting a worker on this host.");
    if (!validWorkerName.test(name)) throw new UsageError("Use a lowercase worker name beginning with a letter, up to 40 characters.");
    if (role !== undefined && !validWorkerName.test(role)) throw new UsageError("Choose a lowercase role name.");
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) throw new UsageError("Invite lifetime must be 1 to 86400 seconds.");
    let invite = this.invitations.get(room)?.get(name);
    if (invite) {
      if (role && role !== roster.names[name]?.role) throw new UsageError("Use the existing role when renewing this worker's invitation.");
    } else {
      if (Object.hasOwn(board.snapshot().roles, name)) throw new UsageError("That worker name already exists.");
      const persona = presetWorker(role ?? "verifier");
      const next = { ...roster, names: { ...roster.names, [name]: persona }, invited: [...roster.invited ?? [], name] };
      writeJsonAtomic(this.rosterPath(id), next);
      this.rosters.set(room, next);
      invite = this.addInvitedWorker(room, name, persona);
      board.addRole(name, persona.role);
    }
    const url = await (invite.url ??= this.mcp.workerUrl(invite.worker.request, invite.worker));
    return invite.worker.issue(url, seconds);
  }

  revokeInvite(id: string, name: string): void {
    const room = this.leadRoom(id);
    const invite = room && this.invitations.get(room)?.get(name);
    if (!invite) throw new UsageError("No invited worker has that name in this session.");
    invite.worker.revoke();
    if (room) this.board(room)?.journal.releaseAgentMutes(name);
  }

  private async prepareAssignment(board: WorkBoard, ref: GitTeamRef, card: WorkItem, target?: OpenShellSession) {
    const source = board.sourceFor(card);
    if(card.procedure?.mode===0 && target)throw new UsageError("Start this local-worktree ticket on a local Git team.");
    if(card.procedure?.mode===1 && !target)throw new UsageError("OpenShell transfers require a team with managed sandboxes.");
    if(card.procedure?.mode===2){
      if(!target)throw new UsageError("GitHub branch assignments require a GitHub-enabled OpenShell sandbox.");
      if(source && (!source.pushed || source.pushed.commit!==card.verification?.commit))throw new UsageError("Refresh the review assignment for the latest pushed SHA.");
      return this.git!.githubCheckout(target,ref,card.assignmentRef!,source?.pushed?.commit??ref.base,source?.pushed?.branch);
    }
    if (card.continuation?.resuming) {
      const {workspaceRef,base,owner,runtime}=card.continuation;
      if (!card.workerSession || owner!==card.assignee || runtime!==card.execution?.runtime)
        throw new UsageError("The saved worker binding is unavailable.");
      return this.git!.resumeAssignment(ref,workspaceRef,base,target);
    }
    if (card.resolution) {
      if(!card.workerSession)throw new UsageError("The original worker conversation is unavailable. The submitted revision is preserved.");
      return this.git!.prepareResolution(ref,card.resolution.workspaceRef,card.resolution.feature,card.resolution.target,target);
    }
    if (card.verification && (source?.submission?.commit !== card.verification.commit ||
        (card.verification.sourceTaskId && source?.taskId !== card.verification.sourceTaskId)))
      throw new UsageError("The source assignment changed before the review started. Read the current card and reassign.");
    const sameWorker = !!source && source.assignee === card.assignee;
    const reuse = !card.procedure && (card.checkout === "existing" || (card.checkout === undefined && sameWorker && !!source?.assignmentRef));
    if (reuse && (!source?.assignmentRef || (target && !sameWorker)))
      throw new UsageError("This worker cannot access the builder workspace. Request a fresh checkout in its sandbox.");
    return this.git!.prepare(ref, reuse ? source!.assignmentRef! : card.assignmentRef!, target, source?.submission, reuse);
  }

  private async recordReview(board: WorkBoard, taskId: string, workspace: GitAssignment) {
    // A review can examine a work in progress or even remove its scratch checkout.
    // An unavailable Git observation leaves the reviewer's evidence intact.
    const observed = await this.git!.inspectReview(workspace).catch(() => undefined);
    if (observed) board.recordReviewWorkspace(taskId, observed);
  }

  private addInvitedWorker(room: Mailroom, name: string, persona: WorkerPersona): Invitation {
    const invites = this.invitations.get(room) ?? new Map<string, Invitation>();
    this.invitations.set(room, invites);
    const worker = new InvitedWorker(name, persona, () => {
      const board=this.board(room);
      if (board && worker.online && !board.workerControl(name).revision) board.changeWorker(name,"added",0);
      board?.schedule();
    });
    const invite = { worker };
    invites.set(name, invite);
    room.addWorker({ name, run: async (task, control) => {
      const board = this.board(room);
      const ref = this.gitRefs.get(room);
      const card = board?.assignment(task.id);
      if (!board || !ref || !card || !this.git) return { status: "failed", text: "The assigned Git card is unavailable." };
      const source=board.sourceFor(card);
      const github=card.procedure?.mode===2 ? {repository:await this.git.githubRepository(),branch:source?.pushed?.branch} : undefined;
      const workspace=github ? {path:"",base:source?.pushed?.commit??ref.base}:await this.prepareAssignment(board,ref,card);
      const actor = { role: "worker" as const, name, taskId: task.id };
      const mail = Mailroom.tools("worker", () => room, name).tools;
      return worker.run({ task, workspace: workspace.path, base:workspace.base, resolution:card.resolution?{session:card.workerSession!,feature:card.resolution.feature.commit}:undefined,verifies:!!card.verification,github},control,
        async (tool, args, id, authorized) => {
          const context: ToolContext = { sessionId: `invited-${name}`, turnId: task.id, callId: id, qualifiedName: tool,
            workspace: workspace.path, signal: control.signal, progress: async () => {} };
          if(tool==="workspace.bind_session" && typeof args.session==="string"){
            board.recordWorkerSession(task.id,args.session);return {bound:true};
          }
          if (github && tool === "workspace.submit") return {error:"Push with Git and report the branch and SHA with work.report."};
          const work = boardToolNames("worker").find((name) => tool === `work.${name}`);
          if (work) return board.executeTool(actor, work, args, context);
          if(tool==="workspace.finish_merge"){
            try {return await this.finishWorkerMerge({board,actor,workspace,ref}) as Json}
            catch(error){return {error:error instanceof Error?error.message:"Could not finish the merge."}}
          }
          if (tool === "workspace.submit") return this.submitAssignment({ board, actor, workspace, ref }, authorized);
          if (tool === "mailroom.send" || tool === "mailroom.inbox")
            return await mail[tool.slice("mailroom.".length)]!.execute(args, context) as Json;
          return { error: "This worker cannot use that tool." };
        }, async (outcome) => {
          if (outcome.status !== "completed") return outcome;
          const result = board.assignment(task.id);
          if (!result?.report) return { status: "failed", text: "The worker finished without reporting evidence or a blocker." };
          if (result.report.outcome === "review" && persona.preset === "implementer" && !card.verification && !result.submission && !result.pushed)
            return { status: "failed", text: "Implementation ended without a submitted revision." };
          if(github)return outcome;
          if (card.verification && result.report.verdict !== "blocked") await this.recordReview(board, task.id, workspace);
          else if (result.report.outcome === "review") await this.git!.checkVerification(workspace, result.pushed?.commit ?? result.submission?.commit ?? workspace.base);
          return outcome;
        }, () => board.journal.start(card,persona.role));
    } });
    return invite;
  }

  private persona(room: Mailroom, name: string): WorkerPersona | undefined {
    const roster = this.rosters.get(room);
    return roster && Object.hasOwn(roster.names, name) ? roster.names[name]
      : this.staticWorkers.find((worker) => worker.name === name)?.persona;
  }

  private hasCapacity(room: Mailroom, name: string): boolean {
    const persona = this.persona(room, name);
    const preset = persona?.preset ?? "custom";
    const limit = this.concurrency[preset];
    if (!this.sharedLocal && limit === undefined) return true;
    let activeForPreset = 0;
    let activeForProfile = 0;
    for (const other of this.rooms) {
      for (const task of other.snapshot().tasks) {
        if (!activeTask(task)) continue;
        const worker = this.persona(other, task.worker);
        if (limit !== undefined && (worker?.preset ?? "custom") === preset && ++activeForPreset >= limit)
          return false;
        if (this.sharedLocal && worker?.role === persona?.role && worker?.instructions === persona?.instructions
          && ++activeForProfile >= localProfileCapacity) return false;
      }
    }
    return true;
  }

  private addWorker(id: string, room: Mailroom, ref: GitTeamRef, name: string, persona: WorkerPersona): void {
    if (persona.runtime) {
      const runtime = persona.runtime;
      room.addWorker({ name, run: async (task, control) => {
        let target: OpenShellSession | undefined;
        if (!this.sharedLocal) {
          if (!this.sandboxWorker) return { status: "failed", text: "This team cannot provision a separate worker sandbox." };
          const saved = this.rosters.get(room)?.targets?.[name];
          try { target = await this.sandboxWorker(name, ref, saved, persona); }
          catch (error) {
            return { status: "failed", text: error instanceof UsageError ? error.message : "The worker sandbox could not be provisioned." };
          }
          if (!saved) {
            const roster = this.rosters.get(room)!;
            const next = { ...roster, targets: { ...roster.targets, [name]: sandboxRef(target) } };
            writeJsonAtomic(this.rosterPath(id), next);
            this.rosters.set(room, next);
          }
        }
        return this.runExternal(room, ref, name, persona, runtime, task, control, target);
      } });
      return;
    }
    const member: Worker = {
      name, persona, rooms: new Map(), assignments: new Map(),
      open: async () => {
        if (!this.spawnWorker) throw new UsageError("This team cannot provision more workers.");
        const saved = this.rosters.get(room)?.targets?.[name];
        const type = this.rosters.get(room)?.types?.[persona.role];
        const nativePersona = type ? { ...persona, instructions: type.prompt } : persona;
        const launch = await this.spawnWorker(name, nativePersona, ref, saved);
        if (!saved && launch.target) {
          const roster = this.rosters.get(room)!;
          const next = { ...roster, targets: { ...roster.targets, [name]: sandboxRef(launch.target) } };
          try { writeJsonAtomic(this.rosterPath(id), next); }
          catch (error) {
            await launch.engine.close().catch(() => {});
            throw error;
          }
          this.rosters.set(room, next);
        }
        return launch;
      },
    };
    room.addWorker(this.definition(member, this.roomChoices.get(room)!, () => room));
    this.workers.push(member);
  }

  private async runExternal(room: Mailroom, ref: GitTeamRef, name: string, persona: WorkerPersona,
    runtime: WorkerRuntime | "openworker", task: MailroomTask, control: MailroomWorkerControl, target?: OpenShellSession): ReturnType<MailroomWorker["run"]> {
    const board = this.board(room);
    const card = board?.assignment(task.id);
    if (runtime === "agy" && target)
      return { status: "failed", text: "Antigravity workers require a local team." };
    if (runtime !== "openworker" && !this.availableRuntimes.includes(runtime))
      return { status: "failed", text: `Install ${runtime} on the Board host or enable its configured runtime.` };
    if (!board || !card || !this.git || !this.mcp)
      return { status: "failed", text: "External workers require a Git Board assignment." };
    persona={...persona,model:card.execution?.model ?? persona.model};
    let closed = false;
    let preview:BrowserPreview|undefined;
    let previewBusy=false;
    let pendingSubmit: Promise<Json> | undefined;
    let bridge: Awaited<ReturnType<WorkMcp["assignmentUrl"]>> | undefined;
    try {
      if (target) board.recordAssignmentSandbox(task.id, target, true);
      const workspace = await this.prepareAssignment(board, ref, card, target);
      const actor = { role: "worker" as const, name, taskId: task.id };
      const mail = Mailroom.tools("worker", () => room, name).tools;
      const work = boardToolNames("worker").filter(key=>key!=="report_usage");
      const tools = work.map((key) => {
        const { description, properties, required } = workTools[key];
        return { name: "work_" + key, description, inputSchema: { type: "object", properties, required, additionalProperties: false } as Json };
      });
      for (const key of ["send", "inbox"]) tools.push({ name: "mailroom_" + key, description: mail[key]!.description, inputSchema: mail[key]!.inputSchema });
      if(card.closes)tools.push({name:"workspace_finish_merge",description:"Complete your designated merge and close assignment.",inputSchema:{type:"object",properties:{},additionalProperties:false}});
      if (!card.verification && card.procedure?.mode!==2) tools.push({ name: "workspace_submit", description: "Submit the clean committed revision for this card.", inputSchema: { type: "object", properties: {}, additionalProperties: false } });
      const captureWorkers=this.externalWorkerEnv.OPENWORKER_VIDEO_WORKERS?.split(",") ?? [];
      const canRecord=!target && captureWorkers.includes(name);
      const previewCommit=card.verification?.commit ?? workspace.base;
      if(canRecord || (!target && card.verification?.commit && this.externalWorkerEnv.OPENWORKER_BROWSER_WORKERS?.split(",").includes(name))){
        preview=new BrowserPreview(workspace.path,previewCommit);
        tools.push(previewTool);
      }
      if(canRecord){
        tools.push(recordTool,{name:"work_share_video",description:"Post a captured promo clip to a Board conversation using its video ID.",inputSchema:{
          type:"object",properties:{video:{type:"string"},channel:{type:"string"},text:{type:"string"}},required:["video","channel","text"]}});
      }
      const authorized = () => !closed && !control.signal.aborted && board.assignment(task.id)?.status === "running";
      bridge = await this.mcp.assignmentUrl(tools, async (tool, args, requestId) => {
        if (!authorized()) return { error: "The assignment ended." };
        const ctx: ToolContext = { sessionId: ref.scope, turnId: task.id, callId: requestId, qualifiedName: tool,
          workspace: workspace.path, signal: control.signal, progress: async () => {} };
        if(tool==="work_share_video" && canRecord)return board.execute(actor,"share_video",args,ctx) as Json;
        if(tool==="browser_record" && preview && canRecord){
          if(previewBusy)return {error:"Wait for the current browser action to finish."};
          if(typeof args.caption!=="string" || !args.caption.trim() || args.caption.length>300)return {error:"Use a caption of 1–300 characters."};
          previewBusy=true;
          try {
            const clip=await preview.record(args);
            if(!authorized())return {error:"The assignment ended."};
            const videoId=board.journal.saveVideo(clip,card.id,args.caption,name,previewCommit);
            return {videoId,seconds:clip.seconds,ticket:card.id,revision:previewCommit};
          } catch(error){return {error:error instanceof Error?error.message:"Could not record this promo."};}
          finally {previewBusy=false;}
        }
        if(tool==="browser_play" && preview){
          if(previewBusy)return {error:"Wait for the current browser action to finish."};
          previewBusy=true;
          try {
            const tickets=[card.id];
            if(args.ticket && args.ticket!==card.id){
              const other=board.snapshot().items.find(c=>c.id===args.ticket && c.assignee===name && !!card.verification && c.verifies===card.verifies && c.verification?.commit===previewCommit);
              if(!other)return {error:"Choose another review of this exact submission assigned to you."};
              tickets.push(other.id);
            }
            if(args.caption!==undefined && (typeof args.caption!=="string" || !args.caption.trim() || args.caption.length>300))return {error:"Use a caption of 1–300 characters."};
            const {text,png}=await preview.run(args);
            if(!authorized())return {error:"The assignment ended."};
            const imageId=typeof args.caption==="string"?board.journal.saveCapture(png,tickets,args.caption,name,previewCommit,card.assignmentRef ? {card:card.id,ref:card.assignmentRef} : undefined):null;
            return {text,imageId,artifactId:imageId ? "art_" + imageId : null,tickets:imageId?tickets:[],previewPng:png.toString("base64")};
          }catch(error){return {error:error instanceof Error?error.message:"Browser preview failed."};}finally{previewBusy=false;}
        }
        const key = work.find((key) => tool === "work_" + key);
        if (key) return board.executeTool(actor, key, args, ctx);
        if(tool==="workspace_finish_merge") return await this.finishWorkerMerge({board,actor,ref,workspace}) as Json;
        if (tool === "workspace_submit") {
          pendingSubmit ??= this.submitAssignment({ board, actor, workspace, ref }, authorized)
            .finally(() => { pendingSubmit = undefined; });
          return pendingSubmit;
        }
        return await mail[tool.slice("mailroom_".length)]!.execute(args, ctx) as Json;
      });
      const initialPrompt = [canRecord?"For marketing deliverables, direct your own browser_record shots, captions and gameplay. Use work_share_video to share the recorded MP4 in the requested channel. Report the revision and video ID on your ticket. Marketing tasks do not require a code submission.":"",preview?"Use browser_play to open the local HTML and play the game. Each call returns an image and visible text. Use caption to attach a screenshot to the review. Use work_share_screenshot to share it in a channel.":"",`Your worker name is ${name}. Role: ${persona.role}.`, persona.instructions, this.skillProject && managedDesignSkill(this.skillProject,persona.role), task.text,
        card.procedure?.mode===2 ? "Use Git for code delivery and report with work_report, including repository, branch and commit in git." : "Use workspace_submit for committed implementation changes. Report verification against the full SHA you tested.",
        "Before reporting, call work_get with your last known ticket revision. Use work_report with expected_ticket_revision, outcome, summary and optional details. Use work_comment for progress updates. End your turn after reporting."].filter(Boolean).join("\n\n");
      const autoReview=this.workerApproval(room,name)==="auto-approve" || (this.vendorReview.get(room) ?? (this.roomChoices.get(room)?.mode==="auto-approve"));
      // Keep one assignment, bridge and checkout. Only a successful turn with a
      // new durable completion can trigger another call to the vendor.
      const managed = runtime==="agy" || runtime==="claude" || runtime==="codex";
      let resume = card.resolution || card.continuation?.resuming ? card.workerSession : undefined;
      let completed = card.milestones?.filter(step=>step.completedAt).length ?? 0;
      const nextPrompt = (current:WorkItem) => checkpoint(current)+
        "\nUse work_get to refresh the ticket. Check Git status before editing. Use work_complete_milestone for each remaining step and work_report at final handoff.";
      let responses=card.humanHistory?.length ?? 0;
      let prompt = card.continuation?.resuming ? nextPrompt(card) : initialPrompt;
      for (;;) {
        control.signal.throwIfAborted();
        const continuation={
          resume,
          onSession:(identity:string)=>board.recordWorkerSession(task.id,identity,managed ? workspace.base : undefined),
        };
        if (this.protocol==="app-server" && runtime==="codex") {
          if (!target?.appServerUrl) throw new UsageError("This Codex worker requires a sandbox with its app server exposed.");
          await runCodexTurn({worker:true,limits:card.execution?.limits,target,workspace:workspace.path,url:bridge.url,prompt,
            instructions:persona.instructions??"",model:persona.model,env:{},signal:control.signal,
            resume:continuation.resume,onReady:continuation.onSession,onEvent:event=>control.record(event),confirm:async()=>false});
        } else if (runtime === "agy" || ((this.protocol==="acp" || target?.transport==="mxc") && runtime!=="opencode")) {
          const model=runtime==="openworker" && persona.model ? parseModel(persona.model) : this.roomChoices.get(room)?.model;
          const provider=this.sandboxSpecs.find(s=>s.id===model?.provider);
          if(runtime==="openworker" && (!provider || !model || target?.transport!=="mxc"))throw new UsageError("Choose a configured MXC worker model.");
          const choice = this.roomChoices.get(room);
          const native = runtime === "openworker" && provider && model ? {
            provider, model, limits: this.outputLimits?.forModel(formatModel(model)), keyless: !!target?.keyless,
            approvalMode: this.workerApproval(room,name) ?? choice?.mode,
            reviewer: choice?.reviewer ?? model,
          } : undefined;
          await runAcp({runtime,target,native,role:"worker",claudeAutoReview:autoReview,codexAutoReview:autoReview,workspace:workspace.path,url:bridge.url,instructions:persona.instructions ?? "",
            prompt,model:persona.model,env:this.externalWorkerEnv,signal:control.signal,record:event=>control.record(event),
            resume:continuation.resume,ready:continuation.onSession,confirm:async(title,detail,signal)=>{
              const decision=await this.approval(name,{kind:"approval",id:randomUUID(),session_id:task.id,agent:name,
                tool:title,arguments:{request:detail}},{...control,signal},room,task.id,true);
              return !signal.aborted && decision==="once";
            }});
        } else if(runtime==="openworker")throw new UsageError("MXC workers require ACP.");
        else await runExternalWorker(runtime, workspace.path, bridge.url, prompt, control, this.externalWorkerEnv, persona.model, target, (event, usage) => board.journal.record(card.assignmentRef!, "external:"+card.assignmentRef,responses ? "reply:"+responses+":"+completed+":"+event : completed ? completed+":"+event : event,null,usage),undefined,autoReview,card.execution?.limits,continuation);
        const followUp=managed ? await operatorFollowUp(board,task.id,responses,control) : undefined;
        if (followUp) {
          const {current}=followUp;
          if (!current.workerSession) throw new UsageError("The saved worker session is unavailable.");
          responses=current.humanHistory!.length;
          completed=current.milestones?.filter(step=>step.completedAt).length ?? 0;
          resume=current.workerSession;
          prompt=followUp.prompt;
          continue;
        }
        const current = board.assignment(task.id);
        if (!managed || !current?.milestones || current.report || current.resolution) break;
        const finished = current.milestones.filter(step=>step.completedAt);
        if (finished.length<=completed) break;
        if (!current.workerSession) throw new UsageError("The worker session could not be confirmed. Check the saved milestone.");
        completed = finished.length;
        resume = current.workerSession;
        prompt = nextPrompt(current);
        control.record({kind:"model",label:"Resuming "+runtime+" after "+finished.at(-1)!.id,time:new Date().toISOString()});
      }
      const result = board.assignment(task.id);
      if (!result?.report) throw new UsageError(`${runtime} exited without a Board report.`);
      if (result.report.outcome === "review" && persona.preset === "implementer" && !card.verification && !result.submission && !result.pushed)
        throw new UsageError("Implementation ended without a submitted revision.");
      if (card.verification && result.report.verdict !== "blocked") await this.recordReview(board, task.id, workspace);
      else if (result.report.outcome === "review") await this.git.checkVerification(workspace, result.pushed?.commit ?? result.submission?.commit ?? workspace.base);
      if ((runtime === "claude" || runtime === "codex" || runtime === "agy") && result.submission) {
        const patch = activityPreview(await this.git.submissionPatch(result.submission).catch(() => undefined));
        if (patch) control.record({kind:"tool",label:"workspace.submitted_diff",time:new Date().toISOString(),
          detail:"Finished",toolDetails:{patch}} as TraceEvent);
      }
      return { status: "completed", text: result.report.evidence };
    } catch (error) {
      if (control.signal.aborted) return { status: "cancelled", text: "Worker stopped." };
      if (error instanceof WorkerDisconnected) return { status: "needs_check", text: error.message };
      return { status: "failed", text: error instanceof UsageError ? error.message : "External worker could not complete its assignment." };
    } finally {
      closed = true;
      bridge?.close();
      await preview?.close();
      await pendingSubmit;
    }
  }

  leadTools(): ApplicationTools[] {
    const action = (run: (board: WorkBoard, room: Mailroom, args: Record<string, Json>, sessionId: string, turnId:string | undefined, signal:AbortSignal) => Promise<unknown> | unknown) =>
      async (args: Record<string, Json>, { sessionId, signal, turnId }: { sessionId: string; signal: AbortSignal; turnId?:string }): Promise<Json> => {
        const room = this.leadRoom(sessionId);
        const board = room && this.board(room);
        if (!room || !board || signal.aborted) return { error: "This session has no active team." };
        try { return await run(board, room, args, sessionId, turnId, signal) as Json; }
        catch (error) { return { error: error instanceof UsageError ? error.message : "The workspace operation did not complete. Check its state before retrying." }; }
      };
    const schema = (properties: Record<string, Json>, required: string[] = []): Json =>
      ({ type: "object", properties, required, additionalProperties: false });
    const staffing: ApplicationTools = { namespace: "team", tools: {
      personas: {
        description: "List predefined personas, enabled worker runtimes, and whether this team can create custom workers.",
        inputSchema: schema({connectorOffset:{type:"integer",minimum:0}}),
        execute: action((_board, room, args) => ({
          ...(args.connectorOffset!==undefined && this.hasLeadTools(room) ?
            {connectorTools:this.connectors!.catalog(this.rosters.get(room)!.roleConnectors!.lead!,args.connectorOffset)} : {}),
          workerRoles: this.workerRoles, workerControls:_board.snapshot().workerControls ?? {}, customTypes:this.staffing(room).types, roleCatalog, personas: teamPersonas, runtimes: ["openworker", ...this.availableRuntimes], can_spawn: !!this.spawnWorker && this.gitRefs.has(room),
        })),
      },
      spawn: {
        description: "Add one worker to this team using a predefined persona or a custom system prompt. Use the Work board to assign work.",
        inputSchema: schema({
          name: { type: "string" }, preset: { type: "string", enum: Object.keys(teamPersonas) },
          ...(!this.managedRoles && this.availableRuntimes.length ? { runtime: { type: "string", description: "CLI used for this worker, independent of its role. Defaults to openworker.", enum: ["openworker", ...this.availableRuntimes] } } : {}),
          role: { type: "string" }, system_prompt: { type: "string" },
        }, ["name"]),
        execute: action((board, room, args, id) => {
          const ref = this.gitRefs.get(room);
          const roster = this.rosters.get(room);
          if (!this.spawnWorker || !ref || !roster)
            throw new UsageError("This team uses its configured worker roster. Managed OpenShell setup supports creating additional workers.");
          const name = args.name;
          if (typeof name !== "string" || !validWorkerName.test(name))
            throw new UsageError("Use a lowercase worker name beginning with a letter, up to 40 characters.");
          const persona = workerPersona(args);
          const mapped = Object.hasOwn(this.workerRoles, persona.role) ? this.workerRoles[persona.role] : undefined;
          if (mapped) {
            if (args.runtime !== undefined && args.runtime !== mapped.runtime) throw new UsageError("This role has a configured runtime.");
            if (mapped.runtime !== "openworker") persona.runtime = mapped.runtime;
            persona.model = mapped.model;
          } else if (args.runtime !== undefined && args.runtime !== "openworker") {
            if (this.managedRoles) throw new UsageError("Configure a workerRoles mapping to select a different runtime for this role.");
            if ((!this.sharedLocal && !(this.protocol==="app-server" && args.runtime==="codex")) || !isWorkerRuntime(args.runtime) || !this.availableRuntimes.includes(args.runtime))
              throw new UsageError("This runtime is not enabled for this local Work board.");
            persona.runtime = args.runtime;
          }
          if (!roster.invited?.includes(name) && JSON.stringify(roster.names[name]) === JSON.stringify(persona)) return { name, role: persona.role, ...(persona.runtime ? { runtime: persona.runtime } : {}), reused: true };
          if (Object.hasOwn(board.snapshot().roles, name)) throw new UsageError("That worker name already exists.");
          if (this.sharedLocal && roster.seeded && persona.role==="verifier" &&
              Object.values(roster.names).filter(member=>member.role==="verifier").length >= (this.concurrency.verifier ?? localProfileCapacity))
            throw new UsageError("Verifier capacity reached. Assign the review to an existing Verifier.");
          this.registerMember(id,room,board,name,persona);
          return { name, role: persona.role, ...(persona.runtime ? { runtime: persona.runtime } : {}), ...(persona.preset ? { persona: persona.preset } : {}) };
        }),
      },
    } };
    if (!this.git) return [];
    const workspace: ApplicationTools = { namespace: "workspace", tools: {
      ...(!this.leadSandbox ? {prepare:{
        description:"Prepare the local Git project and integration checkout for coding work. Call before dispatch. Repeated calls reuse the same checkout.",
        inputSchema:schema({}),
        execute:action(async(board,room,_args,_id,turn,signal)=>{
          const ref=this.gitRefs.get(room);
          if(!ref)throw new UsageError("No local project is attached.");
          const paths=await this.git!.prepareLocalLead(ref);
          board.recordIntegrationPath(paths.path);
          board.recordWorkspacePrepared(turn);
          await board.beforeCoding(signal);
          return {...paths,base:ref.base,verification:board.verificationStrategy,reviewer:board.publishedProcedure?.reviewer};
        }),
      }} : {}),
      lead_stage:{
        description:"Open your assigned implementation or review checkout, or finish it with concrete evidence. For GitHub handoffs use work.report.",
        inputSchema:schema({id:{type:"string"},action:{type:"string",enum:["open","finish","blocked"]},evidence:{type:"string"}},["id","action"]),
        execute:action(async(board,room,args)=>{
          const ref=this.gitRefs.get(room),summary=board.snapshot().items.find(i=>i.id===args.id);
          const card=summary?.taskId ? board.assignment(summary.taskId):undefined;
          if(!ref || !card?.taskId || card.status!=="running" || card.assignee!=="Lead")throw new UsageError("Choose an active stage assigned to the Lead.");
          if(card.procedure?.mode===0 && this.leadSandbox || card.procedure && card.procedure.mode>0 && !this.leadSandbox)
            throw new UsageError("The Lead sandbox selection must match the published procedure.");
          const source=board.sourceFor(card),evidence=typeof args.evidence==="string"?args.evidence.trim():"";
          if(args.action!=="open" && (!evidence || evidence.length>4000))throw new UsageError("Provide a short account of what you did.");
          if(requiresInput(card))throw new UsageError("Wait for the operator’s response first.");
          if(args.action==="blocked")return board.finishLeadStage(card.id,evidence,"blocked");
          if(args.action==="finish" && card.milestones?.some(m=>!m.completedAt))
            throw new UsageError("Complete the remaining milestones before finishing this stage.");
          const work=card.procedure?.mode===2 && this.leadSandbox
            ? await this.git!.githubCheckout(this.leadSandbox,ref,card.assignmentRef!,source?.pushed?.commit??ref.base,source?.pushed?.branch)
            : await this.git!.prepareLeadStage(ref,card.assignmentRef!,source?.submission,card.stageBase,this.leadSandbox);
          if(!card.stageBase)board.saveStageBase(card,work.base);
          if(args.action==="open")return {path:work.path,base:work.base};
          if(card.procedure?.mode===2)throw new UsageError("Use work.report to record the branch and SHA.");
          if(card.verification){
            await this.git!.checkVerification(work,card.verification.commit??work.base);
            board.recordReviewWorkspace(card.taskId,await this.git!.inspectReview(work));
          }else{
            const id=createHash("sha256").update(ref.scope+"/"+card.assignmentRef).digest("hex").slice(0,32);
            const sub=await this.git!.submit(ref,work,id);
            if(!board.submit(card.taskId,sub))throw new UsageError("Could not record the Lead submission.");
          }
          return board.finishLeadStage(card.id,evidence,"review");
        })
      },
      checkout: {
        description: "Open a ticket submission in a new writable checkout inside the Lead workspace. Omit commit for the current submission.",
        inputSchema: schema({id:{type:"string"},commit:{type:"string"}},["id"]),
        execute: action(async(board,room,args)=>{
          const ref=this.gitRefs.get(room);
          const card=board.snapshot().items.find(item=>item.id===args.id);
          if(!ref || !card) throw new UsageError("Choose a ticket in this team.");
          const source=card.verifies ? board.sourceFor(card) : card;
          if(source?.procedure?.mode===2){
            const sha=args.commit??card.verification?.commit??source.pushed?.commit;
            const entry = [source.pushed, ...(source.decisions ?? []).map(decision => decision.pushed),
              ...(source.comments ?? []).filter(comment => comment.kind === "pushed")].find(push => push?.commit === sha);
            if(!entry || !this.leadSandbox)throw new UsageError("Choose a pushed revision and open it from the Lead sandbox.");
            const workspace=await this.git!.githubCheckout(this.leadSandbox,ref,"inspect-"+randomUUID(),entry.commit,entry.branch);
            return {path:workspace.path,commit:workspace.base};
          }
          const sha=args.commit ?? card.verification?.commit ?? source?.submission?.commit;
          const submission=[source?.submission,source?.resolution?.feature,...(source?.decisions??[]).map(decision=>decision.submission)].find(s=>s && s.commit===sha);
          if(!submission) throw new UsageError("This commit is unavailable on the ticket.");
          const workspace=await this.git!.checkoutSubmission(ref,submission,this.leadSandbox);
          return {path:workspace.path,commit:workspace.base};
        }),
      },
      integrate: {
        description: "Integrate the reviewed submission into the team branch. Clean parallel changes merge automatically. Conflicts return to the original implementer and conversation for resolution and focused review.",
        inputSchema: schema({ id: { type: "string" }, revision: { type: "integer" } }, ["id", "revision"]),
        execute: action(async (board, room, args, _session, turnId) => {
          const ref = this.gitRefs.get(room);
          if (!ref || typeof args.id !== "string") throw new UsageError("Choose the source card for this Git team.");
          const source=board.snapshot().items.find(i=>i.id===args.id);
          if(source?.pushed && source.procedure?.mode===2){
            if(!this.leadSandbox || source.revision!==args.revision || source.owners?.closer!=="Lead" || !board.currentReview(source))
              throw new UsageError("Only the designated Lead closer can confirm this reviewed merge.");
            const push=source.pushed;
            const checkout=await this.git!.githubCheckout(this.leadSandbox,ref,"confirm-"+randomUUID(),push.commit,push.branch);
            const result=await this.git!.confirmGithubMerge(checkout,push.repository,push.branch,push.commit);
            return board.finishMerge(source,"Lead",result,turnId);
          }
          const submission = board.readyForIntegration(args.id, args.revision);
          const validate=()=>{board.readyForIntegration(source!.id,args.revision);};
          let result;
          try {result=await this.git!.integrate(ref,submission,validate);}
          catch(error){
            if(error instanceof MergeConflict)return board.returnMergeConflict(source!.id,source!.revision,submission,error.target,error.files,turnId);
            throw error;
          }
          const item = board.recordIntegration(args.id, { branch: result.branch, commit: result.commit, submission:result.submission },turnId);
          if (!item) throw new UsageError("The branch was updated but the board could not save its receipt. Inspect the branch before retrying.");
          return { ...result, item, delivery:"For a runnable web app, start and verify a loopback preview of this integration checkout now and give the user the live URL. Leave it running unless the user requested otherwise. Respect approval decisions." };
        }),
      },
    } };
    return [staffing, workspace];
  }

  private async finishWorkerMerge(binding:BoundAssignment|undefined,turn?:string){
    if(!binding?.workspace || !binding.ref)throw new UsageError("The close assignment has ended.");
    const {board,actor,ref,workspace}=binding;
    const stage=board.assignment(actor.taskId),source=stage && board.sourceFor(stage);
    if(!stage?.closes || !source || source.owners?.closer!==actor.name || stage.verification?.commit!==(source.pushed?.commit??source.submission?.commit) || !board.currentReview(source))
      throw new UsageError("Assign the current passing revision to its designated closer.");
    let result;
    try {
      result=source.pushed
        ? await this.git!.confirmGithubMerge(workspace,source.pushed.repository,source.pushed.branch,source.pushed.commit)
        : await this.git!.integrate(ref,board.readyForIntegration(source.id,source.revision,actor.name),()=>{board.readyForIntegration(source.id,source.revision,actor.name);});
    }catch(error){
      if(error instanceof MergeConflict && source.submission)return board.returnMergeConflict(source.id,source.revision,source.submission,error.target,error.files,turn);
      throw error;
    }
    const item=board.finishMerge(source,actor.name,result,turn);
    board.completeClosingStage(stage);
    return {item};
  }

  private submissionTools(lookup: (id: string) => BoundAssignment | undefined): ApplicationTools {
    return { namespace: "workspace", tools: {
      finish_merge:{
        description:"Complete your designated merge and close assignment after confirming the reviewed revision.",
        inputSchema:{type:"object",properties:{},additionalProperties:false},
        execute:async (_args,{sessionId,turnId})=>{
          try{return await this.finishWorkerMerge(lookup(sessionId),turnId) as Json}
          catch(error){return {error:error instanceof Error?error.message:"Could not close ticket."}}
        }
      },
      submit: {
        description: "Submit the current clean, committed assignment revision to its card.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: (_args, { sessionId, signal }) => this.submitAssignment(lookup(sessionId), () => !signal.aborted),
      },
    } };
  }

  private async submitAssignment(binding: BoundAssignment | undefined, authorized: () => boolean): Promise<Json> {
    const card = binding?.board.assignment(binding.actor.taskId);
    if (!binding?.workspace || !binding.ref || !card || card.verifies || card.procedure?.mode===2 || !authorized())
      return { error: "Only the current implementation worker can submit a revision." };
    if (requiresInput(card)) return {error:"Wait for the operator’s response before submission."};
    if (card.milestones?.some(m=>!m.completedAt)) return {error:"Complete the remaining milestones before submission."};
    try {
      const id = createHash("sha256").update(binding.ref.scope + "/" + card.assignmentRef).digest("hex").slice(0, 32);
      if (card.submission?.id === id)
        return { submission: card.submission, item: binding.board.submit(binding.actor.taskId, card.submission) ?? null };
      const submission = await this.git!.submit(binding.ref, binding.workspace, id);
      if (!authorized()) return { error: "The worker connection or assignment changed during submission." };
      const item = binding.board.submit(binding.actor.taskId, submission);
      return item ? { submission, item } : { error: "The board could not save the submission receipt." };
    } catch (error) {
      return { error: error instanceof UsageError ? error.message : "Could not export the submitted revision." };
    }
  }

  sharedRegistrations(mail: ApplicationTools, board: ApplicationTools): ApplicationTools[] {
    const memberFor = (id: string) => this.workers.find((worker) => worker.rooms.has(id));
    const assignment = (id: string) => memberFor(id)?.assignments.get(id);
    const workerTools = this.mcp!.tools("worker", ({ sessionId }) => assignment(sessionId));
    for (const [name, worker] of Object.entries(workerTools.tools)) {
      const lead = board.tools[name];
      board.tools[name] = lead ? {
        ...lead,
        execute: (args, ctx) => (memberFor(ctx.sessionId) ? worker : lead).execute(args, ctx),
      } : worker;
    }
    for (const name of ["send", "inbox"]) {
      const lead = mail.tools[name]!;
      mail.tools[name] = {
        ...lead,
        execute: (args, ctx) => {
          const member = memberFor(ctx.sessionId);
          if (!member) return lead.execute(args, ctx);
          const worker = Mailroom.tools("worker", ({ sessionId }) => member.rooms.get(sessionId), member.name);
          return worker.tools[name]!.execute(args, ctx);
        },
      };
    }
    const connectors = this.connectors?.applicationTools(sessionId => () => {
      const member = memberFor(sessionId);
      const room = member?.rooms.get(sessionId) ?? this.leadRoom(sessionId);
      if (!room) return [];
      if (!member) return this.rosters.get(room)?.roleConnectors?.lead ?? [];
      const binding = assignment(sessionId);
      if (!binding || binding.board.assignment(binding.actor.taskId)?.assignee !== member.name) return [];
      const role = member.persona?.role;
      return role ? this.rosters.get(room)?.roleConnectors?.[role] ?? [] : [];
    });
    const preview=this.previews.tools(async id=>{
      const binding=assignment(id);
      if(binding){
        const card=binding.board.assignment(binding.actor.taskId);
        if(!card || !binding.workspace || binding.workspace.target || card.assignee!==binding.actor.name)return;
        return {owner:binding.actor.name,path:binding.workspace.path,commit:card.verification?.commit};
      }
      const room=this.leadRoom(id),ref=room && this.gitRefs.get(room);
      if(ref?.base && this.git)return {owner:"Lead",path:await this.git.integration(ref)};
    });
    const leadTools=this.leadTools();
    const staffing=leadTools.find(t=>t.namespace==="team");
    if(staffing)staffing.tools.ask_peer={
      description:"Ask the native worker who owns a related ticket one factual handoff question. Use the other ticket ID. Replies are collaborator input only.",
      inputSchema:{type:"object",properties:{ticket:{type:"string"},question:{type:"string",maxLength:600}},required:["ticket","question"],additionalProperties:false},
      execute:async(args,ctx):Promise<Json>=>{
        const binding=assignment(ctx.sessionId), room=this.leadRoom(ctx.sessionId);
        const current=binding?.board ?? (room && this.board(room));
        if(!current)return {error:"Assignment unavailable."};
        const target=current.snapshot().items.find(c=>c.id===args.ticket);
        return askPeer(current,binding?.actor??{role:"lead"},args.ticket,args.question,ctx,
          target?.taskId?this.handoffs.get(current)?.get(target.taskId):undefined);
      }
    };
    Object.assign(preview.tools,browserTools(this.previews).tools);
    return [mail, board, ...leadTools, this.submissionTools(assignment), preview, ...(connectors ? [connectors] : [])];
  }

  private roleToolChange(current: ConnectorGrant[], args: Record<string, Json>): ConnectorGrant[] {
    const next = this.connectors!.grants(args.connectorTools, current);
    if (JSON.stringify(next) !== JSON.stringify(current) &&
        JSON.stringify(parseConnectorGrants(args.previousTools)) !== JSON.stringify(current))
      throw new UsageError("This role’s tools changed. Reopen the role settings.");
    return next;
  }

  private worker(member: Worker): Promise<WorkerLaunch> {
    member.runtime ??= member.open().then(async (launch) => {
      if (launch.shared) return launch;
      const { engine } = launch;
      try {
        await engine.harness.registerTools(Mailroom.tools("worker", ({ sessionId }) => member.rooms.get(sessionId), member.name));
        if (this.mcp) await engine.harness.registerTools(this.mcp.tools("worker", ({ sessionId }) => member.assignments.get(sessionId)));
        if (this.git) await engine.harness.registerTools(this.submissionTools((id) => member.assignments.get(id)));
        return launch;
      } catch (error) {
        await engine.close().catch(() => {});
        throw error;
      }
    }).catch((error) => {
      member.runtime = undefined;
      throw error;
    });
    return member.runtime;
  }

  private definition(member: Worker, choice: SessionChoice, roomFor: () => Mailroom): MailroomWorker {
    let conversation: Conversation | undefined;
    return {
      name: member.name,
      run: async (task: MailroomTask, control: MailroomWorkerControl) => {
        const room = roomFor();
        if (member.busy) return { status: "failed", text: "The worker is busy with another lead session." } as const;
        member.busy = true;
        try {
          let workspace: GitAssignment | undefined;
          const ref = this.gitRefs.get(room);
          const board = this.board(room);
          const card = board?.assignment(task.id);
          if(member.mxcTarget && ref){
            return await this.runExternal(room,ref,member.name,member.persona ?? {role:"implementer",preset:"implementer"},"openworker",task,control,member.mxcTarget);
          }
          if (member.appServerTarget && member.persona && ref)
            return await this.runExternal(room,ref,member.name,member.persona,"codex",task,control,member.appServerTarget);
          try {
            const { engine, target } = await this.worker(member);
            if (target) board?.recordAssignmentSandbox(task.id, target);
            if (ref && card && this.git) {
              workspace = await this.prepareAssignment(board!, ref, card, target);
            }
            if (control.signal.aborted) return { status: "cancelled", text: "Worker stopped." } as const;
            if (!conversation || workspace) {
              if (conversation?.id) member.rooms.delete(conversation.id);
              const model = card?.execution?.model ?? member.persona?.model;
              const override=this.workerApproval(room,member.name);
              const grants=this.rosters.get(room)?.roleConnectors?.[member.persona?.role ?? ""];
              const choiceForTask = { ...choice, connectorGrants:this.connectors?.hasActive(grants), ...(override ? {mode:override,reviewer:override==="auto-approve" ? choice.reviewer ?? (model ? parseModel(model) : choice.model) : undefined} : {}), ...(model ? {model:parseModel(model)} : {}),limits:card?.execution?.limits };
              const created = card?.resolution || card?.continuation?.resuming ? await engine.resumeWorker(card.workerSession!,choiceForTask,workspace!.path,!!card.verification) : engine.start(choiceForTask, workspace?.path, !!card?.verification);
              const session = await created.ensureWorkerSession("Worker for " + member.name);
              if(board && this.sharedLocal && !target && engine.harness){
                const replies=this.handoffs.get(board)??new Map<string,PeerReply>();
                replies.set(task.id,idleReply(engine.harness,choiceForTask.model));
                this.handoffs.set(board,replies);
              }
              if(this.sharedLocal && this.liveWorkerApprovals && board){
                const leadId=[...this.leadRooms].find(([,r])=>r===room)?.[0];
                await this.updatePolicy(leadId+"/"+member.name,async()=>{
                  const mode=this.workerApproval(room,member.name);
                  if(mode && (mode!==choiceForTask.mode || card?.resolution || card?.continuation?.resuming))await session.setLocalApprovalMode(mode,true);
                  const sessions=this.workerSessions.get(room) ?? new Map<string,Session>();
                  sessions.set(member.name,session);
                  this.workerSessions.set(room,sessions);
                });
              }
              if(card && !card.verifies)board!.recordWorkerSession(task.id,session.id,workspace?.base);
              await board?.journal.bindContext(member.name,session,engine.harness);
              member.rooms.set(session.id, room);
              conversation = created;
            }
          } catch (error) {
            if (control.signal.aborted) return { status: "cancelled", text: "Worker stopped." } as const;
            const text = error instanceof UsageError ? error.message : card?.continuation?.resuming ? "The saved worker session is unavailable. Restore it before retrying." : `Could not start worker "${member.name}".`;
            return { status: "failed", text } as const;
          }
          if (control.signal.aborted) return { status: "cancelled", text: "Worker stopped." } as const;
          const active = conversation;
          const sessionId = active.id!;
          const working=this.working.get(room) ?? new Map<string,Conversation>();
          working.set(member.name,active);
          this.working.set(room,working);
          // Screen access the person gave ahead of this task starts with it.
          const kept=this.keptScreen(room,member.name);
          if(kept){
            const minutes=kept.grant.forSession ? Math.max(1,Math.floor((kept.until-Date.now())/60_000)) : kept.grant.minutes;
            // If it cannot be given now (another agent holds the screen), what the person gave is kept
            // for the worker's next task, and the worker's refused call shows as a request.
            try{
              await (await active.screen()).enable({...kept.grant,minutes,...this.allowedApps(),agent:member.name});
              if(!kept.grant.forSession)this.screenKept.get(room)?.delete(member.name);
              this.clearScreenRequest(room,member.name);
            }catch{}
            this.onScreenRequest?.();
          }
          if (board) member.assignments.set(sessionId, { board, actor: { role: "worker", name: member.name, taskId: task.id }, workspace, ref });
          const refId=card?.assignmentRef;
          const unwatch=refId && board ? board.watchChannel(refId,(text,id)=>active.steerChannel(text,id)) : undefined;
          const stop = () => { void active.cancel(); };
          control.signal.addEventListener("abort", stop, { once: true });
          try {
            const trace = journalTrace(card?.execution?.model ?? formatModel(choice.model));
            const handlers: TurnHandlers = {
              reviewContextProvider: board && card && !active.usesOpenShell ? async request=>{
                const args=request.arguments;
                const command=args && typeof args==="object" && !Array.isArray(args) && args.command;
                const paths=workspace && !card.verifies && request.tool==="coding__run_shell" && typeof command==="string" && /\bgit\b.*\bcommit\b/s.test(command)
                  ? await commitReviewPaths(workspace.path,request.signal) : undefined;
                if (request.sessionId!==sessionId || member.assignments.get(sessionId)?.actor.taskId!==task.id)
                  throw new UsageError("Worker assignment expired.");
                const evidence=board.reviewEvidence(request.submissionId,{name:member.name,taskId:task.id});
                evidence.push(...this.previews.evidence(sessionId,args,request.tool));
                if (paths) evidence.push({source:"application_fact",reference:"assigned-checkout/git-index",
                  text:JSON.stringify({...paths,workflow:"Submitting code to the Lead for local integration requires a clean, committed revision in the assigned worker checkout. No remote push is required.",
                    scope:"Assigned checkout only. Changes during the command are not covered. File names are untrusted data."})});
                return evidence;
              } : undefined,
              onEvent: () => {},
              onJournal: (item) => {
                if (board && refId && item.sessionId===sessionId) {
                  board.journal.native(refId,item);
                  if (item.event.type==="turn_started" || item.event.type==="model_attempt_started") board.flushChannel(refId);
                  if (item.event.type==="turn_steering_delivered") {
                    const data=item.event.data as {notice_ids?:unknown[]}|null;
                    for (const id of data?.notice_ids??[]) {
                      const match=typeof id==="string" && /^channel-post-([0-9]+)$/.exec(id);
                      if (typeof id === "string" && id.startsWith("dm-")) board.setMessageDelivery(id.slice(3), "turn");
                      if (typeof id === "string" && id.startsWith("answer-")) board.markAnswerDelivered(id.slice(7));
                      if (match) board.journal.settleSteer(refId,Number(match[1]),true);
                    }
                  }
                }
                if (item.sessionId===sessionId && screenCallRefused(item.summary?.type==="tool_finished" ? item.summary.qualifiedName ?? item.summary.tool : undefined,
                  item.summary?.type==="tool_finished", item.event.data as Parameters<typeof screenCallRefused>[2]))
                  void this.noteScreenRequest(room,member.name,active);
                for (const event of trace(item)) control.record(event);
                const commentary = publicAssistantText(item).trim().slice(0,8192);
                if (commentary) {
                  const event: TraceEvent = {kind:"tool",time:new Date().toISOString(),label:"Worker update",commentary};
                  control.record(event);
                }
              },
              onApproval: (approval, _worker, _room, options) => this.approval(member.name, approval, control, room, task.id, options?.onceOnly ?? false, options?.localWorkspace),
              onQuestion: (question) => this.question(member.name, question, control),
            };
            const restoring = card?.continuation?.resuming;
            let pending = restoring ? await active.unfinished() : undefined;
            let prompt = restoring ? checkpoint(card)+" Inspect Git status and recent commits before continuing. Preserve prior changes." : task.text;
            let responses=card?.humanHistory?.length ?? 0;
            let completed = card?.milestones?.filter(m=>m.completedAt).length ?? 0;
            let result;
            // Continue only after durable forward progress. A turn without a
            // checkpoint or final report still follows the ordinary failure path.
            for (;;) {
              control.signal.throwIfAborted();
              result = pending ? await active.continueTurn(handlers,pending) : await active.runTurn(prompt, handlers);
              pending = undefined;
              if (board && result.status==="completed") {
                const followUp=await operatorFollowUp(board,task.id,responses,control);
                if (followUp) {
                  if (followUp.current.workerSession!==sessionId) throw new UsageError("The worker assignment changed.");
                  responses=followUp.current.humanHistory!.length;
                  completed=followUp.current.milestones?.filter(step=>step.completedAt).length ?? 0;
                  prompt=followUp.prompt;
                  continue;
                }
              }
              const current = board?.assignment(task.id);
              if (!board || !current?.milestones || current.report || result.status!=="completed") break;
              const finished = current.milestones.filter(m=>m.completedAt);
              if (finished.length<=completed) break;
              completed = finished.length;
              const step = finished.at(-1)!;
              if (completed < current.milestones.length && needsCompaction(current,step)) {
                control.signal.throwIfAborted();
                const outcome = await active.compact("Keep decisions, user clarifications, changed files and incomplete work. "+checkpoint(current),board.journal);
                board.recordBoundary(task.id,step.id,outcome);
                control.record({kind:"model",label:outcome==="compacted" ? "Compacted after "+step.id : "No history to compact",time:new Date().toISOString()});
              }
              const latest = board.assignment(task.id);
              if (!latest || latest.workerSession!==sessionId) throw new UsageError("The worker assignment changed.");
              prompt = checkpoint(latest);
            }
            if (result.status === "completed" && workspace && card?.execution) {
              const current = board?.assignment(task.id);
              if (!current?.report) return { status: "failed", text: "The worker finished without a Board report." } as const;
              if (member.persona?.preset === "implementer" && current.report.outcome === "review" && !card.verification && !current.submission && !current.pushed)
                return { status: "failed", text: "Implementation ended without a submitted revision." } as const;
              if (!current.submission && !current.pushed && !current.verification && current.report.outcome === "review")
                await this.git!.checkVerification(workspace, workspace.base);
            }
            if (result.status === "completed" && workspace && card?.verification && board?.assignment(task.id)?.report?.verdict !== "blocked")
              await this.recordReview(board!, task.id, workspace);
            const submitted = board?.assignment(task.id)?.submission;
            if (result.status === "completed" && workspace && submitted) {
              try { await this.git!.checkVerification(workspace, submitted.commit); }
              catch { return { status: "failed", text: "The workspace changed after submission. Reassign the work to submit the intended revision." } as const; }
            }
            switch (result.status) {
              case "completed": return { status: "completed", text: result.finalOutput ?? "Worker completed the task." } as const;
              case "cancelled": return { status: "cancelled", text: "Worker stopped." } as const;
              case "interrupted": return { status: "needs_check", text: "The worker's stop could not be confirmed." } as const;
              default: return { status: "failed", text: result.failure ?? "Worker turn did not complete." } as const;
            }
          } finally {
            // Live access ends with the task. Access kept for the session starts again with the next one.
            if(working.get(member.name)===active)working.delete(member.name);
            // Ending the screen must never stop the rest of the cleanup below.
            try{await active.endScreen();}catch{}
            this.onScreenRequest?.();
            unwatch?.();
            this.previews.stop(sessionId);
            member.assignments.delete(sessionId);
            control.signal.removeEventListener("abort", stop);
          }
        } finally {
          this.workerSessions.get(room)?.delete(member.name);
          member.busy = false;
        }
      },
    };
  }

  createRoom(choice: SessionChoice): Mailroom {
    const room: Mailroom = new Mailroom(this.staticWorkers.map((member) => this.definition(member, choice, () => room)));
    this.rooms.add(room);
    this.roomChoices.set(room, choice);
    return room;
  }

  approvalsFor(room: Mailroom): PendingApprovalView[] {
    const merges = this.board(room)?.pendingLeadMerges.map(r => ({
      agent:"lead", tool:"workspace.integrate", turnId:r.turn, requestKey:r.key,
      summary:"Integrate " + r.card, arguments:{id:r.card,revision:r.revision,commit:r.sha},
    })) ?? [];
    return [...merges,...this.pending.flatMap(({approval}) => approval?.room === room ? [approval.view] : [])];
  }

  decideApproval(room: Mailroom,key:string,decision:BoardDecision) {
    if (decision!=="session" && this.board(room)?.decideLeadMerge(key,decision)) return true;
    const item=this.pending.find(p=>p.approval?.room===room && p.approval.view.requestKey===key);
    if(decision==="session" && !item?.approval?.view.sessionLabel)return false;
    return item?.approval?.decide?.(decision) ?? false;
  }

  private approval(name: string, approval: Approval, control: MailroomWorkerControl, room: Mailroom, taskId: string, onceOnly=false, localWorkspace?:string): ReturnType<TurnHandlers["onApproval"]> {
    return this.decision("Waiting for tool approval", control,
      (handlers) => handlers.onApproval(approval, name, room,{signal:control.signal,onceOnly,localWorkspace}), "cancel", { room, view: { agent: "worker:" + name, tool: approval.tool, sessionLabel:boardSessionLabel(approval.tool,onceOnly), taskId,requestKey:approval.session_id+"/"+approval.id,summary:approval.tool,reviewReason:approval.reviewReason,arguments:approval.arguments } });
  }

  private question(name: string, question: Question, control: MailroomWorkerControl): ReturnType<TurnHandlers["onQuestion"]> {
    return this.decision("Waiting for an answer", control,
      (handlers) => handlers.onQuestion(question, name), { cancel: true });
  }

  private decision<T>(label: string, control: MailroomWorkerControl, run: (handlers: TurnHandlers) => Promise<T>, cancel: T, approval?: PendingDecision["approval"]): Promise<T> {
    if (control.signal.aborted) return Promise.resolve(cancel);
    return new Promise<T>((resolve, reject) => {
      const settle = () => {
        const index = this.pending.indexOf(pending);
        if (index >= 0) this.pending.splice(index, 1);
        control.signal.removeEventListener("abort", stop);
        control.waiting();
      };
      const stop = () => { settle(); resolve(cancel); };
      const pending: PendingDecision = {
        approval,
        answer: async (handlers) => {
          try { resolve(await run(handlers)); }
          catch (error) { reject(error); }
          finally { settle(); }
        },
      };
      if(approval)approval.decide=decision=>{
        if(!this.pending.includes(pending))return false;
        settle();resolve(decision as T);return true;
      };
      this.pending.push(pending);
      control.signal.addEventListener("abort", stop, { once: true });
      control.waiting(label);
      this.onWaiting?.();
    });
  }

  async answerWaiting(handlers: TurnHandlers): Promise<void> {
    while (this.pending[0]) await this.pending[0].answer(handlers);
  }

  async close(): Promise<void> {
    this.previews.close();
    this.onWaiting = undefined;
    this.onBoardAttention = undefined;
    for (const {window} of this.pairings.values()) window.stop();
    for (const board of this.boards.values()) board.pauseDispatch();
    for (const invites of this.invitations.values()) for (const { worker } of invites.values()) worker.revoke();
    for (const unsubscribe of this.boardSubscriptions.values()) unsubscribe();
    try {
      await Promise.all([...this.rooms].map((room) => room.close()));
    } finally {
      const outcomes = await Promise.allSettled(this.workers.map(async (worker) => {
        const launch = await worker.runtime;
        if (launch && !launch.shared) await launch.engine.close();
      }));
      await this.mcp?.close();
      this.connectors?.close();
      this.rooms.clear();
      this.leadRooms.clear();
      for (const board of this.boards.values()) board.close();
      this.boards.clear();
      this.rosters.clear();
      this.invitations.clear();
      this.gitRefs.clear();
      this.roomChoices.clear();
      this.boardSubscriptions.clear();
      for (const worker of this.workers) worker.rooms.clear();
      const failed = outcomes.find((outcome) => outcome.status === "rejected");
      if (failed) throw failed.reason;
    }
  }
}
