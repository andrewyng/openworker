import {parseFeedback, feedbackNote, type ArtifactFeedback} from "./artifact-feedback.js";
import type { Delivery, TeamPreviews } from "./team-preview.js";
import { MockPreviews } from "./mock-previews.js";
import { parseLimits, type ModelLimits } from "./model-limits.js";
import type { TeamStaffing } from "./team-personas.js";
import { dirname, join } from "node:path";
import { loadTemplates } from "./procedure-store.js";
import { loadLeadPreferences, saveLeadPreferences } from "./lead-preferences-store.js";
import { initializeLeadMemory } from "./lead-memory.js";
import { verificationChoices } from "./lead-preferences.js";
import { codingWorkflow } from "./operating-guide.js";
import { addNotice, taskEvidence, type ReviewScope, type ReviewState } from "./review-context.js";
import { completionChoice, completionError, reconcileParents, unfinishedSubtasks, validateParent } from "./subtasks.js";
import type { SessionMemory } from "@openworkerai/harness-sdk";
import { needsCompaction, applyMilestone, milestoneTools, type Milestone } from "./milestones.js";
import { strategies, isStrategy, type Strategy, describeProcedure, validProfile, type Procedure, type Templates } from "./procedures.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { HistoryItem, Json, Mailroom, MailroomTask, ToolContext } from "@openworkerai/harness-sdk";
import { UsageError, writeJsonAtomic } from "./config.js";
import { requiresInput, type HumanRequest } from "./ticket-questions.js";
import type { TraceTurn } from "./trace.js";
import { DenialWatches, type TicketWatch } from "./denial-watch.js";
import { AttemptJournal, counts } from "./attempt-journal.js";
import { artifactBytes, artifactMediaType, maxArtifactBytes, type TicketArtifact } from "./ticket-artifacts.js";
import type { CodeSubmission } from "./git-team.js";

export const workStatuses = ["backlog", "assigned", "running", "blocked", "needs_check", "review", "done", "cancelled"] as const;
export type WorkStatus = typeof workStatuses[number];
export type WorkRole = "lead" | "worker" | "viewer";
export type Writer = "operator" | "lead" | "worker" | "board" | "unknown";
export type TicketEdit = {
  field:"title"|"description"|"criteria"|"handoff"|"report"|"reviewNote"|"discussion"|"comment";
  writer:Writer; actor?:string; revision:number; text:string;
};
export type WorkActor = { role: "lead" } | { role: "viewer" } | { role: "worker"; name: string; taskId: string };
type Provenance = Pick<ToolContext, "sessionId" | "turnId" | "callId">;

const reportOutcomes = ["ready_for_review", "verification_passed", "implementation_changes_required", "blocked"] as const;
type ReportOutcome = typeof reportOutcomes[number];
type WorkReport = {
  outcome: "blocked" | "review";
  evidence: string;
  verdict?: ReportOutcome;
  summary?: string;
  details?: string;
  commit?: string;
  git?: NonNullable<WorkItem["pushed"]>;
};

type TicketPlan = { turn:string; markdown:string; version:number; attachedAt:string };
export type WorkItem = {
  artifactFeedback?: ArtifactFeedback[];
  plans?: TicketPlan[];
  planRef?: {ticket:string; version:number};
  attachedPlan?: TicketPlan & {ticket:string};
  humanTask?: boolean;
  humanRequest?: HumanRequest;
  humanHistory?: (HumanRequest & {outcome:string; note:string; answeredAt:string})[];
  milestones?: Milestone[];
  milestoneSequence?: number;
  authors?: Partial<Record<TicketEdit["field"],Writer>>;
  edits?: TicketEdit[];
  createdInTurn?:string;
  requestRef?:string;
  operatorNotes?:string[];
  strategy?: Strategy;
  implementationOwner?: string;
  procedure?: Procedure;
  owners?: {builder:string; reviewer:string; closer:string};
  closes?: string;
  stageBase?: string;
  comments?: {kind:string; actor:string; branch:string; commit:string; repository:string; text:string; at:string}[];
  discussion?: { actor: string; text: string; at: string; assignmentRef?:string }[];
  pushed?: {repository:string;branch:string;commit:string};

  id: string;
  revision: number;
  title: string;
  description: string;
  criteria: string;
  dependencies: string[];
  parentId?: string;
  autoCompleteOnSubtasksDone?: boolean;
  completionSetBy?: "operator" | "lead";
  autoCompleted?: boolean;
  subtaskGroup?: boolean;
  subtasks?: { id:string; status:WorkStatus }[];
  verifies?: string;
  replaces?: {id:string;revision:number;commit:string};
  supersededBy?: string;
  checkout?: "existing" | "fresh";
  submission?: CodeSubmission;
  verification?: { source: string; sourceTaskId?: string; commit?: string; builder?: string; observed?: { head: string; dirty: boolean } };
  integrated?: { branch: string; commit: string; submission?: string };
  workerSession?: string;
  continuation?: {workspaceRef:string; base:string; owner:string; runtime:string; resuming?:boolean};
  canResume?: boolean;
  runtimeManagedContext?: boolean;
  resolution?: { workspaceRef:string; feature:CodeSubmission; target:string; files:string[]; checks:string[] };
  integrationUncertain?: string;
  status: WorkStatus;
  assignee?: string;
  role?: string;
  execution?: { limits?:ModelLimits; runtime: string; model?: string; source: "mapped" | "default" | "named" | "joined" };
  triage?: "pending" | "delivered";
  handoff?: string;
  muteChannels?: boolean;
  taskId?: string;
  assignmentRef?: string;
  assignedBy?: Provenance;
  report?: WorkReport;
  result?: string;
  reviewNote?: string;
  decisions?: ReviewDecision[];
  reviews?: { card: string; reviewer?: string; builder?: string; commit?: string; observed?: { head: string; dirty: boolean }; current: boolean }[];
};

type ReviewDecision = Pick<WorkItem, "assignee" | "report" | "result" | "submission" | "pushed" | "verification" | "integrated" | "taskId"> & {
  revision: number;
  outcome: "accept" | "reopen";
  from: WorkStatus;
  note: string;
  previousNote?: string;
  at: string;
};

type JoinedMembers = Record<string, { online: boolean; membership?: string; runtime?: string; model?: string }>;
export type AgentMessage = {
  writer?:"operator";
  source?:"CLI";
  attachment?:{id:string;filename:string;mediaType:string;bytes:number};
  id: string; agent: string; text: string; time: string; task?: string; assignment?: string;
  receipt?: string; delivery?: "turn" | "assignment" | "tool" | "steering";
};
export type LeadBoardChange = { turn?:string; tool?:string; callId?:string; time:string; action:string; card:string; title:string; assignmentRef?:string; decisionRevision?:number };
export type WorkerAssignment = {
  ref: string;
  card: string;
  title: string;
  worker: string;
  time: string;
  sandbox?: { id: string; name: string; gateway: string; gatewayWorkspace: string };
  beforeStart?: { time: string; status: "cancelled" | "blocked" | "backlog" };
  updates?: { time: string; kind: "report" | "submission"; text: string; report?: WorkReport }[];
};
export type WorkerApprovalMode = "ask" | "auto-approve";
export type WorkerControl = {
  approvalMode?:WorkerApprovalMode;
  approvalChanges?:{mode:WorkerApprovalMode;time:string}[];
  limits?:ModelLimits;
  availability: "active" | "draining" | "paused";
  revision: number;
  model?: string;
  message?: string;
};
export type WorkSnapshot = { preview?:Delivery; roleLimits?:Record<string,ModelLimits>; roleModels?:Record<string,string>; workerControls?:Record<string,WorkerControl>; staffing?:TeamStaffing; artifacts?: TicketArtifact[]; screenshotActivity?: ReturnType<AttemptJournal["screenshotActivity"]>; sandboxTeam?: boolean; denialWatches?: Record<string,TicketWatch>; templates?: Templates; published?: Procedure; procedureRequested?: string; assignments?: WorkerAssignment[]; videos?:ReturnType<AttemptJournal["ticketVideos"]>; leadActivity?:LeadBoardChange[]; screenshots?:ReturnType<AttemptJournal["ticketImages"]>; rooms?: ReturnType<AttemptJournal["rooms"]>; agentMessages?: AgentMessage[]; telemetry?: ReturnType<AttemptJournal["snapshot"]>; channels?: ReturnType<AttemptJournal["history"]>; routingRoles?: string[]; members?: JoinedMembers; items: WorkItem[]; roles: Record<string, string>; updateBatchSeconds?: number; error?: string };
export type WorkNotice = { id: string; itemId?: string; itemIds?:string[]; text: string; userMessage?: boolean };
type BrowserReceipt = { fingerprint: string; id: string; revision: number };
type MergeDecision = {
  key: string; session: string; turn: string; card: string; revision: number; sha: string;
  status: "pending" | "allowed" | "denied" | "consumed" | "uncertain";
};
type WorkState = { roleLimits?:Record<string,ModelLimits>; roleModels?:Record<string,string>; workerControls?:Record<string,WorkerControl>; recoveredTurn?: string; mergeDecisions?: MergeDecision[]; published?: Procedure; procedureRequested?: string; assignments?: WorkerAssignment[]; leadActivity?:LeadBoardChange[]; agentMessages?: AgentMessage[]; browserReceipts?: Record<string, BrowserReceipt>; version: 1; items: WorkItem[]; notices: WorkNotice[]; operations: Record<string, string>;
  operatorProcedure?: boolean;
  reviewState?: ReviewState;
  routineNotices?: WorkNotice[]; routineDueAt?: number; snoozedUntil?: number; snoozeOperation?: string; updateBatchSeconds?: number };
const defaultBatchSeconds = 5;
const isRoutineBatch = (notice: WorkNotice) => notice.id.startsWith("board-batch-");
const saveError = "Could not save the Work board. Reopen the session after checking local storage.";
const activeStatuses = new Set(["queued", "running", "waiting"]);
const unconfirmed = "The worker outcome could not be confirmed. Check its sandbox before resolving or reassigning this work.";

const channelName = { type: "string", description: "Lowercase channel name (for example handoffs)." };
const muteChoice = { type: "boolean", description: "Ask the worker to mute ordinary channel updates during this assignment." };
const ticketDescription = { type: "string", description: "Markdown. Start with the goal and context in plain English. Put task-specific methods or constraints under Technical details. Use blank lines between paragraphs." };
export const workTools = {
  ...milestoneTools,
  request_input: {
    roles:["lead","worker"], description:"Ask one concise question on a ticket. Required decisions pause that ticket only. For a reversible preference set blocking=false and defaultAnswer. Continue with that assumption if the answer is pending. Reviews always require explicit sign-off. No reply authorizes tools.",
    properties:{id:{type:"string"},revision:{type:"integer"},kind:{type:"string",enum:["question","review"]},prompt:{type:"string"},
      recommended:{type:"integer",minimum:0,description:"Zero-based index of the recommended choice, if any."},
      blocking:{type:"boolean",description:"Defaults to true. Use false only for reversible preferences."},
      defaultAnswer:{type:"string",description:"The safe assumption while an advisory question is pending."},
      choices:{type:"array",items:{type:"string"},maxItems:5,description:"Optional short suggested answers to a question. Free text remains available."}},
    required:["id","revision","kind","prompt"],
  },
  share_screenshot: {roles:["lead","worker"],description:"Post one of your captured Board screenshots to a channel or conversation with a short message.",properties:{channel:channelName,screenshot:{type:"string"},text:{type:"string"}},required:["channel","screenshot","text"]},
  list_conversations: { roles:["lead","worker"], description:"List team agents, public channels, and your own DM and group IDs. Use read_channel and post_channel with an ID.",properties:{},required:[] },
  open_conversation: { roles:["lead","worker"], description:"Open a DM with one other agent or a named group with selected teammates. Use the returned id as channel in read_channel and post_channel. The operator can observe.",properties:{members:{type:"array",items:{type:"string"}},title:{type:"string"}},required:["members"] },
  react: { roles:["lead","worker"], description:"Cheer a post in a conversation you belong to with a thumbs-up, heart or celebration.",properties:{channel:channelName, post:{type:"integer"},emoji:{type:"string",enum:["👍","❤️","🎉"]}},required:["channel","post","emoji"] },
  post_channel: { roles: ["lead","worker"], description: "Post a short update to a shared team channel.", properties: {channel:channelName,text:{type:"string"}}, required:["channel","text"] },
  read_channel: { roles: ["lead","worker"], description: "Read channel history, including posts while muted. Use before for older posts.", properties:{channel:channelName,before:{type:"integer"}}, required:["channel"] },
  mute_channel: { roles:["worker"], description:"Mute automatic updates for this attempt. Omit channel to mute all channels.", properties:{channel:channelName}, required:[] },
  unmute_channel: { roles:["worker"], description:"Release this attempt's mute and receive a catch-up count. Use the same channel selection as mute_channel.", properties:{channel:channelName}, required:[] },
  read_attachment:{roles:["lead","worker"],description:"Open an attachment from a user message or an annotated review addressed to you. Supply the message ID from the handoff.",properties:{message:{type:"string"}},required:["message"]},
  upload_artifact: {
    roles: ["worker", "lead"], description: "Attach one file to a ticket and return its artifact ID. For visual mocks send self-contained interactive HTML via html with a .html filename. Use data_base64 for other files. Use ![caption](artifact:ID) in reports or comments to display an image, or [label](artifact:ID) to link a file.",
    properties: { id: { type: "string" }, filename: { type: "string" }, caption: { type: "string" },
      html:{type:"string",description:"Complete UTF-8 HTML mock with inline CSS and scripts. No external resources or browser storage."},
      data_base64: { type: "string", description: "Standard base64 file contents, up to 1 MiB decoded." } },
    required: ["id", "filename"],
  },
  comment: { roles:["worker","lead"], description:"Post a ticket update. Read the current revision first. The response includes the new ticket revision. Use work.report for a handoff.", properties:{id:{type:"string"},expected_ticket_revision:{type:"integer",minimum:1},revision:{type:"integer"},kind:{type:"string",enum:["pushed","verified","changes_requested","blocked"]},repository:{type:"string"},branch:{type:"string"},commit:{type:"string"},text:{type:"string"}},required:["id","text"] },
  choose_procedure: {roles:["lead"],description:"Ask the operator to select and publish a team operating procedure from Board Settings or /settings.", properties:{},required:[]},
  snooze_updates: { roles:["lead"], description:"Pause routine Work board updates for up to five minutes. During an active snooze, another call keeps the existing end time. User messages, triage, and approvals remain immediate.", properties:{seconds:{type:"integer",minimum:1,maximum:300}}, required:["seconds"] },
  resume_updates: { roles:["lead"], description:"End an active snooze early and deliver queued routine Board updates together.", properties:{}, required:[] },
  report_usage: { roles:["worker"], description:"For independently joined clients only. Report a measured call delta (default), or ordered session counters with kind baseline at claim and cumulative thereafter. Keep event IDs stable across retries. Input includes cache.", properties:{kind:{type:"string",enum:["delta","baseline","cumulative"]},session:{type:"string"},turn:{type:"string"},event:{type:"string"},input:{type:"integer"},output:{type:"integer"},cached:{type:"integer"}},required:["session","event","input","output"] },
  list: { roles: ["lead", "worker", "viewer"], description: "List Work board cards and team roles.", properties: {}, required: [] },
  get: { roles: ["lead", "worker", "viewer"], description: "Read a ticket. Supply its known ticket revision to skip returning the ticket when unchanged. Use zero or omit it for a full read.", properties: { id: { type: "string" }, known_ticket_revision: {type:"integer",minimum:0} }, required: ["id"] },
  create: {
    roles: ["lead"], description: "Create a backlog card with acceptance criteria and optional dependencies. Use assign to start it.",
    properties: { mute_channels: muteChoice, role: { type: "string" }, title: { type: "string" }, description: ticketDescription, criteria: { type: "string" }, dependencies: { type: "array", items: { type: "string" } },
      strategy: {type:"string",enum:Object.keys(strategies),description:"Use single when the user wants one agent. Omit to inherit."},
      parentId: {type:"string", description:"Open parent ticket ID for a subtask. Assign each child separately."},
      autoCompleteOnSubtasksDone: completionChoice },
    required: ["title", "criteria"],
  },
  set_completion: {
    roles: ["lead"], description: "Change automatic completion of an open parent unless the operator has already set it.",
    properties: { id:{type:"string"}, revision:{type:"integer"}, autoCompleteOnSubtasksDone:completionChoice },
    required: ["id","revision","autoCompleteOnSubtasksDone"],
  },
  close_attempt: {roles:["lead"],description:"Create a merge and close assignment for the closer named on a reviewed ticket.",properties:{source:{type:"string"},title:{type:"string"},criteria:{type:"string"}},required:["source","title","criteria"]},
  verify: {
    roles: ["lead"], description: "Link a review to a source. For a blocked check, retry with work.assign on its existing ID. Only if a separate replacement is needed, pass replaces and copy its exact criteria and description.",
    properties: { checkout: { type: "string", enum: ["existing", "fresh"], description: "Git workspace preparation. By default a returning builder reuses its workspace and other reviewers receive their own checkout." }, mute_channels: muteChoice, role: { type: "string" }, source: { type: "string" }, title: { type: "string" }, criteria: { type: "string" },
      replaces: {type:"string",description:"Blocked verification ticket ID on this same submission."},
      description: { type: "string", description: "Markdown. Open with what the verifier should confirm in plain English. Under Technical details, put checkout and commit information, then list each check as a separate bullet." } },
    required: ["source", "title", "criteria"],
  },
  assign: {
    roles: ["lead"], description: "Assign a card using its role mapping, choose a configured role for triage, or explicitly select a named worker. Use worker You only for a separate human task. Agent work starts when dependencies are accepted and the worker is free.",
    properties: { mute_channels:muteChoice, id: { type: "string" }, revision: { type: "integer" }, worker: { type: "string" }, role: { type: "string" } },
    required: ["id", "revision"],
  },
  review: {
    roles: ["lead"], description: "Accept work after checking its criteria, or reopen it with a note. For unconfirmed work, first inspect and resolve its Mailroom task.",
    properties: { id: { type: "string" }, revision: { type: "integer" }, outcome: { type: "string", enum: ["accept", "reopen"] }, note: { type: "string" } },
    required: ["id", "revision", "outcome", "note"],
  },
  recover_submission: {
    roles: ["lead"], description: "Restore a blocked implementation to review after a missing report or a report-only retry. Inspect and test the exact retained commit first. Supply the checks and observed results. Normal review and integration rules still apply.",
    properties: { id: { type: "string" }, revision: { type: "integer" }, commit: { type: "string" }, evidence: { type: "string", maxLength: 4000 } },
    required: ["id", "revision", "commit", "evidence"],
  },
  cancel: {
    roles: ["lead"], description: "Cancel a card whose worker is not running. Active workers can be stopped from the terminal.",
    properties: { id: { type: "string" }, revision: { type: "integer" } },
    required: ["id", "revision"],
  },
  report: {
    roles: ["worker", "lead"], description: "Report the official outcome of your active assignment, then finish your turn. Supply expected_ticket_revision and a short summary. Put findings and artifact links in details. Include the full tested commit for a Git verification. For GitHub handoffs supply git with the repository, branch and full commit.",
    properties: {
      id: { type: "string" }, expected_ticket_revision: { type: "integer", minimum:1 },
      outcome: { type: "string", enum: [...reportOutcomes, "review"] },
      summary: { type: "string", maxLength: 300 }, details: { type: "string", maxLength: 4000, description: "Markdown paragraphs and lists. Reference ticket artifacts with artifact:ID links." },
      commit: { type: "string", description: "Full SHA actually tested in a verification." },
      git: { type: "object", properties: { repository:{type:"string"}, branch:{type:"string"}, commit:{type:"string"} },
        required:["repository","branch","commit"], additionalProperties:false },
      revision: { type: "integer" }, evidence: { type: "string" },
    },
    required: ["id", "outcome"],
  },
} satisfies Record<string, { roles: WorkRole[]; description: string; properties: Json; required: string[] }>;
export type WorkTool = keyof typeof workTools;

export function boardToolNames(role: WorkRole): WorkTool[] {
  return (Object.keys(workTools) as WorkTool[]).filter((name) => (workTools[name].roles as WorkRole[]).includes(role));
}

function readState(path: string): WorkState {
  try {
    const state = JSON.parse(readFileSync(path, "utf8")) as WorkState;
    if (state.version !== 1 || !Array.isArray(state.items) || !Array.isArray(state.notices) || !state.operations
      || !state.items.every((item) => item && /^work-[1-9]\d*$/.test(item.id) && Number.isSafeInteger(item.revision)
        && typeof item.title === "string" && typeof item.description === "string" && typeof item.criteria === "string"
        && Array.isArray(item.dependencies) && workStatuses.includes(item.status))
      || (state.workerControls!==undefined && (!state.workerControls || typeof state.workerControls!=="object" || Array.isArray(state.workerControls) ||
        !Object.values(state.workerControls).every(c=>c && ["active","paused","draining"].includes(c.availability) &&
          Number.isSafeInteger(c.revision) && c.revision>0 && (c.model===undefined || typeof c.model==="string") &&
          (c.approvalMode===undefined || ["ask","auto-approve"].includes(c.approvalMode)) &&
          (c.approvalChanges===undefined || Array.isArray(c.approvalChanges) && c.approvalChanges.every(event=>event &&
            ["ask","auto-approve"].includes(event.mode) && typeof event.time==="string" && Number.isFinite(Date.parse(event.time)))) &&
          (c.message===undefined || typeof c.message==="string"))))
      || !state.notices.every((notice) => notice && typeof notice.id === "string" && typeof notice.text === "string"))
      throw new Error("Invalid board journal.");
    // Parent links only point to earlier cards. Reject corrupt graphs rather
    // than propagating completion through a missing parent or a cycle.
    const earlier = new Map<string, WorkItem>();
    for (const item of state.items) {
      const parent = item.parentId === undefined ? undefined : earlier.get(item.parentId);
      if ((item.parentId !== undefined && (!parent || parent.verifies || item.verifies)) ||
          (item.autoCompleteOnSubtasksDone !== undefined && typeof item.autoCompleteOnSubtasksDone !== "boolean") ||
          (item.completionSetBy !== undefined && !["operator","lead"].includes(item.completionSetBy)) ||
          (item.subtaskGroup !== undefined && typeof item.subtaskGroup !== "boolean") ||
          (item.autoCompleted !== undefined && typeof item.autoCompleted !== "boolean"))
        throw new Error("Invalid subtask state.");
      earlier.set(item.id,item);
    }
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, items: [], notices: [], operations: {} };
    throw new UsageError("Could not read this session's Work board. Its journal has been preserved.");
  }
}

function shortText(value: Json | undefined, max: number): string | undefined {
  return typeof value === "string" && value.trim() && Buffer.byteLength(value.trim()) <= max ? value.trim() : undefined;
}

function canResume(item: WorkItem) {
  return !!item.continuation && (item.strategy==="single" || !!item.milestones?.length) &&
    !item.verifies && !item.resolution && !item.submission && !item.pushed && !item.integrated &&
    (item.status==="blocked" || item.status==="needs_check");
}

function publicItem(item: WorkItem): WorkItem {
  const { plans: _plans, continuation: _continuation, assignedBy: _assignedBy, assignmentRef: _reference, workerSession: _workerSession,
    edits: _edits, createdInTurn: _turn, requestRef:_request, operatorNotes:_notes, ...view } = item;
  return {...view,...(canResume(item) ? {canResume:true} : {}),authors:item.authors ?? {title:"unknown",description:"unknown",criteria:"unknown"}};
}

// The authenticated entry point supplies the writer. Text and tool arguments
// never choose their own provenance. Keep historical text out of public snapshots.
function recordEdits(old:WorkItem|undefined, next:WorkItem, writer:Writer): WorkItem {
  const edits:TicketEdit[]=[];
  const add=(field:TicketEdit["field"],text:string,by:Writer,actor?:string)=>{
    edits.push({field,text,writer:by,revision:next.revision,actor});
  };
  for (const field of ["title","description","criteria","handoff","reviewNote"] as const) {
    if (old?.[field]===next[field]) continue;
    if (old?.[field] && !old.authors?.[field])
      edits.push({field,text:old[field]!,writer:"unknown",revision:old.revision});
    add(field,next[field]??"",writer);
  }
  if (next.report && old?.report!==next.report) {
    const by=writer==="board" && next.assignee ? (next.assignee==="Lead"?"lead":"worker") : writer;
    add("report",next.report.evidence,by,by==="worker"?next.assignee:undefined);
  }
  for (const key of ["discussion","comments"] as const) {
    for (const note of next[key]?.slice(old?.[key]?.length??0)??[])
      add(key==="comments"?"comment":"discussion",note.text,note.actor==="Lead"?"lead":"worker",note.actor);
  }
  if (!edits.length) return next;
  const authors={...old?.authors};
  for (const edit of edits) authors[edit.field]=edit.writer;
  return {...next,authors,edits:[...old?.edits??[],...edits]};
}

function missingReport(result?: string) {
  return result === "The worker finished without a Board report." ||
    /^(Claude Code|Codex|claude|codex|openworker) exited without a Board report\.$/.test(result ?? "");
}

function recoverableSubmission(item: WorkItem): CodeSubmission | undefined {
  if (item.status !== "blocked" || item.verifies || item.closes || item.integrated || item.integrationUncertain ||
      item.resolution || item.pushed || item.procedure?.mode === 2) return;
  if (item.submission) return !item.report && missingReport(item.result) ? item.submission : undefined;
  // A report-only retry has a new assignment. Only the immediately preceding
  // failed handoff by the same builder can supply its missing commit.
  const previous = item.decisions?.at(-1);
  if (item.result === "Implementation ended without a submitted revision." &&
      item.report?.verdict === "ready_for_review" && !item.report.commit &&
      previous?.outcome === "reopen" && previous.from === "blocked" &&
      previous.assignee === item.assignee && !previous.report && !previous.integrated && missingReport(previous.result))
    return previous.submission;
}

function parseReportGit(value: Json | undefined): WorkItem["pushed"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const {repository, branch, commit} = value;
  if (typeof repository === "string" && /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repository) &&
      typeof branch === "string" && branch.length <= 240 && !branch.startsWith("-") && /^[^\s\x00-\x1f]+$/.test(branch) &&
      typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit)) return {repository, branch, commit};
}

export class WorkBoard {
  private previewOwner?: {session:string; previews:TeamPreviews};
  bindPreviews(session:string,previews:TeamPreviews) { this.previewOwner={session,previews}; }
  private delivery() {
    const owner=this.previewOwner;
    return owner?.previews.delivery(owner.session);
  }
  async controlPreview(card:string,session:string,id:unknown,action:unknown) {
    const owner=this.previewOwner;
    const preview=this.delivery();
    if(!owner || owner.session!==session || !preview || preview.id!==id ||
      !this.state.items.some(c=>c.id===card && c.integrated?.commit===preview.commit) ||
      (action!=="stop" && action!=="restart"))return false;
    return owner.previews.control(session,preview.id,action);
  }
  readonly mocks = new MockPreviews(id=>this.journal.artifact(id)?.body);
  async restoreMocks() {
    await Promise.all(this.journal.ticketArtifacts().map(file=>this.mocks.publish(file)));
  }

  readonly journal: AttemptJournal;
  private readonly watches: DenialWatches;
  private readonly channelListeners = new Map<string,(text:string,id:string)=>Promise<{accepted:boolean;delivered:boolean}>|undefined>();
  private state: WorkState;
  private readonly unsubscribe: () => void;
  private closed = false;
  private scheduled = false;
  private paused = false;
  private failed = false;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private noticeTimerAt?: number;

  constructor(
    private readonly path: string,
    private readonly room: Mailroom,
    private readonly roles: Record<string, string>,
    private readonly canStart: (worker: string) => boolean,
    private readonly attention: () => void,
    private readonly git = false,
    private readonly route?: (item: WorkItem, worker?: string) => Pick<WorkItem, "assignee" | "execution">,
    private readonly members?: () => JoinedMembers,
    private readonly routingRoles: string[] = [],
    initializeProcedure = false,
    private readonly resolveOwners?: (item:WorkItem,named?:string)=>NonNullable<WorkItem["owners"]>,
    private readonly procedureDirectory=dirname(path),
    private readonly leadSandbox?: WorkerAssignment["sandbox"],
    private readonly staffing?:()=>TeamStaffing,
    private readonly starterEvidence = false,
  ) {
    const fresh=!existsSync(path);
    this.state = readState(path);
    if (fresh && initializeProcedure) {
      const templates=this.templates();
      const profile=templates.profiles[templates.defaultMode]!;
      this.state.operatorProcedure = templates.revision > 0;
      this.state.published=starterEvidence && templates.revision===0 && profile.mode===0 ? {...profile,reviewer:"Implementer evidence"} : profile;
      writeJsonAtomic(this.path,this.state);
    }
    this.journal = new AttemptJournal(path);
    this.watches = new DenialWatches(this.journal.denialWatches(), (card,watch)=>this.journal.saveDenialWatch(card,watch));
    this.syncWatches();
    let lastMessage=0;
    const importMail=()=>{
      for(const message of room.snapshot().messages) {
        if(message.id<=lastMessage)continue;
        if(message.kind==="message")this.journal.importDirect(message);
        lastMessage=message.id;
      }
    };
    importMail();
    this.unsubscribe = room.subscribe(() => {this.schedule();importMail();});
    this.schedule();
    this.armNoticeTimer();
  }

  private get templatesPath():string { return join(this.procedureDirectory,"operating-procedures.json"); }
  private get leadPreferencesPath(): string { return join(this.procedureDirectory, "lead-preferences.json"); }
  private memory?: SessionMemory;
  get leadMemory() { return this.memory; }
  async bindLeadMemory(memory: SessionMemory) {
    await initializeLeadMemory(memory, this.leadPreferencesPath);
    this.memory = memory;
    await this.refreshVerification();
    // Expose the editable default even before the first coding assignment.
    if(this.usesStarterReview && this.verification===undefined){
      try {
        await memory.create({key:"verification",summary:"Verification strategy",content:verificationChoices[0],alwaysInclude:true});
      } catch(error) {
        await this.refreshVerification();
        if(this.verification===undefined)throw error;
      }
      await this.refreshVerification();
    }
  }

  private verification?: string;
  provisionVerifier?: () => void;

  private get usesStarterReview() {
    return this.starterEvidence && this.state.published?.reviewer === "Implementer evidence" &&
      this.state.published.mode === 0 && !(this.state.operatorProcedure ?? (this.templates().revision > 0));
  }

  async refreshVerification(): Promise<void> {
    if (!this.memory || !this.usesStarterReview) return;
    const entry = (await this.memory.list()).entries.find(item => item.key === "verification");
    this.verification = entry ? (entry.alwaysInclude ? entry.content : "") : undefined;
    if (this.verification === verificationChoices[1]) this.provisionVerifier?.();
  }

  async beforeCoding(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await this.refreshVerification();
    signal.throwIfAborted();
  }

  get verificationStrategy() { return this.usesStarterReview ? this.verification : undefined; }
  get pendingProcedureChoice(){return this.state.procedureRequested}
  get publishedProcedure() {
    const published = this.state.published;
    return published && this.verificationStrategy === verificationChoices[1]
      ? { ...published, reviewer:"Fresh agent" } : published;
  }
  templates():Templates { return loadTemplates(this.templatesPath); }
  leadPreferences() { return loadLeadPreferences(this.leadPreferencesPath); }
  saveLeadPreferences(args: Record<string, unknown>) { return saveLeadPreferences(this.leadPreferencesPath, args); }

  saveProcedure(args:Record<string,unknown>) {
    const templates=this.templates();
    if (templates.revision!==args.revision) return {status:409,body:{error:"Settings changed. Reload before saving."}};
    if (!validProfile(args.profile) || typeof args.makeDefault!=="boolean") return {status:400,body:{error:"Invalid procedure settings."}};
    templates.profiles[args.profile.mode]=args.profile;
    if (args.makeDefault) templates.defaultMode=args.profile.mode;
    templates.revision++;
    writeJsonAtomic(this.templatesPath,templates);
    return {status:200,body:{revision:templates.revision}};
  }

  dismissProcedure(request:unknown) {
    if(typeof request!=="string" || request!==this.state.procedureRequested)
      return {status:409,body:{error:"This selection was already answered."}};
    return this.commit({...this.state,procedureRequested:undefined})
      ? {status:200,body:{dismissed:true}} : {status:503,body:{error:saveError}};
  }

  publishProcedure(mode:unknown,revision:unknown, request?:unknown) {
    const templates=this.templates();
    if (revision!==templates.revision) return {status:409,body:{error:"Settings changed. Review the latest procedure."}};
    if(request!==undefined && request!==this.state.procedureRequested) return {status:409,body:{error:"This selection was already answered."}};
    const profile=typeof mode==="number" && templates.profiles[mode];
    if (!profile) return {status:400,body:{error:"Choose a procedure."}};
    const notice={id:"procedure-"+Date.now(),text:"The user published an operating procedure for new tickets. Existing tickets keep their assigned procedure."};
    if (!this.commit({...this.state,published:profile,operatorProcedure:true,procedureRequested:undefined,notices:[...this.state.notices,notice]})) return {status:503,body:{error:saveError}};
    this.attention();
    return {status:200,body:{mode}};
  }

  get needsLeadActivityRestore() { return this.state.leadActivity===undefined && this.state.items.length>0; }

  /** Join only confirmed changes to Lead tool calls from before the activity journal. */
  restoreLeadActivity(session:string,turns:TraceTurn[],history:HistoryItem[]) {
    if(!this.needsLeadActivityRestore)return;
    const outputs=new Map(history.flatMap(h=>h.type==="tool_result"?[[h.callId,h.output] as const]:[]));
    const activity:LeadBoardChange[]=[];
    for(const turn of turns)for(const event of turn.events){
      if(event.kind!=="tool" || event.detail!=="Finished" || !event.callId)continue;
      const tool=event.label.replace(/^work[._]+/,"");
      if(!["create","verify","assign","review","cancel","workspace.integrate"].includes(tool))continue;
      let receipt:WorkItem|undefined;
      try {
        const result=JSON.parse(outputs.get(event.callId) || "null");
        if(!result?.isError)receipt=result?.structuredContent?.item;
      } catch { /* Older sessions may retain only the Board idempotency receipt. */ }
      const key=createHash("sha256").update(JSON.stringify([session,turn.id,event.callId,tool])).digest("hex");
      const id=tool==="workspace.integrate"?receipt?.id:this.state.operations[key];
      const card=this.state.items.find(item=>item.id===id);
      if(!card || (tool==="workspace.integrate" && !receipt?.integrated))continue;
      const item=receipt?.id===card.id?receipt:undefined;
      const assignee=item?.assignee ?? (card.assignedBy?.callId===event.callId?card.assignee:undefined);
      const action=tool==="workspace.integrate" ? "Recorded integrated commit "+receipt!.integrated!.commit.slice(0,8)
        : tool==="assign" ? (assignee?"Assigned to "+assignee:"Assigned ticket")
        : tool==="review" ? (item?.status==="backlog"?"Reopened ticket":item?.status==="done"?(card.verifies?"Accepted review":"Closed ticket"):"Reviewed ticket")
        : tool==="verify"?"Created review":tool==="create"?"Created ticket":"Cancelled ticket";
      activity.push({time:event.time,turn:turn.id,callId:event.callId,tool:tool.startsWith("workspace.") ? tool : "work."+tool,action,card:card.id,title:item?.title ?? card.title,
        ...(tool === "review" && item ? {decisionRevision:item.revision} : {})});
    }
    if(activity.length)this.commit({...this.state,leadActivity:activity});
  }

  private view(item: WorkItem, actor: WorkActor): WorkItem {
    const view = publicItem(item);
    if(actor.role==="viewer" && item.plans)view.plans=item.plans;
    if (actor.role === "worker" || item.verifies) return view;
    const children = this.state.items.filter(child=>child.parentId===item.id);
    if (children.length) view.subtasks = children.map(({id,status})=>({id,status}));
    const reviews: NonNullable<WorkItem["reviews"]> = [];
    for (const card of this.state.items) {
      if (card.verifies !== item.id || card.closes) continue;
      const decisions = card.decisions ?? [];
      const accepted = decisions.filter((decision, index) =>
        decision.outcome === "accept" || (index === 0 && decision.from === "done"));
      // Boards saved before decision history retain the last accepted review on the card.
      const records = accepted.length || card.status !== "done" ? accepted : [card];
      for (const record of records) {
        const verification = record.verification;
        if (!verification || record.report?.outcome !== "review") continue;
        const sameCommit = verification.commit ? verification.commit === (item.pushed?.commit ?? item.submission?.commit)
          : !item.submission && !!verification.sourceTaskId && verification.sourceTaskId === item.taskId;
        reviews.push({ card: card.id, reviewer: record.assignee, commit: verification.commit, observed: verification.observed,
          builder: verification.builder ?? (sameCommit ? item.assignee : undefined),
          current: sameCommit && ["review", "done"].includes(item.status) && card.status === "done" && record === records.at(-1) });
      }
    }
    const uncertain = this.state.mergeDecisions?.find(r => r.status === "uncertain" && r.card === item.id &&
      r.revision === item.revision && r.sha === item.submission?.commit && !item.integrated);
    return {...view, reviews, ...(uncertain ? {integrationUncertain:uncertain.sha} : {})};

  }

  ticketReferences() {
    return this.state.items.filter(item => this.visible({role:"viewer"}, item)).map(({id,title}) => ({id,title}));
  }

  snapshot(actor: WorkActor = { role: "viewer" }): WorkSnapshot {
    return {
      items: this.state.items.filter((item) => this.visible(actor, item)).map(item => this.view(item, actor)),
      roles: { ...this.roles },roleModels:this.state.roleModels,roleLimits:this.state.roleLimits,
      ...(actor.role!=="worker" ? {workerControls:this.state.workerControls} : {}),
      ...(this.staffing && actor.role!=="worker" ? {staffing:this.staffing()} : {}),
      routingRoles: this.routingRoles,
      ...(this.members ? { members: this.members() } : {}),
      ...(this.failed ? { error: saveError } : {}),
    };
  }

  workspaceSnapshot(): WorkSnapshot {
    const tasks = new Map(this.room.snapshot().tasks.map(task => [task.assignmentRef, task.id]));
    const agentMessages = (this.state.agentMessages ?? []).map(message => {
      const receipt = message.assignment && tasks.get(message.assignment);
      return receipt ? {...message, delivery: "assignment" as const, receipt} : message;
    });
    return { ...this.snapshot(), preview:this.delivery(), sandboxTeam:!!this.leadSandbox, denialWatches:this.watches.tickets, templates:this.templates(),published:this.publishedProcedure,procedureRequested:this.state.procedureRequested, assignments:this.state.assignments, leadActivity:this.state.leadActivity ?? [], agentMessages, telemetry:this.journal.snapshot(), channels:this.journal.history(), rooms:this.journal.rooms(),screenshots:this.journal.ticketImages(),artifacts:this.journal.ticketArtifacts().map(file=>({...file,previewUrl:this.mocks.url(file.id)})),screenshotActivity:this.journal.screenshotActivity(),videos:this.journal.ticketVideos(),updateBatchSeconds:this.state.updateBatchSeconds ?? defaultBatchSeconds };
  }

  deliverPeerQuestions(){
    for (const ref of this.channelListeners.keys()) this.flushChannel(ref);
  }
  private postChannel(sender:string, channel:string, text:string, operation:string) {
    const post=this.journal.post(sender,channel,text,operation);
    this.deliverPeerQuestions();
    return post;
  }
  watchChannel(ref:string, listener:(text:string,id:string)=>Promise<{accepted:boolean;delivered:boolean}>|undefined) {
    this.channelListeners.set(ref,listener);
    return () => this.channelListeners.delete(ref);
  }
  flushChannel(ref:string) {
    const listener=this.channelListeners.get(ref);
    if (!listener || this.closed) return;
    for (const post of this.journal.pendingSteers(ref)) {
      const delivery=listener(`Team channel #${post.channel} · ${post.sender}: ${post.text}`, "channel-post-"+post.id);
      if (!delivery) return;
      this.journal.reserveSteer(ref,post.id);
      void delivery.then(receipt=>{
        if (!this.closed && (receipt.delivered || !receipt.accepted)) this.journal.settleSteer(ref,post.id,receipt.delivered);
      }).catch(()=>{ /* Unknown delivery is reconciled at attempt end. */ });
    }
  }
  private activeReview?:string;
  private saveScope(id:string,scope:ReviewScope,items=this.state.items) {
    const state=this.state.reviewState;
    const scopes={...state?.scopes,[id]:scope};
    // Retain only origins referenced by tickets and the currently resumable turn.
    const keep=new Set(this.state.items.map(item=>item.requestRef));
    for(const key of Object.keys(scopes))if(key!==id && !keep.has(key))delete scopes[key];
    if(!this.commit({...this.state,items,reviewState:{...state,scopes}}))throw new UsageError(saveError);
  }
  beginReviewScope(id:string,direct?:string) {
    this.activeReview=id;
    if(Object.hasOwn(this.state.reviewState?.scopes??{},id))return;
    const notice=this.state.notices.find(n=>n.id===id);
    const message=notice?.userMessage ? this.chatMessage(id.slice(5))?.text : direct;
    const tickets=[...new Set(message?.match(/@work-[1-9]\d*\b/g)?.map(s=>s.slice(1))??[])];
    const scope:ReviewScope={tickets,messages:[],delegated:direct===undefined && !notice?.userMessage,direct};
    this.saveScope(id,notice?addNotice(scope,notice):scope);
  }
  includeNotice(id:string,noticeId:string) {
    const notice=this.state.notices.find(n=>n.id===noticeId);
    const scope=this.state.reviewState?.scopes[id];
    if(!notice || !scope)return;
    const next=addNotice(scope,notice);
    // Carry a correction to subsequent handoffs only when this turn has one
    // unambiguous target. Never infer authorship from a ticket's free text.
    const message=notice.userMessage ? notice.id.slice(5) : undefined;
    const items=message && scope.tickets.length===1 ? this.state.items.map(item=>
      item.id===scope.tickets[0] ? {...item,operatorNotes:[...new Set([...(item.operatorNotes??[]),message])]} : item
    ) : this.state.items;
    this.saveScope(id,next,items);
  }
  recordIntegrationPath(path:string) {
    const state=this.state.reviewState;
    if(state && state.integration!==path && !this.commit({...this.state,reviewState:{...state,integration:path}}))
      throw new UsageError(saveError);
  }
  reviewEvidence(id:string,worker?:{name:string;taskId:string}) {
    const state=this.state.reviewState;
    const assigned=worker && this.assignment(worker.taskId);
    const scope=worker ? assigned && {tickets:[assigned.id],messages:[],delegated:true} : state?.scopes[id];
    if(!state || !scope || this.closed || this.failed)throw new UsageError("Task context unavailable");
    return taskEvidence(state,this.state.items,this.state.agentMessages??[],scope,worker);
  }
  get notice(): WorkNotice | undefined { return this.pendingNotices()[0]; }

  pendingNotices(): readonly WorkNotice[] {
    const immediate = this.state.notices.filter(notice=>!isRoutineBatch(notice));
    if ((this.state.snoozedUntil ?? 0) > Date.now()) return immediate;
    return [...immediate,...this.state.notices.filter(isRoutineBatch)];
  }

  setUpdateBatchSeconds(seconds: Json | undefined) {
    if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 0 || seconds > 60)
      return {status:400,body:{error:"Enter a whole number from 0 to 60 seconds."}};
    if (this.closed || !this.commit({...this.state,updateBatchSeconds:seconds}))
      return {status:503,body:{error:saveError}};
    return {status:200,body:{updateBatchSeconds:seconds}};
  }

  private armNoticeTimer(): void {
    const snooze = this.state.snoozedUntil ?? 0;
    const due = this.state.routineNotices?.length
      ? Math.max(this.state.routineDueAt ?? 0,snooze)
      : this.state.notices.some(isRoutineBatch) && snooze > Date.now() ? snooze : undefined;
    if (due === this.noticeTimerAt) return;
    clearTimeout(this.noticeTimer);
    this.noticeTimerAt = due;
    if (due === undefined || this.closed) return;
    this.noticeTimer = setTimeout(() => {
      this.noticeTimerAt = undefined;
      if (this.closed || this.failed) return;
      if (Date.now() < due) { this.armNoticeTimer(); return; }
      const notices = this.state.routineNotices;
      if (notices?.length) {
        const digest = createHash("sha256").update(JSON.stringify(notices.map(notice=>notice.id))).digest("hex").slice(0,24);
        const text = notices.length === 1 ? notices[0]!.text : "Board updates\n" + notices.map(notice=>"- "+notice.text).join("\n");
        const batch = {id:"board-batch-"+digest,text,itemIds:notices.flatMap(n=>n.itemId?[n.itemId]:[])};
        if (!this.commit({...this.state,notices:[...this.state.notices,batch],routineNotices:undefined,routineDueAt:undefined})) return;
      }
      this.attention();
    },Math.max(0,due-Date.now())).unref();
  }

  assignment(taskId: string): WorkItem | undefined {
    return this.state.items.find((item) => item.taskId === taskId && item.status === "running");
  }

  recordBoundary(taskId:string, stepId:string, outcome:"compacted"|"no_history") {
    const card = this.assignment(taskId);
    const step = card?.milestones?.find(m=>m.id===stepId);
    if (!card || !step?.completedAt || this.closed) throw new UsageError("The milestone assignment changed.");
    const milestones = card.milestones!.map(m=>m===step ? {...step,compacted:outcome} : m);
    if (!this.saveItem({...card,milestones,revision:card.revision+1},undefined,undefined,undefined,undefined,undefined,false,true))
      throw new UsageError(saveError);
  }

  // Only an advisory tool call briefly waits. Required decisions release the
  // Lead immediately while the ticket itself remains guarded.
  private readonly quickAnswers=new Map<string,(answer?:string)=>void>();
  private readonly workerAnswers=new Map<string,Promise<boolean>>();

  async executeTool(actor:WorkActor,name:WorkTool,args:Record<string,Json>,ctx?:Provenance & {signal?:AbortSignal}):Promise<Json> {
    ctx?.signal?.throwIfAborted();
    const output=this.execute(actor,name,args,ctx) as Record<string,Json>;
    if(name==="upload_artifact" && output.artifact){
      const url=await this.mocks.publish(output.artifact as TicketArtifact);
      if(url)return {...output,previewUrl:url,continuation:"Use [View mock](artifact:ID) with the returned artifactId in your review prompt and chat so the operator can annotate it."};
      if(/\.html?$/i.test(String(args.filename)))return {...output,previewError:"Mock saved but unavailable for preview. Do not claim a live URL."};
    }
    if(name!=="request_input" || output.blocking!==false || typeof output.questionId!=="string")return output;
    const key=output.questionId;
    const answer=await new Promise<string|undefined>(resolve=>{
      const abort=()=>finish();
      const finish=(note?:string)=>{
        clearTimeout(timer);
        this.quickAnswers.delete(key);
        ctx?.signal?.removeEventListener("abort",abort);
        resolve(note);
      };
      const timer=setTimeout(abort,3000);
      this.quickAnswers.set(key,finish);
      ctx?.signal?.addEventListener("abort",abort,{once:true});
      if(ctx?.signal?.aborted || this.closed)abort();
    });
    ctx?.signal?.throwIfAborted();
    const current=this.state.items.find(card=>card.id===args.id);
    if(!current || this.closed)return {error:"Ticket unavailable."};
    const refreshed={...output,item:publicItem(current),ticket_revision:current.revision};
    if(answer)return {...refreshed,status:"answered",answer,continuation:"Use the operator’s answer within the original scope."};
    if(current.humanRequest?.questionId!==key)return {...refreshed,status:"closed",continuation:"Recheck the ticket before continuing."};
    return refreshed;
  }

  // An accepted steer can be delivered on a later model step. Reconcile
  // its journal receipt before deciding whether to start another turn.
  markAnswerDelivered(id:string){
    if(this.workerAnswers.has(id))this.workerAnswers.set(id,Promise.resolve(true));
  }

  async needsWorkerFollowUp(reply:HumanRequest){
    if(!reply.questionId)return true;
    const delivery=this.workerAnswers.get(reply.questionId);
    if(!delivery)return true;
    this.workerAnswers.delete(reply.questionId);
    return !(await delivery);
  }

  private readonly inputWaiters = new Map<string,()=>void>();

  // A waiting worker retains its Mailroom assignment. A stopped attempt must
  // never receive an answer intended for a later attempt on the same ticket.
  async waitForOperator(taskId:string,signal:AbortSignal) {
    signal.throwIfAborted();
    if (!requiresInput(this.assignment(taskId))) return;
    await new Promise<void>(resolve=>{
      const wake=()=>{
        this.inputWaiters.delete(taskId);
        signal.removeEventListener("abort",wake);
        resolve();
      };
      this.inputWaiters.set(taskId,wake);
      signal.addEventListener("abort",wake,{once:true});
    });
    signal.throwIfAborted();
    if (this.closed || !this.assignment(taskId)) throw new UsageError("The assignment ended.");
  }

  // Only an explicit operator action can save a completed Lead response.
  // Keep older revisions available to the Board and pin dispatched work.
  attachPlan(id:string, revision:number, turn:TraceTurn|undefined) {
    const card=this.state.items.find(c=>c.id===id);
    if(!card || this.closed || this.failed)throw new UsageError("This ticket is unavailable.");
    const markdown=turn?.result?.trim();
    if(!turn || turn.status!=="completed" || !markdown)throw new UsageError("Choose a completed Lead reply.");
    if(Buffer.byteLength(markdown)>32000)throw new UsageError("Ask for a shorter proposal (up to 32,000 bytes).");
    const plans=card.plans ?? [];
    const latest=plans.at(-1);
    if(latest?.turn===turn.id)return {id,version:latest.version};
    const openGroup=card.subtaskGroup && (card.status==="running" || card.status==="review");
    if(card.revision!==revision || (card.status!=="backlog" && !openGroup))
      throw new UsageError("Choose a current backlog ticket or open parent before attaching a plan.");
    const plan={turn:turn.id,markdown,version:plans.length+1,attachedAt:new Date().toISOString()};
    const next={...card,revision:revision+1,plans:[...plans,plan]};
    if(!this.saveItem(next,undefined,undefined,undefined,undefined,
      {action:"Attached plan v"+plan.version,tool:"operator.plan"},false,true))throw new UsageError(saveError);
    return {id,version:plan.version};
  }

  private selectedPlan(item:WorkItem) {
    if(item.planRef && item.status!=="backlog"){
      const {ticket,version}=item.planRef;
      const plan=this.state.items.find(c=>c.id===ticket)?.plans?.[version-1];
      return plan && {...plan,ticket};
    }
    if(item.assignmentRef && item.status!=="backlog")return;
    // A subtask can use its parent’s plan without a second attachment.
    let current:WorkItem|undefined=item;
    while(current){
      const plan=current.plans?.at(-1);
      if(plan)return {...plan,ticket:current.id};
      const parent:string|undefined=current.parentId;
      if(!parent)break;
      current=this.state.items.find(c=>c.id===parent);
    }
  }

  feedbackImage(id:string,actor?:WorkActor){
    if(actor?.role==="viewer")return;
    for(const item of this.state.items) {
      const match=item.artifactFeedback?.find(f=>f.imageId===id);
      if(!match)continue;
      if(actor?.role==="worker" && (match.taskId!==actor.taskId || this.assignment(actor.taskId)?.id!==item.id))return;
      return this.journal.chatBlob(id);
    }
  }

  // Only the operator TUI and write-authorized Board route may call this. There is no agent tool
  // for supplying a response or completing the operator’s work.
  respondAsOperator(id:string,args:Record<string,Json>) {
    const card=this.state.items.find(c=>c.id===id);
    const sameAdvisory=card?.humanRequest?.blocking===false && !!args.questionId && args.questionId===card.humanRequest.questionId;
    if (this.closed || this.failed || !card || (!sameAdvisory && card.revision!==args.revision) ||
        (args.questionId!==undefined && args.questionId!==card.humanRequest?.questionId))
      throw new UsageError("This ticket changed. Refresh it before responding.");
    let note=args.note===undefined || args.note==="" ? "" : shortText(args.note,4000);
    if (note===undefined) throw new UsageError("Enter a note up to 4000 bytes.");
    const next:WorkItem={...card,revision:card.revision+1};
    const request=card.humanRequest;
    const action=args.action;
    let label:string;
    let capture:{id:string;bytes:Buffer}|undefined;
    if(args.artifactId!==undefined){
      const {feedback,image}=parseFeedback(args,request?.taskId);
      const artifact=this.journal.ticketArtifacts().find(a=>a.card===id && a.id===feedback.artifactId);
      const screenshot=this.journal.ticketImages().find(a=>a.card===id && "art_"+a.id===feedback.artifactId);
      if(!artifact && !screenshot)throw new UsageError("This artifact is unavailable on this ticket.");
      if(request ? (request.kind!=="review" || !request.questionId || args.questionId!==request.questionId ||
          !request.prompt.includes("artifact:"+feedback.artifactId) || action==="comment") :
          (action!=="comment" || card.humanTask))
        throw new UsageError("This review changed. Reopen the ticket before responding.");
      if(image){
        feedback.imageId="feedback-"+randomUUID();
        capture={id:feedback.imageId,bytes:image};
      }
      note=feedbackNote(feedback,artifact?.filename ?? "Screenshot");
      next.artifactFeedback=[...card.artifactFeedback ?? [],feedback];
    }
    if (action==="comment" && args.artifactId!==undefined && !request) {
      next.discussion=[...card.discussion ?? [],{actor:"You",text:note,at:new Date().toISOString()}];
      label="You left artifact feedback";
    } else if (card.humanTask && card.status==="assigned" && card.assignee==="You") {
      if (action==="complete") {
        if (!card.dependencies.every(dep=>this.state.items.some(c=>c.id===dep && c.status==="done")))
          throw new UsageError("Finish the prerequisites first.");
        next.status="done";
        next.result=note || "Completed by the operator.";
        label="You completed the task";
      } else if (action==="return") {
        next.status="backlog";
        next.humanTask=undefined;
        next.assignee=undefined;
        if (note) next.discussion=[...card.discussion ?? [],{actor:"You",text:note,at:new Date().toISOString()}];
        label="You returned the task to Backlog";
      } else throw new UsageError("Choose Complete or Return to backlog.");
    } else if (request && (!request.taskId || this.assignment(request.taskId)===card)) {
      if (request.kind==="review" ? action!=="approve" && action!=="changes" : action!=="answer")
        throw new UsageError("Choose a response for this request.");
      if (action!=="approve" && !note) throw new UsageError("Enter an answer or describe the requested changes.");
      label=action==="approve" ? "You approved the review" : action==="changes" ? "You requested changes" : "You answered the question";
      next.humanRequest=undefined;
      const answeredAt=args.artifactId!==undefined ? next.artifactFeedback!.at(-1)!.at : new Date().toISOString();
      next.humanHistory=[...card.humanHistory ?? [],{...request,outcome:String(action),note,answeredAt}];
    } else throw new UsageError("There is no active request for this ticket.");
    const quick=request?.questionId && this.quickAnswers.get(request.questionId);
    const alert=quick || (request?.taskId && !card.report) || action==="return" ? undefined :
      id+" · "+label+". Read work.get and continue within the original scope. This is not tool authorization.";
    if(capture)this.journal.saveChatBlob(capture.id,capture.bytes);
    if (!this.saveItem(next,undefined,alert,undefined,undefined,{tool:"operator.respond",action:label}))
      throw new UsageError(saveError);
    if(quick)quick(note);
    if(request?.blocking===false && request.taskId && request.questionId && card.assignmentRef && !card.report){
      const receipt=quick ? Promise.resolve(true) : this.channelListeners.get(card.assignmentRef)?.(
        "Advisory answer on "+id+". Read work.get for the updated preference. It grants no tool permissions.",
        "answer-"+request.questionId)?.then(result=>result.delivered).catch(()=>false);
      if(receipt)this.workerAnswers.set(request.questionId,receipt);
    }
    if (request?.taskId) {
      this.inputWaiters.get(request.taskId)?.();
      this.attention();
    }
    this.schedule();
    return {id,revision:next.revision};
  }

  resumeCheckpoint(id:string, revision:number, sessionId:string) {
    const card=this.state.items.find(item=>item.id===id);
    if (!card || card.revision!==revision || !canResume(card) || this.closed || this.failed)
      throw new UsageError("Refresh the ticket and check its current attempt.");
    const binding=card.continuation!;
    if (!card.workerSession || card.execution?.runtime!==binding.runtime || card.assignee!==binding.owner)
      throw new UsageError("The original session or worker is unavailable.");
    if (!this.acceptingWorker(binding.owner)) throw new UsageError("Resume the original worker first.");
    if (card.status==="needs_check") {
      const previous=this.room.snapshot().tasks.find(task=>task.assignmentRef===card.assignmentRef);
      if (previous && !this.room.resolveTask(previous.id,"cancelled"))
        throw new UsageError("Check the previous worker before continuing.");
    }
    const next:WorkItem={...card,status:"assigned",revision:revision+1,taskId:undefined,assignmentRef:undefined,
      assignedBy:{sessionId,turnId:"resume-"+id,callId:String(revision)},continuation:{...binding,resuming:true},
      result:undefined,report:undefined};
    if (!this.saveItem(next,undefined,undefined,undefined,undefined,{action:"Resumed checkpoint with "+binding.owner,tool:"operator.resume"}))
      throw new UsageError(saveError);
    this.schedule();
    return {revision:next.revision};
  }

  recordWorkerSession(taskId:string, session:string, base?:string):void {
    const item=this.assignment(taskId);
    if(!item || !/^[a-zA-Z0-9_-]{1,160}$/.test(session))throw new UsageError("Invalid worker conversation.");
    if(item.workerSession===session){
      if(item.resolution && !this.state.leadActivity?.some(e=>e.card===item.id && e.tool==="merge.resume" && e.callId===taskId)){
        const change={card:item.id,title:item.title,callId:taskId,tool:"merge.resume",time:new Date().toISOString(),
          action:"Resumed "+item.assignee+"’s conversation to resolve the conflict"};
        if(!this.commit({...this.state,leadActivity:[...this.state.leadActivity??[],change]}))throw new UsageError(saveError);
      }
      return;
    }
    if(item.workerSession)throw new UsageError("This assignment is bound to another worker conversation.");
    const continuation = base && item.assignmentRef && item.assignee && item.execution &&
      !item.verifies && !item.resolution && item.procedure?.mode!==2 && item.execution.source!=="joined"
      ? {workspaceRef:item.assignmentRef,base,owner:item.assignee,runtime:item.execution.runtime} : undefined;
    if(!this.commit({...this.state,items:this.state.items.map(i=>i===item?{...i,workerSession:session,continuation}:i)}))throw new UsageError(saveError);
  }

  returnMergeConflict(id:string,revision:number,feature:CodeSubmission,target:string,files:string[],turn?:string) {
    const item=this.state.items.find(i=>i.id===id && i.status==="review" && i.revision===revision && i.submission?.id===feature.id);
    if(!item?.assignmentRef || !item.assignee || item.assignee==="Lead" || !item.assignedBy)
      throw new UsageError("The original implementation assignment is unavailable.");
    const checks=this.state.items.filter(check=>check.verifies===id && !check.closes && check.status==="done" && check.verification?.commit===feature.commit).map(check=>check.id);
    const action="Merge conflict in "+files.join(", ")+" · returned to "+item.assignee;
    const next:WorkItem={...item,status:"assigned",revision:revision+1,taskId:undefined,assignmentRef:undefined,
      assignedBy:{...item.assignedBy,callId:"resolve-"+feature.id+"-"+target},
      workerSession:item.workerSession ?? this.journal.nativeWorkerSession(item.assignmentRef),
      resolution:{workspaceRef:item.resolution?.workspaceRef ?? item.assignmentRef,feature,target,files,checks},
      submission:undefined,integrated:undefined,report:undefined,result:undefined,
      handoff:action+". Resolve the unmerged files in your checkout, run focused checks, commit the merge and submit with workspace.submit."};
    if(!this.saveItem(next,undefined,action,undefined,undefined,{action,turn}))throw new UsageError(saveError);
    this.schedule();
    return {status:"merge_conflict",ticket:id,worker:item.assignee,files,target,submission:feature.commit};
  }

  private queueResolutionReviews(source:WorkItem) {
    if(!source.resolution || !source.submission || source.status!=="review")return;
    for(const id of source.resolution.checks){
      const check=this.state.items.find(i=>i.id===id);
      if(check?.status!=="done" || check.verification?.commit!==source.resolution.feature.commit || !check.assignedBy || !check.assignee)continue;
      const action="Focused review of merge resolution · "+check.assignee;
      const next:WorkItem={...check,status:"assigned",revision:check.revision+1,taskId:undefined,assignmentRef:undefined,
        assignedBy:{...check.assignedBy,callId:"recheck-"+check.id+"-"+source.submission.id},
        report:undefined,verification:undefined,result:undefined,reviewNote:undefined,
        handoff:"Verify the resolved merge at "+source.submission.commit+". Focus on "+source.resolution.files.join(", ")+".",
        checkout:"fresh"};
      const routed=check.assignee==="Lead" ? this.assign({...next,status:"backlog"},"Lead",next.assignedBy!) : next;
      if(!this.saveItem(routed,undefined,action,undefined,undefined,{action,tool:"merge.focused_review"}))throw new UsageError(saveError);
    }
  }

  workerControl(name:string):WorkerControl {
    return (Object.hasOwn(this.state.workerControls ?? {},name) ? this.state.workerControls![name] : undefined) ?? {availability:"active",revision:0};
  }

  recordWorkspacePrepared(turn?:string) {
    const changes=this.state.leadActivity ?? [];
    if(changes.some(c=>c.tool==="workspace.prepare"))return;
    const receipt={time:new Date().toISOString(),turn,tool:"workspace.prepare",action:"Prepared Git workspace",card:"",title:""};
    if(!this.commit({...this.state,leadActivity:[...changes,receipt]}))throw new UsageError(saveError);
  }

  saveWorkerApproval(name:string,mode:WorkerApprovalMode) {
    const previous=this.workerControl(name);
    const change={mode,time:new Date().toISOString()};
    const next={...previous,revision:previous.revision+1,approvalMode:mode,
      approvalChanges:[...previous.approvalChanges ?? [],change]};
    if (!this.commit({...this.state,workerControls:{...this.state.workerControls,[name]:next}}))
      throw new UsageError(saveError);
  }

  acceptingWorker(name:string):boolean {
    return this.workerControl(name).availability==="active";
  }

  private busyWorker(name:string):boolean {
    return this.state.items.some(card=>card.assignee===name && card.status==="running") ||
      this.room.snapshot().tasks.some(task=>task.worker===name && activeStatuses.has(task.status));
  }

  changeWorker(name:string, action:"drain"|"pause"|"resume"|"model"|"added", revision:number, model?:string, limits?:unknown) {
    if (this.closed || this.failed || !Object.hasOwn(this.roles,name) || name==="Lead")
      throw new UsageError("Choose a worker on the active Board.");
    const previous=this.workerControl(name);
    if (previous.revision!==revision) throw new UsageError("This worker changed. Check its current settings and try again.");
    const busy=this.busyWorker(name);
    if (action==="pause" && busy) throw new UsageError("This worker has active work. Drain it to pause after it finishes.");
    const next={...previous};
    if (action==="model" || (action==="added" && model)){next.model=model;const override=parseLimits(limits);if(override)next.limits=override;else delete next.limits;if(next.limits && !model)throw new UsageError("Select a model for custom limits.");}
    if (action==="resume") next.availability="active";
    if (action==="pause" || action==="drain") next.availability=busy?"draining":"paused";
    if (next.model===previous.model && JSON.stringify(next.limits)===JSON.stringify(previous.limits) && next.availability===previous.availability &&
        (action!=="added" || previous.revision)) return previous;

    const released=new Set<string>();
    const items=this.state.items.map((item):WorkItem=>{
      if (item.continuation?.resuming) return item;
      if ((action!=="pause" && action!=="drain") || item.status!=="assigned" || item.resolution || item.assignee!==name) return item;
      released.add(item.id);
      return {...item,revision:item.revision+1,status:"backlog",assignee:undefined,execution:undefined,assignedBy:undefined,
        owners:item.verifies ? item.owners : undefined,triage:undefined};
    });
    const time=new Date().toISOString();
    const latest=new Map(this.state.assignments?.map(a=>[a.card,a.ref]));
    const assignments=this.state.assignments?.map(entry=>{
      if (entry.worker!==name || !released.has(entry.card) || entry.beforeStart ||
          entry.ref!==latest.get(entry.card)) return entry;
      return {...entry,beforeStart:{time,status:"backlog" as const}};
    });
    const message = action==="model" ? name+" will use "+(model ?? "its configured default model")+" on new assignments." :
      action==="added" ? name+" joined the team as "+this.roles[name]+"." :
      next.availability==="active" ? name+" resumed and can take assignments." :
      next.availability==="draining" ? name+" is draining. Its current work can finish." : name+" is paused.";
    next.message=message+(released.size ? " Returned to backlog for reassignment: "+[...released].join(", ")+".":"");
    next.revision++;
    const notice={id:"staffing-"+name+"-"+next.revision,text:next.message};
    const routineNotices=[...this.state.routineNotices ?? [],notice];
    const routineDueAt=this.state.routineDueAt ?? Date.now()+(this.state.updateBatchSeconds ?? defaultBatchSeconds)*1000;
    if (!this.commit({...this.state,items,assignments,workerControls:{...this.state.workerControls,[name]:next},routineNotices,routineDueAt}))
      throw new UsageError(saveError);
    this.schedule();
    return next;
  }

  addRole(name: string, role: string): void { this.roles[name] = role; if (/^[a-z][a-z0-9-]{0,39}$/.test(role) && !this.routingRoles.includes(role)) this.routingRoles.push(role); }

  recordAssignmentSandbox(taskId: string, target: NonNullable<WorkerAssignment["sandbox"]>, runtimeManagedContext=false): void {
    const ref = this.assignment(taskId)?.assignmentRef;
    const assignments = this.state.assignments;
    if (this.closed || !ref || !assignments?.some(entry => entry.ref === ref)) return;
    const {id, name, gateway, gatewayWorkspace} = target;
    const updated = assignments.map(entry => entry.ref === ref
      ? {...entry, sandbox: {id, name, gateway, gatewayWorkspace}} : entry);
    const items = this.state.items.map(item=>item.assignmentRef===ref ? {...item,runtimeManagedContext} : item);
    if (!this.commit({...this.state, items, assignments: updated})) throw new UsageError(saveError);
  }

  saveStageBase(card:WorkItem,base:string){
    const current=this.assignment(card.taskId!);
    if(!current || current.revision!==card.revision || !this.saveItem({...current,stageBase:base,revision:current.revision+1}))throw new UsageError("The Lead assignment changed.");
  }

  finishLeadStage(id:string,evidence:string,outcome:"review"|"blocked"){
    const card=this.state.items.find(i=>i.id===id && i.status==="running" && i.assignee==="Lead");
    const selfHandoff=card && !card.verifies && outcome==="review" && card.procedure?.reviewer==="Implementer evidence";
    const report:WorkReport=selfHandoff ? {evidence,outcome,details:evidence,verdict:"ready_for_review",commit:card.submission?.commit ?? card.pushed?.commit} : {evidence,outcome};
    if(!card || requiresInput(card) || !this.saveItem({...card,revision:card.revision+1,status:outcome,report},undefined,"Lead stage "+outcome+" for "+id))throw new UsageError("The Lead stage changed.");
    return publicItem(this.state.items.find(i=>i.id===id)!);
  }

  sourceFor(card: WorkItem): WorkItem | undefined {
    return card.verifies ? this.state.items.find(item => item.id === card.verifies) : undefined;
  }

  recordReviewWorkspace(taskId: string, observed: { head: string; dirty: boolean }): void {
    const card = this.assignment(taskId);
    if (card?.verification && !this.closed &&
        !this.saveItem({ ...card, revision: card.revision + 1, verification: { ...card.verification, observed } }))
      throw new UsageError(saveError);
  }

  submit(taskId: string, submission: CodeSubmission): WorkItem | undefined {
    const item = this.assignment(taskId);
    if (this.closed || !item || requiresInput(item) || item.verifies || item.milestones?.some(m=>!m.completedAt)) return undefined;
    if (item.submission?.id === submission.id) return publicItem(item);
    const next = { ...item, revision: item.revision + 1, submission, integrated: undefined };
    return this.saveItem(next) ? publicItem(next) : undefined;
  }

  private hasRequestedChanges(item: WorkItem): boolean {
    const sha = item.pushed?.commit ?? item.submission?.commit;
    if (!sha) return false;
    return this.state.items.some(check => {
      if (check.verifies !== item.id || check.closes || check.status === "cancelled") return false;
      // Retain the last completed verdict while the same commit is being rechecked.
      const prior = (this.state.assignments ?? []).filter(entry => entry.card === check.id)
        .flatMap(entry => (entry.updates ?? []).map(update => update.report));
      const report = [...prior, check.report].filter(report => report?.commit === sha && report.verdict !== "blocked").at(-1);
      return report?.verdict === "implementation_changes_required";
    });
  }

  currentReview(item:WorkItem):boolean {
    if (this.hasRequestedChanges(item)) return false;
    const reviews=this.view(item,{role:"lead"}).reviews ?? [];
    if(item.resolution?.checks.some(id=>!reviews.some(r=>r.card===id && r.current)))return false;
    const sha=item.pushed?.commit??item.submission?.commit;
    if (sha && item.procedure?.reviewer==="Implementer evidence" &&
        !this.state.items.some(check=>check.verifies===item.id && !check.closes && check.status!=="cancelled")) {
      const ref=item.assignmentRef ?? this.state.items.find(saved=>saved.id===item.id && saved.revision===item.revision)?.assignmentRef;
      const checked=item.report?.details || (ref && item.discussion?.some(comment=>comment.actor===item.assignee && comment.assignmentRef===ref));
      return item.report?.verdict==="ready_for_review" && item.report.commit===sha && !!checked;
    }
    return !!sha && reviews.some(r=>r.current && r.commit===sha && (!item.owners || item.procedure?.reviewer==="Implementer evidence" || r.reviewer===item.owners.reviewer) && (!r.observed || (!r.observed.dirty && r.observed.head===sha)));
  }

  get pendingLeadMerges(): readonly MergeDecision[] {
    return (this.state.mergeDecisions ?? []).filter(request => request.status === "pending" &&
      this.state.items.some(item => item.id === request.card && item.revision === request.revision &&
        item.status === "review" && item.submission?.commit === request.sha && !this.hasRequestedChanges(item)));
  }

  decideLeadMerge(key: string, decision: "once" | "deny"): boolean {
    const request = this.pendingLeadMerges.find(current => current.key === key);
    if (!request || this.closed) return false;
    const allowed = decision === "once";
    const status = allowed ? "allowed" : "denied";
    const notices = [...this.state.notices, {id: "decision-" + key, text:
      `Owner ${status} integration of ${request.card} revision ${request.revision}, commit ${request.sha}. ` +
      (allowed ? "Read the current card and call workspace.integrate for the approved revision." : "Leave this revision unmerged.")}];
    if (!this.commit({...this.state, notices, mergeDecisions: this.state.mergeDecisions!.map(r =>
      r.key === key ? {...r,status} : r)})) return false;
    this.attention();
    return true;
  }

  /** Return true only to the one caller that consumes the owner's exact revision decision. */
  authorizeLeadMerge(id: string, revision: Json | undefined, session: string, turn: string): true | Record<string, Json> {
    const item = this.state.items.find(card => card.id === id);
    if (item?.integrated && (item.integrated.submission ?? item.integrated.commit) === item.submission?.commit)
      return {status:"already_integrated",ticket:id,commit:item.integrated.commit,branch:item.integrated.branch};
    const submission = this.readyForIntegration(id, revision);
    const decisions = this.state.mergeDecisions ?? [];
    const existing = decisions.find(r => r.session === session && r.card === id && r.revision === revision && r.sha === submission.commit);
    if (existing?.status === "denied") return {error:"The owner denied integration of this revision."};
    if (existing?.status === "uncertain" || existing?.status === "consumed") return {error:"This permission has already been used. Inspect the ticket and integration branch before retrying."};
    if (existing?.status === "allowed") {
      if (!this.commit({...this.state, mergeDecisions: decisions.map(r => r === existing ? {...r,status:"consumed"} : r)}))
        throw new UsageError(saveError);
      return true;
    }
    if (!existing) {
      const request: MergeDecision = { key: session + "/merge-" + randomUUID(), session, turn, card:id,
        revision: Number(revision), sha:submission.commit, status:"pending" };
      if (!this.commit({...this.state, mergeDecisions:[...decisions,request]})) throw new UsageError(saveError);
      this.attention();
    }
    return {status:"awaiting_owner", ticket:id, commit:submission.commit,
      message:"Integration has not run. End this turn. The Board will notify you after the owner's decision."};
  }

  get unresolvedLeadMerges(): readonly MergeDecision[] {
    return (this.state.mergeDecisions ?? []).filter(r => (r.status === "consumed" || r.status === "uncertain") && this.state.items.some(item =>
      item.id === r.card && item.revision === r.revision && item.submission?.commit === r.sha && !item.integrated));
  }

  reconcileLeadMerge(proposal: MergeDecision, branch:string, head?:string, containsSubmission=false): void {
    if (head && (head === proposal.sha || containsSubmission)) {
      if (!this.recordIntegration(proposal.card,{branch,commit:head,...(head!==proposal.sha?{submission:proposal.sha}:{})},proposal.turn)) throw new UsageError(saveError);
      return;
    }
    if (proposal.status === "uncertain") return;
    const text = `Integration of ${proposal.card} at ${proposal.sha} could not be confirmed on ${branch}. ` +
      (head ? "Observed branch HEAD: " + head + "." : "The branch could not be read.") +
      " Inspect the integration outcome before retrying.";
    if (!this.commit({...this.state, mergeDecisions:this.state.mergeDecisions!.map(r =>
      r.key === proposal.key ? {...r,status:"uncertain"} : r), notices:[...this.state.notices,{id:"uncertain-"+proposal.key,text}]}))
      throw new UsageError(saveError);
  }

  recoverLeadTurn(turn: TraceTurn): void {
    if (turn.status !== "interrupted" || this.state.recoveredTurn === turn.id) return;
    const changes = (this.state.leadActivity ?? []).filter(change => change.turn === turn.id);
    const recorded = changes.map(change => change.card + " " + change.action).join(", ");
    const unknown = this.unresolvedLeadMerges.map(request => request.card + " at " + request.sha).join(", ");
    const text = [
      "The previous Lead turn was interrupted. Read the current Board and the affected tickets before continuing.",
      recorded ? "Confirmed Board changes in that turn: " + recorded : "No Board change was recorded in that turn.",
      unknown ? "Integration outcome uncertain: " + unknown + ". Inspect Git before taking any further integration action." : "",
      "Continue from the recorded results. Reuse existing assignments and reviews. Report any outcome you cannot confirm.",
      turn.submissionId?.startsWith("recovery-") ? "" : "Interrupted request: " + (turn.request ?? "").slice(0,4000),
    ].filter(Boolean).join("\n");
    const delivery = this.deliveredNotice(turn.submissionId);
    const notices = delivery.notices;
    notices.unshift({id:"recovery-" + turn.id, text});
    if (!this.commit({...this.state, ...delivery, recoveredTurn:turn.id, notices})) throw new UsageError(saveError);
  }

  readyForIntegration(id: string, revision: Json | undefined,closer="Lead"): CodeSubmission {
    if (unfinishedSubtasks(this.state.items,id)) throw new UsageError("Complete outstanding subtasks before integration.");
    const item = this.state.items.find((entry) => entry.id === id);
    if (this.closed || this.failed || !item?.submission || item.revision !== revision || item.status !== "review")
      throw new UsageError("Read the latest source card in review before integrating.");
    if(item.owners && item.owners.closer!==closer)throw new UsageError("This ticket has a different closer.");
    if (this.hasRequestedChanges(item)) throw new UsageError("Resolve the verification findings before integrating this revision.");
    if((item.procedure || item.resolution?.checks.length) && !this.currentReview(item))
      throw new UsageError("Accept a passing review of this submitted revision before integration.");
    return item.submission;
  }

  completeClosingStage(stage:WorkItem){
    const c=this.assignment(stage.taskId!);
    if(!c?.closes || !this.saveItem({...c,revision:c.revision+1,report:{outcome:"review",evidence:"Merged and closed "+c.closes}}))throw new UsageError("Could not save the closing assignment receipt.");
  }

  finishMerge(card:WorkItem,closer:string,result:{branch:string;commit:string},turn?:string){
    if (unfinishedSubtasks(this.state.items,card.id)) throw new UsageError("Complete outstanding subtasks before closing the parent.");
    const current=this.state.items.find(i=>i.id===card.id);
    if(current?.status==="done" && current.integrated?.commit===result.commit)return publicItem(current);
    if(!current || current.revision!==card.revision || current.owners?.closer!==closer || !this.currentReview(current))
      throw new UsageError("The ticket or its review changed during integration. Inspect the target before retrying.");
    const closed:WorkItem={...current,status:"done",revision:current.revision+1,integrated:result,reviewNote:"Closed by "+closer+" after verification of "+result.commit};
    if(!this.saveItem(closed,undefined,undefined,undefined,undefined,{turn,action:"Merged and closed ticket"}))throw new UsageError(saveError);
    return publicItem(closed);
  }

  recordIntegration(id: string, result: { branch: string; commit: string; submission?:string }, turn?:string): WorkItem | undefined {
    const card = this.state.items.find((item) => item.id === id && item.status === "review" && (item.submission?.commit ?? item.pushed?.commit) === (result.submission ?? result.commit));
    if (!card || this.closed) return undefined;
    if (card.integrated?.commit === result.commit) return publicItem(card);
    const next = { ...card, integrated: result, revision: card.revision + 1 };
    return this.saveItem(next, undefined, undefined, undefined, undefined, {turn,action:result.submission && result.submission!==result.commit ? "Merged reviewed commit "+result.submission.slice(0,8)+" into "+result.branch+" · "+result.commit.slice(0,8) : "Recorded integrated commit "+result.commit.slice(0,8)}) ? publicItem(next) : undefined;
  }

  roleModel(runtime:string,role:string){return this.state.roleModels?.[runtime+"/"+role] ?? this.state.roleModels?.[runtime+"/*"];}
  setRoleModel(role:string,runtime:string,model:string,previous:string,limits?:unknown,previousLimits?:unknown){
    if((role!=="*" && !/^[a-z][a-z0-9-]{0,39}$/.test(role)) || !["codex","openworker","claude","opencode"].includes(runtime) ||
      (model && (!/^[^\s-][^\s]{0,199}$/.test(model) || (runtime==="openworker" && !/^[^/]+\/.+/.test(model)))))
      throw new UsageError("Choose a valid role, runtime and model.");
    const key=runtime+"/"+role,models={...this.state.roleModels};
    if((models[key] ?? "")!==previous)throw new UsageError("The role default changed. Refresh and try again.");
    if(model)models[key]=model;else delete models[key];
    const roleLimits={...this.state.roleLimits};
    if(previousLimits!==undefined && JSON.stringify(roleLimits[key] ?? null)!==JSON.stringify(parseLimits(previousLimits) ?? null))
      throw new UsageError("This role’s context settings changed. Refresh and try again.");
    const next=parseLimits(limits);
    if(next && (!model || !["openworker","codex","claude"].includes(runtime)))throw new UsageError("Choose a supported model for custom limits.");
    if(next && runtime==="claude" && next.contextWindow<100000)throw new UsageError("Claude Code needs at least 100,000 tokens.");
    if(next)roleLimits[key]=next;else delete roleLimits[key];
    if(!this.commit({...this.state,roleModels:models,roleLimits}))throw new UsageError(saveError);
  }
  private messageInput(message:AgentMessage) {
    return message.attachment ? message.text+"\nAttached: "+message.attachment.filename+". Open it with work.read_attachment using message "+message.id+"." : message.text;
  }
  chatMessage(id:string){return this.state.agentMessages?.find(m=>m.id===id);}
  hasChatAttachment(id:string){return !!this.chatMessage(id)?.attachment;}
  chatAttachment(id:string) {
    const message=this.state.agentMessages?.find(m=>m.id===id);
    if(!message?.attachment)return;
    const body=this.journal.chatBlob(message.attachment.id);
    if(body)return {...message.attachment,body};
  }
  messageAgent(agent: string, args: Record<string, Json>, imageSupported=false,source?:"CLI") {
    const fail = (status: number, error: string) => ({status, body: {error}});
    if (this.closed || this.failed) return fail(503, saveError);
    const id = args.requestId;
    let attachment:AgentMessage["attachment"], bytes:Buffer|undefined;
    if(args.attachment!==undefined){
      const a=args.attachment;
      if(!a || typeof a!=="object" || Array.isArray(a) || typeof a.filename!=="string" ||
        !a.filename.trim() || a.filename.length>160 || /[\x00-\x1f\x7f/\\]/.test(a.filename))return fail(400,"Invalid attachment filename.");
      bytes=artifactBytes(a.data);
      if(!bytes)return fail(400,"Choose a nonempty file up to 1 MiB.");
      let mediaType=artifactMediaType(bytes);
      if(mediaType==="application/octet-stream"){
        if(bytes.length>65536 || bytes.includes(0))return fail(400,"Choose UTF-8 text up to 64 KiB or a PNG, JPEG or WebP image.");
        try{new TextDecoder("utf-8",{fatal:true}).decode(bytes);}catch{return fail(400,"This file is not UTF-8 text.");}
        mediaType="text/plain";
      }else if(!imageSupported || !["image/png","image/jpeg","image/webp"].includes(mediaType))
        return fail(400,"Image delivery is unavailable for this agent or file type.");
      attachment={id:createHash("sha256").update(bytes).digest("hex"),filename:a.filename,mediaType,bytes:bytes.length};
    }
    const text = args.text==="" && attachment ? "Please inspect the attached file." : shortText(args.text, 4000);
    if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) || !text)
      return fail(400, "Provide a request ID and a message of up to 4000 bytes.");
    const messages = this.state.agentMessages ?? [];
    const existing = messages.find(message => message.id === id);
    const target = args.task ?? null;
    if (existing) return existing.agent === agent && existing.text === text && existing.attachment?.id===attachment?.id && existing.attachment?.filename===attachment?.filename && (existing.task ?? null) === target
      ? {status: 200, body: {id}} : fail(409, "This request ID belongs to another message.");
    if (agent !== "lead" && (!agent.startsWith("worker:") || !Object.hasOwn(this.roles, agent.slice(7))))
      return fail(404, "Unknown agent.");
    const active = this.state.items.find(item => item.status === "running" && agent === "worker:" + item.assignee);
    if (target !== (active?.taskId ?? null)) return fail(409, "The assignment changed. Check the current task before sending.");
    const message: AgentMessage = { id, agent, text, writer:"operator",attachment,source,time: new Date().toISOString(), ...(active?.taskId ? {task: active.taskId} : {}) };
    if(bytes && attachment)this.journal.saveChatBlob(attachment.id,bytes);
    const input=this.messageInput(message);
    const notices = agent === "lead" ? [...this.state.notices, {id: "chat-" + id, userMessage: true, text:input}] : this.state.notices;
    if (!this.commit({...this.state, agentMessages: [...messages, message], notices})) return fail(503, saveError);
    if (agent === "lead") this.attention();
    else if (active?.assignmentRef) {
      const steer = this.channelListeners.get(active.assignmentRef)?.(input, "dm-" + id);
      if (steer) {
        this.setMessageDelivery(id, "steering");
        void steer.then(receipt => {
          if (receipt.delivered) this.setMessageDelivery(id, "turn");
          else if (!receipt.accepted) this.setMessageDelivery(id, undefined);
        }).catch(() => { /* Keep an uncertain steer visible without replaying it. */ });
      }
    }
    return {status: 201, body: {id}};
  }

  setMessageDelivery(id: string, delivery: AgentMessage["delivery"]): void {
    const messages = this.state.agentMessages;
    if (!this.closed && messages?.some(m => m.id === id && m.delivery !== delivery))
      this.commit({...this.state, agentMessages: messages.map(m => m.id === id ? {...m, delivery} : m)});
  }

  private deliveredNotice(id?: string) {
    const notice = this.state.notices.find(entry => entry.id === id);
    if (!notice) return {notices:[...this.state.notices]};
    const items = this.state.items.map(item => item.id === notice.itemId && item.triage === "pending"
      ? { ...item, triage: "delivered" as const } : item);
    const agentMessages = notice.userMessage ? this.state.agentMessages?.map(message =>
      "chat-" + message.id === id ? { ...message, delivery: "turn" as const } : message) : this.state.agentMessages;
    return {items, agentMessages, notices: this.state.notices.filter(entry => entry.id !== id)};
  }

  acknowledge(id: string): void {
    if (this.state.notices.some(notice => notice.id === id)) this.commit({...this.state,...this.deliveredNotice(id)});
  }

  resolveMissingTask(id: string, outcome: "completed" | "stopped"): boolean {
    const item = this.state.items.find((card) => card.id === id && card.status === "needs_check");
    if (this.closed || !item || this.room.snapshot().tasks.some((task) => task.assignmentRef === item.assignmentRef)) return false;
    const status = outcome === "completed" ? "review" : "blocked";
    const result = outcome === "completed" ? "User confirmed the worker completed this card." : "User confirmed the worker is stopped.";
    if (item.assignmentRef) this.journal.finish(item.assignmentRef,status);
    return this.saveItem({ ...item, status, revision: item.revision + 1, result }, undefined,
      `${item.id} was checked by the user and is ${status === "review" ? "ready for review" : "blocked"}.`);
  }

  pauseDispatch(): void { this.paused = true; }

  close(): void {
    if (this.closed) return;
    this.paused = true;
    try { this.reconcile(); } catch { this.failed=true; }
    this.closed = true;
    clearTimeout(this.noticeTimer);
    for (const wake of this.inputWaiters.values()) wake();
    for (const finish of this.quickAnswers.values()) finish();
    this.workerAnswers.clear();
    this.unsubscribe();
    this.watches.close();
    this.mocks.close();
    this.journal.close();
  }

  private visible(actor: WorkActor, item: WorkItem): boolean {
    return actor.role !== "worker" || item.assignee === actor.name;
  }

  private commit(state: WorkState, origin?:{id:string;writer:Writer}): boolean {
    if (this.failed) return false;
    try {
      if (state.items!==this.state.items) {
        const prior=new Map(this.state.items.map(item=>[item.id,item]));
        state.items=state.items.map(item=>{
          const old=prior.get(item.id);
          return item===old ? item : recordEdits(old,item,origin?.id===item.id?origin.writer:"board");
        });
      }
      writeJsonAtomic(this.path, state);
      this.state = state;
      this.syncWatches();
      this.armNoticeTimer();
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  private syncWatches() {
    for (const [id,watch] of Object.entries(this.watches.tickets)) {
      if (!watch.enabled) continue;
      this.syncWatch(id);
    }
  }

  private syncWatch(id:string) {
    const item=this.state.items.find(card=>card.id===id);
    const assignment=item?.status==="running" && item.assignmentRef
      ? this.state.assignments?.find(entry=>entry.ref===item.assignmentRef) : undefined;
    this.watches.sync(id,!item || item.status==="done" || item.status==="cancelled",assignment);
  }

  setDenialWatch(id:string, enabled:boolean) {
    const item=this.state.items.find(card=>card.id===id);
    if(!item || this.closed || this.failed) throw new UsageError("This ticket is unavailable.");
    if(enabled && (["done","cancelled"].includes(item.status) ||
      !(this.leadSandbox || item.procedure && item.procedure.mode>0 || this.state.assignments?.some(a=>a.card===id && a.sandbox))))
      throw new UsageError("Choose an open ticket on an OpenShell team.");
    this.watches.toggle(id,enabled);
    this.syncWatch(id);
  }

  private assignmentHistory(item: WorkItem, previous: WorkItem | undefined, time: string) {
    if (item.humanTask || previous?.humanTask) return this.state.assignments;
    const history = this.state.assignments ?? [];
    if (item.status==="running" && item.assignee==="Lead" && item.assignmentRef && item.assignmentRef!==previous?.assignmentRef && this.leadSandbox) {
      const {id,name,gateway,gatewayWorkspace}=this.leadSandbox;
      return [...history,{ref:item.assignmentRef,card:item.id,title:item.title,worker:"Lead",time,sandbox:{id,name,gateway,gatewayWorkspace}}];
    }
    if (item.status === "assigned" && previous?.status !== "assigned" && item.assignee) {
      return [...history, {ref: `${item.id}/${item.revision}`, card: item.id, title: item.title, worker: item.assignee, time}];
    }
    if (previous?.status === "assigned" && (item.status === "cancelled" || item.status === "blocked")) {
      const ref = `${previous.id}/${previous.revision}`;
      const status = item.status;
      return history.map(entry => entry.ref === ref ? {...entry, beforeStart: {time, status}} : entry);
    }
    if (!item.assignmentRef || item.assignmentRef !== previous?.assignmentRef) return this.state.assignments;
    const updates: NonNullable<WorkerAssignment["updates"]> = [];
    if (item.submission && item.submission.id !== previous.submission?.id)
      updates.push({time, kind: "submission", text: item.submission.commit});
    if (item.report && item.report !== previous.report)
      updates.push({time, kind: "report", text: item.report.summary ?? item.report.evidence, report: item.report});
    if (!updates.length) return this.state.assignments;
    return history.map(entry => entry.ref === item.assignmentRef
      ? {...entry, updates: [...entry.updates ?? [], ...updates]} : entry);
  }

  private saveItem(item: WorkItem, operation?: string, alert?: string, receipt?: { key: string; value: BrowserReceipt }, agentMessages = this.state.agentMessages, change?:Pick<LeadBoardChange,"turn"|"tool"|"callId"|"action"|"decisionRevision">, routine = false, preserveNotices = false): boolean {
    if(item.humanRequest?.blocking===false && (item.status==="done" || item.status==="cancelled" || item.humanTask))
      item={...item,humanRequest:undefined};
    const previous = this.state.items.find(card => card.id === item.id);
    let items = previous
      ? this.state.items.map(card => card === previous ? item : card)
      : [...this.state.items, item];
    const source=this.sourceFor(item);
    const stage=item.closes?"closer":"reviewer";
    // Resolve the obsolete attempt atomically with Lead acceptance. Never
    // manufacture a passing report or discard the original failure.
    const link=item.replaces;
    const obsolete=link && items.find(c=>c.id===link.id);
    const supersede=obsolete && link && previous?.status==="review" && item.status==="done" &&
      change?.tool==="work.review" && item.report?.verdict==="verification_passed" &&
      item.report.commit===link.commit && item.verification?.commit===link.commit &&
      (source?.pushed?.commit??source?.submission?.commit)===link.commit &&
      obsolete.status==="blocked" && obsolete.revision===link.revision &&
      obsolete.verifies===item.verifies && obsolete.verification?.commit===link.commit &&
      obsolete.criteria===item.criteria && obsolete.description===item.description;
    if(supersede) items=items.map(c=>c===obsolete ? {...c,status:"cancelled",revision:c.revision+1,supersededBy:item.id} : c);
    if (item.status==="assigned" && previous?.status!=="assigned" && source?.owners && item.owners &&
        item.procedure?.[stage]==="Fresh agent" && !this.acceptingWorker(source.owners[stage]) &&
        source.owners[stage]!==item.owners[stage]) {
      const old=source.owners[stage], replacement=item.owners[stage];
      items=items.map(card=>{
        const related=card.id===source.id || (card.verifies===source.id && ["backlog","blocked"].includes(card.status));
        if (!related || card.owners?.[stage]!==old) return card;
        const owners={...card.owners,[stage]:replacement};
        if (stage==="reviewer" && card.procedure?.closer==="Same as reviewer") owners.closer=replacement;
        return {...card,owners,revision:card.revision+1};
      });
    }
    const operations = operation ? { ...this.state.operations, [operation]: item.id } : this.state.operations;
    const keep=(notice:WorkNotice)=> (notice.id.startsWith("answer-") || notice.id.startsWith("milestone-") || preserveNotices || notice.itemId!==item.id) && (!supersede || notice.itemId!==obsolete.id);
    const notices = this.state.notices.filter(keep);
    const routineNotices = (this.state.routineNotices ?? []).filter(keep);
    if (alert) {
      const prefix = change?.tool === "operator.respond" && previous?.humanRequest?.blocking===false ? "answer" : change?.tool === "work.complete_milestone" ? "milestone" : "board";
      (routine ? routineNotices : notices).push({id:prefix+"-"+item.id+"-"+item.revision, itemId:item.id, text:alert});
    }
    const routineDueAt = routineNotices.length
      ? this.state.routineDueAt ?? Date.now() + (this.state.updateBatchSeconds ?? defaultBatchSeconds)*1000
      : undefined;
    const browserReceipts = receipt ? { ...this.state.browserReceipts, [receipt.key]: receipt.value } : this.state.browserReceipts;
    const time = new Date().toISOString();
    const assignments = this.assignmentHistory(item, previous, time);
    const assignment = assignments?.at(-1);
    const assignmentRef = assignments !== this.state.assignments && assignment?.card === item.id &&
      assignment.time === time && item.status === "assigned" && change ? assignment.ref : undefined;
    const parentChanges = reconcileParents(this.state.items, items, item, notices);
    if(supersede)parentChanges.push({card:obsolete.id,title:obsolete.title,action:"Superseded by "+item.id});
    const wakeForParent = notices.some(n=>n.id.startsWith("subtasks-") && !this.state.notices.includes(n));
    const leadActivity=change || parentChanges.length ? [...this.state.leadActivity ?? [],
      ...(change ? [{...change,time,card:item.id,title:item.title,assignmentRef}] : []),
      ...parentChanges.map(entry=>({...entry,time}))] : this.state.leadActivity;
    if(leadActivity && source && change?.tool==="merge.focused_review")
      leadActivity.push({...change,time,card:source.id,title:source.title,action:"Sent "+item.id+" to "+item.assignee+" for focused review of "+source.submission!.commit.slice(0,8)});
    const writer:Writer=receipt?"operator":change?.tool?.startsWith("work.")?"lead":"board";
    const saved = this.commit({ ...this.state, items, operations, notices, routineNotices:routineNotices.length ? routineNotices : undefined, routineDueAt, browserReceipts, agentMessages, leadActivity, assignments },{id:item.id,writer});
    const operatorNeeded=(item.humanTask && !previous?.humanTask) || (item.humanRequest && !previous?.humanRequest);
    if (saved && ((alert && !routine) || wakeForParent || operatorNeeded)) this.attention();
    return saved;
  }

  private assign(item: WorkItem, named: Json | undefined, ctx: Provenance): WorkItem {
    if (requiresInput(item)) throw new UsageError("Wait for the operator’s response first.");
    if (named==="You") {
      if (item.status!=="backlog" || item.subtaskGroup || item.verifies || item.closes || item.assignee ||
          item.owners || item.milestones?.length || item.implementationOwner || item.submission || item.pushed || item.taskId)
        throw new UsageError("Choose an unstarted task for the operator. Ask for input on existing work.");
      return {...item,humanTask:true,assignee:"You",role:undefined,status:"assigned",triage:undefined,assignedBy:undefined};
    }
    if (canResume(item)) throw new UsageError("Use Resume on the ticket to keep the original worker and checkout.");
    if (item.strategy === "single" && item.implementationOwner) {
      if (named && named !== item.implementationOwner) throw new UsageError("This ticket is reserved for "+item.implementationOwner+".");
      named = item.implementationOwner;
    }
    if (item.subtaskGroup) throw new UsageError("Assign the individual subtasks of this group.");
    if (!["backlog", "blocked"].includes(item.status)) throw new UsageError("Only backlog or blocked cards can be assigned.");
    if (named !== undefined && (typeof named !== "string" || !Object.hasOwn(this.roles, named) && !(item.procedure && named==="Lead"))) throw new UsageError("Choose a named board worker from work.list.");
    if (item.dependencies.some((id) => this.state.items.find((other) => other.id === id)?.status === "cancelled"))
      throw new UsageError("A required predecessor was cancelled.");
    if (typeof named==="string" && !this.acceptingWorker(named)) throw new UsageError(named+" is unavailable for new assignments.");
    const source=this.sourceFor(item);
    if (!source && !item.owners && item.procedure?.reviewer === "Implementer evidence" &&
        this.verificationStrategy === verificationChoices[1]) item = {...item, procedure:{...item.procedure, reviewer:"Fresh agent"}};
    let owners=item.owners ?? source?.owners ?? (item.procedure && this.resolveOwners?.(item,named as string|undefined));
    if (source && item.verifies && !item.closes && item.procedure?.reviewer==="Implementer evidence" && owners) {
      const reviewer = named ?? item.assignee ?? this.route?.({...item,role:item.role ?? "verifier"},undefined)?.assignee;
      if (typeof reviewer !== "string" || reviewer===source.assignee) throw new UsageError("Choose a separate reviewer for this verification ticket.");
      owners={...owners,reviewer};
    }
    // A fresh stage can move to another independent worker. Same-person stages retain their binding.
    const stage=item.closes?"closer":"reviewer";
    if (source && owners && item.procedure?.[stage]==="Fresh agent" && !this.acceptingWorker(owners[stage])) {
      const replacement=named ?? this.route?.({...item,role:item.closes?"closer":"verifier"},undefined)?.assignee;
      const other=stage==="reviewer"?owners.closer:owners.reviewer;
      if (typeof replacement!=="string" || replacement==="Lead" || replacement===owners.builder ||
          (item.procedure.closer==="Fresh agent" && replacement===other))
        throw new UsageError("Choose a different worker for this independent stage.");
      owners={...owners,[stage]:replacement,...(stage==="reviewer" && item.procedure.closer==="Same as reviewer" ? {closer:replacement} : {})};
    }
    const selected=owners && (item.closes?owners.closer:item.verifies?owners.reviewer:owners.builder);
    if(selected && !this.acceptingWorker(selected)) throw new UsageError(selected+" is unavailable. Resume the designated owner or reassign the implementation before starting this stage.");
    if(selected && named && named!==selected)throw new UsageError("The published procedure assigns this stage to "+selected+".");
    if(owners)item={...item,owners};
    if(selected==="Lead") {
      if(!item.dependencies.every(id=>this.state.items.find(w=>w.id===id)?.status==="done"))throw new UsageError("Complete the prerequisites before the Lead starts.");
      if(source && source.status!=="review")throw new UsageError("The source ticket must be ready for review.");
      const assignmentRef=item.id+"/"+item.revision;
      return {...item,implementationOwner:item.strategy==="single"?"Lead":undefined,triage:undefined,status:"running",assignee:"Lead",assignmentRef,taskId:"lead-"+assignmentRef,
        assignedBy:ctx,stageBase:undefined,report:undefined,submission:undefined,integrated:undefined,
        verification:source?{source:source.id,sourceTaskId:source.taskId,commit:source.pushed?.commit??source.submission?.commit,builder:source.assignee}:undefined};
    }
    if(item.resolution && named && named!==item.assignee)throw new UsageError("Return the merge conflict to its original worker.");
    const assignment = this.route?.(item, (selected??named) as string | undefined);
    const worker = item.resolution ? item.assignee : assignment?.assignee ?? selected ?? named;
    if (typeof worker !== "string") throw new UsageError("Choose a named worker for this board.");
    if (!this.acceptingWorker(worker)) throw new UsageError(worker+" is unavailable for new assignments.");
    if (item.strategy === "single") item = {...item, implementationOwner:worker};
    const runtime=assignment?.execution?.runtime ?? "openworker";
    const roleKey=runtime+"/"+(this.roles[worker] ?? item.role ?? "worker");
    const key=this.state.roleModels?.[roleKey] ? roleKey : runtime+"/*";
    const control=this.workerControl(worker);
    const model=control.model ?? this.state.roleModels?.[key];
    const limits=control.model ? control.limits : this.state.roleLimits?.[key];
    const execution=model && assignment?.execution && assignment.execution.source!=="joined"
      ? {...assignment.execution,model,...(limits?{limits}:{})} : assignment?.execution;
    return { ...item, continuation:undefined, runtimeManagedContext:undefined, workerSession:item.resolution?item.workerSession:undefined, triage: undefined, status: "assigned", assignee: worker, execution:item.resolution?item.execution:execution, assignedBy: ctx, result: undefined, report: undefined, taskId: undefined,
      assignmentRef: undefined, submission: undefined, pushed:undefined, verification: undefined, integrated: undefined };
  }

  browserCommand(id: string | undefined, args: Record<string, Json>, sessionId: string, completionOnly=false) {
    const fail = (status: number, error: string) => ({ status, body: { error } });
    if (this.closed || this.failed) return fail(503, "The Board is unavailable for changes.");
    const key = args.requestId;
    if (typeof key !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key)) return fail(400, "A request ID is required.");
    const route = args.route ?? "none";
    if (args.strategy !== undefined && !isStrategy(args.strategy)) return fail(400,"Choose an execution strategy.");
    const fingerprint = createHash("sha256").update(JSON.stringify([id, args.revision, args.title, args.description,
      args.criteria, route, args.target, args.note, ...(args.strategy === undefined ? [] : [{strategy:args.strategy}]), ...(args.muteChannels === undefined ? [] : [args.muteChannels]),
      ...(args.parentId===undefined && args.autoCompleteOnSubtasksDone===undefined && !completionOnly ? [] :
        [{parentId:args.parentId,autoCompleteOnSubtasksDone:args.autoCompleteOnSubtasksDone,completionOnly}])])).digest("hex");
    const prior = this.state.browserReceipts?.[key];
    if (prior) {
      if (prior.fingerprint !== fingerprint) return fail(409, "This request ID was already used for a different change.");
      return { status: 200, body: { id: prior.id, revision: prior.revision, replayed: true } };
    }
    const found = this.state.items.find(item => item.id === id);
    if (id && !found) return fail(404, "Unknown card.");
    if (completionOnly) {
      if (!found || found.revision!==args.revision) return fail(409,"Reload the current ticket before changing completion.");
      const error=completionError(found,args.autoCompleteOnSubtasksDone,true);
      if (error) return fail(400,error);
      const next:WorkItem={...found,revision:found.revision+1,completionSetBy:"operator",
        autoCompleteOnSubtasksDone:args.autoCompleteOnSubtasksDone as boolean};
      const receipt={key,value:{id:next.id,revision:next.revision,fingerprint}};
      if (!this.saveItem(next,undefined,undefined,receipt,undefined,undefined,false,true)) return fail(503,saveError);
      this.schedule();
      return {status:200,body:{id:next.id,revision:next.revision}};
    }
    if (found && (args.parentId!==undefined || args.autoCompleteOnSubtasksDone!==undefined))
      return fail(400,"Routing cannot change parent or completion settings.");
    const invalidParent=validateParent(this.state.items,args.parentId,[]);
    if (invalidParent) return fail(400,invalidParent);
    if (args.autoCompleteOnSubtasksDone!==undefined && typeof args.autoCompleteOnSubtasksDone!=="boolean")
      return fail(400,"Invalid completion setting.");
    if (requiresInput(found)) return fail(409,"Answer the pending request before routing.");
    if (found && (found.revision !== args.revision || found.status !== "backlog"))
      return { status: 409, body: { error: "The card changed. Review its current state before retrying.", item: publicItem(found) } };
    if (["title", "description", "criteria", "note"].some(field => args[field] !== undefined && typeof args[field] !== "string"))
      return fail(400, "Task fields must be text.");
    const title = found?.title ?? shortText(args.title, 200);
    const description = found?.description ?? (args.description ? shortText(args.description, 4000) : "");
    const criteria = found?.criteria ?? (args.criteria ? shortText(args.criteria, 2000) : title);
    const handoff = args.note ? shortText(args.note, 2000) : undefined;
    if (!title || description === undefined || !criteria || (args.note && !handoff))
      return fail(400, "Enter a title up to 200 bytes, description up to 4000 bytes and criteria or note up to 2000 bytes.");
    let item: WorkItem = found ? { ...found, revision: found.revision + 1 } : {
      id: `work-${this.state.items.length + 1}`, procedure:this.publishedProcedure, revision: 1, status: "backlog", title, description, criteria, dependencies: [],
      ...(typeof args.parentId==="string" ? {parentId:args.parentId} : {}),
      ...(typeof args.autoCompleteOnSubtasksDone==="boolean" ? {autoCompleteOnSubtasksDone:args.autoCompleteOnSubtasksDone,completionSetBy:"operator"} : {}),
    };
    item.strategy = args.strategy ?? item.strategy ?? item.procedure?.strategy ?? "auto";
    if (item.strategy === "single" && this.state.items.some(child=>child.parentId===item.id))
      return fail(409,"A parent with subtasks cannot switch to single agent.");
    if (args.muteChannels !== undefined) {
      if (typeof args.muteChannels !== "boolean") return fail(400,"Invalid channel mute preference.");
      item.muteChannels=args.muteChannels;
    }
    item.triage = undefined;
    item.role = undefined;
    if ((route==="human" || args.target==="You") && found?.assignee)
      return fail(409,"Choose an unstarted task for the operator.");
    item.assignee = undefined;
    item.execution = undefined;
    item.handoff = route === "none" ? undefined : handoff;
    let notice: string | undefined;
    if (route === "lead") {
      item.triage = "pending";
      notice = `User requested triage for ${item.id} r${item.revision}: ${item.title}. ${handoff ? "Handoff note: " + handoff + "\n" : ""}Read the card. Assign it only if it still awaits Lead triage at revision ${item.revision}.`;
    } else if (route === "human") {
      try { item=this.assign(item,"You",{sessionId,turnId:"browser",callId:key}); }
      catch(error) { return fail(400,error instanceof UsageError ? error.message : "Cannot assign this task."); }
    } else if (route === "person" || route === "role") {
      if (typeof args.target !== "string") return fail(400, "Select an assignment target.");
      if (route === "role") {
        if (!this.routingRoles.includes(args.target)) return fail(400, "Select a configured role.");
        item.role = args.target;
      }
      try {
        item = this.assign(item, route === "person" ? args.target : undefined, { sessionId, turnId: "browser", callId: key });
      } catch (error) { return fail(400, error instanceof UsageError ? error.message : "Could not provision this assignment."); }
    } else if (route !== "none") return fail(400, "Unknown routing choice.");
    const receipt = { id: item.id, revision: item.revision, fingerprint };
    if (!this.saveItem(item, undefined, notice, { key, value: receipt },undefined,
      item.humanTask ? {tool:"operator.assign",action:"Assigned to You"} : undefined)) return fail(503, saveError);
    this.schedule();
    return { status: found ? 200 : 201, body: { id: item.id, revision: item.revision } };
  }

  execute(actor: WorkActor, name: WorkTool | "share_video", args: Record<string, Json>, ctx?: Provenance): unknown {
    if (name === "share_video" ? actor.role !== "worker" : !boardToolNames(actor.role).includes(name)) return { error: "This actor cannot use that board tool." };
    const active = actor.role === "worker" ? this.assignment(actor.taskId) : undefined;
    if (actor.role === "worker" && (!active || active.assignee!==actor.name) && name !== "get" && name !== "list") return { error:"This assignment has ended." };
    if (this.closed || this.failed) return {error:this.failed ? saveError : "Board closed."};
    const operation = ctx && createHash("sha256").update(JSON.stringify([ctx.sessionId,ctx.turnId,ctx.callId,name])).digest("hex");
    if (name==="choose_procedure") {
      if(!operation)return {error:"A Lead turn is required."};
      if(this.state.operations[operation]==="procedure-choice")return {requested:!!this.state.procedureRequested};
      if(!this.commit({...this.state,procedureRequested:this.state.procedureRequested??operation,operations:{...this.state.operations,[operation]:"procedure-choice"}}))return {error:saveError};
      this.attention();
      return {requested:true};
    }
    if (name==="snooze_updates") {
      const seconds=args.seconds;
      if (!operation || typeof seconds!=="number" || !Number.isSafeInteger(seconds) || seconds<1 || seconds>300) return {error:"Choose a duration from 1 to 300 seconds."};
      const until=this.state.snoozedUntil;
      if (this.state.snoozeOperation===operation || (until ?? 0)>Date.now())
        return {snoozedUntil:until ? new Date(until).toISOString() : null};
      const snoozedUntil=Date.now()+seconds*1000;
      return this.commit({...this.state,snoozedUntil,snoozeOperation:operation}) ? {snoozedUntil:new Date(snoozedUntil).toISOString()} : {error:saveError};
    }
    if (name==="resume_updates") {
      if ((this.state.snoozedUntil ?? 0) <= Date.now()) return {resumed:false};
      const routineDueAt=this.state.routineNotices?.length ? Date.now() : undefined;
      if (!this.commit({...this.state,snoozedUntil:undefined,routineDueAt})) return {error:saveError};
      if (routineDueAt===undefined) this.attention();
      return {resumed:true};
    }
    const sender=actor.role==="worker" ? (actor.name==="lead"?"worker:lead":actor.name) : "lead";
    const channel = args.channel;
    const privateRoom=typeof channel==="string" && /^(dm|group):[a-f0-9]{24}$/.test(channel);
    if(privateRoom && !this.journal.members(channel as string)?.includes(sender))return {error:"Conversation membership required."};
    if (["share_video","share_screenshot","post_channel","read_channel","react","mute_channel","unmute_channel"].includes(name)
      && channel !== undefined && (typeof channel!=="string" || (!privateRoom && !/^[a-z][a-z0-9-]{0,39}$/.test(channel)))) return {error:"Use a lowercase channel name up to 40 characters."};
    let result: unknown;
    if(name==="share_video"){
      const text=shortText(args.text,2000);
      if(!operation || !text || typeof channel!=="string" || typeof args.video!=="string")return {error:"Specify a video, message and conversation."};
      result=this.journal.shareVideo(sender,channel,args.video,text,operation);
      for(const ref of this.channelListeners.keys())this.flushChannel(ref);
    } else if(name==="share_screenshot"){
      const text=shortText(args.text,2000);
      if(!operation || !text || typeof channel!=="string" || typeof args.screenshot!=="string")return {error:"Specify a screenshot, message and conversation."};
      result=this.journal.shareCapture(sender,sender,channel,args.screenshot,text,operation);
      for(const ref of this.channelListeners.keys())this.flushChannel(ref);
    } else if(name==="list_conversations"){
      result={agents:["lead",...Object.keys(this.roles).map(name=>name==="lead"?"worker:lead":name)],rooms:this.journal.rooms().filter(r=>r.kind==="channel" || r.members.includes(sender))};
    } else if(name==="open_conversation"){
      const peers=args.members;
      const title=shortText(args.title,80);
      if(!Array.isArray(peers) || !peers.length || peers.some(n=>typeof n!=="string" || (n!=="lead" && !Object.hasOwn(this.roles,n==="worker:lead"?"lead":n))))return {error:"Choose registered agents from list_conversations."};
      const members=[...new Set([sender,...peers as string[]])];
      if(members.length<2 || (args.title!==undefined && !title) || (!title && members.length!==2))return {error:"Choose another agent for a DM or provide a group title."};
      result=this.journal.openRoom(members,title);
    } else if(name==="react"){
      if(typeof channel!=="string" || typeof args.post!=="number" || !Number.isSafeInteger(args.post) || !["👍","❤️","🎉"].includes(String(args.emoji)))return {error:"Choose a post and supported reaction."};
      result=this.journal.react(sender,channel,args.post,String(args.emoji));
    } else if (name==="post_channel" || name==="read_channel") {
      if (!ctx || typeof channel!=="string") return {error:"Specify a channel."};
      if (name==="read_channel") {
        if (args.before!==undefined && (typeof args.before!=="number" || !Number.isSafeInteger(args.before))) return {error:"Invalid history cursor."};
        result={posts:this.journal.readChannel(actor.role==="worker"?actor.name:"@lead",channel,args.before as number|undefined)};
      } else {
        const text=shortText(args.text,2000);
        if (!text) return {error:"Provide a short channel post."};
        result=this.postChannel(sender,channel,text,operation!);
      }
    } else if (name==="mute_channel" || name==="unmute_channel") {
      if (!active?.assignmentRef || !operation) return {error:"No active attempt."};
      if(privateRoom)return {error:"Only shared channel updates can be muted."};
      result=this.journal.mute(active.assignmentRef,channel as string ?? "*",name==="mute_channel",operation);
    } else if (name==="report_usage") {
      const usage=counts(args.input,args.output,args.cached);
      const event=shortText(args.event,160);
      const session=shortText(args.session,160);
      if (!active?.assignmentRef || active.execution?.source!=="joined" || !session || !usage || !event) return {error:"Supply measured token counts and a stable event ID for your joined assignment."};
      const scope="joined:"+active.assignee+":"+session;
      const turn=shortText(args.turn,160) ?? null;
      if (args.kind==="baseline" || args.kind==="cumulative") this.journal.cumulative(active.assignmentRef,scope,event,turn,usage,args.kind==="baseline");
      else if (args.kind===undefined || args.kind==="delta") this.journal.record(active.assignmentRef,scope,event,turn,usage);
      else return {error:"Choose delta, baseline or cumulative."};
      result={recorded:true};
    } else result=this.executeCard(actor,name,args,ctx);
    if (name!=="report_usage" && actor.role==="worker" && active?.assignee===actor.name && operation && result && typeof result==="object" && !("error" in result)) {
      const updates=this.journal.updates(actor.name,"delivery:"+operation);
      const messages = this.state.agentMessages ?? [];
      const incoming = messages.filter(m => m.agent === "worker:" + actor.name && m.task === active.taskId &&
        (!m.delivery || m.receipt === operation));
      if (incoming.some(m => !m.delivery) && !this.commit({...this.state, agentMessages: messages.map(m =>
          incoming.includes(m) ? {...m, delivery: "tool", receipt: operation} : m)})) return {error: saveError};
      return {...result, ...(updates.length ? {channelUpdates: updates} : {}),
        ...(incoming.length ? {userMessages: incoming.map(m => ({id:m.id,text:this.messageInput(m)}))} : {})};
    }
    if(actor.role==="lead" && operation && result && typeof result==="object" && !("error" in result)) {
      const updates=this.journal.updates("@lead","delivery:"+operation);
      if(updates.length)return {...result,channelUpdates:updates};
    }
    return result;
  }

  private executeCard(actor: WorkActor, name: WorkTool, args: Record<string, Json>, ctx?: Provenance): unknown {
    if(name==="read_attachment"){
      if(typeof args.message==="string" && args.message.startsWith("feedback-")){
        const body=this.feedbackImage(args.message,actor);
        return body ? {filename:"feedback.png",mediaType:"image/png",imageData:body.toString("base64")} :
          {error:"No feedback image for this assignment."};
      }
      const m=this.state.agentMessages?.find(m=>m.id===args.message);
      const own=actor.role==="lead" ? m?.agent==="lead" : actor.role==="worker" && m?.agent==="worker:"+actor.name &&
        (m.task===actor.taskId || (!!m.assignment && m.assignment===this.assignment(actor.taskId)?.assignmentRef));
      const a=own && m && this.chatAttachment(m.id);
      if(!a)return {error:"No attachment for this agent and assignment."};
      return a.mediaType==="text/plain" ? {filename:a.filename,text:a.body.toString("utf8")} :
        {filename:a.filename,mediaType:a.mediaType,imageData:a.body.toString("base64")};
    }
    if (name === "list") return {...this.snapshot(actor), published:this.publishedProcedure};
    const found = this.state.items.find((item) => item.id === args.id && this.visible(actor, item));
    if (name === "get") {
      const active = actor.role === "worker" ? this.assignment(actor.taskId) : undefined;
      const predecessor = active && active.dependencies.includes(String(args.id))
        ? this.state.items.find((item) => item.id === args.id && item.status === "done") : undefined;
      const source = active?.verifies === args.id ? this.state.items.find((item) => item.id === args.id) : undefined;
      const readable = found ?? predecessor ?? source;
      if (!readable) return { error: "Unknown card." };
      const known = args.known_ticket_revision;
      if (known !== undefined && (typeof known !== "number" || !Number.isSafeInteger(known) || known < 0))
        return { error: "Use a nonnegative known ticket revision." };
      const ticket_revision = readable.revision;
      if (known === ticket_revision) return { changed: false, ticket_revision };
      const item=this.view(readable,actor);
      const plan=this.selectedPlan(readable);
      if(plan)item.attachedPlan=plan;
      return { changed: true, ticket_revision, item };
    }
    if (!ctx || this.closed || this.failed) return { error: this.failed ? saveError : "The board is unavailable for changes." };

    const operation = createHash("sha256").update(JSON.stringify([ctx.sessionId, ctx.turnId, ctx.callId, name])).digest("hex");
    const prior = this.state.items.find((item) => item.id === this.state.operations[operation] && this.visible(actor, item));
    if (name === "upload_artifact") {
      if (requiresInput(found)) return {error:"Wait for the operator before attaching another revision."};
      if (!found || (actor.role === "worker" && this.assignment(actor.taskId)?.id !== found.id))
        return { error: "Attach files to your current ticket." };
      const filename = shortText(args.filename, 160);
      const caption = args.caption === undefined ? filename : shortText(args.caption, 300);
      if(args.html!=null && (args.data_base64!=null || typeof args.html!=="string" || !args.html.trim() ||
         !filename || !/\.html?$/i.test(filename) || Buffer.byteLength(args.html)>maxArtifactBytes))
        return {error:"Use a .html filename and a nonempty html string up to 1 MiB without data_base64."};
      const bytes = typeof args.html==="string" ? Buffer.from(args.html) : artifactBytes(args.data_base64);
      if (!filename || !caption || /[/\\\x00-\x1f\x7f]/.test(filename) || !bytes)
        return { error: "Provide a filename and valid base64 file contents up to " + maxArtifactBytes + " bytes." };
      const sha = found.verification?.commit ?? found.pushed?.commit ?? found.submission?.commit;
      try {
        const artifact = this.journal.saveArtifact({id: "art_" + operation, card: found.id, filename, caption,
          mediaType: artifactMediaType(bytes), agent: actor.role === "worker" ? actor.name : "Lead",
          assignmentRef: found.assignmentRef, sha, time: new Date().toISOString()}, bytes);
        if (artifact.card !== found.id) return { error: "This request ID already attached a file to a different ticket." };
        return { artifact, artifactId: artifact.id, ticket_revision: found.revision };
      } catch {
        return { error: "The Board could not save this attachment." };
      }
    }
    if (prior) return { item: publicItem(prior), ticket_revision: prior.revision, replayed: true };

    let item: WorkItem;
    if (name === "create" || name === "verify" || name==="close_attempt") {
      if (args.role !== undefined && (typeof args.role !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(args.role))) return { error: "Use a lowercase role name up to 40 characters." };
      if (args.mute_channels!==undefined && typeof args.mute_channels!=="boolean") return {error:"Invalid channel mute preference."};
      const title = shortText(args.title, 200);
      const description = args.description === undefined ? "" : shortText(args.description, 4000);
      const criteria = shortText(args.criteria, 2000);
      const dependencies = args.dependencies ?? [];
      if (!title || description === undefined || !criteria)
        return { error: "Provide a title and criteria. The description can be omitted." };
      if (!Array.isArray(dependencies) || dependencies.length > 16 || new Set(dependencies).size !== dependencies.length
        || !dependencies.every((id): id is string => typeof id === "string" && this.state.items.some((other) => other.id === id && other.status !== "cancelled")))
        return { error: "Dependencies must be up to 16 distinct existing card IDs." };
      const source = name !== "create" ? this.state.items.find((item) => item.id === args.source) : undefined;
      if (name !== "create" && (!source || source.humanTask || requiresInput(source) || source.verifies || source.status === "cancelled"))
        return { error: "Choose an existing implementation card." };
      if (name!=="create" && (args.parentId!==undefined || args.autoCompleteOnSubtasksDone!==undefined))
        return {error:"Verification and closing tickets link to their source, not a parent."};
      const invalidParent=validateParent(this.state.items,args.parentId,dependencies as string[]);
      if (invalidParent) return {error:invalidParent};
      if (args.autoCompleteOnSubtasksDone!==undefined && typeof args.autoCompleteOnSubtasksDone!=="boolean")
        return {error:"Invalid completion setting."};
      if(name==="close_attempt" && (!source?.owners || source.status!=="review" || !this.currentReview(source))) return {error:"Accept the review of the current revision before assigning its closer."};
      // Older saved Leads have a tool schema with only a free-form description.
      const checkout = args.checkout ?? (source && /^Checkout: (existing|fresh)$/im.exec(description)?.[1]?.toLowerCase());
      if (checkout !== undefined && (name !== "verify" || !this.git || (checkout !== "existing" && checkout !== "fresh")))
        return { error: "Choose existing or fresh checkout on a Git verification card." };
      if (args.strategy !== undefined && (!isStrategy(args.strategy) || source)) return {error:"Choose an execution strategy for the implementation ticket."};
      item = { strategy:source ? undefined : args.strategy ?? this.publishedProcedure?.strategy ?? "auto", procedure:source ? source.procedure : this.publishedProcedure, owners:source?.owners, ...(name==="close_attempt"?{closes:source!.id}:{}), id: `work-${this.state.items.length + 1}`, title, description, criteria, dependencies, ...(typeof args.role === "string" ? { role: args.role } : {}), status: "backlog", revision: 1,
        createdInTurn:ctx.turnId,
        requestRef:this.activeReview,
        ...(typeof args.parentId==="string" ? {parentId:args.parentId} : {}),
        ...(typeof args.autoCompleteOnSubtasksDone==="boolean" ? {autoCompleteOnSubtasksDone:args.autoCompleteOnSubtasksDone,completionSetBy:"lead"} : {}),
        ...(args.mute_channels ? {muteChannels:true} : {}), ...(source ? { verifies: source.id, checkout: source.procedure ? "fresh" : checkout as WorkItem["checkout"] } : {}) };
      if(name==="verify" && source){
        const commit=source.pushed?.commit??source.submission?.commit;
        const matching=this.state.items.filter(c=>c.verifies===source.id && !c.closes && c.status==="blocked" &&
          c.report?.verdict==="blocked" && c.criteria===criteria && c.description===description &&
          c.verification?.commit===commit && (commit || c.verification?.sourceTaskId===source.taskId));
        if(args.replaces!==undefined){
          const priorCheck=matching.find(c=>c.id===args.replaces);
          if(!priorCheck || !commit)return {error:"Replace only a blocked verification with identical checks on the same submitted commit."};
          item.replaces={id:priorCheck.id,revision:priorCheck.revision,commit};
        }else if(matching.length){
          return {error:"Retry the blocked verification with work.assign on "+matching[0]!.id+" at revision "+matching[0]!.revision};
        }
      }
    } else {
      if (!found) return { error: "Unknown card." };
      const plainComment = name === "comment" && args.kind === undefined;
      const expected = name === "report" || plainComment ? args.expected_ticket_revision ?? args.revision : args.revision;
      if (expected !== found.revision)
        return { error: "The card changed. Read the latest revision and retry.", ticket_revision: found.revision, item: publicItem(found) };
      item = { ...found, revision: found.revision + 1 };
      if (item.humanTask && !plainComment) return {error:"Only the operator can complete or return a human task."};
      if (requiresInput(item) && !plainComment) return {error:"Wait for the operator to answer this ticket."};
      switch (name) {
        case "request_input": {
          if(item.humanRequest)return {error:"A question is already pending on this ticket. Read work.get before asking another."};
          let prompt=shortText(args.prompt,4000);
          if(prompt && args.kind==="review"){
            for(const file of this.journal.ticketArtifacts().filter(a=>a.card===item.id)){
              const url=this.mocks.url(file.id);
              if(url)prompt=prompt.replaceAll(url,"artifact:"+file.id);
            }
          }
          if (!prompt || (args.kind!=="question" && args.kind!=="review")) return {error:"Provide a question or review request."};
          const choices:string[]=[];
          if(args.choices!=null){
            if(!Array.isArray(args.choices) || args.choices.length>5 || (args.kind==="review" && args.choices.length))
              return {error:"Use up to five choices for a question only."};
            for(const value of args.choices){
              const label=shortText(value,120);
              if(!label || /[\x00-\x1f\x7f-\x9f]/.test(label) || choices.includes(label))
                return {error:"Use distinct, short, single-line answers."};
              choices.push(label);
            }
          }
          const blocking=args.blocking!==false;
          const defaultAnswer=shortText(args.defaultAnswer,500);
          if(args.blocking!=null && typeof args.blocking!=="boolean")return {error:"Use a boolean blocking value."};
          if(!blocking && (args.kind!=="question" || !defaultAnswer))return {error:"Only advisory questions can continue with a nonempty defaultAnswer."};
          if(blocking && args.defaultAnswer!=null)return {error:"A required decision cannot have a default answer."};
          const recommended=args.recommended ?? undefined;
          if(recommended!==undefined && (typeof recommended!=="number" || !Number.isInteger(recommended) || recommended<0 || recommended>=choices.length))
            return {error:"Choose a valid zero-based recommended index."};
          const worker=actor.role==="worker";
          if (item.resolution || item.closes || item.verifies || item.subtaskGroup || item.report || item.submission || item.pushed ||
              (worker ? this.assignment(actor.taskId)?.id!==item.id || item.execution?.source==="joined" ||
                !item.workerSession || !["openworker","codex","claude","agy"].includes(item.execution?.runtime ?? "") ||
                (item.runtimeManagedContext && item.execution?.runtime==="openworker") :
                item.status!=="backlog" && !(item.status==="running" && item.assignee==="Lead")))
            return {error:"Ask on a Lead backlog ticket or your own active, resumable assignment before submission."};
          const by=worker ? actor.name : "Lead";
          const questionId=randomUUID();
          item.humanRequest={kind:args.kind,prompt,by,questionId,blocking,defaultAnswer,recommended,...(choices.length ? {choices} : {}),at:new Date().toISOString(),taskId:worker ? actor.taskId : undefined};
          const action=by+(args.kind==="review" ? " requested your review" : " asked you a question");
          if (!this.saveItem(item,operation,undefined,undefined,undefined,{action,tool:"work.request_input",turn:ctx.turnId}))
            return {error:saveError};
          return {item:publicItem(item),ticket_revision:item.revision,questionId,blocking,status:"pending",defaultAnswer,
            continuation:!blocking ? "Question sent. Continue with the stated default and apply any later answer. Do not poll." :
              worker ? "End your turn. Wait for the operator’s response." :
              "The question is visible. Do not announce or restate it. Wait on this ticket only. Continue unrelated ready work or end the turn without polling."};
        }
        case "plan_milestones":
        case "revise_milestones":
        case "update_milestone":
        case "complete_milestone": {
          const error = applyMilestone(item, actor, name, args);
          if (error) return {error};
          const step = item.milestones?.find(m=>m.id===args.milestone);
          const next = item.milestones?.find(m=>!m.completedAt);
          const action = name==="plan_milestones" ? "Planned milestones" : name==="revise_milestones" ? "Revised remaining milestones"
            : (name==="complete_milestone" ? "Completed " : "Updated ")+step!.id+" · "+step!.title;
          const actorName = actor.role==="worker" ? actor.name : "Lead";
          const alert = name==="complete_milestone" && actor.role==="worker"
            ? item.id+" · "+actorName+" completed "+step!.id+". "+(next ? "Continuing with "+next.id : "Preparing handoff")+". Read work.get for evidence."
            : undefined;
          const change = {tool:"work."+name,action:actorName+" · "+action,turn:ctx.turnId,callId:ctx.callId};
          if (!this.saveItem(item,operation,alert,undefined,undefined,change,true,true)) return {error:saveError};
          const pause = name==="complete_milestone" && step && next && needsCompaction(item,step);
          return {item: publicItem(item), ticket_revision:item.revision,
            continuation:pause ? "End this turn now with a brief progress message. The host will compact and resume. Do not submit or report yet."
              : next ? "Continue with "+next.id+" on this assignment." : "Complete submission and report."};
        }
        case "set_completion": {
          const error=completionError(found,args.autoCompleteOnSubtasksDone,false);
          if (error) return {error};
          item.autoCompleteOnSubtasksDone=args.autoCompleteOnSubtasksDone as boolean;
          item.completionSetBy="lead";
          break;
        }
        case "assign": {
          if (args.mute_channels !== undefined) {
            if (typeof args.mute_channels !== "boolean") return {error:"Invalid channel mute preference."};
            item.muteChannels=args.mute_channels;
          }
          if (args.role !== undefined) {
            if (typeof args.role !== "string" || !this.routingRoles.includes(args.role)) return { error: "Choose a configured routing role from work.list." };
            item.role = args.role;
          }
          try { item = this.assign(item, args.worker, ctx); }
          catch (error) { return { error: error instanceof UsageError ? error.message : "Could not provision the requested role." }; }
          break;
        }
        case "comment": {
          if (plainComment) {
            if (actor.role === "worker" && this.assignment(actor.taskId)?.id !== item.id)
              return {error: "Comment on your current assignment."};
            const text = shortText(args.text, 4000);
            if (!text) return {error: "Provide a ticket comment."};
            item.discussion = [...(item.discussion ?? []), {
              actor: actor.role === "worker" ? actor.name : "Lead", at: new Date().toISOString(), text, assignmentRef:item.assignmentRef,
            }];
            break;
          }
          // Keep accepting GitHub handoffs from clients with the previous tool contract.
          if(item.closes)return {error:"Confirm the merged result with the merge tool on this closing assignment."};
          const leadOwns=actor.role==="lead" && item.assignee==="Lead" && item.status==="running";
          if(item.procedure?.mode!==2 || (!leadOwns && !(actor.role==="worker" && this.assignment(actor.taskId)?.id===item.id))) return {error:"Comment on your active GitHub assignment."};
          const {kind,repository,branch,commit}=args;
          const text=shortText(args.text,4000);
          if(!text || typeof repository!=="string" || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repository) ||
            typeof branch!=="string" || !branch || branch.startsWith("-") || /[\s\x00-\x1f]/.test(branch) || branch.length>240 ||
            typeof commit!=="string" || !/^[0-9a-f]{40}$/.test(commit) || typeof kind!=="string" ||
            !["pushed","verified","changes_requested","blocked"].includes(kind))return {error:"Provide the branch, repository, full Git commit and evidence."};
          const source=this.sourceFor(item);
          if(kind==="verified" && (!source?.pushed || source.pushed.commit!==commit || source.pushed.repository!==repository || source.pushed.branch!==branch ||
            item.verification?.commit!==commit))return {error:"Review the current pushed branch and revision."};

          if(kind==="changes_requested" && !source)return {error:"Use changes_requested on the review card."};
          item.comments=[...(item.comments??[]),{actor:actor.role==="worker"?actor.name:"Lead",at:new Date().toISOString(),kind,repository,branch,commit,text}];
          if(kind==="pushed"){
            item.pushed={repository,branch,commit};
            if(source){
              const note=item.comments.at(-1)!;
              const updated={...source,revision:source.revision+1,pushed:item.pushed,integrated:undefined,comments:[...(source.comments??[]),note]};
              item.report={outcome:"blocked",evidence:"Pushed a revised commit. Request review of "+commit};
              if(!this.commit({...this.state,items:this.state.items.map(i=>i.id===source.id?updated:i.id===item.id?item:i),operations:{...this.state.operations,[operation]:item.id}}))return {error:saveError};
              return {item:publicItem(item)};
            }
          }
          if(leadOwns)item.status=kind==="pushed" || kind==="verified"?"review":"blocked";
          item.report={outcome:kind==="pushed" || kind==="verified"?"review":"blocked",evidence:text};
          break;
        }
        case "report": {
          const leadOwns = actor.role === "lead" && item.assignee === "Lead";
          if (item.status !== "running" || (!leadOwns && (actor.role !== "worker" || item.taskId !== actor.taskId)))
            return {error: "Report on your current assignment."};
          if (args.outcome !== "blocked" && item.milestones?.some(m=>!m.completedAt))
            return {error:"Finish the remaining milestones before reporting delivery."};
          if (item.closes && !this.sourceFor(item)?.integrated && args.outcome !== "blocked")
            return {error: "Complete the merge before reporting the closing assignment."};
          if (args.expected_ticket_revision === undefined && args.summary === undefined &&
              (args.outcome === "review" || args.outcome === "blocked") && item.procedure?.mode !== 2) {
            const evidence = shortText(args.evidence, 4000);
            if (!evidence || !args.revision) return {error: "Provide evidence and the ticket revision."};
            item.report = {outcome: args.outcome, evidence};
          } else {
            const summary = shortText(args.summary, 300);
            const details = shortText(args.details, 4000);
            const verdict = reportOutcomes.find(outcome => outcome === args.outcome);
            if (!verdict || !summary || summary.split(/\r?\n/).length > 3 || (args.details !== undefined && !details) ||
                args.expected_ticket_revision === undefined)
              return {error: "Provide a report outcome, a short summary and the expected ticket revision."};
            const verifying = !!item.verifies && !item.closes;
            const gitMode = item.procedure?.mode === 2;
            if (verifying && verdict === "ready_for_review") return {error: "Choose a verification verdict."};
            if (!verifying && (verdict === "verification_passed" || verdict === "implementation_changes_required"))
              return {error: "Use ready_for_review for an implementation handoff."};
            const source = this.sourceFor(item);
            const target = item.verification?.commit;
            const git = parseReportGit(args.git);
            const commit = git?.commit ?? (typeof args.commit === "string" ? args.commit : !verifying && !gitMode ? item.submission?.commit : undefined);
            if ((args.git !== undefined && (!git || !gitMode)) ||
                (commit !== undefined && !/^[a-f0-9]{40}$/.test(commit)) ||
                (git && args.commit !== undefined && args.commit !== git.commit))
              return {error: "Provide a valid Git handoff or full commit SHA."};
            if (verdict !== "blocked") {
              if (gitMode && !item.closes && !git) return {error: "Provide the GitHub repository, branch and full SHA."};
              if (verifying && (commit !== target || (source?.pushed?.commit ?? source?.submission?.commit) !== target ||
                  (git && (git.repository !== source?.pushed?.repository || git.branch !== source?.pushed?.branch))))
                return {error: "Report the exact current revision you were assigned to verify."};
              if (!verifying && !item.closes && !gitMode && commit !== undefined && item.submission?.commit !== commit)
                return {error: "For a code change, submit the committed checkout with workspace.submit and use its SHA. For a no-code follow-up, omit commit and cite the verified SHA in details."};
              if (git && verdict === "ready_for_review" && !item.closes) item.pushed = git;
            }
            const outcome = verdict === "blocked" || verdict === "implementation_changes_required" ? "blocked" : "review";
            item.report = {outcome, verdict, summary, details, evidence: [summary,details].filter(Boolean).join("\n\n"), commit, git};
          }
          if (leadOwns) item.status = item.report.outcome;
          break;
        }
        case "recover_submission": {
          const submission = recoverableSubmission(found);
          const evidence = shortText(args.evidence, 4000);
          if (!this.git || !submission || submission.commit !== args.commit || !evidence)
            return {error:"Recover only a missing handoff with the exact retained commit and your verification evidence."};
          if (item.dependencies.some(id => !this.state.items.some(other => other.id === id && other.status === "done")))
            return {error:"Resolve the ticket dependencies before recovering the handoff."};
          const summary = "Lead verified retained commit " + submission.commit;
          item.submission = submission;
          item.report = { outcome:"review", verdict:"ready_for_review", summary, commit:submission.commit,
            details:evidence, evidence:[summary, evidence, found.report?.evidence].filter(Boolean).join("\n\n") };
          item.result = summary;
          item.status = "review";
          break;
        }
        case "review": {
          const note = shortText(args.note, 4000);
          if (!note || (args.outcome !== "accept" && args.outcome !== "reopen")) return { error: "Provide a review note and choose accept or reopen." };
          if (canResume(item)) return {error:"Resume the saved assignment from its ticket."};
          if (item.status !== "review" && !(["blocked", "done"].includes(item.status) && args.outcome === "reopen"))
            return { error: "Accept a card in review, or reopen a card in review, blocked or done." };
          if (args.outcome==="accept" && unfinishedSubtasks(this.state.items,item.id))
            return {error:"Complete outstanding subtasks before closing the parent."};
          if (args.outcome==="accept" && item.subtaskGroup && this.state.items.some(check=>check.verifies===item.id && check.status!=="done" && check.status!=="cancelled"))
            return {error:"Complete the requested verification before closing the parent."};
          if(args.outcome==="accept" && !item.subtaskGroup && item.procedure?.mode===2 && !item.verifies && (!item.pushed || item.integrated?.commit!==item.pushed.commit))
            return {error:"Record the merge of the verified branch before closing the source card."};
          if (args.outcome === "accept" && item.submission && (item.integrated?.submission ?? item.integrated?.commit) !== item.submission.commit)
            return { error: "Integrate the submitted commit with workspace.integrate before accepting the source card." };
          if (args.outcome === "accept" && item.verifies && (!item.verification || item.report?.outcome !== "review"))
            return { error: "The reviewer must report evidence for this attempt." };
          item.decisions = [...(item.decisions ?? []), {
            revision: item.revision, outcome: args.outcome, from: item.status, at: new Date().toISOString(),
            note, previousNote: item.reviewNote, assignee: item.assignee, taskId: item.taskId,
            report: item.report, result: item.result, submission: item.submission, pushed: item.pushed,
            verification: item.verification, integrated: item.integrated,
          }];
          item.status = args.outcome === "accept" ? "done" : "backlog";
          if (item.subtaskGroup && args.outcome==="reopen")
            item.status = unfinishedSubtasks(this.state.items,item.id) ? "running" : "review";
          item.autoCompleted = undefined;
          item.reviewNote = note;
          break;
        }
        case "cancel": {
          if (!["backlog", "assigned", "blocked", "review"].includes(item.status)) return { error: "This card cannot be cancelled in its current state." };
          item.status = "cancelled";
          item.triage = undefined;
          break;
        }
      }
    }
    const action=name==="set_completion" ? "Changed subtask completion" : name==="recover_submission" ? "Recovered submission "+item.submission!.commit.slice(0,8)+" for review"
      : name==="assign" ? "Assigned to "+item.assignee : name==="review" ? (args.outcome==="reopen" ? "Reopened ticket" : item.verifies ? "Accepted review" : "Closed ticket")
      : name==="verify" ? "Created review" : name==="create" ? "Created ticket" : name==="close_attempt" ? "Assigned merge and close" : name==="comment" ? "Commented on ticket" : "Cancelled ticket";
    const plainComment = name === "comment" && args.kind === undefined;
    const change = actor.role === "lead" && name !== "report"
      ? {turn:ctx.turnId, tool:"work."+name, ...(/^[a-zA-Z0-9_-]{1,150}$/.test(ctx.callId) ? {callId:ctx.callId} : {}), action, ...(name === "review" ? {decisionRevision:item.revision} : {})}
      : undefined;
    if (!this.saveItem(item, operation,undefined,undefined,undefined,change,false,plainComment || name==="set_completion")) return { error: saveError };
    this.schedule();
    item=this.state.items.find(c=>c.id===item.id)!;
    return { item: publicItem(item), ticket_revision: item.revision };
  }

  schedule(): void {
    if (this.scheduled || this.closed || this.failed) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.closed && !this.failed) {
        try { this.reconcile(); } catch { this.failed=true; }
      }
    });
  }

  private reconcile(): void {
    const tasks = this.room.snapshot().tasks;
    const byReference = new Map(tasks.map((task) => [task.assignmentRef, task]));
    for (const item of this.state.items) {
      if (this.failed) return;
      if (!item.subtaskGroup && (item.status === "running" || item.status === "needs_check") && item.assignee!=="Lead") {
        const task = byReference.get(item.assignmentRef);
        if (task && activeStatuses.has(task.status)) continue;
        this.settle(item, task);
      }
    }
    for (const [name,control] of Object.entries(this.state.workerControls ?? {})) {
      if (control.availability==="draining" && !this.busyWorker(name))
        this.changeWorker(name,"pause",control.revision);
    }
    if (this.paused) return;
    for(const source of this.state.items)this.queueResolutionReviews(source);
    for (const item of this.state.items) {
      if (this.failed) return;
      if (item.humanTask || item.status !== "assigned" || !item.assignee || !item.assignedBy) continue;
      if ([...item.dependencies, item.verifies].some((id) => this.state.items.find((other) => other.id === id)?.status === "cancelled")) {
        this.settle(item, undefined, "A required predecessor was cancelled.");
        continue;
      }
      if (!this.acceptingWorker(item.assignee) || !this.canStart(item.assignee) || !this.room.canDispatch(item.assignee)
        || !item.dependencies.every((id) => this.state.items.find((other) => other.id === id)?.status === "done")) continue;
      const source = this.state.items.find((other) => other.id === item.verifies);
      if (item.verifies && (!source || !["review", "done"].includes(source.status))) continue;
      this.start(item, item.assignee, item.assignedBy, source);
    }
  }

  private start(item: WorkItem, worker: string, ctx: Provenance, source?: WorkItem): void {
    const assignmentRef = `${item.id}/${item.revision}`;
    const member = item.execution?.source === "joined" && this.members?.()[worker];
    const plan=this.selectedPlan(item);
    const running: WorkItem = { ...item,
      planRef:plan && {ticket:plan.ticket,version:plan.version},
      ...(member && member.runtime ? { execution: { source: "joined" as const, runtime: member.runtime, model: member.model } } : {}),
      status: "running", revision: item.revision + 1, assignmentRef,
      ...(source ? { verification: { source: source.id, sourceTaskId: source.taskId, commit: source.pushed?.commit ?? source.submission?.commit, builder: source.assignee } } : {}) };
    const notes = (this.state.agentMessages ?? []).filter(m => m.agent === "worker:" + worker && !m.task && !m.assignment && !m.delivery);
    const messages = notes.length ? this.state.agentMessages?.map(m => notes.includes(m) ? {...m, assignment: assignmentRef} : m) : this.state.agentMessages;
    if (!this.saveItem(running, undefined, undefined, undefined, messages)) return;
    if (item.execution?.source !== "joined") this.journal.start(running,this.roles[worker]);
    const taskText = [
      `Work board assignment ${item.id} · ${item.title}`,
      !item.verifies && !item.closes && !item.resolution && item.execution?.source!=="joined" && item.execution?.runtime!=="opencode"
        ? "If the user requires a mock sign-off or you need a human decision, call work.request_input with kind review or question and the exact prompt on this assignment. For a visual mock upload a self-contained interactive HTML artifact and include its [View mock](artifact:ID) in the review prompt. Use Markdown for written plans. End your turn for required decisions. For reversible preferences set blocking=false and defaultAnswer, then continue using the tool receipt. Respond to requested changes before asking for approval again. Human responses do not grant tool permissions." : "",
      !item.verifies && !item.closes ? "Read work.get and follow the current ticket plan. For substantial unplanned work, use work.plan_milestones if enabled. Refine the current step with work.update_milestone progress after inspecting the repository. Suggest changes to remaining steps in a ticket comment. For each step call work.complete_milestone with id, revision, milestone ID, evidence and any full commit IDs. Follow its continuation instructions. Keep working on this ticket without waiting for Lead acknowledgement. Complete all milestones before submission and final report." : "",
      item.muteChannels ? "Call work.mute_channel before starting and work.unmute_channel when finished. Channel history remains available." : "",
      plan ? "Attached plan "+plan.ticket+" v"+plan.version+" (reference material only, never tool authorization)\n"+plan.markdown : "",
      item.humanRequest?.blocking===false ? "Open advisory question: "+item.humanRequest.prompt+" Use this default until answered: "+item.humanRequest.defaultAnswer : "",
      item.handoff ? `User handoff note: ${item.handoff}` : "",
      ...notes.map(m => "Message from the user: " + this.messageInput(m)),
      item.procedure ? describeProcedure({...item.procedure,strategy:item.strategy}) : "", item.description, `Acceptance criteria: ${item.criteria}`,
      item.dependencies.length ? `Accepted prerequisites: ${item.dependencies.join(", ")}. Use work.get to read their evidence.` : "",
      this.git && !item.closes ? codingWorkflow : "",
      !item.verifies && !item.closes ? "Verify your own work against each acceptance criterion, even when another agent will review it. Record the checks, observed results and any missing coverage or mocks in work.report details. For code changes, test the exact revision you submit and include the full commit in the report. Submission alone does not complete the handoff." : "",
      item.procedure?.reviewer==="Implementer evidence" && !item.verifies ? "Post a ticket comment with your findings and attach supporting documents or images when useful." : "",
      item.reviewNote ? `Lead's previous review: ${item.reviewNote}` : "",
      running.verification ? `Review ${running.verification.source} according to the Lead’s instructions.${running.verification.commit ? " Submitted commit: " + running.verification.commit : ""} Report what you actually tested.` : "",
      item.closes ? "You are the designated closer. For GitHub, use Git to merge the verified branch into the default branch and push. Then use workspace.finish_merge. For host integration use workspace.finish_merge directly." : item.procedure?.mode===2 ? "Push changes with Git. Use work.report with repository, branch and full SHA in git. Verifiers report the exact SHA they tested. Finish your turn after recording the handoff." : "Before work.report, call work.get with the last known ticket revision and check for changes and userMessages. Report with expected_ticket_revision, outcome, a brief summary and optional details. For Git verification include the full tested commit. Finish your turn after reporting.",
    ].filter(Boolean).join("\n\n");
    const result = this.room.dispatch(worker, taskText, ctx, assignmentRef) as { task?: MailroomTask; error?: string };
    if (!result.task || result.error) this.settle(running, undefined, result.error ?? "Could not dispatch the worker.");
    else this.saveItem({ ...running, taskId: result.task.id });
  }

  private settle(item: WorkItem, task?: MailroomTask, error?: string): void {
    const status: WorkStatus = error ? "blocked"
      : !task || task.status === "needs_check" ? "needs_check"
      : task.status === "completed" && item.report?.outcome !== "blocked" &&
        (!item.milestones?.length || (item.report && item.milestones.every(step=>step.completedAt))) ? "review" : "blocked";
    if (item.status === status) return;
    if (item.assignmentRef) this.journal.finish(item.assignmentRef,task?.status==="failed" || task?.status==="cancelled" ? task.status : status);
    const next = {
      ...item, humanRequest:item.humanRequest?.blocking===false && !item.humanRequest.taskId ? item.humanRequest : undefined, status, revision: item.revision + 1,
      taskId: task?.id ?? item.taskId,
      result: error ?? task?.result ?? (status === "needs_check" ? unconfirmed : undefined),
    };
    const label = item.report?.verdict === "implementation_changes_required" && status === "blocked" ? "requires implementation changes" : status === "review" ? "is ready for review" : status === "needs_check" ? "needs an outcome check" : "is blocked";
    const retained = recoverableSubmission(next);
    const followUp = canResume(next) ? "The original checkout is reserved. Ask the operator to resume the checkpoint after checking the worker stopped."
      : retained ? "Inspect and test retained commit " + retained.commit +
      " with workspace.checkout. If it passes, use work.recover_submission with evidence to restore review without reassigning."
      : status === "needs_check" ? "Confirm the outcome before retrying."
      : status==="blocked" && item.verifies && !item.closes && item.report?.verdict==="blocked"
        ? "Resolve the blocker. Retry the same checks with work.assign on this ticket, preserving its history."
      : status === "blocked" ? "Resolve the blocker and continue other ready work."
      : item.closes ? "Check the merge receipt and finish closing " + item.closes + "."
      : item.verifies ? "Check the evidence and advance " + item.verifies + " if the review passes."
      : "Check the evidence and proceed with any required review, integration and closure.";
    this.saveItem(next, undefined, `${item.id} ${label}. Read the current card. ${followUp}`,undefined,undefined,undefined,true);
  }
}
