import { artifactViewer } from "./artifact-viewer.js";
import { approvalHelp, approvalLabels } from "./approval-modes.js";
import type { ApprovalMode } from "./config.js";
import { modelName } from "./model-catalog.js";
import { workshopRoles, machineRoles, avatarShade, portraitRole } from "./avatar-themes.js";
import { leadMemoryPanel } from "./lead-memory-client.js";
import type { TicketArtifact } from "./ticket-artifacts.js";
import { compactPolicies, strategies, type Strategy, modes,choices,stageOwners,stages,stepDescriptions,type Procedure } from "./procedures.js";
import { leadPreferenceChoices, leadPreferenceFields, leadPreferenceMaxLength, leadPreferenceSections, type LeadPreferences, type SavedLeadPreferences } from "./lead-preferences.js";
import type { Attempt, ChannelPost, ConversationRoom, VideoAttachment } from "./attempt-journal.js";
import type { Json, MailroomTask, MailroomTraceEvent } from "@openworkerai/harness-sdk";
import type { BoardDecision, ActivityDetails, ActivityEdit, SessionViewSnapshot, TraceEvent, TraceStatus, TraceTurn } from "./trace.js";
import type { LeadBoardChange, WorkerAssignment, WorkItem, WorkStatus } from "./work-board.js";

// While an agent controls the screen, the server pauses it and asks for a second step
// before any change. The step opens after a short wait, so it is a person who gives it.
const sendPlain = window.fetch.bind(window);
function confirmWhileControlled(message: string, waitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const shade = document.createElement("div");
    shade.setAttribute("role", "alertdialog");
    shade.setAttribute("aria-modal", "true");
    shade.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center";
    const box = document.createElement("div");
    box.style.cssText = "background:#fff;color:#111;max-width:420px;margin:16px;padding:20px;border-radius:10px;font:14px/1.5 system-ui,sans-serif;box-shadow:0 10px 40px rgba(0,0,0,.4)";
    const text = document.createElement("p");
    text.style.cssText = "margin:0 0 16px";
    text.textContent = message;
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:8px;justify-content:flex-end";
    const button = (label: string, strong: boolean) => {
      const made = document.createElement("button");
      made.type = "button";
      made.textContent = label;
      made.style.cssText = "padding:6px 14px;border-radius:6px;border:1px solid #888;cursor:pointer;font:inherit;" + (strong ? "background:#111;color:#fff" : "background:#fff;color:#111");
      return made;
    };
    const cancel = button("Cancel", false), confirm = button("Confirm", true);
    confirm.disabled = true;
    confirm.style.opacity = ".4";
    const done = (yes: boolean) => { clearTimeout(open); shade.remove(); resolve(yes); };
    const open = setTimeout(() => { confirm.disabled = false; confirm.style.opacity = "1"; }, waitMs + 100);
    cancel.onclick = () => done(false);
    confirm.onclick = () => { if (!confirm.disabled) done(true); };
    row.append(cancel, confirm);
    box.append(text, row);
    shade.append(box);
    document.body.append(shade);
    cancel.focus();
  });
}
window.fetch = async (input, init) => {
  const first = await sendPlain(input, init);
  if (first.status !== 428) return first;
  const asked = await first.clone().json().catch(() => null) as { confirm?: string; error?: string; waitMs?: number } | null;
  if (!asked?.confirm) return first;
  const headers = new Headers(init?.headers);
  const yes = await confirmWhileControlled(asked.error ?? "An agent controls the screen. Confirm this change.", asked.waitMs ?? 1500);
  headers.set("X-OpenWorker-Confirm", yes ? asked.confirm : "cancel");
  return sendPlain(input, { ...init, headers });
};

const taskLabels = {
  queued: "Queued", running: "Running", waiting: "Waiting", completed: "Completed",
  failed: "Failed", cancelled: "Stopped", needs_check: "Needs check",
};
const topicLabels = { assignment: "Task assigned", result: "Result" };
const turnLabels: Record<TraceStatus, string> = {
  running: "Running", waiting: "Waiting for input", completed: "Completed",
  failed: "Failed", cancelled: "Stopped", interrupted: "Interrupted",
};
const formatDate = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric" });
const formatTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const formatTraceTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
const formatTurnDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function find<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function bindAppearance(id: string, key: string, attribute: string): void {
  const picker = find<HTMLSelectElement>(id);
  try {
    const saved = localStorage.getItem(key);
    if (saved && [...picker.options].some(option => option.value === saved)) picker.value = saved;
  } catch {
    // Use the default when browser storage is unavailable.
  }
  const apply = () => { document.documentElement.dataset[attribute] = picker.value; };
  apply();
  picker.addEventListener("change", () => {
    apply();
    try {
      localStorage.setItem(key, picker.value);
    } catch {
      // The preference still applies to the current page.
    }
  });
}

bindAppearance("appearance", "openworker.appearance", "theme");


const connection = find<HTMLSpanElement>("connection");
const title = find<HTMLSpanElement>("thread-title");
const titleIcon = find<HTMLSpanElement>("thread-icon");
const workerViews = find<HTMLDivElement>("worker-views");
const nav = workerViews.closest("nav")!;
const storageNotice = find<HTMLParagraphElement>("storage-notice");
const workLink = find<HTMLButtonElement>("work-link");
const workView = find<HTMLElement>("work-board");
const workColumns = find<HTMLDivElement>("work-columns");
const workDetail = find<HTMLElement>("work-detail");
const workNotice = find<HTMLParagraphElement>("work-notice");

let selected = "lead";
let requestedSettingsPane: string | undefined;
let activeSettingsPane: string | undefined;
let fullTask=false;
let historyMode=false;
let chatScroll=0;
let runId:string|undefined;
let chatTaskId: string | undefined;
let data: SessionViewSnapshot = { tasks: [], messages: [], sessionTrace: { turns: [] } };
let revision = "";
let rosterRevision = "";
let selectedWork: string | undefined;
let workRevision = "";
let chooseInitialView = true;
let agentRevision = "";

const sidebar=find("sidebar"), hideSidebar=find("hide-sidebar"), showSidebar=find("show-sidebar");
function sidebarVisible(visible:boolean, remember:boolean) {
  sidebar.hidden=!visible;
  showSidebar.hidden=visible;
  sidebar.parentElement!.classList.toggle("sidebar-hidden",!visible);
  if(remember) {
    (visible ? hideSidebar : showSidebar).focus();
    try { localStorage.setItem("openworker.sidebar",visible?"shown":"hidden"); } catch { /* Storage is optional. */ }
  }
}
hideSidebar.onclick=()=>sidebarVisible(false,true);
showSidebar.onclick=()=>sidebarVisible(true,true);
try { sidebarVisible(localStorage.getItem("openworker.sidebar")!=="hidden",false); } catch { /* Start expanded. */ }

function workerNames(): string[] {
  return [...new Set([...(data.workers ?? (data.worker ? [data.worker] : [])), ...Object.keys(data.workBoard?.roles ?? {})])];
}

function agentCountLabel(count: number): string {
  return count === 1 ? "1 agent" : count + " agents";
}

function setAgentPortrait(avatar:HTMLElement,name:string,role:string,index:number,category?:string){
  const staff=data.workBoard?.staffing;
  avatar.dataset.portrait=String(index);
  avatar.dataset.avatarRole=portraitRole(role,category ?? staff?.catalog?.[role]?.category,staff?.types[role]?.tags);
  avatar.dataset.shade=String(avatarShade(name));
}

function previewAvatars(theme: string){
  const illustrated=theme==="workshop" || theme==="animal-machines";
  const roles=theme==="animal-machines"?[...machineRoles,["robot","Other roles"]]:theme==="workshop"?workshopRoles:
    [["lead","Lead"],["worker-1","Worker 1"],["worker-2","Worker 2"],["worker-3","Worker 3"],["worker-4","Worker 4"]];
  const grid=find("avatar-roster-grid"),variants=find("avatar-variants");
  grid.replaceChildren();variants.replaceChildren();
  find("avatar-roster-note").textContent=theme==="animal-machines"?"Roles without a matching animal use a robot portrait.":"";
  for(const [index,[role,label]] of roles.entries()){
    const figure=element("figure"),avatar=element("span",undefined,"avatar agent-portrait");
    setAgentPortrait(avatar,role!,role!,index%5);avatar.setAttribute("aria-hidden","true");
    figure.append(avatar,element("figcaption",label));grid.append(figure);
  }
  if(illustrated){
    variants.append(element("span","Implementer shades"));
    for(let i=1;i<=6;i++){
      const name="implementer-"+i,avatar=element("span",undefined,"avatar agent-portrait");
      setAgentPortrait(avatar,name,"implementer",1);avatar.title=name;variants.append(avatar);
    }
  }
}
function avatarPicker() {
  const key = "openworker.avatarStyle";
  const choices = [["robots","Robots"], ["animals","Woodland Crew"], ["workshop","Workshop tools"], ["animal-machines","Mecha Squad"]] as const;
  let saved: string | null = null;
  try { saved = localStorage.getItem(key); } catch { /* Session only. */ }
  const active = choices.find(([value]) => value === saved)?.[0] ?? "robots";
  function select(theme: string) {
    document.documentElement.dataset.avatars = theme;
    previewAvatars(theme);
  }
  for (const [theme, name] of choices) {
    const row = element("label");
    const radio = element("input");
    radio.type = "radio";
    radio.name = "avatar-style";
    radio.value = theme;
    radio.checked = theme === active;
    radio.onchange = () => {
      select(theme);
      try { localStorage.setItem(key, theme); } catch { /* Session only. */ }
    };
    const sample = element("span", undefined, "avatar-samples");
    sample.dataset.avatars = theme;
    sample.setAttribute("aria-hidden", "true");
    for (const [index,[role]] of machineRoles.entries()) {
      const avatar = element("span", undefined, "avatar agent-portrait");
      setAgentPortrait(avatar, role, role, index);
      sample.append(avatar);
    }
    row.append(radio, element("span", name), sample);
    find("avatar-options").append(row);
  }
  select(active);
}
avatarPicker();

function workerEntry(name: string,index:number): HTMLButtonElement {
  const button = element("button", undefined, "nav-item");
  button.type = "button";
  button.dataset.view = "worker:" + name;
  const avatar = element("span", undefined, "avatar worker agent-portrait");
  setAgentPortrait(avatar,name,data.workBoard?.roles[name] ?? "implementer",1+index%4);
  avatar.setAttribute("aria-hidden", "true");
  const label = element("span", name, "nav-agent");
  const muted=data.workBoard?.telemetry?.attempts.find(a=>a.agent===name && a.muted.length);
  button.append(avatar);
  if (muted) {
    const glyph=element("span",undefined,"muted-channel");
    glyph.title="Channel updates muted · "+muted.muted.join(", ")+" · "+muted.card;
    glyph.setAttribute("role","img"); glyph.setAttribute("aria-label",glyph.title);
    glyph.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m3 3 18 18M9 5a6 6 0 0 1 9 5v3M6 9v4l-2 4h11M10 20a2 2 0 0 0 4 0"/></svg>';
    button.append(glyph);
  }
  button.append(label);
  return button;
}

const agentSearch=find<HTMLInputElement>("agent-search");
function filterSidebarAgents(){
  const buttons=find("agent-scroll").querySelectorAll<HTMLButtonElement>("button[data-view]");
  agentSearch.hidden=buttons.length<=10;
  find("agent-scroll").classList.toggle("long-roster",!agentSearch.hidden);
  if(agentSearch.hidden)agentSearch.value="";
  const query=agentSearch.value.trim().toLowerCase();
  let matches=0;
  for(const button of buttons){
    const name=button.dataset.view==="lead"?"Lead":button.dataset.view!.slice(7);
    const role=data.workBoard?.roles[name] ?? "";
    button.hidden=!!query && ![name,role,data.workBoard?.staffing?.types[role]?.label ?? ""].join(" ").toLowerCase().includes(query);
    if(!button.hidden)matches++;
  }
  find("agent-no-matches").hidden=matches!==0;
}
agentSearch.oninput=filterSidebarAgents;

function traceEntry(event: MailroomTraceEvent): HTMLLIElement {
  const node = element("li", undefined, "trace-event");
  node.dataset.kind = event.kind;
  node.append(element("strong", event.label));
  const elapsed = event.durationMs === undefined ? "" : ` · ~${event.durationMs} ms observed`;
  const info = `${event.kind[0]?.toUpperCase()}${event.kind.slice(1)} · ${formatTraceTime.format(new Date(event.time))}`;
  node.append(element("span", info + (event.detail ? " · " + event.detail : "") + elapsed, "trace-meta"));
  return node;
}

function showTask(event: MouseEvent): void {
  if (!(event.target instanceof HTMLElement)) return;
  const button = event.target.closest<HTMLButtonElement>("button[data-task]");
  const task = button?.dataset.task;
  if (!task) return;
  const entry=data.tasks.find(t=>t.id===task);
  if (entry) go(attemptRoute(entry));
}
workDetail.addEventListener("click", showTask);
type TimelineEvent = Omit<MailroomTraceEvent, "kind"> & {
  kind: MailroomTraceEvent["kind"] | "handoff" | "result";
  worker?: string;
  task?: MailroomTask;
  text?: string;
  since?: string;
};

function timeline(turn: TraceTurn, related: MailroomTask[]): TimelineEvent[] {
  const events: TimelineEvent[] = [...turn.events];
  const calls = new Map(turn.events.filter((event) => event.kind === "tool" && event.detail === "Started")
    .map((event) => [event.callId, event.time]));
  for (const task of related) {
    const result = data.messages.find((message) => message.kind === "result" && message.taskId === task.id);
    const since = calls.get(task.leadCallId);
    events.push({
      kind: "handoff", time: task.createdAt, label: "Delegated to " + task.worker, detail: taskLabels[task.status],
      task, since, text: result || !task.result ? task.text : task.text + "\n\n" + task.result,
    });
    for (const event of task.trace ?? []) events.push({ ...event, since, worker: task.worker });
    if (result) events.push({ kind: "result", time: result.time, since, label: "Worker result", worker: task.worker, text: result.text });
  }
  if (turn.finishedAt) events.push({
    kind: "result", time: turn.finishedAt, label: "Lead result", detail: turnLabels[turn.status], text: turn.result,
  });
  // The callback may dispatch before the lead's tool start reaches the CLI stream.
  const orderTime = (event: TimelineEvent) => event.since && event.since > event.time ? event.since : event.time;
  return events.sort((a, b) => orderTime(a).localeCompare(orderTime(b)));
}

function timelineRow(event: TimelineEvent): HTMLLIElement {
  const node = element("li", undefined, "trace-event session-event");
  node.dataset.kind = event.kind;
  const heading = element("div", undefined, "event-heading");
  heading.append(element("span", event.worker ?? "Lead", "tag event-agent" + (event.worker ? " worker" : "")));
  heading.append(element("strong", event.label));
  const clock = element("time", formatTraceTime.format(new Date(event.time)), "trace-meta");
  clock.dateTime = event.time;
  heading.append(clock);
  node.append(heading);
  const elapsed = event.durationMs === undefined ? "" : ` · ~${event.durationMs} ms observed`;
  if (event.detail || elapsed) node.append(element("div", (event.detail ?? "") + elapsed, "trace-meta"));
  if (event.text) node.append(element("p", event.text));
  if (event.task) {
    const button = element("button", "View " + event.task.id, "task-action");
    button.type = "button";
    button.dataset.task = event.task.id;
    node.append(button);
  }
  return node;
}

function routeLink(label: string, route: string, cls = "page-link"): HTMLAnchorElement {
  const link = element("a", label, cls);
  link.href = "#" + route;
  return link;
}

function go(route: string): void {
  if (location.hash === "#" + route) applyRoute();
  else location.hash = route;
}

function attemptRoute(task: MailroomTask): string {
  return "worker/" + encodeURIComponent(task.worker) + "/attempt/" + task.id;
}

let receiptNotice:{id:string;revision:number;timer:number}|undefined;
function clearWorkReceipt():void {
  if (!receiptNotice) return;
  clearTimeout(receiptNotice.timer);
  receiptNotice = undefined;
  find("work-receipt").hidden = true;
}

function renderArtifact(){
  if(checkingAccess)return;
  artifactViewer(data.workBoard,writeKey,()=>refresh(false));
}

function applyRoute(): void {
  renderArtifact();
  // Keep old Mailroom and session trace bookmarks useful after retiring Diagnostics.
  if (["#all","#mailroom","#trace"].includes(location.hash)) {
    history.replaceState(null,"",location.hash==="#trace" ? "#lead/activity" : "#lead/messages");
  }
  let [page, id, kind, attempt] = location.hash.slice(1).split("/");
  if (page === "lead" && id === "history" && kind) {
    id = "chat";
    history.replaceState(null,"","#lead/chat/"+kind);
  }
  if (page === "list" && data.workBoard) {
    setLayout("list", true);
    history.replaceState(null,"","#work");
  }
  selectedWork = (page === "task" || page === "work") && /^work-[1-9]\d*$/.test(id ?? "") ? id : undefined;
  fullTask = !!selectedWork;
  if (receiptNotice && receiptNotice.id !== selectedWork) clearWorkReceipt();
  if (page === "work" && selectedWork) history.replaceState(null,"","#task/"+selectedWork);
  if (!find("agent-view").hidden && !historyMode) chatScroll=find("agent-feed").scrollTop;
  historyMode = page==="lead" ? (id==="history" || id==="activity") : page==="worker" && (kind==="history" || kind==="attempt" || kind==="board-history");
  runId=historyMode ? (page==="lead" ? kind : attempt) : undefined;
  chatTaskId = page === "worker" && kind === "chat" && /^task-[1-9]\d*$/.test(attempt ?? "") ? attempt : undefined;
  const target = page === "team" && (id === "lead" || (id?.startsWith("worker:") && workerNames().includes(id.slice(7)))) ? id : undefined;
  if (target !== inspected) { inspected = target; chosenTab = undefined; }
  if (page === "settings") requestedSettingsPane = id;
  const view = page === "worker" && id && workerNames().includes(id) ? "worker:" + id
    : page==="room" && data.workBoard?.rooms?.some(r=>r.id===id) ? "room/"+id
    : data.workBoard && (page==="team" || page==="approvals") ? page
    // Without a team the Approvals page exists only to show and end screen access.
    : page==="approvals" && (screenAccess() || data.screenRequests?.length || screenWaiting().length) ? page
    : page==="lead" || page==="settings" ? page
    : data.workBoard ? "work" : "lead";
  hideTeamPeek();
  if (!editor.hidden) closeEditor();
  clearBacklogDrag();
  backlogOpen = page === "team" && id === "backlog";
  workRevision = "";
  selectView(view);
  if (view==="lead" && id==="messages") {
    setInspect(true);
    find<HTMLDetailsElement>("agent-messages").open=true;
  }
  if (view === "lead" && id === "chat" && kind) {
    const turn = data.sessionTrace.turns.find(t => encodeURIComponent(t.id) === kind);
    const row = turn && find("agent-feed").querySelector<HTMLElement>(`[data-chat-row="work-${CSS.escape(turn.id)}"]`);
    if (row) {
      row.scrollIntoView({block:"center"});
      row.querySelector("summary")?.focus({preventScroll:true});
    }
  }
  if (chatTaskId && view.startsWith("worker:")) {
    const row = find("agent-feed").querySelector<HTMLDetailsElement>(`[data-chat-row="activity-${chatTaskId}"]`);
    const details=row?.querySelector("details.lead-work");
    if(details instanceof HTMLDetailsElement)details.open=true;
    row?.scrollIntoView({block:"nearest"});
    row?.querySelector("summary")?.focus({preventScroll:true});
  }
  if (view === "work" && selectedWork) find("back-board").focus({preventScroll:true});
}

function conversationRow(author: string, text: string, time: string | undefined, kind: string, note?: string): HTMLElement {
  const row = element("article", undefined, "chat-message " + kind);
  const avatar = element("span", author.slice(0, 1).toUpperCase(), "chat-avatar");
  avatar.setAttribute("aria-hidden", "true");
  const body = element("div", undefined, "chat-body");
  const head = element("header");
  head.append(element("strong", author));
  if (time) {
    const clock = element("time", formatTime.format(new Date(time)));
    clock.dateTime = time;
    head.append(clock);
  }
  body.append(head);
  const message = element("p",undefined,"chat-text");
  appendChatLinks(message,text);
  body.append(chatMessageContent(message));
  if (note) body.append(element("small", note, "chat-note"));
  row.append(avatar, body);
  return row;
}

const collapsedMessageLines = 4;
const expandedMessageLines = 18;
let nextMessageWindow = 0;

function chatMessageContent(message: HTMLElement) {
  const content = element("div",undefined,"chat-content");
  const view = element("div",undefined,"chat-message-window");
  const toggle = element("button","more…","chat-more");
  toggle.type = "button";
  toggle.hidden = true;
  view.id = "chat-message-window-" + ++nextMessageWindow;
  toggle.setAttribute("aria-controls",view.id);
  toggle.setAttribute("aria-expanded","false");
  toggle.onclick = () => {
    const expanded = toggle.getAttribute("aria-expanded") !== "true";
    content.classList.toggle("expanded",expanded);
    toggle.setAttribute("aria-expanded",String(expanded));
    toggle.textContent = expanded ? "less…" : "more…";
    if (!expanded) view.scrollTop = 0;
    queueMessageLayout();
  };
  view.append(message);
  content.append(view,toggle);
  queueMessageLayout();
  return content;
}

let messageLayoutFrame = 0;
function queueMessageLayout() {
  if (messageLayoutFrame) return;
  messageLayoutFrame = requestAnimationFrame(() => {
    messageLayoutFrame = 0;
    layoutMessages(document);
  });
}

function layoutMessages(root: ParentNode) {
  for (const view of root.querySelectorAll<HTMLElement>(".chat-message-window")) {
    if (!view.clientWidth) continue;
    const toggle = view.nextElementSibling as HTMLButtonElement;
    const expanded = toggle.getAttribute("aria-expanded") === "true";
    const lineHeight = Number.parseFloat(getComputedStyle(view).lineHeight);
    toggle.hidden = view.scrollHeight <= lineHeight * collapsedMessageLines + 1;
    if (expanded && view.scrollHeight > lineHeight * expandedMessageLines + 1) {
      view.setAttribute("aria-label","Full message");
      view.tabIndex = 0;
    } else {
      view.removeAttribute("aria-label");
      view.removeAttribute("tabindex");
    }
  }
}

const messageResize = new ResizeObserver(queueMessageLayout);
for (const id of ["agent-feed","agent-history","room-messages"]) messageResize.observe(find(id));

function replaceChatChildren(root: HTMLElement, ...children: (Node | string)[]) {
  const focusedMessage = document.activeElement?.matches(".user[data-message]") ?
    (document.activeElement as HTMLElement).dataset.message : undefined;
  const opened = new Map<string,number>();
  let focused: string | undefined;
  for (const row of root.querySelectorAll<HTMLElement>("[data-message]")) {
    const toggle = row.querySelector<HTMLButtonElement>(".chat-more");
    if (toggle?.getAttribute("aria-expanded") === "true")
      opened.set(row.dataset.message!, row.querySelector(".chat-message-window")!.scrollTop);
    if (toggle && toggle === document.activeElement) focused = row.dataset.message;
  }
  const failureKey=(d:HTMLDetailsElement)=>d.closest<HTMLElement>("[data-chat-row]")?.dataset.chatRow+"/"+d.dataset.failure;
  const failures=new Set([...root.querySelectorAll<HTMLDetailsElement>("details.activity-failure[open]")].map(failureKey));
  root.replaceChildren(...children);
  if(focusedMessage) [...root.querySelectorAll<HTMLElement>(".user[data-message]")]
    .find(row=>row.dataset.message===focusedMessage)?.focus({preventScroll:true});
  for(const d of root.querySelectorAll<HTMLDetailsElement>("details.activity-failure"))d.open=failures.has(failureKey(d));
  for (const row of root.querySelectorAll<HTMLElement>("[data-message]")) {
    const toggle = row.querySelector<HTMLButtonElement>(".chat-more");
    if (!toggle) continue;
    if (opened.has(row.dataset.message!)) {
      const content = toggle.parentElement!;
      content.classList.add("expanded","restored");
      toggle.textContent = "less…";
      toggle.setAttribute("aria-expanded","true");
      row.querySelector(".chat-message-window")!.scrollTop = opened.get(row.dataset.message!)!;
      requestAnimationFrame(()=>content.classList.remove("restored"));
    }
    if (row.dataset.message === focused) {
      toggle.hidden = false;
      toggle.focus({preventScroll:true});
    }
  }
}

const agentTasks=find("agent-tasks");
const inspectButton=find<HTMLButtonElement>("agent-inspect");
function setInspect(open:boolean) {
  agentTasks.hidden=!open;
  inspectButton.setAttribute("aria-expanded",String(open));
  if(open) {
    renderInspectorTools(agentInfo(selected));
    if(messagePanel.open)renderAgentMessages();
    void inspectConnections();
  } else {
    clearConnections();
    const inventory=find("inspect-tools");
    inventory.replaceChildren();
    delete inventory.dataset.key;
    find("tool-count").textContent="";
  }
}
inspectButton.onclick=()=>setInspect(agentTasks.hidden);
inspectButton.onkeydown=event=>{
  if(event.key==="Escape" && !agentTasks.hidden){event.preventDefault();setInspect(false);}
};
agentTasks.onkeydown=event=>{
  if(event.key==="Escape"){event.preventDefault();setInspect(false);inspectButton.focus();}
};

const messagePanel=find<HTMLDetailsElement>("agent-messages");
messagePanel.ontoggle=renderAgentMessages;
function renderAgentMessages() {
  const lead=selected==="lead", name=selected.slice(7);
  const messages=data.messages.filter(m=>lead || m.worker===name);
  const peer=lead ? "lead" : name==="lead" ? "worker:lead" : name;
  const rooms=data.workBoard?.rooms?.filter(r=>r.kind!=="channel" && r.members.includes(peer)) ?? [];
  find("agent-message-count").textContent=messages.length ? String(messages.length) : "";
  if (!messagePanel.open || agentTasks.hidden) {
    find("agent-mail").replaceChildren();
    find("agent-rooms").replaceChildren();
    return;
  }
  const conversations=find("agent-rooms");
  conversations.replaceChildren(...rooms.map(room=>routeLink(
    (room.kind==="dm" ? "DM · " : "Group · ")+room.title,"room/"+room.id)));
  const list=find("agent-mail");
  const open=new Set([...list.querySelectorAll<HTMLDetailsElement>("details[open]")].map(d=>d.dataset.mail));
  const tasks=new Map(data.tasks.map(t=>[t.id,t]));
  const workers=new Set(workerNames());
  const rows=messages.reverse().map(message=>{
    const entry=element("details");
    entry.dataset.mail=String(message.id);
    entry.open=open.has(entry.dataset.mail);
    const summary=element("summary");
    const sender=message.from==="lead" ? "Lead" : message.worker;
    const recipient=message.to==="lead" ? "Lead" : message.worker;
    const label=message.kind==="message" ? "Message" : topicLabels[message.kind];
    const task=message.taskId && tasks.get(message.taskId);
    const card=task ? cardForAttempt(task) : undefined;
    summary.append(element("small",[card?.id,label,formatTurnDate.format(new Date(message.time))].filter(Boolean).join(" · ")),
      document.createTextNode(sender+" → "+recipient),element("span",message.text));
    entry.append(summary);
    if(task) {
      if(card)entry.append(routeLink(card.id,"task/"+card.id));
      if(workers.has(task.worker))entry.append(routeLink("Open assignment",attemptRoute(task)));
    }
    return entry;
  });
  list.replaceChildren(...rows);
  if(!messages.length && !rooms.length)list.append(element("p","No messages yet.","rail-empty"));
}
const recentWindow = find<HTMLSelectElement>("recent-window");
function renderAgentTasks(cards: WorkItem[]): void {
  const cutoff = Date.now() - Number(recentWindow.value) * 86400000;
  const recent = cards.filter(card => card.status === "done").map(card => {
    const decision = card.decisions?.at(-1);
    const time = decision?.outcome === "accept" ? Date.parse(decision.at) :
      Math.max(0,...(data.workBoard?.telemetry?.attempts ?? []).filter(a=>a.card===card.id).map(a=>a.ended ?? 0));
    return {card,time};
  }).filter(entry=>entry.time >= cutoff).sort((a,b)=>b.time-a.time).map(entry=>entry.card);
  function list(id:string, items:WorkItem[], empty:string) {
    const links = items.map(card=>{
      const link=routeLink("", "task/"+card.id, "assignment-link");
      link.append(element("small",[card.id,workLabels[card.status],selected==="lead" && card.assignee].filter(Boolean).join(" · ")),element("span",card.title));
      if(card.milestones?.length){
        const next=card.milestones.findIndex(m=>!m.completedAt);
        const label=next<0 ? "All milestones complete" : "Milestone "+(next+1)+" of "+card.milestones.length+" · "+card.milestones[next]!.title;
        link.append(element("small",label));
      }
      if(card.humanRequest)link.append(element("small",card.humanRequest.blocking===false ? "Optional question" : "Waiting for your input"));
      return link;
    });
    find(id).replaceChildren(...(links.length ? links : [element("p",empty,"rail-empty")]));
  }
  const pending=new Set(data.tasks.filter(t=>t.status==="queued").map(t=>t.id));
  const isQueued=(card:WorkItem)=>card.status==="assigned" || (card.status==="running" && !!card.taskId && pending.has(card.taskId));
  const queued=cards.filter(isQueued);
  const current=cards.filter(c=>!isQueued(c) && (!["backlog","done","cancelled"].includes(c.status)
    || (selected==="lead" && c.triage && c.status==="backlog")));
  list("agent-ongoing",current,"No current tasks");
  find("ongoing-heading").textContent=selected==="lead"?"Current team work":"Current task"+(current.length===1?"":"s");
  find("current-count").textContent=String(current.length);
  find("queue-count").textContent=String(queued.length);
  list("agent-queued",queued,"No queued tasks");
  find("recent-count").textContent=String(recent.length);
  list("agent-recent", recent, "No completions in this period");
}
recentWindow.onchange=()=>{agentRevision="";renderAgent();};

function cardForAttempt(task: MailroomTask): WorkItem | undefined {
  const board = data.workBoard;
  const journalCard = board?.telemetry?.attempts.find(attempt => attempt.ref === task.assignmentRef)?.card;
  const referenceCard = /^(work-[1-9]\d*)\/[1-9]\d*$/.exec(task.assignmentRef ?? "")?.[1];
  return board?.items.find(card => card.taskId === task.id || card.id === (journalCard ?? referenceCard)
    || card.decisions?.some(decision => decision.taskId === task.id));
}

type AssignmentTimelineEntry = Omit<WorkerAssignment,"time"> & { time?: string; task?: MailroomTask };

function workerAssignmentTimeline(name: string): AssignmentTimelineEntry[] {
  const board = data.workBoard!;
  const entries = new Map<string,AssignmentTimelineEntry>();
  for (const entry of board.assignments ?? []) {
    if (entry.worker === name) entries.set(entry.ref,{...entry});
  }
  const legacy = [...(board.leadActivity ?? [])]
    .filter(change => change.action === "Assigned to " + name)
    .sort((a,b) => a.time.localeCompare(b.time));
  const represented = new Set([...entries.values()].map(entry => entry.card + "/" + entry.time));
  for (const task of data.tasks.filter(task => task.worker === name).sort((a,b) => a.createdAt.localeCompare(b.createdAt))) {
    const card = cardForAttempt(task);
    if (!card) continue;
    const ref = task.assignmentRef ?? task.id;
    const recorded = entries.get(ref);
    if (recorded) {
      recorded.task = task;
      continue;
    }
    // Older Boards have task timestamps and, for Lead actions, recorded assignment timestamps.
    const change = [...legacy].reverse().find(item => item.card === card.id && item.time <= task.createdAt
      && !represented.has(item.card + "/" + item.time));
    if (change) represented.add(change.card + "/" + change.time);
    entries.set(ref,{ref,card:card.id,title:change?.title ?? card.title,worker:name,time:change?.time ?? task.createdAt,task});
  }
  for (const attempt of board.telemetry?.attempts ?? []) {
    if (attempt.agent !== name || entries.has(attempt.ref)) continue;
    const card = board.items.find(item => item.id === attempt.card);
    if (!card) continue;
    const started = new Date(attempt.started).toISOString();
    const change = [...legacy].reverse().find(item => item.card === card.id && item.time <= started
      && !represented.has(item.card + "/" + item.time));
    if (change) represented.add(change.card + "/" + change.time);
    entries.set(attempt.ref,{ref:attempt.ref,card:card.id,title:change?.title ?? card.title,worker:name,time:change?.time ?? started});
  }
  for (const change of legacy) {
    const ref = change.card + "/" + change.time;
    if (represented.has(ref)) continue;
    const next = board.leadActivity?.find(item => item.card === change.card && item.time > change.time
      && (item.action.startsWith("Assigned to ") || item.action === "Cancelled ticket"));
    const beforeStart = next?.action === "Cancelled ticket" ? {time:next.time,status:"cancelled" as const} : undefined;
    entries.set(ref,{ref,card:change.card,title:change.title,worker:name,time:change.time,beforeStart});
  }
  for (const card of board.items) {
    if (card.assignee !== name || !["assigned","cancelled"].includes(card.status) ||
        [...entries.values()].some(entry => entry.card === card.id)) continue;
    entries.set(card.id,{ref:card.id,card:card.id,title:card.title,worker:name,
      ...(card.status === "cancelled" ? {beforeStart:{time:"",status:"cancelled"}} : {})});
  }
  return [...entries.values()].reverse().sort((a,b) => (b.time ?? "").localeCompare(a.time ?? ""));
}

function workerAssignmentDetails(entry: AssignmentTimelineEntry, card: WorkItem | undefined) {
  const task = entry.task;
  const attempt = data.workBoard?.telemetry?.attempts.find(item => item.ref === entry.ref);
  const decision = task && card?.decisions?.filter(item => item.taskId === task.id).at(-1);
  const saved = decision || (task && card?.taskId === task.id ? card : undefined);
  const result = task && data.messages.find(message => message.kind === "result" && message.taskId === task.id);
  const updates: {time?:string; label:string; report?:string; revision?:string}[] = [];
  for (const update of entry.updates ?? []) {
    if (update.kind === "report") updates.push({time:update.time,label:"Posted a report",report:update.text});
    else updates.push({time:update.time,label:"Submitted revision",revision:update.text.slice(0,8)});
  }
  if (!entry.updates?.some(update => update.kind === "report")) {
    const text = saved?.report?.evidence ?? result?.text ?? task?.result;
    const time = result?.time ?? (attempt?.ended != null ? new Date(attempt.ended).toISOString() : undefined);
    if (text) updates.push({time,label:saved?.report ? "Posted a report" : "Worker update",report:text});
  }
  if (entry.beforeStart) {
    updates.push({time:entry.beforeStart.time,label:entry.beforeStart.status === "backlog" ? "Returned to backlog before starting" : entry.beforeStart.status === "cancelled" ? "Cancelled before work started" : "Blocked before work started"});
  }
  if (decision) updates.push({time:decision.at,label:decision.outcome === "reopen" ? "Lead requested changes" : "Lead accepted the changes"});
  const status = entry.beforeStart?.status ? workLabels[entry.beforeStart.status]
    : decision ? (decision.outcome === "reopen" ? "Returned" : "Accepted")
    : attempt?.outcome === "review" || saved?.report?.outcome === "review" ? "Submitted"
    : attempt?.outcome === "blocked" || saved?.report?.outcome === "blocked" ? "Blocked"
    : task ? taskLabels[task.status] : "Queued";
  return {status,updates:updates.sort((a,b) => (a.time ?? "").localeCompare(b.time ?? ""))};
}

function renderWorkerBoardHistory(name: string) {
  const panel = find("agent-history");
  const scroll = panel.dataset.route === location.hash ? panel.scrollTop : 0;
  panel.dataset.route = location.hash;
  const expanded = new Set([...panel.querySelectorAll<HTMLDetailsElement>(".worker-assignment[open]")].map(row => row.dataset.assignment));
  const openReports = new Map([...panel.querySelectorAll<HTMLDetailsElement>(".worker-report[open]")]
    .map(report => [report.dataset.report,report.querySelector(".worker-report-text")!.scrollTop]));
  const active = document.activeElement;
  const focused = active?.closest<HTMLDetailsElement>(".worker-report")?.dataset.report
    ?? active?.closest<HTMLDetailsElement>(".worker-assignment")?.dataset.assignment;
  let restoreFocus: HTMLElement | undefined;
  const body = element("div",undefined,"board-activity worker-board-history");
  for(const change of (data.workBoard?.workerControls?.[name]?.approvalChanges ?? []).slice().reverse()){
    body.append(element("p",formatTime.format(new Date(change.time))+" · Changed approvals to "+approvalLabels[change.mode],"chat-note"));
  }
  const timeline = workerAssignmentTimeline(name);
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const entry of [...timeline].reverse()) {
    if (seen.has(entry.card)) repeated.add(entry.ref);
    seen.add(entry.card);
  }
  let date: string | undefined;
  let rail: HTMLOListElement | undefined;
  for (const entry of timeline) {
    const timestamp = entry.time ? new Date(entry.time) : undefined;
    const day = timestamp ? formatDate.format(timestamp) : "Assignment time unavailable";
    const dateKey = timestamp?.toDateString() ?? "";
    if (dateKey !== date || !rail) {
      rail = element("ol",undefined,"board-activity-rail");
      body.append(element("h3",day,"board-activity-date"),rail);
      date = dateKey;
    }
    const card = data.workBoard?.items.find(item => item.id === entry.card);
    const {status,updates} = workerAssignmentDetails(entry,card);
    const point = element("li");
    const bubble = element("details",undefined,"worker-assignment");
    bubble.dataset.assignment = entry.ref;
    bubble.open = expanded.has(entry.ref);
    const summary = element("summary");
    if (focused === entry.ref) restoreFocus = summary;
    const heading = element("span",undefined,"worker-assignment-heading");
    const meta = element("span",undefined,"board-activity-meta");
    if (timestamp) {
      const time = element("time",formatTime.format(timestamp));
      time.dateTime = entry.time!;
      meta.append(time,document.createTextNode(" · "));
    }
    meta.append(document.createTextNode(repeated.has(entry.ref) ? "Reassigned" : "Assigned"));
    heading.append(element("span",entry.title,"board-activity-title worker-assignment-title"),meta);
    const state = element("span",undefined,"worker-assignment-status");
    state.dataset.status = status.toLowerCase();
    if (status === "Accepted") {
      const check = element("span","✓","worker-assignment-check");
      check.setAttribute("aria-hidden","true");
      state.append(check);
    }
    state.append(document.createTextNode(status));
    const chevron = element("span",undefined,"worker-assignment-chevron");
    chevron.setAttribute("aria-hidden","true");
    summary.append(heading,state,chevron);
    bubble.append(summary);
    const content = element("ol",undefined,"worker-ticket-updates");
    content.setAttribute("aria-label","Ticket updates");
    for (const [index, update] of updates.entries()) {
      const row = element("li");
      const time = element("time",update.time ? formatTime.format(new Date(update.time)) : "");
      if (update.time) time.dateTime = update.time;
      const description = element("div");
      if (update.report) {
        const key = entry.ref + "/report/" + index;
        const report = element("details",undefined,"worker-report");
        report.dataset.report = key;
        report.open = openReports.has(key);
        const label = element("summary",update.label);
        if (focused === key) restoreFocus = label;
        const arrow = element("span",undefined,"worker-assignment-chevron");
        arrow.setAttribute("aria-hidden","true");
        label.append(arrow);
        const text = element("p",undefined,"worker-report-text");
        appendChatLinks(text,update.report);
        report.append(label,text);
        description.append(report);
      } else {
        description.append(document.createTextNode(update.label));
        if (update.revision) description.append(document.createTextNode(" · "),element("code",update.revision));
      }
      row.append(time,description);
      content.append(row);
    }
    if (updates.length) bubble.append(content);
    else bubble.append(element("p","No ticket updates yet.","worker-no-updates"));
    point.append(bubble);
    rail.append(point);
  }
  if (!timeline.length) body.append(element("p","No Board assignments for "+name+".","empty"));
  panel.replaceChildren(body);
  for (const report of panel.querySelectorAll<HTMLDetailsElement>(".worker-report[open]")) {
    report.querySelector(".worker-report-text")!.scrollTop = openReports.get(report.dataset.report) ?? 0;
  }
  restoreFocus?.focus({preventScroll:true});
  panel.scrollTop = scroll;
}

function renderRunHistory(name: string, lead: boolean, base: string) {
  const panel=find("agent-history");
  const previous=panel.dataset.route===location.hash;
  const open=previous && panel.querySelector<HTMLDetailsElement>(".run-events")?.open;
  const scroll=previous ? panel.scrollTop : 0;
  panel.dataset.route=location.hash;
  const body=element("div",undefined,runId?"run-record":"run-index");
  if (!runId) {
    function entry(id:string, title:string, time:string, status:string) {
      const link=routeLink("",base+"/history/"+encodeURIComponent(id));
      const label=element("span");
      label.append(element("strong",title),element("small",formatTurnDate.format(new Date(time))+" · "+id));
      link.append(label,element("small",status));
      body.append(link);
    }
    if (lead) {
      for (const t of [...data.sessionTrace.turns].reverse()) {
        entry(t.id,runTitle(t.request,"Lead turn"),t.time,turnLabels[t.status]);
      }
    } else {
      for(const t of data.tasks.filter(t=>t.worker===name).reverse()) {
        const card=cardForAttempt(t);
        entry(t.id,card?.title ?? runTitle(t.text,"Worker attempt"),t.createdAt,taskLabels[t.status]);
      }
    }
    if(!body.childElementCount) body.append(element("p","No recorded runs yet.","empty"));
  } else {
    const boardHistory = !lead && !!data.workBoard;
    body.append(routeLink(lead ? "← Chat" : boardHistory ? "← Board history" : "← Run history",
      lead ? base : base + (boardHistory ? "/board-history" : "/history")));
    const turn=lead ? data.sessionTrace.turns.find(t=>t.id===runId) : undefined;
    const task=!lead ? data.tasks.find(t=>t.id===runId && t.worker===name) : undefined;
    const events=element("ol",undefined,"trace");
    if(turn) {
      body.append(element("h2","Lead turn"),element("small",formatTurnDate.format(new Date(turn.time))+" · "+turnLabels[turn.status],"trace-meta"));
      if(turn.request)body.append(conversationRow(isBoardTurn(turn)?"Board":"You",turn.request,turn.time,"system"));
      events.append(...timeline(turn,data.tasks.filter(t=>t.leadTurnId===turn.id)).filter(e=>!(e.kind==="result" && !e.worker)).map(timelineRow));
    } else if(task) {
      const card = cardForAttempt(task);
      body.append(element("h2",card?.title ?? "Worker attempt"));
      if (card) body.append(routeLink("Open "+card.id,"task/"+card.id));
      body.append(element("small",formatTurnDate.format(new Date(task.createdAt))+" · "+taskLabels[task.status]+" · "+task.id,"trace-meta"));
      const mail=data.messages.filter(m=>m.worker===name && m.taskId===task.id);
      const rows=mail.map(m=>({time:m.time,node:conversationRow(m.from==="lead"?"Lead":name,m.text,m.time,m.from==="lead"?"system":"agent")}));
      rows.forEach(({node},i) => { node.dataset.message = "attempt-mail-" + mail[i]!.id; });
      if(!mail.some(m=>m.kind==="assignment")) rows.push({time:task.createdAt,node:conversationRow("Lead",task.text,task.createdAt,"system")});
      for(const m of data.workBoard?.agentMessages ?? []) {
        if(m.agent===selected && (m.task===task.id || m.receipt===task.id))
          rows.push({time:m.time,node:conversationRow("You",m.text,m.time,"user",messageReceipt(m))});
      }
      body.append(...rows.sort((x,y)=>x.time.localeCompare(y.time)).map(r=>r.node));
      events.append(...(task.trace ?? []).map(traceEntry));
      if(task.result && !mail.some(m=>m.kind==="result"))body.append(element("p",task.result));
    } else body.append(element("p","This run is unavailable for this agent.","empty"));
    if(events.childElementCount) {
      const details=element("details",undefined,"run-events");details.open=!!open;
      details.append(element("summary","Runtime events · "+events.childElementCount),events);body.append(details);
    }
    if(turn?.result)body.append(conversationRow("Lead",turn.result,turn.finishedAt ?? turn.time,"agent"));
  }
  replaceChatChildren(panel,body);
  panel.scrollTop=scroll;
}

function runTitle(text:string|undefined, fallback:string) {
  const first=text?.split("\n").find(line=>line.trim())?.trim();
  return first ? (first.length>115 ? first.slice(0,112)+"…" : first) : fallback;
}

function isBoardTurn(turn:TraceTurn) { return turn.request?.startsWith("Work board update from the CLI:"); }

function messageReceipt(m:NonNullable<NonNullable<SessionViewSnapshot["workBoard"]>["agentMessages"]>[number]){
  if(m.delivery==="turn")return "Delivered to the active session";
  if(m.delivery==="tool")return "Returned in a Board tool reply";
  if(m.delivery==="assignment")return "Included in "+m.receipt;
  if(m.delivery==="steering")return "Steering requested · delivery unconfirmed";
  if(m.agent==="lead")return "Queued for Lead";
  if(m.task) return data.workBoard?.items.some(c=>c.taskId===m.task && c.status==="running")
    ? "Queued for the next Board tool call" : "Attempt ended before delivery";
  return m.assignment ? "Assignment delivery unconfirmed" : "Queued for next assignment";
}

type InspectorInfo = ReturnType<typeof agentInfo>;

function renderSessionFacts(info:InspectorInfo, model:string|null|undefined) {
  const {context,status,runtime,measured,tokens,partial}=info;
  find("inspect-status").replaceChildren(teamState(status),document.createTextNode(status));
  find("inspect-model").textContent=[runtime!=="Unreported" && runtime,model && modelName(model)].filter(Boolean).join(" · ");
  const box=find("agent-context-body");
  const used=context?.used, capacity=context?.capacity;
  box.replaceChildren();
  const percent=used!=null && capacity ? used*100/capacity : undefined;
  find("context-percent").textContent=percent===undefined ? "" : percent>0 && percent<1 ? "<1%" : Math.round(percent)+"%";
  if(used!=null && capacity) {
    const meter=element("meter");
    meter.max=capacity;
    meter.value=Math.min(used,capacity);
    meter.setAttribute("aria-label","Estimated context tokens used");
    box.append(meter);
  }
  const line=used!=null && capacity ? used.toLocaleString()+" / "+capacity.toLocaleString()+" context tokens"
    : capacity ? capacity.toLocaleString()+" token window"
    : used!=null ? used.toLocaleString()+" context tokens" : undefined;
  if(line)box.append(element("p",line+(used!=null?" · estimated":"")));
  if(context?.compactions)box.append(element("p",context.compactions+" compaction"+(context.compactions===1?"":"s")+" recorded"));
  if(measured)box.append(element("p",tokens.toLocaleString()+(info.lead?" coordination":" worker")+" tokens on this Board"+(partial?" · partial":"")));
  if(!box.childElementCount)box.append(element("p","No usage reported yet.","inspect-note"));
  find("skill-count").textContent=context?.skills ? String(context.skills.length) : "";
  const list=find("agent-skill-list");
  const expanded=new Set([...list.querySelectorAll("details[open]")].map(d=>d.getAttribute("data-skill")));
  list.replaceChildren(...(context?.skills ?? []).map(skill=>{
    const item=element("details");item.dataset.skill=skill.name;item.open=expanded.has(skill.name);
    item.append(element("summary",skill.name),element("p",skill.description || "Description unreported."),
      element("small",skill.source==="coworker_bundle"?"Coworker bundle":skill.source ?? "Source unreported"));
    return item;
  }));
  if(!list.childElementCount)list.append(element("p",context?.skills ? "No skills attached." : "This runtime has not reported attached skills."));
}

const toolsPanel=find<HTMLDetailsElement>("agent-tools");
const connectionsBox=find("inspect-connections");
let connectorRequest=0;
function clearConnections() {
  connectorRequest++;
  connectionsBox.replaceChildren();
}

// Load only on demand using the same operator-only route as role configuration.
async function inspectConnections() {
  clearConnections();
  if(agentTasks.hidden || !toolsPanel.open || !data.modelSettings?.roleConnectors)return;
  const info=agentInfo(selected);
  if(info.lead ? info.runtime!=="OpenWorker" : info.managed?.runtime!=="openworker")return;
  connectionsBox.append(element("h3","Role MCP connections"));
  if(!writeKey) {
    connectionsBox.append(element("p","Connection details are available in Operator mode.","inspect-note"));
    return;
  }
  const request=connectorRequest;
  const note=element("p","Loading connections…","inspect-note");
  connectionsBox.append(note);
  try {
    const {assigned,connections}=await accessRequest("role-tools",{role:info.lead?"lead":info.role}) as RoleToolSettings;
    if(request!==connectorRequest)return;
    if(!assigned.length){note.textContent="No MCP tools assigned to this role.";return;}
    note.remove();
    for(const id of new Set(assigned.map(grant=>grant.connection))) {
      const connection=connections.find(c=>c.id===id);
      const state=connection?.status==="connected"?"Connected":connection?.status==="needs-sign-in"?"Sign in required":"Disconnected";
      const section=element("details");
      section.append(element("summary",(connection?.label ?? "Unavailable connection")+" · "+state));
      const list=element("ul");
      for(const grant of assigned.filter(g=>g.connection===id)){
        const available=connection?.status==="connected" && connection.tools.some(t=>t.name===grant.tool);
        list.append(element("li",grant.tool+(available?"":" · unavailable")));
      }
      section.append(list);
      connectionsBox.append(section);
    }
  } catch {
    if(request===connectorRequest)note.textContent="Couldn’t load connections. Reopen this section to retry.";
  }
}
toolsPanel.ontoggle=()=>void inspectConnections();

function renderInspectorTools(info:InspectorInfo) {
  const tools=find("inspect-tools");
  const registered=writeKey ? info.context?.tools : undefined;
  // External agents expose events, not a complete tool inventory.
  const events=registered ? [] : info.lead ? data.sessionTrace.turns.flatMap(t=>t.events)
    : data.tasks.filter(t=>t.worker===info.name).flatMap(t=>t.trace ?? []);
  const observed=new Set(events.filter(e=>e.kind==="tool").map(e=>e.label.replace("__",".")));
  const names=registered?.map(t=>t.replace("__",".")) ?? [...observed].sort();
  find("tool-count").textContent=names.length ? String(names.length) : "";
  const key=JSON.stringify([selected,!!registered,names]);
  if(tools.dataset.key===key && tools.childElementCount)return;
  tools.dataset.key=key;
  const expanded=new Set([...tools.querySelectorAll("details[open]")].map(d=>d.getAttribute("data-group")));
  tools.replaceChildren(element("h3",registered?"Registered session tools":"Tools seen in activity"));
  const groups=new Map<string,string[]>();
  for(const name of names){
    const split=name.indexOf(".");
    const group=split>0 ? name.slice(0,split) : "Other";
    const list=groups.get(group) ?? [];
    list.push(name);
    groups.set(group,list);
  }
  for(const [group,entries] of groups) {
    const section=element("details");
    section.dataset.group=group;
    section.open=expanded.has(group);
    const list=element("ul");
    for(const name of entries)list.append(element("li",name));
    section.append(element("summary",fieldLabel(group)+" · "+entries.length),list);
    tools.append(section);
  }
  if(!names.length)tools.append(element("p",registered?"No tools registered.":"No tool calls recorded yet.","inspect-note"));
}

function renderInspectorPermissions(info:InspectorInfo) {
  const box=find("inspect-permissions");
  const mode=info.lead ? data.approvalSettings?.mode : info.managed?.approvalMode;
  const label=[...find<HTMLSelectElement>("compose-mode").options].find(o=>o.value===(mode ?? "runtime"))?.textContent;
  box.replaceChildren(element("p",label ?? "Managed by runtime"));
  const count=info.approvals.length;
  find("pending-count").textContent=count ? String(count) : "";
  if(count){
    const pending=element("ul");
    for(const request of info.approvals)pending.append(element("li",request.tool.replace("__",".")));
    box.append(element("h3","Pending approvals"),pending);
    if(data.workBoard)box.append(routeLink("Open approvals","approvals"));
  } else box.append(element("p","No pending approvals.","inspect-note"));
  const held=screenAccess();
  if(held && held.agent===(info.lead ? "lead" : selected))
    box.append(element("h3","Screen access"),element("p",screenAccessText(held)),element("small","End it from Approvals, or press Ctrl+Alt+Escape.","inspect-note"));
  if(info.lead){
    const grants=(data.approvalGrants ?? []).filter(g=>g.expiresAt>Date.now());
    if(grants.length)box.append(element("h3","Timed permissions"));
    for(const grant of grants)box.append(element("p",grant.action+" · "+grantScope(grant)),element("small",grantExpiry(grant),"inspect-note"));
  }
}

const toolLabels: Record<string, [active: string, complete: string, failed: string]> = {
  "work.read_attachment": ["Opening a message attachment","Opened a message attachment","Couldn’t open the attachment"],
  "work.mute_channel": ["Muting channel updates","Muted channel updates","Couldn’t mute channel updates"],
  "work.unmute_channel": ["Restoring channel updates","Restored channel updates","Couldn’t restore channel updates"],
  "work.list": ["Checking the Board", "Checked the Board", "Couldn’t read the Board"],
  "work.get": ["Reading ticket", "Read ticket", "Couldn’t read ticket"],
  "work.verify": ["Creating a review ticket", "Created a review ticket", "Couldn’t create the review ticket"],
  "work.create": ["Creating a ticket", "Created a ticket", "Couldn’t create the ticket"],
  "work.assign": ["Assigning ticket", "Assigned ticket", "Couldn’t assign ticket"],
  "work.review": ["Reviewing ticket", "Reviewed ticket", "Couldn’t update the review"],
  "work.comment": ["Posting a ticket comment", "Posted a ticket comment", "Couldn’t post the comment"],
  "work.upload_artifact": ["Attaching a file", "Attached a file", "Couldn’t attach the file"],
  "work.report": ["Reporting on ticket", "Reported on ticket", "Couldn’t report on ticket"],
  "work.snooze_updates": ["Snoozing Board updates", "Snoozed Board updates", "Couldn’t snooze Board updates"],
  "work.resume_updates": ["Resuming Board updates", "Resumed Board updates", "Couldn’t resume Board updates"],
  "work.cancel": ["Cancelling ticket", "Cancelled ticket", "Couldn’t cancel ticket"],
  "workspace.read_file": ["Reading a file","Read a file","Couldn’t read the file"],
  "workspace.submitted_diff": ["Reading the submitted changes", "Submitted diff", "Couldn’t read the submitted diff"],
  "workspace.git_diff": ["Checking the commit diff","Checked the commit diff","Couldn’t read the diff"],
  "workspace.integrate": ["Integrating the reviewed commit", "Integrated the reviewed commit", "Couldn’t integrate the reviewed commit"],
  "workspace.prepare": ["Preparing Git workspace", "Prepared Git workspace", "Couldn’t prepare Git workspace"],
  "workspace.submit": ["Submitting changes", "Submitted changes", "Couldn’t submit changes"],
  "browser.play": ["Checking the game in the browser", "Checked the game in the browser", "Browser check failed"],
  "browser.record": ["Recording gameplay", "Recorded gameplay", "Couldn’t record gameplay"],
  "browser.fetch": ["Opening a page", "Opened a page", "Couldn’t open the page"],
  "browser.search": ["Searching the web", "Searched the web", "Couldn’t search the web"],
  "work.read_channel": ["Reading channel updates", "Read channel updates", "Couldn’t read channel updates"],
  "work.post_channel": ["Posting a channel update", "Posted a channel update", "Couldn’t post the channel update"],
  "work.open_conversation": ["Opening a conversation", "Opened a conversation", "Couldn’t open the conversation"],
  "work.list_conversations": ["Finding conversations", "Listed conversations", "Couldn’t list conversations"],
  "team.spawn": ["Starting a worker", "Started a worker", "Couldn’t start a worker"],
  "team.personas": ["Checking worker roles", "Checked worker roles", "Couldn’t check worker roles"],
  "coding.read_file": ["Reading a file", "Read a file", "Couldn’t read the file"],
  "coding.write_file": ["Writing a file", "Wrote a file", "Couldn’t write the file"],
  "coding.edit_file": ["Editing a file", "Edited a file", "Couldn’t edit the file"],
  "coding.apply_patch": ["Applying changes", "Applied changes", "Couldn’t apply changes"],
  "coding.list_files": ["Listing files", "Listed files", "Couldn’t list files"],
  "coding.search_files": ["Searching files", "Searched files", "Couldn’t search files"],
  "coding.git_log": ["Reading Git history", "Read Git history", "Couldn’t read Git history"],
  "coding.git_status": ["Checking Git status", "Checked Git status", "Couldn’t check Git status"],
  "coding.git_diff": ["Reading the Git diff", "Read the Git diff", "Couldn’t read the Git diff"],
  "coding.run_shell": ["Running a command", "Ran a command", "Command reported an error"],
  "coding.process_status": ["Checking a process", "Checked a process", "Couldn’t confirm process status"],
  "coding.process_logs": ["Reading process output", "Read process output", "Couldn’t read process output"],
};

type ToolCall = {
  order: number;
  id?: string;
  started?: string;
  tool: string;
  time: string;
  cardId?: string;
  fileName?: string;
  workerName?: string;
  commandName?:string;
  compoundCommand?:boolean;
  failureReason?:string;
  request?: string;
  decision?: string;
  outcome?: string;
  toolDetails?: ActivityDetails;
};

function turnCalls(events: TraceEvent[], waiting = false): ToolCall[] {
  const calls: ToolCall[] = [];
  const byId = new Map<string, ToolCall>();
  const legacyRequests = new Map<string, string>();
  for (const [order,event] of events.entries()) {
    if (event.kind === "model" || event.commentary || (event.kind === "tool" && !event.detail)) continue;
    const tool = event.label.replace("__", ".");
    if (!event.callId && event.kind === "approval" && event.detail === "Waiting for human decision") {
      legacyRequests.set(tool, event.time);
      continue;
    }
    let call = event.callId && byId.get(event.callId);
    if (!call) {
      call = {tool, order, id:event.callId, time: event.time};
      if (event.callId) byId.set(event.callId, call);
      calls.push(call);
    }
    if (event.toolDetails) call.toolDetails = {...call.toolDetails, ...event.toolDetails};
    call.compoundCommand ??= event.compoundCommand;
    call.commandName ??= event.commandName;
    call.failureReason ??= event.failureReason;
    call.cardId ??= event.cardId;
    call.fileName ??= event.fileName;
    call.workerName ??= event.workerName;
    if (event.kind === "approval") {
      if (event.detail === "Waiting for human decision") call.request = event.time;
      else {
        call.request ??= legacyRequests.get(tool);
        legacyRequests.delete(tool);
        call.decision = event.detail;
      }
    } else {
      if (event.detail === "Started") call.started ??= event.time;
      call.time = event.time;
      call.outcome = event.detail;
    }
  }
  if (waiting) {
    for (const [tool, time] of legacyRequests) calls.push({tool, time, order:events.length, request:time});
  }
  return calls;
}

function toolAction(call: ToolCall, live: boolean, pending = false) {
  const named=call.tool!=="runtime.tool" && /^[a-z][a-z0-9_.]{0,64}$/.test(call.tool);
  const shellTools:Record<string,string>={"git status":"coding.git_status","git log":"coding.git_log","git diff":"coding.git_diff","git show":"workspace.git_diff",cat:"coding.read_file",head:"coding.read_file",tail:"coding.read_file",ls:"coding.list_files",rg:"coding.search_files",grep:"coding.search_files"};
  const commandTool=call.commandName && shellTools[call.commandName];
  const labels: [string,string,string] = call.compoundCommand && call.commandName ? ["Running shell steps starting with "+call.commandName,"Ran shell steps starting with "+call.commandName,"Shell steps failed (started with "+call.commandName+")"] : commandTool ? toolLabels[commandTool]! : call.commandName ? ["Running "+call.commandName,"Ran "+call.commandName,"Couldn’t run "+call.commandName] :
    toolLabels[call.tool] ?? (named ? ["Calling "+call.tool,"Called "+call.tool,"Call failed · "+call.tool] : ["Calling a runtime tool","Called a runtime tool","Runtime tool failed"]);
  const label = (index: 0 | 1 | 2) => call.fileName ? labels[index].replace(/(?:a|the) file$/,call.fileName) : labels[index];
  const denied = call.decision?.startsWith("Denied");
  if (denied || call.outcome === "Did not run") return {label: label(0), state: denied ? "Denied" : "Skipped"};
  if (call.outcome === "Finished") return {label: label(1), state: undefined};
  if (call.outcome === "Failed") return {label: label(2), state: "Error"};
  if ((!call.outcome || call.outcome === "Started") && !call.decision && call.request && pending) {
    return {label: call.tool === "workspace.integrate" ? "Approve reviewed commit" : label(0), state: "Waiting for your approval"};
  }
  if (call.outcome === "Started" && live) return {label: label(0)+"…", state: "Running"};
  if (call.decision?.endsWith(" · human")) return {label: label(0), state: live ? "Approved · starting" : "Approved"};
  if (call.outcome === "Started") return {label: label(0), state: "No result recorded"};
}

function elapsedText(start: number, finish: number) {
  const seconds = Math.max(0, Math.round((finish-start)/1000));
  return seconds >= 60 ? Math.floor(seconds/60)+"m "+seconds%60+"s" : seconds+"s";
}

function activityStatus(status: TraceStatus | MailroomTask["status"], start: number, finish: number | undefined, pending: boolean) {
  const label=element("span",undefined,"work-status");
  label.dataset.state=status;
  const live=status==="running" || status==="waiting";
  if (live && pending) label.textContent="Waiting for your approval";
  else if (status==="running") {
    const dots=element("span",undefined,"working-dots");
    dots.setAttribute("aria-hidden","true");
    dots.append(element("span"),element("span"),element("span"));
    label.append("Working ",dots);
    if (Number.isFinite(start)) {
      const time=element("span",elapsedText(start,Date.now()));
      time.dataset.workingSince=String(start);
      label.append(" ",time);
    }
  } else {
    const duration=finish!==undefined && Number.isFinite(finish-start) ? elapsedText(start,finish) : undefined;
    const state=status==="needs_check" || status==="queued" ? taskLabels[status] : turnLabels[status];
    label.textContent=!duration ? state : status==="completed" ? "Worked for "+duration : state+" after "+duration;
  }
  return label;
}

// Only update the clock, keeping the disclosure, its focus and any open tools intact.
window.setInterval(()=>{
  for(const time of document.querySelectorAll<HTMLElement>("#agent-feed [data-working-since]")){
    time.textContent=elapsedText(Number(time.dataset.workingSince),Date.now());
  }
},1000);

function leadChanges(changes: LeadBoardChange[]) {
  const list = element("ol",undefined,"board-activity-rail");
  for (const change of changes) {
    const item = element("li");
    const row = element("div",undefined,"lead-change");
    const clock = element("time",formatTime.format(new Date(change.time)));
    clock.dateTime = change.time;
    const meta = element("div",undefined,"board-activity-meta");
    meta.append(clock);
    if(change.card)meta.append(document.createTextNode(" · "),routeLink(change.card+" · "+change.title,"task/"+change.card));
    row.append(element("span",change.action,"board-activity-title"),meta);
    item.append(row);
    list.append(item);
  }
  return list;
}

const activityHourMs = 60 * 60 * 1000;
const activityHour = new Intl.DateTimeFormat(undefined,{hour:"numeric"});
const activityDate = new Intl.DateTimeFormat(undefined,{month:"short",day:"numeric"});
let leadUsageRange = 24;
let selectedUsageHour: number | undefined;

function renderLeadUsage() {
  const usage = element("section",undefined,"lead-usage");
  usage.setAttribute("aria-label","Lead tokens");
  const heading = element("div",undefined,"lead-usage-heading");
  heading.append(element("h3","Lead tokens"));
  const range = element("select");
  range.id = "lead-usage-range";
  range.setAttribute("aria-label","Token usage time range");
  for (const size of [6,12,24]) {
    const option = element("option",`Last ${size} hours`);
    option.value = String(size);
    range.append(option);
  }
  range.value = String(leadUsageRange);
  heading.append(range);
  const control = element("div",undefined,"lead-usage-control");
  const band = element("div",undefined,"lead-usage-band");
  band.setAttribute("aria-hidden","true");
  const picker = element("input");
  picker.type = "range";
  picker.id = "lead-usage-hour";
  picker.min = "0";
  picker.setAttribute("aria-label","Inspect hourly token usage");
  control.append(band,picker);
  const axis = element("div",undefined,"lead-usage-axis");
  axis.setAttribute("aria-hidden","true");
  const readout = element("output",undefined,"lead-usage-readout");
  readout.setAttribute("aria-live","polite");
  usage.append(heading,control,axis,readout);
  const latest = Math.floor(Date.now() / activityHourMs) * activityHourMs;
  const samples = new Map(data.workBoard?.telemetry?.leadUsage?.map(sample => [sample.start,sample.tokens]));

  function renderHour(first: number) {
    const index = Number(picker.value);
    const start = first + index * activityHourMs;
    selectedUsageHour = start;
    const tokens = samples.get(start);
    const date = new Date(start);
    const end = new Date(start + activityHourMs);
    const text = activityDate.format(date) + ", " + formatTime.format(date) + "–" + formatTime.format(end)
      + " · " + (tokens === undefined ? "No usage recorded" : tokens.toLocaleString() + " tokens")
      + (start === latest ? " so far" : "");
    readout.textContent = text;
    picker.setAttribute("aria-valuetext",text);
    for (const [i,cell] of [...band.children].entries()) cell.classList.toggle("selected",i === index);
  }
  function paint() {
    const first = latest - (leadUsageRange - 1) * activityHourMs;
    const hours = Array.from({length:leadUsageRange},(_,i) => first + i * activityHourMs);
    band.replaceChildren(...hours.map(hour => {
      const cell = element("span");
      const tokens = samples.get(hour);
      const level = tokens === undefined ? "unrecorded" : tokens === 0 ? 0 : tokens < 20000 ? 1
        : tokens < 60000 ? 2 : tokens < 140000 ? 3 : 4;
      cell.dataset.level = String(level);
      return cell;
    }));
    picker.max = String(leadUsageRange - 1);
    const selection = Math.max(first,Math.min(latest,selectedUsageHour ?? latest));
    picker.value = String((selection - first) / activityHourMs);
    const date = new Date(first);
    axis.replaceChildren(element("span",activityDate.format(date)+", "+formatTime.format(date)),element("span","Now"));
    picker.oninput = () => renderHour(first);
    renderHour(first);
  }
  range.onchange = () => {
    leadUsageRange = Number(range.value);
    paint();
  };
  paint();
  return usage;
}

type LeadActivityPeriod = { start: number; end: number; changes: LeadBoardChange[] };

function leadActivityPeriods(changes: LeadBoardChange[], size: 1 | 6): LeadActivityPeriod[] {
  const periods = new Map<number,LeadActivityPeriod>();
  for (const change of changes) {
    const date = new Date(change.time);
    const hour = date.getHours();
    const localStart = Math.floor(hour / size) * size;
    const start = size === 1
      ? date.getTime() - date.getMinutes()*60000 - date.getSeconds()*1000 - date.getMilliseconds()
      : new Date(date.getFullYear(),date.getMonth(),date.getDate(),localStart).getTime();
    const end = size === 1 ? start + activityHourMs
      : new Date(date.getFullYear(),date.getMonth(),date.getDate(),localStart+size).getTime();
    const period = periods.get(start);
    if (period) period.changes.push(change);
    else periods.set(start,{start,end,changes:[change]});
  }
  return [...periods.values()];
}

function renderLeadActivity(changes: LeadBoardChange[]) {
  const panel = find("agent-history");
  const previous = panel.querySelector(".lead-activity");
  const open = new Map([...panel.querySelectorAll<HTMLDetailsElement>(".lead-activity-period")]
    .map(group => [group.dataset.period,group.open]));
  const focused = document.activeElement;
  const scroll = previous ? panel.scrollTop : 0;
  const body = element("section",undefined,"board-activity lead-activity");
  const history = element("div",undefined,"lead-activity-days");
  body.append(renderLeadUsage(),history);
  const days = new Map<string,LeadBoardChange[]>();
  for (const change of [...changes].reverse().sort((a,b) => b.time.localeCompare(a.time))) {
    const day = new Date(change.time).toDateString();
    const group = days.get(day);
    if (group) group.push(change);
    else days.set(day,[change]);
  }
  for (const group of days.values()) {
    const date = new Date(group[0]!.time);
    const heading = element("div",undefined,"lead-activity-day");
    heading.append(element("h3",formatDate.format(date),"board-activity-date"),
      element("span",group.length + (group.length === 1 ? " update" : " updates")));
    history.append(heading);
    if (group.length <= 12) {
      history.append(leadChanges(group));
      continue;
    }
    const periods = leadActivityPeriods(group,6)
      .flatMap(period => period.changes.length > 6 ? leadActivityPeriods(period.changes,1) : [period]);
    for (const [i,period] of periods.entries()) {
      const details = element("details",undefined,"lead-activity-period");
      const key = period.start + "/" + period.end;
      details.dataset.period = key;
      details.open = open.get(key) ?? i === 0;
      const summary = element("summary");
      summary.append(element("span",activityHour.format(period.start)+"–"+activityHour.format(period.end)),
        element("span",period.changes.length + (period.changes.length === 1 ? " update" : " updates"),"lead-period-count"));
      details.append(summary,leadChanges(period.changes));
      history.append(details);
    }
  }
  if (!days.size) history.append(element("p","No recorded Board changes by Lead yet.","empty"));
  panel.replaceChildren(body);
  if (focused?.id === "lead-usage-range" || focused?.id === "lead-usage-hour") find(focused.id).focus({preventScroll:true});
  const activePeriod = focused?.closest<HTMLDetailsElement>(".lead-activity-period")?.dataset.period;
  if (activePeriod && focused?.tagName === "SUMMARY") {
    [...panel.querySelectorAll<HTMLDetailsElement>(".lead-activity-period")].find(group => group.dataset.period === activePeriod)
      ?.querySelector("summary")?.focus({preventScroll:true});
  }
  panel.scrollTop = scroll;
}

type TurnScope = "all" | "board" | "changes";
const leadFilters = new Map<string, TurnScope>();

const activityIcons = {
  attachment:'<path d="M7 12l6-6a2 2 0 0 1 3 3l-7 7a4 4 0 0 1-6-6l8-8"/>',
  channel:'<path d="M8 2L5 18M15 2l-3 16M3 7h14M2 13h14"/>',
  assign: '<path d="M2 4h8v12h8m-4-4 4 4-4 4"/>',
  ticket: '<path d="M2 4h16v4a2 2 0 0 0 0 4v4H2v-4a2 2 0 0 0 0-4z"/>',
  create: '<path d="M2 4h16v4a2 2 0 0 0 0 4v4H2v-4a2 2 0 0 0 0-4zM7 10h6m-3-3v6"/>',
  board: '<rect x="2" y="3" width="16" height="14" rx="2"/><path d="M7 3v14m5-14v14"/>',
  read: '<path d="M4 2h8l4 4v12H4zM12 2v5h4M7 12h6"/>',
  team: '<circle cx="8" cy="7" r="3"/><path d="M2 17v-2a6 6 0 0 1 12 0v2m0-13a3 3 0 0 1 0 6m2 2a5 5 0 0 1 2 5"/>',
  spawn: '<circle cx="7" cy="7" r="3"/><path d="M2 17v-2a5 5 0 0 1 10 0v2m4-12v6m-3-3h6"/>',
  filter: '<path d="M2 5h16M5 10h10m-7 5h4"/>',
  edit: '<path d="m3 13 10-10a1.5 1.5 0 0 1 2 0l2 2a1.5 1.5 0 0 1 0 2L7 17l-4 1zM12 4l4 4"/>',
  shell: '<rect x="2.5" y="4" width="15" height="12" rx="2"/><path d="m6 7 3 3-3 3m5 0h3"/>',
  browser: '<circle cx="10" cy="10" r="7"/><ellipse cx="10" cy="10" rx="3" ry="7"/><path d="M3 10h14"/>',
  changes: '<circle cx="6" cy="4" r="2"/><circle cx="6" cy="16" r="2"/><circle cx="14" cy="6" r="2"/><path d="M6 6v8m8-6v1a4 4 0 0 1-4 4H6"/>',
  tool: '<path d="m8 3 4 0 .5 2 2 .9 1.8-.8 1.8 3.3-1.4 1.4v2l1.4 1.4-1.8 3.3-1.8-.8-2 .9-.5 2H8l-.5-2-2-.9-1.8.8-1.8-3.3 1.4-1.4v-2L1.9 8.4l1.8-3.3 1.8.8 2-.9z"/><circle cx="10" cy="10.5" r="2"/>',
};

function activityIcon(tool: string) {
  const kind = tool === "filter" ? "filter" : tool === "work.assign" ? "assign"
    : tool === "work.list" ? "board" : tool === "work.create" || tool === "work.verify" ? "create"
    : tool === "team.spawn" ? "spawn" : tool === "team.personas" ? "team"
    : tool==="work.read_attachment" || tool==="work.upload_artifact" ? "attachment"
    : tool.endsWith("_channel") ? "channel" : tool === "workspace.read_file" ? "read"
    : tool.startsWith("work.") ? "ticket"
    : tool.startsWith("workspace.") || tool.startsWith("coding.git_") ? "changes"
    : tool.startsWith("browser.") ? "browser"
    : /(?:write|edit)_file$|apply_patch$/.test(tool) ? "edit"
    : /(?:read|list|search)_files?$/.test(tool) ? "read"
    : tool === "coding.run_shell" || tool.startsWith("coding.process_") ? "shell" : "tool";
  const icon = element("span",undefined,"activity-icon");
  icon.setAttribute("aria-hidden","true");
  icon.dataset.icon=kind;
  icon.innerHTML = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'+activityIcons[kind]+'</svg>';
  return icon;
}

function editPatch(edit: ActivityEdit): string {
  const lines = (text: string) => text ? text.replace(/\n$/, "").split("\n") : [];
  const before = lines(edit.before), after = lines(edit.after);
  // Claude's Edit events contain only the replaced text. Their original line numbers are unknown.
  return ["--- " + edit.path, "+++ " + edit.path, ...before.map(line => "-" + line), ...after.map(line => "+" + line)].join("\n");
}

function activityPatch(patch: string): HTMLElement {
  const view = element("div",undefined,"activity-patch");
  view.setAttribute("aria-label","Diff");
  let oldLine: number | undefined, newLine: number | undefined;
  for (const line of patch.split("\n")) {
    const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (range) { oldLine = Number(range[1]); newLine = Number(range[2]); }
    if (line.startsWith("diff --git ")) { oldLine = undefined; newLine = undefined; }
    const changed = !line.startsWith("+++ ") && !line.startsWith("--- ") && /^[+\- ]/.test(line);
    const addition = changed && line.startsWith("+"), removal = changed && line.startsWith("-");
    const old = changed && !addition && oldLine !== undefined ? String(oldLine++) : "";
    const next = changed && !removal && newLine !== undefined ? String(newLine++) : "";
    const row = element("div",undefined,"patch-line" + (addition ? " patch-add" : removal ? " patch-remove" : ""));
    const gutter = element("span",[old.padStart(4),next.padStart(4)].join(" "),"patch-gutter");
    gutter.setAttribute("aria-hidden","true");
    row.append(gutter,element("code",line || " "));
    view.append(row);
  }
  return view;
}

function activityToolDetails(content: ActivityDetails): HTMLElement {
  const panel = element("div",undefined,"activity-tool-details");
  if (content.command) panel.append(element("pre",content.command,"activity-command"));
  if (content.exitCode !== undefined) panel.append(element("p","Exit code " + content.exitCode));
  if (content.output) {
    const output = element("pre",content.output,"activity-output");
    output.setAttribute("aria-label","Command output");
    panel.append(output);
  }
  if (content.patch) panel.append(activityPatch(content.patch));
  for (const edit of content.edits ?? []) panel.append(activityPatch(editPatch(edit)));
  return panel;
}

type TurnStep = {time:string; order?:number; node:HTMLElement; scope:TurnScope; call?:ToolCall};
function turnSteps(calls: ToolCall[], updates: {time:string; text:string; order?:number}[], live: boolean, pendingTools: Set<string>) {
  const steps: TurnStep[] = [];
  for (const call of calls) {
    const action = toolAction(call,live,pendingTools.has(call.tool) || (live && !!call.request && !call.decision));
    if (!action) continue;
    const row = element("li",undefined,"turn-tool");
    const line = element("span",action.label,"turn-tool-label");
    if (call.workerName || (call.fileName && !action.label.includes(call.fileName)))
      line.append(document.createTextNode(" "),element("code",call.workerName ?? call.fileName));
    if (call.cardId) line.append(document.createTextNode(" "),routeLink(call.cardId,"task/"+call.cardId));
    const iconTool=call.commandName?.startsWith("git ") ? "coding.git_diff" : ["cat","head","tail","ls","rg","grep"].includes(call.commandName ?? "") ? "coding.read_file" : call.tool;
    row.append(activityIcon(iconTool),line);
    const approved = call.decision === "Allowed · human" && call.outcome && call.outcome !== "Did not run";
    const state = action.state ?? (call.decision==="Allowed · Codex reviewer" ? "Codex reviewer" : undefined) ?? (approved ? "Approved by you" : undefined);
    if (state) row.append(element("small",state));
    const hasDetails = call.toolDetails && Object.values(call.toolDetails).some(value => value !== undefined);
    if (call.outcome === "Failed" || hasDetails) {
      const details = element("details",undefined,"activity-failure");
      details.dataset.failure = call.tool + "/" + (call.id ?? call.time);
      const summary = element("summary");
      summary.append(...row.childNodes);
      details.append(summary);
      if (call.outcome === "Failed") details.append(element("p",call.failureReason ?? "No further failure details were recorded."));
      if (hasDetails) details.append(activityToolDetails(call.toolDetails!));
      row.append(details);
    }
    const time = approved || !call.outcome ? call.request ?? call.time : call.time;
    row.title = formatTraceTime.format(new Date(time));
    steps.push({time:call.started ?? time,order:call.order,node:row,call,scope:call.tool.startsWith("work.") || call.tool === "workspace.submit" ? "board" : "all"});
  }
  for (const update of updates) {
    const node = element("li",undefined,"turn-commentary");
    node.append(publicMessageText(update.text));
    steps.push({time:update.time,order:update.order,node,scope:"all"});
  }
  return steps;
}

// Use recorded operations only. Never infer success from a command string.
function activityCategory(step:TurnStep) {
  const call=step.call;
  if(call?.outcome==="Failed" || call?.decision?.startsWith("Denied"))return;
  if(step.scope==="changes")return "Board updates";
  if(!call || call.outcome!=="Finished")return;
  if(step.scope==="board")return "Board calls";
  if(["coding.read_file","coding.search_files","coding.list_files"].includes(call.tool))return "file lookups";
  if(["coding.write_file","coding.apply_patch","coding.edit_file"].includes(call.tool))return "file edits";
  if(call.tool.startsWith("coding.git_"))return "Git operations";
  if(call.tool==="coding.run_shell")return "shell commands";
  return "other tool calls";
}

function activityList(steps:TurnStep[], empty:string) {
  if (!steps.length) return element("p",empty,"turn-empty");
  const list = element("ol",undefined,"turn-steps");
  for(let i=0;i<steps.length;){
    const first=steps[i]!,category=activityCategory(first);
    let end=i+1;
    while(category && end<steps.length && activityCategory(steps[end]!)===category)end++;
    if(end===i+1)list.append(first.node);
    else {
      const row=element("li"), group=element("details",undefined,"activity-group");
      group.dataset.group=first.call?.id ?? first.time+"/"+first.order+"/"+category;
      const summary=element("summary");
      summary.append(activityIcon(first.call?.tool ?? "work.assign"),document.createTextNode((end-i)+" "+category));
      const events=element("ol");
      events.append(...steps.slice(i,end).map(step=>step.node));
      group.append(summary,events);row.append(group);list.append(row);
    }
    i=end;
  }
  return list;
}

function receiptTool(change:LeadBoardChange) {
  if (change.tool) return change.tool;
  if (change.action.startsWith("Assigned to ")) return "work.assign";
  if (change.action.startsWith("Recorded integrated commit")) return "workspace.integrate";
  const legacy:Record<string,string> = {"Created ticket":"work.create","Created review":"work.verify","Closed ticket":"work.review",
    "Accepted review":"work.review","Reopened ticket":"work.review","Cancelled ticket":"work.cancel","Commented on ticket":"work.comment",
    "Assigned merge and close":"work.close_attempt","Merged and closed ticket":"workspace.finish_merge"};
  return legacy[change.action];
}

function leadDisclosure(turn: TraceTurn, changes: LeadBoardChange[], pendingTools: Set<string>, updates:{time:string;text:string}[]) {
  const calls = turnCalls(turn.events,turn.status === "waiting");
  const steps = turnSteps(calls,updates,turn.status === "running" || turn.status === "waiting",pendingTools);
  for (const change of changes) {
    const tool = receiptTool(change);
    const candidates = steps.filter(s => s.call && s.scope !== "changes" && s.call.tool === tool);
    // Managed MCP and the vendor trace can use different call IDs. Match across them only
    // when this receipt lies inside a single compatible invocation from the same turn.
    const inFlight = candidates.filter(({call})=>call?.started && call.started <= change.time &&
      (call.outcome === "Started" || call.time >= change.time) &&
      (!call.cardId || call.cardId === change.card || tool === "work.verify" || tool === "work.close_attempt"));
    const match = candidates.find(s=>change.callId && s.call?.id === change.callId) ?? (inFlight.length === 1 ? inFlight[0] : undefined);
    const row = element("li",undefined,"turn-tool");
    const label = element("span",change.action+" ","turn-tool-label");
    if(change.card)label.append(routeLink(change.card,"task/"+change.card));
    row.append(activityIcon(tool ?? "work.assign"),label);
    if(match?.call?.decision==="Allowed · Codex reviewer") row.append(element("small","Codex reviewer"));
    const receipt:TurnStep = {time:change.time,node:row,scope:"changes"};
    if (match) Object.assign(match,receipt);
    else steps.push(receipt);
  }
  steps.sort((a,b)=>a.time.localeCompare(b.time));
  if (!steps.length && turn.status === "completed") return;
  const status=activityStatus(turn.status,Date.parse(turn.time),turn.finishedAt ? Date.parse(turn.finishedAt) : undefined,pendingTools.size>0);
  return activityDisclosure(turn.id,status,steps);
}

function activityDisclosure(key:string, status:HTMLElement, steps:TurnStep[], worker=false) {
  const block=element(steps.length ? "details" : "div",undefined,worker ? "lead-work worker-work" : "lead-work");
  if (!(block instanceof HTMLDetailsElement)) {
    block.append(status);
    return block;
  }
  for(const step of steps){
    const clock=element("time",formatTraceTime.format(new Date(step.time)),"turn-event-time");
    clock.dateTime=step.time;
    step.node.append(clock);
  }
  const summary=element("summary");
  summary.append(status);
  block.dataset.live=String(status.dataset.state==="running" || status.dataset.state==="waiting");
  const failures=steps.filter(s=>s.call?.outcome==="Failed" || s.call?.decision?.startsWith("Denied")).length;
  if(failures)summary.append(element("span",failures+" failed or denied","activity-errors"));
  block.append(summary);
  appendActivityFilter(block,key,steps);
  return block;
}

function appendActivityFilter(details:HTMLDetailsElement,key:string,steps:TurnStep[]) {
  const body = element("div",undefined,"lead-work-body");
  const controls = element("div",undefined,"turn-filter-row");
  const filter = element("select");
  filter.id = key+"-activity-filter";
  filter.setAttribute("aria-label","Filter this turn’s activity");
  const labels = {all:"All activity",board:"Board activity",changes:"Board changes"};
  for (const [value,label] of Object.entries(labels)) filter.add(new Option(label,value));
  const count = element("small");
  count.setAttribute("aria-live","polite");
  const panel = element("div");
  function paint(scope:TurnScope) {
    filter.value = scope;
    const visible = steps.filter(step=>scope==="all" || step.scope===scope || (scope==="board" && step.scope==="changes"));
    count.textContent = (visible.length === steps.length ? "" : visible.length+" of ")+steps.length+(steps.length===1?" event":" events");
    panel.replaceChildren(activityList(visible,scope==="changes" ? "No confirmed Board changes in this turn." : "No Board activity in this turn."));
  }
  filter.onchange=()=>{const scope=filter.value as TurnScope;leadFilters.set(key,scope);paint(scope)};
  paint(leadFilters.get(key) ?? "all");
  details.ontoggle=()=>{if(details.isConnected && !details.open){leadFilters.delete(key);paint("all")}};
  controls.append(activityIcon("filter"),filter,count);
  body.append(controls,panel);
  details.append(body);
}

function workerTurn(task:MailroomTask, entry:AssignmentTimelineEntry|undefined, approvals:NonNullable<SessionViewSnapshot["approvals"]>,number:number) {
  const board=data.workBoard,card=cardForAttempt(task);
  const status=taskLabels[task.status],live=task.status==="running" || task.status==="waiting";
  const row=conversationRow(task.worker,"",task.createdAt,"agent");
  row.classList.add("lead-thread-message");
  const avatar=row.querySelector<HTMLElement>(".chat-avatar")!;
  avatar.classList.add("agent-portrait");setAgentPortrait(avatar,task.worker,board?.roles[task.worker] ?? "implementer",1+Math.max(0,workerNames().indexOf(task.worker))%4);avatar.textContent="";
  const body=row.querySelector(".chat-body")!;
  body.lastElementChild!.remove();
  body.querySelector("header")!.append(element("small","Attempt "+number,"chat-note"));
  const events:TraceEvent[]=task.trace ?? [];
  const reply = events.filter(e => e.finalReply).at(-1)?.commentary;
  const updates=events.flatMap((e,order)=>e.commentary && !e.finalReply && e.commentary.trim()!==reply?.trim()
    && e.commentary!==task.result ? [{time:e.time,text:e.commentary,order}]:[]);

  const pending=new Set(approvals.filter(a=>a.taskId===task.id).map(a=>a.tool.replace("__",".")));
  const steps=turnSteps(turnCalls(events,task.status==="waiting"),updates,live,pending);
  for(const event of events){
    if(event.kind!=="tool" || event.detail || event.commentary || !event.label.startsWith("codex · "))continue;
    const label=event.label.slice(8).replaceAll("_"," ");
    const node=element("li",undefined,"turn-tool");node.append(activityIcon("runtime.tool"),element("span","Codex · "+label));
    steps.push({time:event.time,node,scope:"all"});
  }
  for(const update of entry?.updates ?? []){
    const tool=update.kind==="report"?"work.report":"workspace.submit";
    const candidates=steps.filter(s=>s.scope!=="changes" && s.call?.tool===tool && s.time<=update.time && (s.call.outcome==="Started" || s.call.time>=update.time));
    if(candidates.length===1)candidates[0]!.scope="changes";
    else {
      const label=update.kind==="report"?"Posted a report":"Submitted "+update.text.slice(0,8);
      const node=element("li",undefined,"turn-tool");node.append(activityIcon(tool),element("span",label));
      steps.push({time:update.time,node,scope:"changes"});
    }
  }
  if (steps.length || live || task.status==="queued") {
    steps.sort((a,b)=>a.time.localeCompare(b.time) || (a.order ?? events.length) - (b.order ?? events.length));
    // A task has no finishedAt. Prefer its recorded attempt or result receipt over the last tool call.
    const attempt=board?.telemetry?.attempts.find(a=>a.ref===task.assignmentRef);
    const receipt=data.messages.find(m=>m.kind==="result" && m.taskId===task.id && m.worker===task.worker);
    const finish=live ? undefined : attempt?.ended ?? (receipt ? Date.parse(receipt.time) : undefined);
    const label=activityStatus(task.status,attempt?.started ?? Date.parse(task.createdAt),finish,pending.size>0);
    body.append(activityDisclosure("worker-"+task.id,label,steps,true));
  }
  const report=entry?.updates?.filter(u=>u.report).at(-1)?.report ?? (card?.taskId===task.id ? card.report : undefined);
  if (reply && reply.trim() !== task.result?.trim() && reply.trim() !== report?.evidence?.trim())
    body.append(chatMessageContent(publicMessageText(reply)));
  if(report && card && board)body.append(ticketReport(report,card.id,board));
  else if(task.result)body.append(chatMessageContent(publicMessageText(task.result)));
  else if(!live)body.append(element("p",status+" · No final report recorded.","chat-note"));
  if(entry?.sandbox)body.append(element("small","Sandbox · "+entry.sandbox.name,"chat-note"));
  return row;
}

// Resolve only references present in the current local Board snapshot.
type LocalRef = {route:string;title:string;detail:string};
let localRefs=new Map<string,LocalRef>();
function indexReferences(board:SessionViewSnapshot["workBoard"]){
  localRefs=new Map();
  if(!board)return;
  const ambiguous=new Set<string>();
  for(const item of board.items){
    const route="task/"+item.id;
    localRefs.set(item.id,{route,title:item.title,detail:[item.id,workLabels[item.status],item.assignee ?? "Unassigned"].join(" · ")});
    for(const hash of [item.integrated?.commit,item.submission?.commit]){
      if(!hash || !/^[\da-f]{40,64}$/.test(hash))continue;
      const label=item.integrated?.commit===hash?"Integrated":"Submitted";
      const entry={route,title:label+" · "+hash.slice(0,12),detail:item.id+" · "+item.title};
      for(const token of [hash,hash.slice(0,7),hash.slice(0,8),hash.slice(0,12)]){
        const old=localRefs.get(token);
        if(old && old.route!==route)ambiguous.add(token);
        else localRefs.set(token,entry);
      }
    }
  }
  for(const token of ambiguous)localRefs.delete(token);
  for(const name of ["Lead",...workerNames()]){
    const agent=name==="Lead"?"lead":"worker:"+name;
    const info=agentInfo(agent);
    const task=info.current[0] ?? info.waiting[0];
    const detail=[fieldLabel(info.role),info.model && modelName(info.model),task ? task.id+" · "+task.title : info.status].filter(Boolean).join(" · ");
    if(!localRefs.has(name))localRefs.set(name,{route:chatRoute(agent),title:name,detail});
  }
}

function appendLocalText(container:HTMLElement,text:string) {
  let offset=0;
  for(const match of text.matchAll(/(?<![\w./-])@?([a-zA-Z0-9][\w-]*)(?![\w/-])/g)){
    const ref=localRefs.get(match[1]!);
    if(!ref)continue;
    const link=routeLink(match[0],ref.route,"local-ref");
    link.dataset.reference=match[1];
    container.append(document.createTextNode(text.slice(offset,match.index)),link);
    offset=match.index+match[0].length;
  }
  container.append(document.createTextNode(text.slice(offset)));
}

const tip=find("reference-preview");
let previewLink:HTMLAnchorElement|undefined;
function dismissPreview(){
  previewLink?.removeAttribute("aria-describedby");
  previewLink=undefined;
  tip.hidden=true;
}
function previewReference(event:Event){
  const link=(event.target as Element).closest<HTMLAnchorElement>("a");
  if(!link || link===previewLink)return;
  const ref=localRefs.get(link.dataset.reference ?? link.textContent?.trim() ?? "");
  if(!ref || link.getAttribute("href")!=="#"+ref.route)return;
  dismissPreview();
  previewLink=link;
  tip.replaceChildren(element("strong",ref.title),element("small",ref.detail));
  tip.hidden=false;
  link.setAttribute("aria-describedby",tip.id);
  const box=link.getBoundingClientRect();
  tip.style.left=Math.max(8,Math.min(box.left,innerWidth-tip.offsetWidth-10))+"px";
  tip.style.top=Math.max(8,box.bottom+tip.offsetHeight+12<innerHeight ? box.bottom+6 : box.top-tip.offsetHeight-6)+"px";
}
const sessionFeed=find("agent-feed");
sessionFeed.addEventListener("mouseover",previewReference);
sessionFeed.addEventListener("focusin",previewReference);
sessionFeed.addEventListener("mouseout",()=>{if(previewLink!==document.activeElement)dismissPreview();});
sessionFeed.addEventListener("focusout",dismissPreview);
sessionFeed.addEventListener("scroll",dismissPreview);
window.addEventListener("hashchange",dismissPreview);
window.addEventListener("resize",dismissPreview);
window.addEventListener("keydown",e=>{if(e.key==="Escape")dismissPreview();});

function appendChatLinks(container:HTMLElement,text:string){
  const pattern=/\[([^\]\n]+)\]\((artifact:art_[0-9a-f]{64}|https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>`]+)/gi;
  let offset=0;
  for(const match of text.matchAll(pattern)){
    const raw=match[2] ?? match[3]!;
    const href=match[2] ? raw : raw.replace(/[.,!?)]+$/,"");
    const file=data.workBoard?.artifacts?.find(a=>href==="artifact:"+a.id || href===a.previewUrl);
    if(!file && (!URL.canParse(href) || href.startsWith("artifact:")))continue;
    appendLocalText(container,text.slice(offset,match.index));
    const link=file ? artifactLink(file,match[1] ?? file.caption) : localPreviewLink(match[1] ?? href,href);
    container.append(link,document.createTextNode(raw.slice(href.length)));
    offset=match.index+match[0].length;
  }
  appendLocalText(container,text.slice(offset));
}

// Render the common inline markup without interpreting message text as HTML.
function publicMessageText(text:string) {
  const message=element("div",undefined,"lead-message-text");
  for(const block of text.split(/(```[\s\S]*?```)/g)){
    if(block.startsWith("```") && block.endsWith("```")){
      message.append(element("pre",block.slice(3,-3).replace(/^[\w+-]*\n/,"")));continue;
    }
    for(const part of block.split(/(\*\*[^*]+\*\*|`[^`\n]+`)/g)){
      if(part.startsWith("**") && part.endsWith("**") && part.length>4){
        const strong=element("strong");
        appendChatLinks(strong,part.slice(2,-2));
        message.append(strong);
      }
      else if(part.startsWith("`") && part.endsWith("`") && part.length>2){
        const code=element("code");appendChatLinks(code,part.slice(1,-1));message.append(code);
      } else appendChatLinks(message,part);
    }
  }
  return message;
}

function leadMessage(author:string,text:string,time:string,kind:string,note?:string) {
  const row=conversationRow(author,"",time,kind);
  row.classList.add("lead-thread-message");
  if (kind==="user") {
    row.tabIndex=0;
    row.onclick=event=>{
      if(!(event.target as Element).closest("a,button,[tabindex]:not(article)") && !window.getSelection()?.toString())
        row.focus({preventScroll:true});
    };
  }
  if (kind==="agent") {
    const avatar=row.querySelector<HTMLElement>(".chat-avatar")!;
    avatar.classList.add("agent-portrait");
    setAgentPortrait(avatar,"lead","lead",0);
    avatar.textContent="";
  }
  const body=row.querySelector(".chat-body")!;
  const head=body.querySelector("header")!;
  if(note)head.append(element("small",note,"chat-note"));
  body.replaceChildren(head,chatMessageContent(publicMessageText(text)));
  return row;
}

function attachProposal(turn:string,markdown:string,items:WorkItem[]) {
  const dialog=find<HTMLDialogElement>("plan-dialog");
  const tickets=find<HTMLSelectElement>("plan-ticket");
  const status=find("plan-result");
  const save=find<HTMLButtonElement>("plan-save");
  const candidates=items.filter(c=>c.status==="backlog" || c.subtaskGroup && (c.status==="running" || c.status==="review"));
  tickets.replaceChildren(new Option("Choose a ticket",""));
  for(const card of candidates)tickets.add(new Option(card.id+" · "+card.title,card.id));
  if(candidates.length===1)tickets.selectedIndex=1;
  find("plan-preview").replaceChildren(ticketMarkdown(markdown));
  const choose=()=>{
    const ticket=candidates.find(c=>c.id===tickets.value);
    save.disabled=!ticket;
    const version=ticket?.plans?.at(-1)?.version;
    status.textContent=version?"This will replace v"+version+" for future assignments. Earlier versions stay in Resources.":
      !candidates.length?"Create a backlog ticket first.":"Attaching a plan does not start work.";
  };
  tickets.onchange=choose;
  choose();
  find("plan-cancel").onclick=()=>dialog.close();
  save.onclick=async()=>{
    const ticket=candidates.find(c=>c.id===tickets.value);
    if(!ticket || !writeKey)return;
    save.disabled=true;
    try{
      const response=await fetch("api/cards/"+ticket.id+"/plan",{method:"POST",
        headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey},
        body:JSON.stringify({revision:ticket.revision,turn})});
      const result=await response.json();
      if(!response.ok)throw new Error(result.error);
      dialog.close();
      await refresh(false);
    }catch(error){status.textContent=(error as Error).message;save.disabled=false;}
  };
  dialog.showModal();
}

function renderAgent(): void {
  const lead = selected === "lead";
  const name = lead ? "Lead" : selected.slice(7);
  const board = data.workBoard;
  const cards = board?.items.filter(item => !lead && item.assignee === name) ?? [];
  const active = cards.find(c=>c.status==="running");
  const approvals = (data.approvals ?? []).filter(entry => entry.agent === selected);
  const journal = board?.telemetry;
  const attempts = journal?.attempts.filter(a=>a.agent===name) ?? [];
  const base=chatRoute(selected);
  const chatTab=find<HTMLAnchorElement>("agent-chat-link");
  const historyTab=find<HTMLAnchorElement>("agent-history-link");
  chatTab.href="#"+base;
  historyTab.textContent=!board ? "Run history" : lead ? "Board activity" : "Board history";
  historyTab.href="#"+base+(lead ? "/activity" : board ? "/board-history" : "/history");
  find("agent-history").setAttribute("aria-label",historyTab.textContent);
  chatTab.setAttribute("aria-current",historyMode?"false":"page");
  historyTab.setAttribute("aria-current",historyMode?"page":"false");
  find("agent-history").hidden=!historyMode;
  find("agent-feed").hidden=compose.hidden=historyMode;
  const question=data.question?.agent===selected && !historyMode ? data.question : undefined;
  const questionForm=find<HTMLFormElement>("board-question");questionForm.hidden=!question;
  if(question && questionForm.dataset.id!==question.id){
    questionForm.dataset.id=question.id;find("board-question-label").textContent=question.text;
    const field=find<HTMLInputElement>("board-answer");field.value="";field.hidden=question.options.length>0 && !question.custom;
    field.placeholder = question.custom ? "Custom instructions" : "";
    const choices=find("board-answer-options");choices.replaceChildren();
    for(const option of question.options){const button=element("button",option);button.type="button";button.onclick=()=>{field.value=option;questionForm.requestSubmit();};choices.append(button);}
    questionForm.querySelector<HTMLButtonElement>("button[type=submit]")!.hidden=field.hidden;
    questionForm.querySelector("small")!.textContent="";
  }
  for(const control of questionForm.querySelectorAll<HTMLInputElement|HTMLButtonElement>("input,button"))control.disabled=!writeKey;
  const chat = (board?.agentMessages ?? []).filter(m=>m.agent===selected);
  const usageHour = lead && historyMode && !runId ? Math.floor(Date.now() / activityHourMs) : undefined;
  const key = JSON.stringify([selected,historyMode,runId,chatTaskId,board,approvals,data.approvalSettings,data.approvalGrants,data.modelSettings?.roleConnectors,data.modelSettings?.lead,data.modelSettings?.nativeDefault,!!writeKey,data.sessionTrace,data.messages,data.tasks,usageHour]);
  if (key === agentRevision) return;
  agentRevision = key;
  dismissPreview();
  indexReferences(board);
  const feed = find("agent-feed");
  const changed = feed.dataset.thread !== selected;
  const previousTop = feed.scrollTop;
  const returning = feed.dataset.lastView==="history" && !changed;
  const following = feed.scrollHeight-previousTop-feed.clientHeight < 24;
  const top = feed.getBoundingClientRect().top;
  const anchor = !changed && !returning && !historyMode && !following
    ? [...feed.querySelectorAll<HTMLElement>(":scope > [data-chat-row]")].find(row=>row.getBoundingClientRect().bottom>top) : undefined;
  const anchorOffset = anchor ? anchor.getBoundingClientRect().top-top : 0;
  const focused = document.activeElement;
  const focusedTab = focused instanceof HTMLSelectElement && focused.closest(".turn-filter-row") ? focused.id : undefined;
  const focusedSummary = focused?.closest<HTMLDetailsElement>("#agent-feed details")?.dataset.key;
  const previous = new Map([...feed.querySelectorAll<HTMLDetailsElement>("details.lead-work")].map(d=>[d.dataset.key,d]));
  const expanded = new Set([...feed.querySelectorAll<HTMLDetailsElement>("details[open]")].map(d=>d.dataset.key));
  feed.dataset.thread=selected;
  const changes=board?.leadActivity ?? [];
  if(historyMode){
    if(board && lead && !runId)renderLeadActivity(changes);
    else if(board && !lead && !runId)renderWorkerBoardHistory(name);
    else renderRunHistory(name,lead,base);
  }
  const rows: {time:string; key:string; node:HTMLElement}[] = [];
  function add(time:string, key:string, node:HTMLElement) { rows.push({time,key,node}); }
  for(const card of board?.items ?? []) {
    for (const answer of card.humanHistory ?? []) {
      if(answer.kind!=="question" || (!lead && answer.by!==name) || (chatTaskId && answer.taskId!==chatTaskId))continue;
      add(answer.answeredAt,"answer-"+card.id+"-"+answer.at,leadMessage("You",answer.note,answer.answeredAt,"user","Answered "+card.id));
    }
  }
  if (lead) {
    const activeTurnId = data.sessionTrace.turns.at(-1)?.id;
    const turns = new Set(data.sessionTrace.turns.map(turn => turn.id));
    for (const id of leadFilters.keys()) if (!turns.has(id) && !id.startsWith("worker-")) leadFilters.delete(id);
    for (const turn of data.sessionTrace.turns) {
      const automatic=isBoardTurn(turn);
      if (!automatic && turn.request && !chat.some(m=>turn.submissionId==="chat-"+m.id))
        add(turn.time,"req-"+turn.id,leadMessage("You",turn.request,turn.time,"user","CLI"));
      const pendingTools = new Set(approvals.filter(request => (request.turnId ?? activeTurnId) === turn.id)
        .map(request => request.tool.replace("__",".")));
      if (!expanded.has("work-"+turn.id) || (turn.finishedAt && previous.get("work-"+turn.id)?.dataset.live==="true")) leadFilters.delete(turn.id);
      const updates = [...(turn.messages ?? []), ...(!turn.finishedAt && turn.draft ? [turn.draft] : [])]
        .filter(update=>update.text !== turn.result);
      // Progress belongs inside the disclosure, including the first message.
      // When the final answer arrives the whole progress stream folds together.
      const replyText=turn.result || (turn.status==="completed" ? updates.pop()?.text : undefined);
      const disclosure = leadDisclosure(turn,changes.filter(change=>change.turn===turn.id),pendingTools,updates);
      if (disclosure || replyText) {
        const reply=leadMessage("Lead",replyText ?? "",turn.time,"agent",automatic?"Board update":undefined);
        const body=reply.querySelector(".chat-body")!;
        const result=body.lastElementChild!;
        if (disclosure) body.insertBefore(disclosure,result);
        if (!replyText) result.remove();
        else if(writeKey && board && turn.result && turn.status==="completed"){
          const attached=board.items.filter(c=>c.plans?.some(p=>p.turn===turn.id));
          for(const c of attached)body.append(routeLink("Plan on "+c.id,"task/"+c.id,"chat-plan"));
          const button=element("button",attached.length?"Attach elsewhere":"Attach as plan","chat-plan");
          button.type="button";
          button.onclick=()=>attachProposal(turn.id,turn.result!,board.items);
          body.querySelector("header")!.append(button);
        }
        add(turn.time,"work-"+turn.id,reply);
      }
    }
  } else {
    const tasks = data.tasks.filter(task=>task.worker === name);
    const entries=board ? workerAssignmentTimeline(name) : [];
    for(const entry of entries){
      if(entry.task || chatTaskId || !board)continue;
      const card=board.items.find(item=>item.id===entry.card);
      const details=workerAssignmentDetails(entry,card);
      const row=element("div",undefined,"worker-assigned");
      row.append(activityIcon("work.assign"),document.createTextNode("Assigned to "+name+" · "),routeLink(entry.card+" · "+entry.title,"task/"+entry.card));
      const update=entry.updates?.filter(u=>u.report).at(-1)?.report;
      if(update)row.append(ticketReport(update,entry.card,board));
      else if(details.updates.length)row.append(element("small",details.updates.at(-1)!.label,"chat-note"));
      else row.append(element("small",details.status,"chat-note"));
      add(entry.time ?? "","assigned-"+entry.ref,row);
    }
    const numbers=new Map<string,number>();
    for(const task of tasks){
      const entry=entries.find(e=>e.task?.id===task.id || e.ref===task.assignmentRef);
      const card=cardForAttempt(task),id=card?.id ?? task.id;
      const number=(numbers.get(id) ?? 0)+1;numbers.set(id,number);
      if(chatTaskId && chatTaskId!==task.id)continue;
      const assigned=element("div",undefined,"worker-assigned");
      assigned.append(activityIcon("work.assign"),document.createTextNode("Assigned to "+name+" · "),
        card ? routeLink(card.id+" · "+card.title,"task/"+card.id) : element("span",runTitle(task.text,"Worker assignment")));
      add(entry?.time || task.createdAt,"assigned-"+task.id,assigned);
      if(!expanded.has("activity-"+task.id) || (task.status!=="running" && task.status!=="waiting" && previous.get("activity-"+task.id)?.dataset.live==="true"))leadFilters.delete("worker-"+task.id);
      add(task.createdAt,"activity-"+task.id,workerTurn(task,entry,approvals,number));
    }
  }
  for (const m of chat) {
    if(!lead && chatTaskId && m.task!==chatTaskId && m.receipt!==chatTaskId)continue;
    const row=leadMessage("You",m.text,m.time,"user",(m.source ?? "Browser")+" · "+messageReceipt(m));
    // Acknowledged messages can tuck away the receipt. Unconfirmed delivery stays visible.
    row.classList.toggle("delivery-pending",!m.delivery || m.delivery==="steering");
    if(m.attachment){
      const link=element("a",undefined,"sent-file");link.href="chat-files/"+encodeURIComponent(m.id);
      if(m.attachment.mediaType.startsWith("image/")){
        const image=element("img");image.alt="";image.src=link.href;link.append(image);link.target="_blank";link.rel="noopener";
      }else link.download=m.attachment.filename;
      link.append(document.createTextNode(m.attachment.filename));row.querySelector(".chat-body")!.append(link);
    }
    const origin=m.task ?? (m.delivery==="assignment"?m.receipt:undefined);
    if(!lead && origin)row.lastElementChild!.append(routeLink("View attempt",base+"/attempt/"+encodeURIComponent(origin)));
    add(m.time,m.id,row);
  }
  const content=document.createDocumentFragment();
  let day="";
  for (const {time,key,node} of rows.sort((a,b)=>a.time.localeCompare(b.time))) {
    const date=new Date(time);
    const heading=time ? formatDate.format(date) : "Assignment date unavailable";
    if (heading!==day) {day=heading;content.append(element("div",heading,"chat-day"));}
    const details=node instanceof HTMLDetailsElement ? node : node.querySelector("details");
    if (details) {
      details.dataset.key=key;
      const old=previous.get(key);
      const live=details.dataset.live==="true";
      details.open=live ? old?.open ?? true : old?.dataset.live!=="true" && expanded.has(key);
      if(old && details.open){
        const opened=new Set([...old.querySelectorAll<HTMLDetailsElement>(".activity-group[open]")].map(group=>group.dataset.group));
        for(const group of details.querySelectorAll<HTMLDetailsElement>(".activity-group"))group.open=opened.has(group.dataset.group);
      }
    }
    if (node.matches(".chat-message")) node.dataset.message = selected + "/" + key;
    node.dataset.chatRow = key;
    content.append(node);
  }
  if (!rows.length) content.append(element("p","No messages exchanged with "+name+" yet.","empty"));
  replaceChatChildren(feed,content);
  if (focusedTab) document.getElementById(focusedTab)?.focus({preventScroll:true});
  else if(focusedSummary) [...feed.querySelectorAll<HTMLDetailsElement>("details")].find(d=>d.dataset.key===focusedSummary)?.querySelector("summary")?.focus({preventScroll:true});
  feed.dataset.lastView=historyMode?"history":"chat";
  const subtitle = find("agent-subtitle");
  const lastTurn = data.sessionTrace.turns.at(-1);
  const info = agentInfo(selected);
  const status = info.status;
  const dot = find("thread-icon");
  dot.dataset.status = status;
  dot.title = status;
  dot.setAttribute("aria-label", status);
  dot.setAttribute("role","img");
  dot.removeAttribute("aria-hidden");
  const historicalRef = chatTaskId && data.tasks.find(t=>t.id===chatTaskId)?.assignmentRef;
  const historical = historicalRef ? attempts.find(a=>a.ref===historicalRef)?.model : undefined;
  const model = historical ?? active?.execution?.model ?? info.model;
  const context = journal?.contexts.find(c=>c.agent === (lead ? "lead" : name));
  const fmt = (n:number) => new Intl.NumberFormat(undefined,{notation:"compact",maximumFractionDigits:1}).format(n);
  const size = context?.capacity ? (context.used == null ? "" : fmt(context.used)+" / ")+fmt(context.capacity)+" context"
    : context?.used != null ? fmt(context.used)+" used" : undefined;
  subtitle.replaceChildren();
  if (model) subtitle.append(element("span",modelName(model)));
  if (size) subtitle.append(element("span",size));
  renderSessionFacts(info,model);
  if(!agentTasks.hidden)renderInspectorTools(info);
  renderInspectorPermissions(info);
  renderAgentMessages();
  const list=find("agent-approvals");
  list.hidden=!approvals.length;
  const approvalKey=JSON.stringify([selected,approvals,!!writeKey]);
  if(list.dataset.requests!==approvalKey){
    list.dataset.requests=approvalKey;
    list.replaceChildren(...(approvals.length ? approvalRows(approvals,true) : []));
  }
  renderAgentTasks(lead ? board?.items ?? [] : cards);
  const muted=attempts.some(a=>!a.ended && a.muted.length);
  if (muted) subtitle.append(element("span","Channel updates muted","tag"));
  const input=find<HTMLTextAreaElement>("agent-text");
  if (changed) {input.value=readDraft(questionDraft(selected,replyTargets.get(selected) ?? ""));find("agent-send-status").textContent="";}
  input.disabled=!writeKey || !board || historyMode || !!chatTaskId && chatTaskId !== active?.taskId;
  compose.dataset.access=writeKey ? "operator" : "viewer";
  find("agent-send").setAttribute("aria-label",lead ? (lastTurn?.status==="running"?(data.sessionTrace.runtime?"Queue message":"Steer current turn"):"Send") : active?.execution?.runtime==="openworker"?"Steer current turn":"Queue message");
  renderComposeFile();updateSend();
  input.placeholder=lead?"Message Lead…":active?"Guide "+name+" on "+active.id+"…":"Message "+name+" for its next assignment…";
  find("agent-delivery").textContent=!writeKey?"View-only":input.disabled?"Select Chat to message this agent.":"";
  const mode=find<HTMLSelectElement>("compose-mode"), settings=data.approvalSettings;
  const worker=board?.staffing?.managed[name];
  find("compose-auth").hidden=lead ? !settings : !board;
  mode.setAttribute("aria-label",(lead ? "Lead" : name)+" approval mode");
  mode.value=lead ? settings?.mode ?? "ask" : worker?.approvalMode ?? "runtime";
  const bypass=mode.querySelector<HTMLOptionElement>('[value="bypass-approvals"]')!;
  bypass.hidden=!lead && mode.value!=="bypass-approvals";
  bypass.disabled=!lead || !!settings?.busy;
  mode.disabled=input.disabled || savingApproval || (lead ? !settings?.editable || (!!settings.busy && !settings.duringTurn) : !worker?.editableApprovals);
  find("compose-auth").tabIndex=mode.disabled ? 0 : -1;
  renderScopeTooltip();
  const picker=find<HTMLButtonElement>("compose-model"), leadModel=data.modelSettings?.lead;
  const configurable = !!writeKey && !historyMode && !chatTaskId && !input.disabled;
  picker.textContent = model ? modelName(model) : writeKey ? "Click to configure model" : "No model configured";
  picker.title = model ?? "";
  picker.dataset.unset = String(!model);
  picker.disabled = !configurable;
  picker.onclick = null;
  if (configurable) {
    if (!model && !data.modelSettings?.providers.some(p=>p.configured) && (lead ? !leadModel?.editable : info.managed?.runtime==="openworker")) {
      picker.onclick=()=>go("settings/models");
    } else if (lead && leadModel?.editable && !settings?.busy) {
      picker.onclick=()=>defaultPicker("Lead",leadModel.runtime,leadModel.model);
    } else if (!lead && info.managed && !active) {
      picker.onclick=()=>defaultPicker(name,info.managed!.runtime,info.controls?.model ?? "",String(info.controls?.revision ?? 0));
    } else if (!model) picker.onclick=()=>go("settings/models");
    else picker.disabled=true;
  }
  if (!picker.disabled && model) picker.textContent+=" ⌄";
  input.dataset.task=active?.taskId ?? "";
  renderTicketReply(name,board?.items ?? []);
  resizeComposer();
  if (!historyMode) {
    layoutMessages(feed);
    const replacement = anchor && [...feed.querySelectorAll<HTMLElement>(":scope > [data-chat-row]")].find(row=>row.dataset.chatRow===anchor.dataset.chatRow);
    if (returning) feed.scrollTop=chatScroll;
    else if (changed || following) feed.scrollTop=feed.scrollHeight;
    else if (replacement) feed.scrollTop+=replacement.getBoundingClientRect().top-feed.getBoundingClientRect().top-anchorOffset;
    else feed.scrollTop=previousTop;
  }
}

find("agent-history").addEventListener("click",showTask);
const drafts = new Map<string,string>();
function draftKey(agent:string){return "openworker.draft."+location.pathname+agent;}
function readDraft(agent:string){
  try{return drafts.get(agent) ?? sessionStorage.getItem(draftKey(agent)) ?? "";}catch{return drafts.get(agent) ?? "";}
}
function saveDraft(agent:string,text:string){
  drafts.set(agent,text);
  try{if(text) sessionStorage.setItem(draftKey(agent),text);else sessionStorage.removeItem(draftKey(agent));}catch{}
}
function resizeComposer(){
  if(!compose.offsetWidth)return;
  const feed=find("agent-feed");
  const following=feed.scrollHeight-feed.scrollTop-feed.clientHeight<24;
  const previousScroll=chatInput.scrollTop;
  const single=compose.dataset.access==="operator" && !composeFiles.has(selected) && !chatInput.value.includes("\n");
  // Measure at the compact width even when expanded. Otherwise one long line
  // can alternate between wrapping and fitting on successive Board refreshes.
  compose.classList.toggle("compact",single);
  chatInput.style.height="auto";
  if(single && (chatInput.clientWidth<160 || chatInput.scrollHeight>chatInput.clientHeight+1))
    compose.classList.remove("compact");
  chatInput.style.height=Math.min(140,chatInput.scrollHeight)+"px";
  if(previousScroll)chatInput.scrollTop=previousScroll;
  if(following)feed.scrollTop=feed.scrollHeight;
}
function updateSend(){
  find("ticket-reply").inert=chatPosting;
  find<HTMLButtonElement>("agent-send").disabled=chatInput.disabled || chatPosting || (!chatInput.value.trim() && !composeFiles.has(selected));
}

let chatPosting=false;
const retries=new Map<string,{task:string;text:string;file:File|undefined;id:string}>();
const composeFiles=new Map<string,{file:File;url:string}>();
const filePicker=find<HTMLInputElement>("agent-file"), fileBox=find("compose-attachment");
const addFile=find<HTMLButtonElement>("agent-attach");
function allowsImage(){
  const board=data.workBoard,runtime=selected==="lead"?data.sessionTrace.runtime:board?.staffing?.managed[selected.slice(7)]?.runtime;
  return !board?.sandboxTeam && (runtime==="codex" || runtime==="claude" || (selected==="lead" && !runtime));
}
function clearComposeFile(agent:string){
  const item=composeFiles.get(agent);if(item?.url)URL.revokeObjectURL(item.url);composeFiles.delete(agent);
}
function renderComposeFile(){
  addFile.disabled=chatInput.disabled || chatPosting;
  addFile.title=allowsImage()?"Attach UTF-8 text, PNG, JPEG or WebP":"Attach UTF-8 text. This runtime accepts text attachments.";
  const item=composeFiles.get(selected);fileBox.hidden=!item;fileBox.replaceChildren();
  if(!item)return;
  if(item.url){const img=element("img");img.alt="Attachment preview";img.src=item.url;fileBox.append(img);}
  const remove=element("button","×","remove-file");remove.type="button";remove.setAttribute("aria-label","Remove attachment");
  remove.disabled=chatPosting;remove.onclick=()=>{clearComposeFile(selected);renderComposeFile();resizeComposer();updateSend();chatInput.focus();};
  fileBox.append(document.createTextNode(item.file.name),remove);
}
addFile.onclick=()=>{filePicker.accept=allowsImage()?".txt,.md,.json,.csv,.log,.js,.ts,.html,.css,.py,.yaml,.yml,text/*,image/png,image/jpeg,image/webp":".txt,.md,.json,.csv,.log,.js,.ts,.html,.css,.py,.yaml,.yml,text/*";filePicker.click();};
filePicker.onchange=()=>{
  const file=filePicker.files?.[0];filePicker.value="";if(!file)return;
  const img=["image/png","image/jpeg","image/webp"].includes(file.type);
  const status=find("agent-send-status");
  if(file.type.startsWith("image/") && (!img || !allowsImage())){status.textContent="This agent or image format does not support image delivery.";return;}
  if(!file.size || file.size>(img?1048576:65536)){status.textContent="Choose text up to 64 KiB or an image up to 1 MiB.";return;}
  clearComposeFile(selected);composeFiles.set(selected,{file,url:img?URL.createObjectURL(file):""});status.textContent="";renderComposeFile();resizeComposer();updateSend();
};
async function messagePost(agent:string,id:string,task:string,text:string,file?:File){
  let attachment:{filename:string;data:string}|undefined;
  if(file){
    const bytes=new Uint8Array(await file.arrayBuffer());let data="";
    for(let i=0;i<bytes.length;i+=16384)data+=String.fromCharCode(...bytes.subarray(i,i+16384));
    attachment={filename:file.name,data:btoa(data)};
  }
  const body=JSON.stringify({requestId:id,task:task||null,text,attachment});
  // Sent with XMLHttpRequest for the upload progress, so the second step that the server asks for
  // while an agent controls the screen is handled here, as the fetch wrapper does for other changes.
  const post=(confirm?:string)=>new Promise<{status:number;response:{error?:string;confirm?:string;waitMs?:number}|null}>((resolve,reject)=>{
    const xhr=new XMLHttpRequest();xhr.open("POST","api/agents/"+agent+"/messages");xhr.setRequestHeader("Content-Type","application/json");xhr.setRequestHeader("X-OpenWorker-Write",writeKey!);
    if(confirm)xhr.setRequestHeader("X-OpenWorker-Confirm",confirm);
    xhr.responseType="json";xhr.timeout=60000;
    xhr.upload.onprogress=e=>{if(selected===agent && file && e.lengthComputable)find("agent-send-status").textContent="Uploading "+Math.round(100*e.loaded/e.total)+"%";};
    xhr.onload=()=>resolve({status:xhr.status,response:xhr.response});
    xhr.onerror=xhr.ontimeout=()=>reject(Error("Delivery unconfirmed. Send again to retry."));
    xhr.send(body);
  });
  let sent=await post();
  if(sent.status===428 && sent.response?.confirm){
    const yes=await confirmWhileControlled(sent.response.error ?? "An agent controls the screen. Confirm this change.",sent.response.waitMs ?? 1500);
    sent=await post(yes ? sent.response.confirm : "cancel");
    if(!yes)throw Error("Not sent.");
  }
  if(sent.status<200 || sent.status>=300)throw Error(sent.response?.error ?? "Could not send. Try again.");
}
find<HTMLFormElement>("board-question").onsubmit=async event=>{
  event.preventDefault();const form=find<HTMLFormElement>("board-question");if(!writeKey)return;
  try{
    const response=await fetch("api/question-answer",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey},body:JSON.stringify({id:form.dataset.id,text:find<HTMLInputElement>("board-answer").value})});
    if(!response.ok)throw Error();await refresh(false);
  }catch{form.querySelector("small")!.textContent="Check the current question and try again.";}
};
// Keep the target pinned to the displayed revision while the user types.
// An answer from a second tab must not turn this draft into a regular message.
const replyTargets = new Map<string,string>();
const ticketQuestionKey=(card:WorkItem)=>[card.id,card.revision,card.humanRequest?.questionId ?? ""].join("/");
const questionDraft=(agent:string,target:string)=>target ? agent+"/answer/"+(target.split("/")[2] || target) : agent;
let choiceEvents=new AbortController();
function suggestedAnswers(request:NonNullable<WorkItem["humanRequest"]>,input:HTMLTextAreaElement) {
  const row=element("div",undefined,"question-choices");
  const choices=request.choices ?? [];
  let previous=choices.find(answer=>answer===input.value || input.value.startsWith(answer+"\n"));
  const paint=()=>{
    for(const [i,button] of [...row.querySelectorAll("button")].entries())
      button.setAttribute("aria-pressed",String(input.value===choices[i] || input.value.startsWith(choices[i]+"\n")));
  };
  for(const [i,answer] of choices.entries()){
    const [label,...detail]=answer.split(" — ");
    const button=element("button");
    button.type="button";
    button.append(element("span",label));
    if(i===request.recommended)button.append(element("small","Recommended","recommended"));
    if(detail.length)button.append(element("small",detail.join(" — "),"choice-detail"));
    button.onclick=()=>{
      const draft=input.value;
      const note=previous && (draft===previous || draft.startsWith(previous+"\n")) ? draft.slice(previous.length).trimStart() : draft;
      const custom=/^(something else|other|type your answer)$/i.test(label!);
      input.value=custom ? note : answer+(note && note!==answer ? "\n"+note : "");
      previous=custom ? undefined : answer;
      input.dispatchEvent(new Event("input"));
      input.focus();
    };
    row.append(button);
  }
  input.addEventListener("input",paint,{signal:input===chatInput ? choiceEvents.signal : undefined});
  paint();
  return row;
}

function chooseReply(agent:string,target:string) {
  const previous=replyTargets.get(agent) ?? "";
  saveDraft(questionDraft(agent,previous),chatInput.value);
  replyTargets.set(agent,target);
  chatInput.value=readDraft(questionDraft(agent,target));
  agentRevision="";
  renderAgent();
  chatInput.focus();
}

function renderTicketReply(name:string, items:WorkItem[]) {
  choiceEvents.abort();choiceEvents=new AbortController();
  const panel=find("ticket-reply");
  panel.hidden=true;
  if(chatInput.disabled) return;
  const questions=items.filter(c=>c.humanRequest?.kind==="question" &&
    (selected==="lead" || c.humanRequest.by===name && (!chatTaskId || c.taskId===chatTaskId)));
  const draft=chatInput.value || composeFiles.has(selected);
  // Advisory questions can outlive a revision while work continues.
  const last=replyTargets.get(selected);
  const advisory=last && questions.find(c=>c.humanRequest?.blocking===false &&
    c.humanRequest.questionId && c.humanRequest.questionId===last.split("/")[2]);
  const previous=advisory ? ticketQuestionKey(advisory) : last;
  if(!questions.length && !(draft && previous)) {
    replyTargets.delete(selected);
    panel.replaceChildren();
    return;
  }
  const one=questions.length===1 ? questions[0] : undefined;
  const wasDeferred=(c:WorkItem)=>readDraft("later/"+questionDraft(selected,ticketQuestionKey(c)))==="yes";
  const target=previous!==undefined && (draft || questions.some(c=>ticketQuestionKey(c)===previous) || !previous)
    ? previous : !draft && one && !wasDeferred(one) ? ticketQuestionKey(one) : "";
  const ticket=questions.find(c=>ticketQuestionKey(c)===target);
  replyTargets.set(selected,target);
  if(target && previous===undefined && !draft)chatInput.value=readDraft(questionDraft(selected,target));
  panel.hidden=false;
  const header=element("header");
  panel.classList.toggle("deferred",!target);
  const select=element("select");
  select.setAttribute("aria-label","Reply target");
  select.add(new Option(target?"Separate message":questions.length+" pending question"+(one?"":"s")+" · Answer…",""));
  for(const c of questions)select.add(new Option("Answer "+c.id+" · "+c.humanRequest!.by,ticketQuestionKey(c)));
  if(target && !ticket)select.add(new Option("Question changed · choose again",target));
  select.value=target;
  select.onchange=()=>{
    saveDraft("later/"+questionDraft(selected,target),select.value?"":"yes");
    if(select.value)saveDraft("later/"+questionDraft(selected,select.value),"");
    chooseReply(selected,select.value);
  };
  header.append(select);
  panel.replaceChildren(header);
  if(!ticket){
    if(target)panel.append(element("span","This question changed. Your draft is saved."));
    return;
  }
  const request=ticket.humanRequest!;
  const later=element("button","Answer later","task-action");
  later.type="button";
  later.onclick=()=>{
    for(const c of questions)saveDraft("later/"+questionDraft(selected,ticketQuestionKey(c)),"yes");
    chooseReply(selected,"");
  };
  header.append(routeLink("Open ticket","task/"+ticket.id),later);
  panel.append(element("div",request.prompt,"question-prompt"));
  if(request.blocking===false)panel.append(element("small","Optional · Continuing with "+request.defaultAnswer));
  if(request.choices?.length)panel.append(suggestedAnswers(request,chatInput));
  else {
    const decide=element("button","You decide","task-action");
    decide.type="button";
    decide.onclick=()=>{
      if(!chatInput.value.trim()){chatInput.value="You decide";chatInput.dispatchEvent(new Event("input"));}
      chatInput.focus();
    };
    panel.append(decide);
  }
  chatInput.placeholder="Answer "+ticket.id+"…";
  find("agent-send").setAttribute("aria-label","Send answer");
  updateSend();
}

async function postTicketAnswer(target:string,text:string){
  const [id,revision,questionId]=target.split("/");
  const response=await fetch("api/cards/"+id+"/respond",{method:"POST",
    headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},
    body:JSON.stringify({revision:Number(revision),questionId:questionId || undefined,action:"answer",note:text})});
  if(!response.ok)throw new Error((await response.json()).error);
}

const compose=find<HTMLFormElement>("agent-compose");
const chatInput=find<HTMLTextAreaElement>("agent-text");
// Inspect and the sidebar can resize the chat without resizing the window.
let composerWidth=0;
new ResizeObserver(()=>{
  if(compose.offsetWidth!==composerWidth){
    composerWidth=compose.offsetWidth;
    resizeComposer();
  }
}).observe(compose);
chatInput.oninput=()=>{saveDraft(questionDraft(selected,replyTargets.get(selected) ?? ""),chatInput.value);resizeComposer();updateSend();};
chatInput.onkeydown=e=>{if(e.key==="Enter" && !e.shiftKey && !e.isComposing){e.preventDefault();compose.requestSubmit();}};
compose.onsubmit=async e=>{
  e.preventDefault();
  const agent=selected, text=chatInput.value.trim(), task=chatInput.dataset.task ?? "";
  const file=composeFiles.get(agent)?.file;
  if((!text && !file) || chatInput.disabled || chatPosting || !writeKey)return;
  let retry=retries.get(agent);
  if(!retry || retry.task!==task || retry.text!==text || retry.file!==file){
    retry={id:crypto.randomUUID(),task,text,file};retries.set(agent,retry);
  }
  chatPosting=true;updateSend();renderComposeFile();
  try {
    const target=replyTargets.get(agent);
    if(target){
      if(file)throw new Error("Send files as a separate message.");
      await postTicketAnswer(target,text);
      replyTargets.delete(agent);
    }else await messagePost(agent,retry.id,task,text,file);
    const key=questionDraft(agent,target ?? "");
    if(readDraft(key).trim()===text){
      saveDraft(key,"");
      if(selected===agent){chatInput.value=target ? readDraft(agent) : "";resizeComposer();}
    }
    if(composeFiles.get(agent)?.file===file)clearComposeFile(agent);
    retries.delete(agent);
    if(target)await refresh(false);
    if(selected===agent)find("agent-send-status").textContent= "";
  } catch(error){if(selected===agent)find("agent-send-status").textContent=error instanceof Error?error.message:"Delivery unconfirmed. Retry to recover the receipt.";}
  finally {chatPosting=false;agentRevision="";if(selected==="lead" || selected.startsWith("worker:"))renderAgent();}
};

type InspectorTab = "Approvals" | "Usage" | "Tasks";
let inspected: string | undefined;
let chosenTab: InspectorTab | undefined;
type TeamLayout = "tiles" | "list" | "canvas";
let teamLayout: TeamLayout = "canvas";
try {
  const saved=localStorage.getItem("openworker.team.layout");
  if (saved==="tiles" || saved==="list") teamLayout=saved;
  if (saved==="readiness") teamLayout="list";
} catch { /* Local storage may be disabled. */ }
const collapsedLanes=new Set<string>();
const expandedLanes=new Set<string>();
let backlogOpen = false;
let draggedCard: Pick<WorkItem,"id"|"revision"> | undefined;
let backlogRevision = "";
const backlogToggle = find<HTMLButtonElement>("backlog-toggle");
const backlogStatus = find("backlog-status");
backlogToggle.onclick = () => go(backlogOpen ? "team" : "team/backlog");
function backlogFeedback(message:string) {
  backlogStatus.textContent = message;
  backlogStatus.hidden = !message;
}

function openBacklogEditor(card?:WorkItem) {
  backlogFeedback("");
  find("backlog-editor").append(editor);
  openEditor(card);
}

find("backlog-create").onclick = () => openBacklogEditor();
function renderBacklog() {
  const cards = data.workBoard?.items.filter(c=>c.status === "backlog") ?? [];
  find("backlog-count").textContent = String(cards.length);
  backlogToggle.setAttribute("aria-expanded",String(backlogOpen));
  find("team-backlog").hidden = !backlogOpen;
  if (!backlogOpen) return;
  find("backlog-create").hidden=false;
  find<HTMLButtonElement>("backlog-create").disabled=!writeKey;
  find("backlog-hint").textContent = !writeKey ? "Read-only. Open /ui in the CLI to create or assign tasks."
    : cards.length ? "Drop a task on Lead for triage or on a worker to assign it. You can also choose Assign." : "New tasks stay here until assigned.";
  const key = JSON.stringify(cards.map(c=>[c.id,c.revision]));
  if (key === backlogRevision) return;
  backlogRevision = key;
  const list = find("backlog-items");
  const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).id : "";
  list.replaceChildren(...cards.map(card=>{
    const row = element("div",undefined,"backlog-row");
    const link = routeLink("","task/"+card.id);
    link.id = "backlog-open-"+card.id;
    link.draggable = false;
    link.append(element("small",card.id+(card.triage ? " · Awaiting Lead" : "")),element("span",card.title));
    row.append(link);
    if (writeKey && !card.triage) {
      row.draggable = true;
      row.ondragstart = event=>{
        if (!event.dataTransfer) return;
        draggedCard = {id:card.id,revision:card.revision};
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain",card.id);
      };
      row.ondragend = clearBacklogDrag;
      const assign = element("button","Assign","toggle");
      assign.type="button"; assign.id="backlog-assign-"+card.id;
      assign.setAttribute("aria-label","Assign "+card.title);
      assign.onclick = ()=>openBacklogEditor(card);
      row.append(assign);
    }
    return row;
  }));
  if (!cards.length) list.append(element("p","No backlog tasks.","team-empty"));
  if (focused) document.getElementById(focused)?.focus({preventScroll:true});
}
function clearBacklogDrag() {
  const wasDragging = !!draggedCard;
  draggedCard=undefined;
  if (wasDragging) queueMicrotask(() => { if (selected === "team" && backlogOpen) renderTeam(); });
  for(const node of document.querySelectorAll(".drop-target"))node.classList.remove("drop-target");
}
function backlogDrop(agent:string) {
  const drag=draggedCard;
  clearBacklogDrag();
  if (!drag || !writeKey || !backlogOpen || !editor.hidden || sending) return;
  const card=data.workBoard?.items.find(c=>c.id===drag.id);
  if (!card || card.status!=="backlog" || card.revision!==drag.revision || card.triage) {
    backlogFeedback("This task changed. Choose it again from the backlog.");
    return;
  }
  openBacklogEditor(card);
  routeInputs.find(input=>input.value===(agent==="lead"?"lead":"person"))!.checked=true;
  find<HTMLTextAreaElement>("work-note").value=card.handoff ?? "";
  refreshRouting();
  if(agent!=="lead")targetSelect.value=agent.slice(7);
  refreshRouting();
  editor.requestSubmit();
}


function chatRoute(agent: string): string {
  return agent === "lead" ? "lead" : "worker/" + encodeURIComponent(agent.slice(7));
}

function agentInfo(agent: string) {
  const lead = agent === "lead";
  const name = lead ? "Lead" : agent.slice(7);
  const board = data.workBoard;
  const journal = board?.telemetry;
  const member = lead ? undefined : board?.members?.[name];
  const approvals = (data.approvals ?? []).filter(a=>a.agent === agent);
  const tasks = (board?.items ?? []).filter(card=>lead || card.assignee === name);
  const owned=tasks.filter(card=>card.assignee===name);
  const queuedTasks=new Set(data.tasks.filter(task=>task.status==="queued").map(task=>task.id));
  const waiting=owned.filter(card=>card.status==="assigned" || (card.status==="running" && !!card.taskId && queuedTasks.has(card.taskId)));
  const current=owned.filter(card=>card.status==="running" && !waiting.includes(card));
  const managed=board?.staffing?.managed[name];
  const attempts = (journal?.attempts ?? []).filter(a=>!lead && a.agent === name);
  const context = journal?.contexts.find(c=>c.agent === (lead ? "lead" : name));
  const latest = attempts.at(-1);
  const running = lead ? data.sessionTrace.turns.at(-1)?.status === "running" : current.length>0;
  const controls=board?.workerControls?.[name];
  const status = controls?.availability==="paused" ? "Paused" : controls?.availability==="draining" ? "Draining" : approvals.length ? "Awaiting approval" : member && !member.online ? member.membership ?? "Offline" : running ? "Working" : "Idle";
  const measured = lead ? Boolean(journal?.totals.coordinationObservations) : attempts.some(a=>a.observations>0);
  const tokens = lead ? journal?.totals.coordination ?? 0 : attempts.reduce((sum,a)=>sum+a.input+a.output,0);
  const runtime = lead ? data.modelSettings?.lead.runtime ?? data.sessionTrace.runtime ?? "OpenWorker" : (member && member.runtime) || managed?.runtime || latest?.runtime || tasks.at(-1)?.execution?.runtime;
  const configured = controls?.model ?? member?.model ?? managed?.model;
  const native = managed?.runtime==="openworker";
  const defaultAvailable = !native || !data.modelSettings || data.modelSettings.providers.some(p=>p.configured && configured?.startsWith(p.id+"/"));
  const model = lead ? data.modelSettings?.lead.model || data.sessionTrace.turns.at(-1)?.model || (data.modelSettings?.lead.runtime==="openworker" ? data.modelSettings.nativeDefault : undefined)
    : configured ? (defaultAvailable ? configured : undefined) : native ? data.modelSettings?.nativeDefault : latest?.model;
  const lastTurn = lead ? data.sessionTrace.turns.at(-1) : undefined;
  const recent = attempts.filter(a=>(!model || a.model===model) && (!managed || a.runtime===managed.runtime)).at(-1);
  const connection = member ? member.online ? "Online" : member.membership === "Invited" ? "Waiting to join" : member.membership || "Offline" : undefined;
  const lastRun = lastTurn ? fieldLabel(lastTurn.status) : !recent ? "Awaiting first run" :
    recent.outcome==="review" ? "Report received" : recent.ended ? fieldLabel(recent.outcome ?? "Ended") :
    recent.observations ? "Activity observed" : "Starting";
  return {agent,name,lead,controls,managed,approvals,tasks,current,waiting,context,status,measured,tokens,model,connection,lastRun,
    partial: attempts.some(a=>!a.observations || a.gaps || a.outcome==="needs_check"),
    hasUsage: measured || context?.used != null, muted: attempts.some(a=>!a.ended && a.muted.length),
    role: lead ? "Team lead" : board?.roles[name] ?? "Worker",
    runtime: runtime ? runtimeNames[runtime] ?? runtime : "Unreported",
    membership: member ? "Joined" : "Managed"};
}

function teamState(status: string): HTMLElement {
  const state = element("span",undefined,"team-state");
  state.dataset.state=status;
  state.title=status;
  state.setAttribute("role","img");
  state.setAttribute("aria-label",status);
  return state;
}

function teamIdentity(info: ReturnType<typeof agentInfo>, workerIndex: number): HTMLElement {
  const head = element("div",undefined,"team-identity");
  const avatar = element("span",info.name.slice(0,1).toUpperCase(),"avatar agent-portrait "+(info.lead?"lead":"worker"));
  if (info.lead || workerIndex >= 0) setAgentPortrait(avatar,info.lead?"lead":info.name,info.lead?"lead":info.role,info.lead?0:1+workerIndex%4);
  avatar.setAttribute("aria-hidden","true");
  const label = element("span");
  label.append(element("strong",info.name),element("small",data.workBoard?.staffing?.types[info.role]?.label ?? info.role));
  head.append(avatar,label);
  return head;
}

function showTeamPeek(card:HTMLElement, info:ReturnType<typeof agentInfo>) {
  const peek=find("team-peek");
  peek.dataset.agent=info.agent;
  card.setAttribute("aria-describedby","team-peek");
  const role=data.workBoard?.staffing?.types[info.role];
  peek.replaceChildren(element("strong",info.name),element("span",[role?.label ?? info.role,info.runtime,info.model && modelName(info.model)].filter(Boolean).join(" · ")));
  if(role) peek.append(element("span",role.summary));
  for(const item of info.current) peek.append(element("span","Current · "+item.id+" · "+item.title));
  peek.append(element("span",String(info.waiting.length)+" queued"));
  for(const item of info.waiting.slice(0,3)) peek.append(element("span",item.id+" · "+item.title));
  peek.hidden=false;
  const rect=card.getBoundingClientRect();
  peek.style.left=Math.max(6,Math.min(rect.left,innerWidth-peek.offsetWidth-6))+"px";
  peek.style.top=(rect.bottom+peek.offsetHeight+10<innerHeight?rect.bottom+6:Math.max(6,rect.top-peek.offsetHeight-6))+"px";
}
function hideTeamPeek() {
  find("team-peek").hidden=true;
  document.querySelector('[aria-describedby="team-peek"]')?.removeAttribute("aria-describedby");
}
window.addEventListener("scroll",hideTeamPeek,true);
window.addEventListener("resize",hideTeamPeek);
document.addEventListener("keydown",event=>{if(event.key==="Escape")hideTeamPeek();});
function teamCard(agent: string, workerIndex = -1): HTMLAnchorElement {
  const info = agentInfo(agent);
  const card = routeLink("","team/"+agent,"team-card");
  card.setAttribute("aria-current",String(agent === inspected));
  if (backlogOpen && writeKey && (!info.controls || info.controls.availability==="active")) {
    card.ondragover = event=>{
      if (!draggedCard || !event.dataTransfer) return;
      event.preventDefault();event.dataTransfer.dropEffect="move";card.classList.add("drop-target");
    };
    card.ondragleave = event=>{if (!(event.relatedTarget instanceof Node) || !card.contains(event.relatedTarget)) card.classList.remove("drop-target");};
    card.ondrop = event=>{if(draggedCard){event.preventDefault();backlogDrop(agent);}};
  }
  const status = element("span",undefined,"team-presence");
  status.append(teamState(info.status),document.createTextNode(info.status));
  if (info.muted) status.append(element("small","Channels muted"));
  const foot = element("span",undefined,"team-card-foot");
  foot.append(element("span",info.runtime),element("span",info.waiting.length+" queued","team-queue"));
  const current=element("span",info.current.map(c=>c.id+" · "+c.title).join(", ") || "—","team-list-current");
  const config=element("span",undefined,"team-config");
  config.append(element("span",info.runtime));
  if (info.model) config.append(element("small",modelName(info.model)));
  if (info.lastRun==="Failed" || info.lastRun==="Needs check")
    status.append(element("small",info.lastRun==="Failed" ? "Last run failed" : "Needs check","team-warning"));
  card.append(teamIdentity(info,workerIndex),config,status,current,foot);
  card.onpointerenter=e=>{if(e.pointerType!=="touch")showTeamPeek(card,info);};
  card.onfocus=()=>showTeamPeek(card,info);
  card.onpointerleave=card.onblur=hideTeamPeek;
  card.onclick=hideTeamPeek;
  return card;
}

function fieldLabel(name: string): string {
  const label = name.replace(/([a-z])([A-Z])/g,"$1 $2").replace(/[._-]+/g," ");
  return label.charAt(0).toUpperCase()+label.slice(1);
}

function approvalValue(value: Json): Node {
  if (Array.isArray(value)) {
    if (!value.length) return document.createTextNode("None");
    const list = element("ul");
    for (const item of value) {
      const line = element("li");
      line.append(approvalValue(item));
      list.append(line);
    }
    return list;
  }
  if (value !== null && typeof value === "object") {
    return Object.keys(value).length ? approvalFields(value) : document.createTextNode("None");
  }
  return document.createTextNode(value === null ? "None" : String(value));
}

function approvalFields(args: Record<string, Json>): HTMLElement {
  const fields = element("dl",undefined,"approval-fields");
  for (const [name,value] of Object.entries(args)) {
    const term = element("dt",fieldLabel(name));
    const definition = element("dd");
    if (name === "id" && typeof value === "string" && /^work-[1-9]\d*$/.test(value)) {
      term.textContent = "Ticket";
      const ticket = data.workBoard?.items.find(item => item.id === value);
      definition.append(routeLink(value,"task/"+value));
      if (ticket) definition.append(document.createTextNode(" · " + ticket.title));
    } else if (name === "commit" && typeof value === "string") {
      definition.append(element("code",value));
    } else definition.append(approvalValue(value));
    fields.append(term,definition);
  }
  return fields;
}

function grantScope(grant:NonNullable<SessionViewSnapshot["approvalGrants"]>[number]):string {
  return grant.range==="board"?"Whole Board":grant.ticket!;
}
function grantExpiry(grant:NonNullable<SessionViewSnapshot["approvalGrants"]>[number]):string {
  const remaining=Math.max(0,Math.ceil((grant.expiresAt-Date.now())/60000));
  const duration=remaining>=60 && remaining%60===0 ? (remaining/60)+"h" : remaining+"m";
  return "Expires "+new Date(grant.expiresAt).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"})+" · "+duration+" left";
}
/** The agent that holds the screen, if its time has not run out. */
function screenAccess(){
  const held=data.screenAccess;
  return held && held.expiresAt>Date.now() ? held : undefined;
}
/** Access kept for a worker's next task, while the offer has not lapsed. */
function screenWaiting(){return (data.screenWaiting ?? []).filter(kept=>kept.expiresAt>Date.now());}
function screenAccessText(held:NonNullable<SessionViewSnapshot["screenAccess"]>):string {
  const seconds=Math.max(0,Math.round((held.expiresAt-Date.now())/1000));
  return (held.agent==="lead"?"Lead":held.name)+" can "+(held.input?"see and control":"see")+" this computer for this "+(held.forSession?"session":"turn")
    +" · "+(seconds>=90 ? Math.round(seconds/60)+" min" : seconds+"s")+" left";
}
/**
 * Shown on every page while an agent that controls the screen waits for the person, and for a few
 * seconds after it goes on: a person who watches the Board does not see the terminal.
 */
function renderScreenBanner(){
  const banner=find("screen-banner"),ask=data.screenQuestion,back=ask ? undefined : data.screenBack;
  banner.hidden=!ask && !back;
  const key=JSON.stringify([ask,back,!!writeKey]);
  if(banner.dataset.revision===key)return;
  banner.dataset.revision=key;
  banner.className=ask ? "asking" : "back";
  const text=element("div");
  if(ask){
    text.append(element("strong",ask.agent+" is paused. It asks to click and type in "+ask.program+"."),
      element("small","Nothing is clicked or typed until you answer"+(writeKey ? ", here or in the terminal." : " in the terminal.")+" You can use your keyboard and mouse meanwhile."));
    if(ask.path)text.append(element("small",ask.path));
    banner.replaceChildren(text);
    if(!writeKey)return;
    const answers=element("div",undefined,"screen-answers"),note=element("small");
    const buttons=([["session","Allow for this session"],["always","Always allow"],["deny","Deny"]] as const).map(([answer,label])=>{
      const button=element("button",label,"toggle");
      button.type="button";
      button.onclick=async()=>{
        buttons.forEach(b=>b.disabled=true);
        note.textContent="";
        try{
          // The server pauses every agent and asks for a second step before it passes the answer on.
          const res=await fetch("api/screen-access/answer",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify({agent:ask.agent,answer})});
          if(!res.ok){
            const failed=await res.json().catch(()=>null) as {error?:string}|null;
            throw Error(failed?.error ?? "Not answered.");
          }
          await refresh(false);
        }catch(error){
          note.textContent=(error instanceof Error ? error.message : "Not answered.")+" You can also answer in the terminal.";
          buttons.forEach(b=>b.disabled=false);
        }
      };
      return button;
    });
    answers.append(...buttons);
    banner.append(answers,note);
  }else if(back){
    text.append(element("strong",back+" has the screen again."),
      element("small","Keep your hands off the keyboard and mouse until it is done. Ctrl+Alt+Escape stops it."));
    banner.replaceChildren(text);
  }
}
const liveApprovalHelp="Changes apply to future tool calls. Pending requests still need an answer.";
function renderScopeTooltip(){
  const mode=find<HTMLSelectElement>("compose-mode").value as ApprovalMode | "runtime";
  const help=mode==="runtime" ? "This runtime manages its own approval mode." : approvalHelp[mode];
  const lines=[help];
  if(selected==="lead" && data.approvalSettings?.busy && data.approvalSettings.duringTurn)lines.push(liveApprovalHelp);
  if(selected.startsWith("worker:")){
    if(data.workBoard?.staffing?.managed[selected.slice(7)]?.editableApprovals)
      lines.push("Changes apply to future actions by this worker on this Board.");
  } else {
    const grants=(data.approvalGrants ?? []).filter(g=>g.expiresAt>Date.now());
    for(const grant of grants)lines.push(grantScope(grant)+" · "+grant.action+"\n"+grantExpiry(grant));
  }
  find("auth-tooltip").textContent=lines.join("\n\n");
}
const scopeControl=find("compose-auth");
scopeControl.onmouseenter=renderScopeTooltip;
scopeControl.addEventListener("focusin",renderScopeTooltip);
function renderGrants(){
  const section=find("active-grants"),list=find("grant-list"),grants=data.approvalGrants ?? [],held=screenAccess(),asks=data.screenRequests ?? [],waiting=screenWaiting();
  section.hidden=!grants.length && !held && !asks.length && !waiting.length;
  const key=JSON.stringify([grants,!!writeKey,Math.floor(Date.now()/60000),held && [held,Math.floor(Date.now()/5000)],asks,waiting]);
  if(list.dataset.revision===key)return;
  list.dataset.revision=key;
  const rows:HTMLElement[]=[];
  const stopButton=(meta:HTMLElement,worker?:string)=>{
    const stop=element("button","Stop","toggle"); stop.onclick=async()=>{
      stop.disabled=true;
      try{
        const res=await fetch("api/screen-access/stop",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify(worker?{worker}:{})});
        if(!res.ok)throw Error();
        await refresh(false);
      }catch{stop.disabled=false;meta.append(element("small",worker?"Could not stop it. Use /computer-use off "+worker+" at the terminal.":"Could not stop it. Press Ctrl+Alt+Escape."));}
    };
    return stop;
  };
  if(held){
    // Screen access is given at the terminal only. The Board shows it and can end it.
    const row=element("article",undefined,"grant-row"),meta=element("div");
    const others=(held.others ?? []).filter(other=>other.expiresAt>Date.now());
    const who=(one:typeof held)=>one.agent==="lead"?"Lead":one.name;
    meta.append(element("strong",held.using ? "Screen access: in use by "+who(held) : "Screen access: "+who(held)+" has it, not using it now"),element("small",screenAccessText(held)));
    if(others.length)meta.append(element("small","One agent uses the screen at a time. The others wait their turn."));
    row.append(meta);
    // With one agent, Stop ends its access. With several, this Stop ends all of them.
    if(writeKey){const stop=stopButton(meta); if(others.length)stop.textContent="Stop all"; row.append(stop);}
    rows.push(row);
    // Every other agent that has access, so the list is complete.
    for(const other of others){
      const row=element("article",undefined,"grant-row"),meta=element("div");
      meta.append(element("strong",who(other)+(other.waiting ? " is waiting for the screen" : " also has screen access")),element("small",screenAccessText(other)));
      if(other.agent==="lead")meta.append(element("small","End it at the terminal where owteams runs: /computer-use off lead"));
      row.append(meta);
      if(writeKey && other.agent!=="lead")row.append(stopButton(meta,other.name));
      rows.push(row);
    }
  }
  for(const kept of waiting){
    // Given at the terminal ahead of the worker's next task. Nothing is in use yet; Stop takes it back.
    const row=element("article",undefined,"grant-row"),meta=element("div");
    meta.append(element("strong",kept.name+" is waiting to use the screen"),
      element("small","Can "+(kept.input?"see and control":"see")+" this computer from its next task"+(kept.forSession?", for this session":"")
        +" · offer ends "+new Date(kept.expiresAt).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"})));
    // One agent holds the screen at a time. Without this line both rows read as if both could act.
    if(held)meta.append(element("small","One agent uses the screen at a time: it waits its turn while "+(held.agent==="lead"?"Lead":held.name)+" is on it."));
    row.append(meta);
    if(writeKey)row.append(stopButton(meta,kept.name));
    rows.push(row);
  }
  for(const name of asks){
    // A worker tried to use the screen without access. Only the terminal can give it.
    const row=element("article",undefined,"grant-row"),meta=element("div");
    meta.append(element("strong",name+" asks for the screen"),
      element("small","Give it at the terminal where owteams runs: /computer-use view "+name+" or /computer-use control "+name));
    row.append(meta);rows.push(row);
  }
  list.replaceChildren(...rows,...grants.map(grant=>{
    const row=element("article",undefined,"grant-row"),meta=element("div");
    meta.append(element("strong",grant.action),element("small","Lead · "+grantScope(grant)+" · "+grantExpiry(grant)));
    row.append(meta);
    if(writeKey){
      const remove=element("button","Revoke","toggle"); remove.onclick=async()=>{
        remove.disabled=true;
        try{
          const res=await fetch("api/approval-grants/revoke",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify({id:grant.id})});
          if(!res.ok && res.status!==409)throw Error();
          await refresh(false);
        }catch{remove.disabled=false;meta.append(element("small","Could not revoke. Please retry."));}
      };row.append(remove);
    }
    return row;
  }));
}
function renderApprovalInbox():void {
  renderGrants();
  const list = find("approval-inbox");
  const requests = data.approvals ?? [];
  const key = JSON.stringify([requests,!!writeKey,data.workBoard?.items.map(card=>[card.id,card.title])]);
  if (key === list.dataset.requests) return;
  list.dataset.requests = key;
  list.replaceChildren(...approvalRows(requests));
}

function approvalBody(row:HTMLElement,tool:string,args:Record<string,Json>,heading:string,ticketAction:boolean,reason?:string){
  const shell=tool==="coding.run_shell" || tool==="run_shell";
  const edit=tool==="coding.edit_file" || tool==="edit_file";
  const patch=tool==="coding.apply_patch" || tool==="apply_patch";
  const command=shell && typeof args.command==="string" ? args.command : undefined;
  if(command===undefined)row.append(element("strong",heading));
  const justification=reason ?? (typeof args.justification==="string" ? args.justification : undefined);
  if(justification?.trim())row.append(element("div",justification,"approval-purpose"));
  const fields={...args};
  if(justification===args.justification)delete fields.justification;
  if(command!==undefined){
    const block=element("pre",undefined,"approval-command");
    block.tabIndex=0;
    block.setAttribute("aria-label","Shell command");
    block.append(element("code",command));
    row.append(block);
    delete fields.command;
    delete fields.timeout_seconds;
    delete fields.yield_ms;
    if(!fields.log_file)delete fields.log_file;
  }else if(edit && typeof args.path==="string" && typeof args.old_text==="string" && typeof args.new_text==="string"){
    row.append(activityPatch(editPatch({path:args.path,before:args.old_text,after:args.new_text})));
    delete fields.old_text;
    delete fields.new_text;
  }else if(patch && typeof args.patch==="string"){
    row.append(activityPatch(args.patch));
    delete fields.patch;
  }
  if(!Object.keys(fields).length)return;
  if(ticketAction || command!==undefined)row.append(approvalFields(fields));
  else{
    const details=element("details");
    details.append(element("summary","Request details"),approvalFields(fields));
    row.append(details);
  }
}

function approvalRows(requests: NonNullable<SessionViewSnapshot["approvals"]>, inChat=false): HTMLElement[] {
  if (!requests.length) return [element("p","No pending approvals.","team-empty")];
  return requests.map(request=>{
    const name = request.agent === "lead" ? "Lead" : request.agent.slice(7);
    const task = data.tasks.find(t=>t.id === request.taskId);
    const row = element("article",undefined,"approval-request");
    const key=request.requestKey;
    const tool = request.tool.replace("__",".");
    const value = request.arguments;
    const args = value == null ? {} : typeof value === "object" && !Array.isArray(value) ? value : {value};
    const ticketAction = tool === "workspace.integrate" || tool === "work.cancel";
    let heading = request.summary;
    if (!heading || heading === request.tool || heading.includes(" {") || heading.includes(" ["))
      heading = fieldLabel(tool);
    if (ticketAction) heading = tool === "workspace.integrate" ? "Merge the reviewed change?" : "Cancel this ticket?";
    row.append(element("small",(inChat?"Approval needed · ":"")+name+(task?" · "+task.id:"")));
    if(request.reviewReason)row.append(element("div","Reviewer · "+request.reviewReason,"approval-purpose"));
    approvalBody(row,tool,args,heading,ticketAction,request.justification);
    if (!inChat) {
      const target = request.agent === "lead" && request.turnId
        ? "lead/chat/"+encodeURIComponent(request.turnId) : chatRoute(request.agent);
      row.append(routeLink("View conversation",target));
    }
    if(key && writeKey){
      const actions=element("div",undefined,"approval-actions");
      const deny=element("button","Don’t allow","toggle"), once=element("button","Allow once","toggle");
      const more=element("button","Allow for…","toggle");
      const panel=element("div",undefined,"timed-options");panel.hidden=true;
      const duration=element("select"), scope=element("select");
      const ticket=request.timedTicket ?? (typeof args.source==="string"?args.source:args.id);
      for(const [minutes,label] of [["30","30 minutes"],["60","1 hour"],["120","2 hours"],["240","4 hours"]])duration.add(new Option(label,minutes));
      scope.add(new Option("This ticket · "+ticket,"ticket"));scope.add(new Option("All tickets on this Board","board"));
      const confirm=element("button","Allow for 30 minutes","toggle");
      for(const b of [once,deny,more,confirm])b.type="button";
      duration.onchange=()=>{confirm.textContent="Allow for "+duration.selectedOptions[0]!.text;};
      for(const [label,select] of [["Duration",duration],["Scope",scope]] as const){
        const field=element("label",label);select.setAttribute("aria-label",label);field.append(select);panel.append(field);
      }
      panel.append(confirm);
      more.setAttribute("aria-expanded","false");
      more.onclick=()=>{panel.hidden=!panel.hidden;more.setAttribute("aria-expanded",String(!panel.hidden));if(!panel.hidden)duration.focus();};
      async function decide(decision:BoardDecision,timed=false){
        const controls=row.querySelectorAll<HTMLButtonElement|HTMLSelectElement>("button,select");
        controls.forEach(c=>c.disabled=true);
        try{
          const res=await fetch("api/approval-decisions",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify({key,decision,...(timed?{minutes:Number(duration.value),scope:scope.value}:{})})});
          if(!res.ok && res.status!==409)throw Error();
          panel.hidden=true;actions.textContent=res.ok?"Decision submitted.":"Request is no longer available.";
          await refresh(false);
        }catch{actions.append(element("small","Delivery unconfirmed. Check the current request."));controls.forEach(c=>c.disabled=false);}
      }
      deny.onclick=()=>void decide("deny");once.onclick=()=>void decide("once");confirm.onclick=()=>void decide("once",true);
      actions.append(deny);
      if(request.sessionLabel){
        const session=element("button",request.sessionLabel,"toggle");
        session.type="button";
        session.title="Applies to future calls of this tool by "+name+" in this session, even with different arguments.";
        session.onclick=()=>void decide("session");
        actions.append(session);
      }
      if(request.timedScope)actions.append(more);
      actions.append(once);
      row.append(actions,panel);
    }
    if(!writeKey && key)row.append(element("small","Read-only view. Open the operator link from /board in this browser to allow or deny."));
    return row;
  });
}

function workerSettings(info:ReturnType<typeof agentInfo>) {
  const box=element("section",undefined,"team-controls-worker");
  if(info.controls?.message)box.append(element("p",info.controls.message));
  if(!writeKey || info.lead || !data.workBoard?.roles[info.name])return box;
  const rev=String(info.controls?.revision ?? 0);
  const lifecycle=info.controls?.availability ?? "active";
  const busy=info.current.length>0 || data.tasks.some(t=>t.worker===info.name && ["running","queued","waiting"].includes(t.status));
  const action=lifecycle!=="active"?"resume":busy?"drain":"pause";
  const button=element("button",fieldLabel(action),"toggle");
  button.title=action==="drain"?"Finish the current assignment and return waiting tickets to backlog":action==="pause"?"Stop assigning work and release queued tickets":"Accept new assignments";
  button.onclick=async()=>{
    button.disabled=true;
    try{await accessRequest(action,{name:info.name,revision:rev});await refresh(false);}
    catch(error){button.disabled=false;box.append(element("p",error instanceof Error ? error.message : "Could not change worker."));}
  };
  box.append(button);
  if(info.managed){
    const modelButton=element("button","Change model","toggle");
    modelButton.onclick=()=>defaultPicker(info.name,info.managed!.runtime,info.controls?.model ?? "",rev);

    box.append(modelButton);
  }
  return box;
}

function renderTeamInspector() {
  const panel = find("team-inspector");
  panel.hidden = !inspected;
  if (!inspected) { panel.replaceChildren(); return; }
  const info = agentInfo(inspected);
  const tab = chosenTab ?? (info.approvals.length ? "Approvals" : info.hasUsage ? "Usage" : "Tasks");
  const header = element("header",undefined,"inspector-title");
  const close = routeLink("×","team","team-icon-button");
  close.setAttribute("aria-label","Close agent details");
  header.append(element("h2","Agent details"),close);
  const identity = teamIdentity(info,workerNames().indexOf(info.name));
  const actions = element("span",undefined,"profile-actions");
  const chat = routeLink("",chatRoute(info.agent),"team-icon-button");
  chat.title = "Chat with "+info.name;
  chat.setAttribute("aria-label",chat.title);
  chat.innerHTML='<svg viewBox="0 0 20 20" class="rail-icon" aria-hidden="true"><path d="M3 3.5h14v10H8l-5 3z"/></svg>';
  actions.append(teamState(info.status),chat);
  identity.append(actions);
  const facts = element("dl",undefined,"team-facts");
  for (const [label,value] of [["Status",info.status],["Runtime",info.runtime],[info.managed?"Assignment model":"Model",info.model],["Running model",info.current.find(c=>c.execution?.model && c.execution.model!==info.model)?.execution?.model],["Membership",info.membership],["Connection",info.connection],["Last run",info.lastRun],["Assignments",info.lead ? undefined : fieldLabel(info.controls?.availability ?? "active")],["Reports to",info.lead?"Workspace owner":"Lead"]]) {
    if (!label || !value) continue;
    facts.append(element("dt",label),element("dd",label.toLowerCase().includes("model") ? modelName(value) : value));
  }
  const tabs = element("div",undefined,"inspector-tabs");
  tabs.setAttribute("role","tablist");tabs.setAttribute("aria-label","Agent details");
  const names: InspectorTab[] = ["Approvals","Usage","Tasks"];
  for (const name of names) {
    const button = element("button",name+(name==="Approvals" && info.approvals.length ? " "+info.approvals.length : ""));
    button.type="button";button.id="inspector-tab-"+name;
    button.setAttribute("role","tab");button.setAttribute("aria-selected",String(tab===name));
    button.setAttribute("aria-controls","inspector-panel");button.tabIndex=tab===name ? 0 : -1;
    button.onclick=()=>{chosenTab=name; renderTeamInspector();find(button.id).focus();};
    button.onkeydown=e=>{
      const index=names.indexOf(name);
      const next=e.key==="Home"?0:e.key==="End"?2:e.key==="ArrowLeft"?(index+2)%3:e.key==="ArrowRight"?(index+1)%3:undefined;
      if(next!==undefined){e.preventDefault();find<HTMLButtonElement>("inspector-tab-"+names[next]).click();}
    };
    tabs.append(button);
  }
  const content=element("section",undefined,"inspector-panel");
  content.id="inspector-panel";content.setAttribute("role","tabpanel");content.setAttribute("aria-labelledby","inspector-tab-"+tab);
  if(tab==="Approvals") content.append(...approvalRows(info.approvals));
  if(tab==="Usage"){
    const {context}=info;
    content.append(element("small","Current context"),element("strong",context?.used == null ? "Unreported"
      : context.used.toLocaleString()+(context.capacity ? " / "+context.capacity.toLocaleString() : "")+" estimated"));
    if(context?.used != null && context.capacity){
      const meter=element("meter");meter.max=context.capacity;meter.value=context.used;meter.setAttribute("aria-label","Current context usage");content.append(meter);
    }
    content.append(element("small",info.lead?"Coordination tokens":"Worker tokens"),element("strong",info.measured
      ? info.tokens.toLocaleString()+(info.partial?" · partial":"") : "Unreported"));
  }
  if(tab==="Tasks"){
    if (!info.tasks.length) content.append(element("p","No tasks yet.","team-empty"));
    for (const card of info.tasks.filter(card=>!info.current.includes(card) && !info.waiting.includes(card))){
      const link=routeLink("","task/"+card.id,"assignment-link");
      link.append(element("small",[card.id,workLabels[card.status],selected==="lead" && card.assignee].filter(Boolean).join(" · ")),element("span",card.title));content.append(link);
    }
  }
  const focused=panel.contains(document.activeElement) ? document.activeElement?.id : undefined;
  const queue=element("div",undefined,"team-inspector-queue");
  for(const [label,items] of [["Current",info.current],["Queued",info.waiting]] as const) {
    if(!items.length)continue;
    queue.append(element("small",label+" · "+items.length));
    for(const item of items)queue.append(routeLink(item.id+" · "+item.title,"task/"+item.id,"assignment-link"));
  }
  panel.replaceChildren(header,identity,facts,...(info.lead?[]:[workerSettings(info)]),queue,tabs,content);
  if(writeKey){
    const settings=element("div",undefined,"agent-configuration");
    if(info.lead && data.leadMemoryAvailable)settings.append(routeLink("Lead memory","settings/memory","settings-button"));
    const native=info.lead ? data.modelSettings?.lead.runtime==="openworker" : info.managed?.runtime==="openworker";
    if(native){
      const skills=element("button","Role skills","settings-button");
      skills.type="button";skills.id="team-role-skills";
      skills.onclick=()=>void editRoleSkills(info.lead?"lead":info.role,true)
        .catch(e=>settings.append(element("small",e.message)));
      settings.append(skills);
    }
    if(settings.childElementCount)facts.after(settings);
  }
  if (writeKey && info.membership === "Joined" && info.status !== "Revoked") {
    const revoke=element("button","Revoke access","toggle");
    revoke.type="button";
    revoke.onclick=async()=>{
      revoke.disabled=true;
      try { await accessRequest("revoke",{name:info.name}); await refresh(); }
      catch(error){ revoke.disabled=false;panel.append(element("p",error instanceof Error?error.message:"Request failed.")); }
    };
    panel.append(revoke);
  }
  if(focused) document.getElementById(focused)?.focus({preventScroll:true});
}

const inviteDialog = find("invite-dialog");
const inviteInput = (id:string) => find<HTMLInputElement>(id);
let inspectedCode = "";
let listeningUntil = 0;
let pairingAddress = "";
let inviteExpiry: ReturnType<typeof setTimeout> | undefined;
async function accessRequest(action:string, args:Record<string,unknown>={}) {
  const response = await fetch("api/worker-access",{method:"POST",
    headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey ?? ""},
    body:JSON.stringify({action,...args})});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Worker access unavailable.");
  return result;
}
type RoleToolChoice = { connection: string; tool: string };
type ConnectorView = {
  id: string; label: string; endpoint: string; status: "connected" | "disconnected" | "needs-sign-in";
  tools: { name: string; description?: string }[];
};
type RoleToolSettings = { connections: ConnectorView[]; assigned: RoleToolChoice[] };

function connectorSetup(parent: HTMLElement, onConnected: () => Promise<void>, existing?: ConnectorView, onCancel?: () => void) {
  const box = element("div", undefined, "connector-setup"), feedback = element("p");
  feedback.setAttribute("role", "status");
  const name = element("input"), endpoint = element("input");
  name.maxLength = 80; endpoint.maxLength = 2048;
  endpoint.placeholder = "https://example.com/mcp";
  if (!existing) {
    for (const [label, input] of [["Connection name", name], ["MCP endpoint", endpoint]] as const) {
      const field = element("label", label); field.append(input); box.append(field);
    }
  }
  let attempt: string | undefined;
  let cancelled = false;
  const cancel = modelButton("Cancel", () => {
    cancelled = true;
    if (attempt) void accessRequest("connector-cancel", { attempt }).catch(() => {});
    box.remove();
    onCancel?.();
  });
  const button = modelButton(existing ? "Reconnect" : "Connect", async () => {
    button.disabled = true;
    feedback.textContent = "Checking the connection…";
    try {
      const result = existing
        ? await accessRequest("connector-reconnect", { connection: existing.id })
        : await accessRequest("connector-connect", { label: name.value.trim(), endpoint: endpoint.value.trim() });
      if (result.status === "sign-in") {
        const id = String(result.attempt);
        attempt = id;
        if (cancelled || !box.isConnected) {
          await accessRequest("connector-cancel", { attempt: id }).catch(() => {});
          return;
        }
        const link = element("a", "Sign in in your browser");
        link.href = result.url;
        link.target = "_blank"; link.rel = "noopener noreferrer";
        feedback.replaceChildren(link);
        for (;;) {
          await new Promise(resolve => setTimeout(resolve, 1200));
          const dialog = box.closest("dialog");
          if (cancelled || !box.isConnected || (dialog && !dialog.open)) {
            await accessRequest("connector-cancel", { attempt: id }).catch(() => {});
            return;
          }
          const state = await accessRequest("connector-status", { attempt: id });
          if (state.status === "connected") break;
          if (state.status === "failed") throw new Error(state.error ?? "Sign-in could not complete.");
          if (state.status === "connecting") feedback.textContent = "Finishing sign-in…";
        }
      }
      if (!cancelled && box.isConnected) await onConnected();
      box.remove();
    } catch (error) {
      feedback.textContent = error instanceof Error ? error.message : "Could not connect to the MCP server.";
    } finally {
      button.disabled = false;
    }
  }, "work-primary");
  box.addEventListener("keydown", event => {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      button.click();
    }
  });
  box.append(button, cancel, feedback);
  parent.replaceChildren(box);
  (existing ? button : name).focus();
}

function mountConnectorChoices(
  parent: HTMLElement,
  settings: RoleToolSettings,
  refreshChoices: () => Promise<ConnectorView[]>,
): () => RoleToolChoice[] {
  const selected = new Map(settings.assigned.map(grant => [grant.connection + "/" + grant.tool, grant]));
  const list = element("div"), editor = element("div");
  let connections = settings.connections;
  const render = () => {
    list.replaceChildren();
    if (!connections.length) list.append(element("p", "Connect an MCP server to choose tools."));
    for (const connection of connections) {
      const group = element("details");
      group.open = connections.length === 1 || [...selected.values()].some(grant => grant.connection === connection.id);
      group.append(element("summary", connection.label + (connection.status === "connected" ? "" : " · " + fieldLabel(connection.status))));
      const available = new Map(connection.tools.map(tool => [tool.name, tool.description]));
      for (const grant of selected.values()) {
        if (grant.connection === connection.id && !available.has(grant.tool)) available.set(grant.tool, "Unavailable");
      }
      for (const [tool, description] of available) {
        const key = connection.id + "/" + tool, label = element("label"), input = element("input");
        input.type = "checkbox"; input.checked = selected.has(key);
        input.disabled = !input.checked && (connection.status !== "connected" || !connection.tools.some(item => item.name === tool));
        input.onchange = () => {
          if (input.checked) selected.set(key, { connection: connection.id, tool });
          else {
            selected.delete(key);
            if (connection.status !== "connected" || !connection.tools.some(item => item.name === tool)) input.disabled = true;
          }
        };
        label.append(input, element("span", tool), ...(description ? [element("small", description)] : []));
        group.append(label);
      }
      list.append(group);
    }
  };
  parent.replaceChildren(element("small", "Applies to all native OpenWorker agents in this role."), list,
    modelButton("＋ Add connection", () => connectorSetup(editor, async () => { connections = await refreshChoices(); render(); })), editor);
  render();
  return () => [...selected.values()];
}
function invitationAction(id:string, action:()=>Promise<void>) {
  const button = find<HTMLButtonElement>(id);
  button.onclick=async()=>{
    button.disabled = true;
    find("invite-feedback").textContent="";
    try { await action(); }
    catch(error){ find("invite-feedback").textContent=error instanceof Error?error.message:"Request failed."; }
    finally{ button.disabled=false; }
  };
}
function showWorkerTunnel() {
  const pairing = find<HTMLSelectElement>("invite-method").value === "pair";
  const address = pairing ? pairingAddress : inviteInput("invite-mcp").value;
  find("invite-remote").hidden = !address;
  if (!address) return;
  const port = new URL(address).port;
  inviteInput("invite-tunnel").value = "ssh -NT -o ExitOnForwardFailure=yes -R 127.0.0.1:"+port+":127.0.0.1:"+port+" WORKER_HOST";
}
function setWindow(result:{expiresAt?:number;url?:string}) {
  clearTimeout(inviteExpiry);
  listeningUntil = result.expiresAt ?? 0;
  const open = listeningUntil>Date.now();
  find("invite-listen").textContent = open?"Stop listening":"Start listening";
  find("invite-address-row").hidden=!open;
  pairingAddress = open ? result.url ?? "" : "";
  inviteInput("invite-address").value=open?"owteams-cli worker pair "+result.url+" NAME":"";
  showWorkerTunnel();
  if (!open) { inspectedCode="";find("invite-candidate").hidden=true; }
  if (open) inviteExpiry=setTimeout(()=>setWindow({}),listeningUntil-Date.now());
}
invitationAction("invite-open",async()=>{
  if(!addAgentDialog.open)addAgentDialog.showModal();
  addAgentForm.hidden=true;inviteDialog.hidden=false;find("invite-back").focus();
  setWindow(await accessRequest("status"));
});
find<HTMLSelectElement>("invite-method").onchange=e=>{
  const pair=(e.currentTarget as HTMLSelectElement).value==="pair";
  find("invite-token-panel").hidden=pair;find("invite-pair").hidden=!pair;
  showWorkerTunnel();
  find("invite-feedback").textContent="";
};
invitationAction("invite-listen",async()=>setWindow(await accessRequest(listeningUntil>Date.now()?"stop":"start")));
inviteInput("invite-code").oninput=()=>{inspectedCode="";find("invite-candidate").hidden=true;};
invitationAction("invite-inspect",async()=>{
  const code=inviteInput("invite-code").value.trim();
  const result=await accessRequest("inspect",{code});
  if (inviteInput("invite-code").value.trim()!==code) return;
  inspectedCode=code;find("invite-identity").textContent=result.name+" · "+result.runtime;
  find("invite-candidate").hidden=false;
});
for(const action of ["accept","decline"]) invitationAction("invite-"+action,async()=>{
  if(!inspectedCode) return;
  await accessRequest(action,{code:inspectedCode,role:inviteInput("pair-role").value.trim()});
  inspectedCode="";inviteInput("invite-code").value="";find("invite-candidate").hidden=true;
  find("invite-feedback").textContent=action==="accept"?"Worker approved. Waiting for its connector.":"Request declined.";
});
invitationAction("invite-issue",async()=>{
  const issued=await accessRequest("invite",{name:inviteInput("invite-name").value.trim(),role:inviteInput("invite-role").value.trim()});
  const [url,bearer]=issued.token.split("#");
  inviteInput("invite-mcp").value=url+"/mcp";inviteInput("invite-bearer").value=bearer;
  find("invite-credential").hidden=false;
  showWorkerTunnel();
});
invitationAction("invite-copy",async()=>{
  await navigator.clipboard.writeText(inviteInput("invite-bearer").value);
  find("invite-feedback").textContent="Bearer copied.";
});
function clearInvite(){
  clearTimeout(inviteExpiry);inspectedCode="";find("invite-candidate").hidden=true;
  find("invite-credential").hidden=true;inviteInput("invite-bearer").value="";
  inviteInput("invite-code").value="";find("invite-feedback").textContent="";
};
const addAgentDialog=find<HTMLDialogElement>("add-agent-dialog");
const addAgentForm=find<HTMLFormElement>("add-agent-form");
const agentRole=addAgentForm.elements.namedItem("role") as HTMLInputElement;
const agentRuntime=addAgentForm.elements.namedItem("runtime") as HTMLSelectElement;
const localRuntimeChoices = find("local-runtime-choices");
const runtimeNames: Record<string, string> = {
  openworker: "OpenWorker", claude: "Claude Code", codex: "Codex", opencode: "OpenCode", agy: "Antigravity (agy)",
};
const runtimeGuides: Record<string, string> = {
  claude: "https://code.claude.com/docs/en/overview",
  codex: "https://developers.openai.com/codex/cli/",
  opencode: "https://opencode.ai/docs/",
  agy: "https://antigravity.google/docs/cli/getting-started/",
};
let runtimeRefresh = 0;
function syncLocalRuntimeChoice() {
  for (const radio of localRuntimeChoices.querySelectorAll<HTMLInputElement>("input")) {
    radio.checked = radio.value === agentRuntime.value;
    radio.disabled = agentRuntime.disabled || radio.dataset.installed !== "true";
  }
}
function renderAgentRuntimes(staffing: NonNullable<NonNullable<typeof data.workBoard>["staffing"]>, runtimes = staffing.runtimes) {
  const previous = agentRuntime.value;
  const roleRuntime = staffing.routes[agentRole.value]?.runtime;
  const options = roleRuntime && !runtimes.includes(roleRuntime) ? [...runtimes, roleRuntime] : runtimes;
  agentRuntime.replaceChildren(...options.map(id => new Option(runtimeNames[id] ?? fieldLabel(id), id)));
  agentRuntime.value = options.includes(previous) ? previous : roleRuntime ?? "openworker";
  find("configured-runtime").hidden = !!staffing.localRuntimes;
  find("local-runtime-picker").hidden = !staffing.localRuntimes;
  localRuntimeChoices.replaceChildren(...(staffing.localRuntimes ? ["openworker", ...staffing.localRuntimes].map(id => {
    const installed = runtimes.includes(id);
    const row = element("div", undefined, "runtime-choice");
    const label = element("label");
    const radio = element("input");
    radio.type = "radio";
    radio.name = "local-runtime";
    radio.value = id;
    radio.dataset.installed = String(installed);
    radio.onchange = () => {
      agentRuntime.value = id;
      selectAgentRuntime();
    };
    label.append(radio, document.createTextNode(runtimeNames[id]!));
    const login = data.modelSettings?.vendorLogins[id];
    const status = id === "openworker" ? "Built in"
      : !installed ? "Not installed"
      : login?.startsWith("Signed in") ? "Signed in"
      : login === "Sign-in required" ? login : "Installed";
    row.append(label, element("span", status, "runtime-status"));
    if (!installed && runtimeGuides[id]) {
      const guide = element("a", "Setup guide");
      guide.href = runtimeGuides[id]!;
      guide.target = "_blank";
      guide.rel = "noopener noreferrer";
      guide.setAttribute("aria-label", "Setup guide for " + runtimeNames[id]);
      row.append(guide);
    }
    return row;
  }) : []));
  syncLocalRuntimeChoice();
  if (previous && agentRuntime.value !== previous && !find("agent-configure").hidden) selectAgentRuntime();
}
let agentTools: { previous: RoleToolChoice[]; read: () => RoleToolChoice[] } | undefined;
function showNativeRoleTools() {
  const fields = find<HTMLFieldSetElement>("agent-connector-tools");
  fields.hidden = fields.disabled = !data.modelSettings?.roleConnectors || agentRuntime.value !== "openworker";
}
/** Offered for a worker on the OpenWorker engine, in a session started with computer use. */
function showComputerUse(reset=false) {
  const setting = data.workBoard?.staffing?.computerUse;
  const fields = find<HTMLFieldSetElement>("agent-computer-use");
  fields.hidden = fields.disabled = !setting || agentRuntime.value !== "openworker";
  // It starts as the role switch has it: on for every role, or for the listed ones.
  if (reset) (addAgentForm.elements.namedItem("computerUse") as HTMLInputElement).checked = !!setting && (!setting.roles || setting.roles.includes(agentRole.value));
}
function toggleCustomRole() {
  const fields=find<HTMLFieldSetElement>("custom-role-fields");
  fields.hidden=fields.disabled=agentRole.value!=="__custom";
}
function applyRoleSettings(){
  toggleCustomRole();
  const route=data.workBoard?.staffing?.routes?.[agentRole.value];
  const model=addAgentForm.elements.namedItem("model") as HTMLInputElement;
  agentRuntime.disabled=!!route;
  model.readOnly=!!route;
  agentRuntime.value=route?.runtime ?? "openworker";
  syncLocalRuntimeChoice();
  model.value=route?.model ?? "";
  model.placeholder="Custom model";
  mountModelPicker(model,agentRuntime.value,"Use role default");
  showNativeRoleTools();
  showComputerUse(true);
}

function selectAgentRuntime() {
  const model=addAgentForm.elements.namedItem("model") as HTMLInputElement;
  model.value="";mountModelPicker(model,agentRuntime.value,"Use role default");
  showNativeRoleTools();
  showComputerUse();
}
agentRuntime.onchange=selectAgentRuntime;
type PickerRole={id:string;label:string;summary:string;category:string;tags:string[]};
let pickerRoles:PickerRole[]=[];
let category="All", selection=0;
const roleSearch=find<HTMLInputElement>("role-search");
function renderRoles(){
  const words=roleSearch.value.trim().toLowerCase().split(/\s+/);
  const matches=pickerRoles.filter(r=>(category==="All" || category===r.category) &&
    words.every(word=>[r.label,r.summary,...r.tags].join(" ").toLowerCase().includes(word)));
  const results=find("role-results");
  results.replaceChildren(...matches.map(role=>{
    const button=element("button");button.type="button";
    const avatar=element("span",undefined,"avatar agent-portrait");setAgentPortrait(avatar,role.id,role.id,1+Math.max(0,["Engineering","Design","Quality","Research"].indexOf(role.category))%4,role.category);
    button.append(avatar,element("strong",role.label),element("small",role.summary));
    button.onclick=()=>void selectRole(role);
    return button;
  }));
  if(!matches.length)results.append(element("p","No matching roles."));
  for(const btn of find("role-categories").querySelectorAll("button"))btn.setAttribute("aria-pressed",String(btn.textContent===category));
}
function showRoleLibrary(){
  selection++;
  find("agent-configure").hidden=true;find("role-library").hidden=false;
  find("add-agent-error").textContent="";renderRoles();roleSearch.focus();
}
async function selectRole(role:PickerRole,blank=false){
  const seq=++selection;
  find("role-library").hidden=true;find("agent-configure").hidden=false;
  find("add-agent-error").textContent="";
  agentTools = undefined;
  const toolOptions = find("agent-connector-options");
  toolOptions.replaceChildren();
  const name=addAgentForm.elements.namedItem("name") as HTMLInputElement;
  const typeName=addAgentForm.elements.namedItem("typeName") as HTMLInputElement;
  const prompt=addAgentForm.elements.namedItem("system_prompt") as HTMLTextAreaElement;
  const summary=addAgentForm.elements.namedItem("summary") as HTMLTextAreaElement;
  agentRole.value=blank?"__custom":role.id;applyRoleSettings();
  find("selected-role-name").textContent=blank?"Create custom role":role.label;
  find("selected-role-purpose").textContent=blank?"":role.summary;
  const customize=find<HTMLButtonElement>("customize-role");customize.hidden=blank;customize.disabled=true;
  const submit=addAgentForm.querySelector<HTMLButtonElement>("button[type=submit]")!;
  submit.disabled=blank;
  let n=1;while(workerNames().includes(role.id+"-"+n))n++;
  name.value=blank?"":role.id+"-"+n;name.focus();
  typeName.value="";summary.value=blank?"":role.summary;prompt.value="";
  for(const box of find("role-tags").querySelectorAll("input"))box.checked=!blank && role.tags.includes(box.value);
  const options=find("role-skill-options");options.replaceChildren();
  try{
    const template=await accessRequest("role-template",{role:blank?"implementer":role.id});
    if(seq!==selection)return;
    prompt.value=blank?"":template.prompt;
    const skills=template.availableSkills as {name:string;source:string}[];
    const previous=blank?[]:template.skills as string[];
    for(const id of previous)if(!skills.some(s=>s.name===id))skills.push({name:id,source:"Previously configured"});
    for(const skill of skills){
      const label=element("label"),box=element("input");box.type="checkbox";box.name="skills";box.value=skill.name;
      box.checked=previous.includes(skill.name);
      label.append(box,document.createTextNode(skill.name),element("small",skill.source));options.append(label);
    }
    customize.disabled=false;submit.disabled=false;
    customize.onclick=()=>{
      agentRole.value="__custom";toggleCustomRole();customize.hidden=true;
      agentRuntime.disabled=false;(addAgentForm.elements.namedItem("model") as HTMLInputElement).readOnly=false;
      syncLocalRuntimeChoice();
      mountModelPicker(addAgentForm.elements.namedItem("model") as HTMLInputElement,agentRuntime.value,"Use role default");typeName.focus();
    };
  }catch(error){if(seq===selection)find("add-agent-error").textContent=error instanceof Error?error.message:"Could not load role.";}
  if (data.modelSettings?.roleConnectors && seq === selection) {
    try {
      const settings = await accessRequest("role-tools", { role: blank ? "implementer" : role.id }) as RoleToolSettings;
      if (seq !== selection || !addAgentDialog.open) return;
      const previous = blank ? [] : settings.assigned;
      const read = mountConnectorChoices(toolOptions, { ...settings, assigned: previous },
        async () => (await accessRequest("connector-list")).connections as ConnectorView[]);
      agentTools = { previous, read };
    } catch (error) {
      if (seq === selection) toolOptions.textContent = error instanceof Error ? error.message : "Could not load MCP tools.";
    }
  }
}
roleSearch.oninput=renderRoles;
roleSearch.onkeydown=event=>{if(event.key==="Enter"){event.preventDefault();find("role-results").querySelector("button")?.focus();}};
find("back-to-roles").onclick=showRoleLibrary;
find("cancel-agent").onclick=()=>addAgentDialog.close();
find("blank-role").onclick=()=>void selectRole({id:"custom",label:"",summary:"",category:"Custom",tags:[]},true);
find("add-agent-open").onclick=()=>{
  const staffing=data.workBoard?.staffing;
  if(!staffing?.canAdd || !writeKey)return;
  addAgentForm.reset();category="All";
  pickerRoles=staffing.presets.filter(id=>!Object.hasOwn(staffing.types,id)).map(id=>({id,...(staffing.catalog?.[id] ?? {label:fieldLabel(id),summary:"",category:"Engineering",tags:[]})}));
  for(const [id,type] of Object.entries(staffing.types))pickerRoles.push({id,label:type.label,summary:type.summary,tags:type.tags,category:"Custom"});
  const filters=find("role-categories");filters.replaceChildren();
  for(const c of ["All",...new Set(pickerRoles.map(r=>r.category))]){
    const btn=element("button",c);btn.type="button";btn.onclick=()=>{category=c;renderRoles();};filters.append(btn);
  }
  renderAgentRuntimes(staffing);
  const tags=find("role-tags"); tags.replaceChildren();
  for(const tag of staffing.tags){
    const label=element("label"), input=element("input");input.type="checkbox";input.name="tags";input.value=tag;
    label.append(input,document.createTextNode(tag));tags.append(label);
  }
  find("add-agent-error").textContent=""; addAgentDialog.showModal();showRoleLibrary();
  const refreshId = ++runtimeRefresh;
  if (staffing.localRuntimes) {
    void accessRequest("runtimes").then(result => {
      if (refreshId === runtimeRefresh && addAgentDialog.open)
        renderAgentRuntimes(staffing, result.runtimes as string[]);
    }).catch(() => { /* Keep the last detected runtime options. */ });
  }
};
find("add-agent-close").onclick=()=>addAgentDialog.close();
find("add-external").onclick=()=>find("invite-open").click();
find("invite-back").onclick=()=>{inviteDialog.hidden=true;addAgentForm.hidden=false;showRoleLibrary();};
find("invite-close").onclick=()=>addAgentDialog.close();
addAgentDialog.onclose=()=>{clearInvite();inviteDialog.hidden=true;addAgentForm.hidden=false;};
addAgentForm.onsubmit=async event=>{
  event.preventDefault();
  const submit=addAgentForm.querySelector<HTMLButtonElement>('button[type=submit]')!;
  if(submit.disabled || !find("role-library").hidden)return;
  const fields=new FormData(addAgentForm);
  fields.delete("local-runtime");
  const args:Record<string,string|boolean>=Object.fromEntries([...fields].map(([key,value])=>[key,String(value).trim()]));
  delete args["local-runtime"];
  // An unticked box sends nothing, so say it in words. Left out where the choice is not offered.
  delete args.computerUse;
  if(!find<HTMLFieldSetElement>("agent-computer-use").disabled)args.computerUse=(addAgentForm.elements.namedItem("computerUse") as HTMLInputElement).checked;
  if(agentRole.value==="__custom"){
    args.role=String(args.typeName ?? "").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"");
    args.tags=fields.getAll("tags").join(",");
    args.skills=fields.getAll("skills").join(",");
  }
  const tools = agentTools && agentRuntime.value === "openworker" ? agentTools.read() : undefined;
  submit.disabled=true;
  try {
    await accessRequest("add",tools ? { ...args, connectorTools: tools, previousTools: agentRole.value === "__custom" ? [] : agentTools!.previous } : args);
    await refresh(false);
    addAgentDialog.close();go("team/worker:"+args.name);
  } catch(error){find("add-agent-error").textContent=error instanceof Error?error.message:"Could not add agent.";}
  finally{submit.disabled=false;}
};
function memberLane(worker:string) {
  const role=data.workBoard?.roles[worker]?.toLowerCase() ?? "";
  const tags=data.workBoard?.staffing?.types[role]?.tags ?? data.workBoard?.staffing?.catalog?.[role]?.tags ?? [];
  if(role==="verifier" || tags.includes("QA"))return "Reviewers";
  if(role==="implementer" || tags.includes("Coding"))return "Implementers";
  return "Specialists";
}
function teamLane(label:string,names:string[],workers:string[]) {
  const branch=element("div",undefined,"team-branch team-lane");
  const lane=element("section",undefined,"lane-members");
  lane.dataset.lane=label;
  branch.append(lane);
  const collapsed=collapsedLanes.has(label);
  const toggle=element("button",label+" · "+names.length+(collapsed?" ▸":" ▾"),"team-lane-toggle");
  toggle.type="button";toggle.setAttribute("aria-expanded",String(!collapsed));
  toggle.onclick=()=>{if(collapsed)collapsedLanes.delete(label);else collapsedLanes.add(label);renderTeam();};
  lane.append(toggle);
  if(collapsed)return branch;
  const expanded=expandedLanes.has(label);
  for(const name of expanded?names:names.slice(0,4))lane.append(teamCard("worker:"+name,workers.indexOf(name)));
  if(names.length>4){
    const more=element("button",expanded?"Show fewer":"Show "+(names.length-4)+" more","team-lane-more");
    more.onclick=()=>{if(expanded)expandedLanes.delete(label);else expandedLanes.add(label);renderTeam();};
    lane.append(more);
  }
  return branch;
}
function renderTeam() {
  find("add-agent-open").hidden=!writeKey || !data.workBoard?.staffing?.canAdd;
  find("invite-open").hidden=!writeKey || !find("add-agent-open").hidden;
  if(draggedCard && backlogOpen) return;
  renderBacklog();
  if(backlogOpen){restorePendingCommand();refreshRouting();}
  const workers=workerNames();
  find("team-count").textContent=(writeKey ? "You" : "Local operator")+" · "+agentCountLabel(workers.length+1);
  const roster=find("team-roster");
  roster.dataset.mode=teamLayout;
  roster.classList.toggle("directory",teamLayout!=="canvas");
  for(const [id,layout] of [["team-directory","tiles"],["team-list","list"],["team-hierarchy","canvas"]])
    find(id!).setAttribute("aria-pressed",String(teamLayout===layout));
  const focused=roster.contains(document.activeElement) ? document.activeElement?.getAttribute("href") : undefined;
  const children:HTMLElement[]=[];
  if(teamLayout==="list"){
    const header=element("div",undefined,"team-list-head");
    for(const title of ["Agent / role","Runtime / model","Status","Current ticket","Queue"])header.append(element("span",title));
    children.push(header);
  }
  children.push(teamCard("lead"));
  const reports=element("div",undefined,"team-reports");
  if(teamLayout==="canvas" && workers.length>8){
    for(const label of ["Implementers","Specialists","Reviewers"]){
      const names=workers.filter(worker=>memberLane(worker)===label);
      if(names.length)reports.append(teamLane(label,names,workers));
    }
  } else {
    for(const [index,worker] of workers.entries()){
      const branch=element("div",undefined,"team-branch");
      branch.append(teamCard("worker:"+worker,index));reports.append(branch);
    }
  }
  if(workers.length)children.push(reports);
  const peek=find("team-peek");
  const previewAgent=!peek.hidden ? peek.dataset.agent : undefined;
  hideTeamPeek();roster.replaceChildren(...children);
  if(previewAgent){
    const hovered=roster.querySelector<HTMLAnchorElement>(".team-card:hover");
    if(hovered?.hash==="#team/"+previewAgent)showTeamPeek(hovered,agentInfo(previewAgent));
  }
  if(focused)[...roster.querySelectorAll("a")].find(a=>a.getAttribute("href")===focused)?.focus({preventScroll:true});
  renderTeamInspector();
}
function changeTeamLayout(layout:TeamLayout) {
  teamLayout=layout;
  try{localStorage.setItem("openworker.team.layout",layout);}catch{}
  renderTeam();
}
find("team-hierarchy").onclick=()=>changeTeamLayout("canvas");
find("team-directory").onclick=()=>changeTeamLayout("tiles");
find("team-list").onclick=()=>changeTeamLayout("list");

let roomNavKey="";
function renderRoomNav() {
  const rooms=data.workBoard?.rooms;
  const panel=find("room-navigation");panel.hidden=!rooms;
  const key=JSON.stringify(rooms);
  if(key===roomNavKey)return;
  roomNavKey=key;
  const scrollPositions = [...panel.querySelectorAll(".nav-scroll")].map(list=>list.scrollTop);
  const groups=(["channel","group","dm"] as const).map((kind,index)=>{
    const group=element("div",undefined,"nav-group");
    group.append(element("h2",["Channels","Group chats","Agent DMs"][index]));
    const list=element("div",undefined,"nav-scroll");
    for(const room of rooms?.filter(r=>r.kind===kind) ?? []) {
      const link=element("button",undefined,"nav-item");
      link.type="button";link.dataset.view="room/"+room.id;
      link.setAttribute("aria-pressed",String(selected===link.dataset.view));
      link.append(element("span",["#","◫","↔"][index],"hash"),document.createTextNode(kind==="channel"?room.id:room.title));
      list.append(link);
    }
    if(!list.childElementCount)list.append(element("p","None yet","room-nav-empty"));
    group.append(list);
    return group;
  });
  panel.replaceChildren(...groups);
  panel.querySelectorAll(".nav-scroll").forEach((list,index)=>{list.scrollTop=scrollPositions[index] ?? 0;});
}
let currentRoom="",roomVersion="",roomRows:ChannelPost[]=[],loadedOldest=false,roomRequest=0;
let fetchingOlder=false;

function renderRoomMessages(room: ConversationRoom, posts: ChannelPost[]): HTMLElement[] {
  const rows: HTMLElement[] = [];
  let day: string | undefined;
  let previous: { sender: string; day: string; time: number } | undefined;
  for (const post of posts) {
    const date = post.time ? new Date(post.time) : undefined;
    const time = date?.getTime();
    const validDate = date && Number.isFinite(time) ? date : undefined;
    const postDay = validDate?.toDateString();
    if (validDate && postDay !== day) {
      rows.push(element("h2",formatDate.format(validDate),"room-day"));
      day = postDay;
    }
    const row = conversationRow(post.sender==="lead"?"Lead":post.sender,post.text,validDate?.toISOString(),"agent");
    row.dataset.message = room.id+"/"+post.id;
    if (validDate && postDay) {
      const timestamp = validDate.getTime();
      const grouped = previous?.sender === post.sender && previous.day === postDay &&
        timestamp >= previous.time && timestamp - previous.time <= 5 * 60_000;
      const clock = row.querySelector("time")!;
      clock.title = formatTurnDate.format(validDate);
      if (grouped) {
        row.classList.add("room-follow-up");
        clock.setAttribute("aria-label", clock.textContent!);
        clock.textContent = formatTime.formatToParts(validDate).filter(part => part.type !== "dayPeriod").map(part => part.value).join("").trim();
      }
      previous = {sender:post.sender,day:postDay,time:timestamp};
    } else {
      previous = undefined;
    }
    const body = row.lastElementChild!;
    for (const image of post.screenshots ?? []) body.append(screenshotFigure(image));
    for (const clip of post.videos ?? []) body.append(videoFigure(clip));
    if (post.reactions?.length) body.append(element("span",post.reactions.map(r=>r.emoji+" "+r.count).join("   "),"room-reactions"));
    rows.push(row);
  }
  return rows;
}

async function showRoom(room:ConversationRoom,older=false) {
  const changed=currentRoom!==room.id;
  if(changed){
    currentRoom=room.id;roomRows=[];roomVersion="";loadedOldest=false;fetchingOlder=false;
    find("room-older").hidden=true;find("room-messages").replaceChildren();
  }
  find("room-kind").textContent=room.kind==="channel" ? "Team channel" : room.kind==="dm" ? "Agent-to-agent DM" : "Group chat";
  find("room-members").textContent=room.kind==="channel" ? agentCountLabel(workerNames().length+1) : room.members.join(" · ");
  if(fetchingOlder)return;
  if(older)fetchingOlder=true;
  const token=++roomRequest;
  const url="api/conversations/"+room.id+"/posts";
  let posts:ChannelPost[];
  try {
    const res=await fetch(url+(older && roomRows.length ? "?before="+roomRows[0]!.id : ""),{cache:"no-store"});
    if(!res.ok)throw Error("Room unavailable");
    posts=await res.json();
  } catch {
    if(token===roomRequest && selected==="room/"+room.id && !roomRows.length)
      find("room-messages").replaceChildren(element("p","Could not load the conversation. Reconnecting…","room-empty"));
    return;
  } finally {
    if(older && token===roomRequest)fetchingOlder=false;
  }
  if(token!==roomRequest || selected!=="room/"+room.id)return;
  // A long disconnect can put the whole latest page beyond the cached range.
  if(!older && posts.length===50 && roomRows.length && posts[0]!.id>roomRows.at(-1)!.id) {
    roomRows=[];loadedOldest=false;
  }
  const merged=new Map(roomRows.map(p=>[p.id,p]));
  for(const p of posts)merged.set(p.id,p);
  roomRows=[...merged.values()].sort((a,b)=>a.id-b.id);
  if(posts.length<50)loadedOldest=true;
  find("room-older").hidden=loadedOldest || !roomRows.length;
  const key=JSON.stringify(roomRows);
  if(key===roomVersion || (!changed && [...find("room-messages").querySelectorAll("video")].some(v=>!v.paused)))return;
  roomVersion=key;
  const scroll=find("room-scroll"),height=scroll.scrollHeight;
  const following=changed || scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop<48;
  const list = renderRoomMessages(room,roomRows);
  replaceChatChildren(find("room-messages"),...(list.length?list:[element("p","No messages yet.","room-empty")]));
  if(older)scroll.scrollTop+=scroll.scrollHeight-height;
  else if(following)scroll.scrollTop=scroll.scrollHeight;
}
find("room-older").onclick=()=>{
  const room=data.workBoard?.rooms?.find(r=>selected==="room/"+r.id);
  if(room)void showRoom(room,true);
};
function selectView(view: string): void {
  const keepInspector=selected!==view && !agentTasks.hidden && (view==="lead" || view.startsWith("worker:"));
  if (selected!==view) {
    setInspect(false);
    agentTasks.scrollTop=0;
    for(const section of agentTasks.querySelectorAll("details"))section.open=section.id==="agent-current" || section.id==="agent-context";
  }
  selected = view;
  for (const button of nav.querySelectorAll<HTMLButtonElement>("[data-view]"))
    button.setAttribute("aria-pressed", String(button.dataset.view === view));
  const room=data.workBoard?.rooms?.find(r=>view==="room/"+r.id);
  find("room-page").hidden=!room;
  const working = view === "work";
  const settings = view === "settings";
  const agent = view === "lead" || view.startsWith("worker:");
  find("team-page").hidden = view !== "team";
  find("approvals-page").hidden = view !== "approvals";
  find("settings-page").hidden = !settings;
  if (settings) renderBoardUpdateSettings();
  else activeSettingsPane = undefined;
  find("settings-link").setAttribute("aria-current", settings ? "page" : "false");
  find("agent-view").hidden = !agent;
  find("back-board").hidden = !(working && fullTask);
  find("agent-subtitle").hidden = !agent;
  find("new-work").hidden = !working || fullTask;
  find<HTMLButtonElement>("new-work").disabled=!writeKey;
  find("new-work").title=writeKey?"":"Viewer access";
  title.textContent = room ? room.title : view==="team"?"Team":view==="approvals"?"Approvals":settings?"Settings":working ? (fullTask?selectedWork!:"Work board") : (view === "lead" ? "Lead" : view.slice(7));
  titleIcon.hidden = !agent;
  titleIcon.textContent = "";
  titleIcon.className = agent ? "agent-dot" : "header-hash";
  workView.hidden = !working;
  if (room) void showRoom(room);
  else if (view==="team") renderTeam();
  else if(view==="approvals") renderApprovalInbox();
  else if (working) renderWork();
  else if (agent) {
    renderAgent();
    if(keepInspector)setInspect(true);
  }
}

nav.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  const view = event.target.closest<HTMLButtonElement>("[data-view]")?.dataset.view;
  if (view) go(view.startsWith("worker:")?"worker/"+encodeURIComponent(view.slice(7)):view);
});

const workStages: { title: string; name: string; statuses: WorkStatus[] }[] = [
  { title: "Backlog", name: "backlog", statuses: ["backlog"] },
  { title: "Active", name: "active", statuses: ["assigned", "running"] },
  { title: "Blocked", name: "blocked", statuses: ["blocked", "needs_check"] },
  { title: "In review", name: "review", statuses: ["review"] },
  { title: "Closed", name: "done", statuses: ["done", "cancelled"] },
];

const workLabels: Record<WorkStatus, string> = {
  backlog: "Backlog", assigned: "Queued", running: "In progress", blocked: "Blocked",
  needs_check: "Needs check", review: "In review", done: "Done", cancelled: "Cancelled",
};

const keySlot = "openworker.write."+location.pathname;
let writeKey: string | null = null;

function validWriteKey(value: string | null): value is string {
  return value !== null && /^[A-Za-z0-9_-]{32}$/.test(value);
}

let browserKey:string|null=null;
let accessCheck=0;
let checkingAccess=false;
function storedBrowserKey():string|null{
  try{return localStorage.getItem(keySlot);}catch{return null;}
}
function renderBoardMode(){
  const writing=!!writeKey;
  find("board-mode").toggleAttribute("data-operator",writing);
  find("mode-label").textContent=writing?"Operator mode":"View mode";
  find("mode-viewer").setAttribute("aria-pressed",String(!writing));
  find("mode-write").setAttribute("aria-pressed",String(writing));
  find<HTMLButtonElement>("mode-write").disabled=!browserKey;
  find("mode-help").textContent=browserKey ? "Create tasks and manage agents." : "Run /board in the CLI to get the operator URL.";
}
async function checkBrowserAccess(){
  checkingAccess=true;
  const check=++accessCheck;
  const link=location.hash.startsWith("#write=") ? new URLSearchParams(location.hash.slice(1)) : undefined;
  const candidate=link?.get("write") ?? storedBrowserKey();
  const route=link?.get("view") ?? "";
  if(link){
    const destination=["lead","work","approvals","settings","team"].includes(route) ||
      /^(artifact\/art_[0-9a-f]{64}(?:\/work-[1-9]\d*)?|task\/work-[1-9]\d*|settings\/(procedure|lead|memory|models|connections|approvals|appearance))$/.test(route) ? route : "work";
    history.replaceState(null,"",location.pathname+"?operator#"+destination);
  }
  let valid=false;
  if(validWriteKey(candidate)){
    try{valid=(await fetch("api/write-access",{headers:{"X-OpenWorker-Write":candidate},cache:"no-store"})).ok;}
    catch{/* Stay read-only when the Board cannot confirm access. */}
  }
  if(check!==accessCheck)return;
  checkingAccess=false;
  browserKey=valid?candidate:null;
  if(valid && link){try{localStorage.setItem(keySlot,candidate!);}catch{/* This tab can still write. */}}
  writeKey=location.search==="?operator"?browserKey:null;
  renderBoardMode();
  invalidateWriteViews();
  applyRoute();
}
function setBoardMode(write:boolean){
  if(write && !browserKey)return;
  find<HTMLDetailsElement>("board-mode").open=false;
  if(write===!!writeKey)return;
  if(!write && !editor.hidden)closeEditor();
  history.replaceState(null,"",location.pathname+(write?"?operator":"")+(location.hash || "#work"));
  writeKey=write?browserKey:null;
  renderBoardMode();
  invalidateWriteViews();
  applyRoute();
}
find("mode-viewer").onclick=()=>setBoardMode(false);
find("mode-write").onclick=()=>setBoardMode(true);
find("board-mode").onkeydown=event=>{if(event.key==="Escape"){find<HTMLDetailsElement>("board-mode").open=false;find("board-mode").querySelector("summary")!.focus();}};
window.addEventListener("storage",event=>{if(event.storageArea===localStorage && (!event.key || event.key===keySlot))void checkBrowserAccess();});
window.addEventListener("hashchange",()=>{
  if(location.hash.startsWith("#write="))void checkBrowserAccess();
  else applyRoute();
});
function invalidateWriteViews(): void {
  agentRevision = "";
  workRevision = "";
  backlogRevision = "";
  void inspectConnections();
  if (!writeKey) resetLeadPreferences();
  if (!writeKey) memoryPanel.reset();
}

let editorMode: number | undefined;
let editorKey = "";
let editorFeedback = "";
let savingProcedure = false;
const procedureDrafts = new Map<number, { profile: Procedure; revision: number }>();
let questionKey = "";
let choiceMode: number | undefined;
const procedureModeHelp = [
  "Agents work in separate checkouts on this machine.",
  "Agents work in sandboxes and return commits to the host.",
  "Agents hand off code through branches on GitHub.",
] as const;
const ownerFields = ["builder", "reviewer", "closer"] as const;
const ownerLabels: Record<string, string> = {
  "Fresh agent": "A separate agent",
  "Implementer evidence": "Use the implementer’s checks",
};

function sameProcedure(a: Procedure, b: Procedure): boolean {
  return (a.planMilestones ?? true)===(b.planMilestones ?? true) && !!a.reviewPlan===!!b.reviewPlan &&
    !!a.requireCommit===!!b.requireCommit && (a.compactPolicy ?? "auto")===(b.compactPolicy ?? "auto") &&
    (a.strategy ?? "auto") === (b.strategy ?? "auto") && a.mode === b.mode && a.builder === b.builder && a.reviewer === b.reviewer &&
    a.closer === b.closer && a.size === b.size && a.guidance === b.guidance && a.extra === b.extra;
}

function procedureSteps(profile: Procedure, onEdit?: () => void) {
  const list = element("ol", undefined, "procedure-steps");
  const owners = stageOwners(profile);
  for (const [index, stage] of stages.entries()) {
    const row = element("li", undefined, "procedure-step");
    const number = element("span", String(index + 1), "step-number");
    number.setAttribute("aria-hidden", "true");
    const label = element("div", undefined, "step-label");
    label.append(element("strong", stage), element("small", stepDescriptions[profile.mode]![index]));
    row.append(number, label);
    const field = ownerFields[index - 1];
    if (field && onEdit) {
      const select = element("select");
      select.setAttribute("aria-label", stage);
      for (const owner of choices[field]) select.add(new Option(ownerLabels[owner] ?? owner, owner));
      select.value = profile[field];
      select.onchange = () => { profile[field] = select.value; onEdit(); };
      row.append(select);
    } else {
      const owner = profile.reviewer === "Implementer evidence" && index === 2 ? "Implementer’s checks" : owners[index];
      row.append(element("span", owner, "step-owner"));
    }
    list.append(row);
  }
  return list;
}
async function saveProcedureChange(path:string,payload:unknown){
  const response=await fetch("api/procedures"+path,{method:"POST",headers:{"content-type":"application/json","x-openworker-write":writeKey??""},body:JSON.stringify(payload)});
  if(!response.ok)throw Error((await response.json()).error??"Could not save procedure.");
  await refresh();
}
function procedureModes(current: number, defaultMode: number, select: (i: number) => void) {
  const list = element("div", undefined, "procedure-modes");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "Procedure templates");
  modes.forEach((name, i) => {
    const button = modelButton("", () => select(i));
    button.dataset.mode = String(i);
    button.disabled = savingProcedure;
    button.setAttribute("aria-pressed", String(current === i));
    button.append(element("strong", name), element("small", procedureModeHelp[i]));
    if (i === defaultMode) button.append(element("small", "Workspace default", "procedure-default"));
    list.append(button);
  });
  return list;
}
function renderProcedures() {
  const host = find("procedure-editor");
  const store = data.workBoard?.templates;
  if (!store) return;
  const published = data.workBoard?.published;
  const mode = editorMode ?? published?.mode ?? store.defaultMode;
  const key = JSON.stringify([store.revision, mode, !!writeKey, published, savingProcedure]);
  if (key === editorKey) return;
  editorKey = key;

  const current = element("div", undefined, "procedure-current");
  current.append(element("small", "Active on this Board"), element("strong", published ? modes[published.mode] : "No procedure in use"));
  const details = element("details");
  if (published) {
    details.append(element("summary", "View procedure in use"), procedureSteps(published),
      element("p", published.size === "Lead decides" ? "The Lead decides how to split work." : published.guidance));
    if (published.extra) details.append(element("p", published.extra));
    current.append(details);
  }

  const saved = store.profiles[mode]!;
  const draft = writeKey ? procedureDrafts.get(mode) : undefined;
  const profile = { ...(draft?.profile ?? saved) };
  const draftRevision = draft?.revision ?? store.revision;
  const stale = draftRevision !== store.revision;
  const form = element("form", undefined, "procedure-form");
  const fields = element("fieldset");
  fields.disabled = !writeKey || savingProcedure;
  const sizing = element("label", "Task sizing", "procedure-field");
  const size = element("select");
  for (const value of choices.size) size.add(new Option(value, value));
  size.value = profile.size;
  sizing.append(size);
  const guidance = element("label", "How should the Lead split work?", "procedure-note");
  const input = element("textarea");
  input.maxLength = 2000;
  input.required = true;
  input.value = profile.guidance;
  guidance.append(input);
  const extra = element("label", "Additional instructions", "procedure-note");
  const notes = element("textarea");
  notes.maxLength = 2000;
  notes.value = profile.extra;
  extra.append(notes);

  const actions = element("div", undefined, "procedure-actions");
  const status = element("p", editorFeedback, "procedure-feedback");
  status.setAttribute("role", "status");
  const save = element("button", "Save template", "settings-button");
  save.type = "submit";
  const publish = modelButton("Use for new tickets", () => void submit("/publish", { mode, revision: store.revision },
    "This Board will use the selected template for new tickets."), "settings-button");
  const setDefault = modelButton("Make workspace default", () => void submit("", { profile: saved, makeDefault: true, revision: store.revision },
    "Workspace default saved."), "settings-button");
  setDefault.hidden = mode === store.defaultMode;
  const discard = modelButton("Discard edits", () => {
    procedureDrafts.delete(mode);
    editorFeedback = "";
    editorKey = "";
    renderProcedures();
    host.querySelector<HTMLElement>(".procedure-step select")?.focus();
  }, "settings-button");
  actions.append(save, publish, setDefault, discard, element("p", "Use for new tickets applies to this Board. The workspace default applies when starting a new Board here."));

  function updateControls(editing = false) {
    const dirty = !sameProcedure(profile, saved);
    if (editing) {
      if (dirty) procedureDrafts.set(mode, { profile, revision: draftRevision });
      else procedureDrafts.delete(mode);
      editorFeedback = "";
    }
    guidance.hidden = profile.size === "Lead decides";
    details.hidden = !published || (!dirty && sameProcedure(published, saved));
    input.disabled = guidance.hidden;
    save.disabled = !dirty || stale;
    save.classList.toggle("primary", dirty);
    publish.disabled = dirty || (!!published && sameProcedure(published, saved));
    publish.classList.toggle("primary", !dirty);
    setDefault.disabled = dirty;
    discard.hidden = !dirty;
    status.textContent = editorFeedback || (dirty && stale ? "This template changed elsewhere. Discard edits to load the saved version."
      : dirty ? "Unsaved template edits." : "");
  }
  size.onchange = () => { profile.size = size.value; updateControls(true); };
  input.oninput = () => { profile.guidance = input.value; updateControls(true); };
  notes.oninput = () => { profile.extra = notes.value; updateControls(true); };
  const steps = procedureSteps(profile, () => updateControls(true));
  updateControls();
  const strategy = element("label","Execution strategy","procedure-field");
  const selector = element("select");
  for (const [value,label] of Object.entries(strategies)) selector.add(new Option(label,value));
  selector.value = profile.strategy ?? "auto";
  selector.onchange = () => { profile.strategy = selector.value as Strategy; updateControls(true); };
  strategy.append(selector);
  const planning = element("div",undefined,"milestone-options");
  for (const [key,label] of [["planMilestones","Plan milestones for substantial tasks"],
    ["reviewPlan","Review plans in chat before Lead dispatch"],
    ["requireCommit","Require a commit for coding milestones"]] as const) {
    const field = element("label");
    const box = element("input");
    box.type = "checkbox";
    box.checked = profile[key] ?? (key==="planMilestones");
    box.onchange = () => { profile[key]=box.checked; updateControls(true); };
    field.append(box,document.createTextNode(label));
    planning.append(field);
  }
  const context = element("label","Native worker compaction","procedure-field");
  const policy = element("select");
  for (const [id,label] of Object.entries(compactPolicies)) policy.add(new Option(label,id));
  policy.value = profile.compactPolicy ?? "auto";
  policy.onchange = () => { profile.compactPolicy=policy.value as Procedure["compactPolicy"]; updateControls(true); };
  context.append(policy);
  fields.append(steps, strategy, planning, context, sizing, guidance, extra, actions, status);
  form.append(fields);
  async function submit(path: string, payload: unknown, success: string, clearDraft = false) {
    if (savingProcedure || !writeKey) return;
    savingProcedure = true;
    editorFeedback = "Saving…";
    renderProcedures();
    try {
      await saveProcedureChange(path, payload);
      if (clearDraft) procedureDrafts.delete(mode);
      editorFeedback = success;
    } catch (error) {
      editorFeedback = error instanceof Error ? error.message : "The procedure could not be saved.";
    } finally {
      savingProcedure = false;
      renderProcedures();
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (!fields.disabled && !save.disabled) void submit("", { profile, makeDefault: false, revision: draftRevision }, "Template saved.", true);
  };
  const templates = procedureModes(mode, store.defaultMode, next => {
    editorMode = next;
    editorFeedback = "";
    renderProcedures();
    host.querySelector<HTMLElement>('[data-mode="' + next + '"]')?.focus();
  });
  host.replaceChildren(element("h2", "Operating procedure"),
    element("p", "Choose how agents hand off work from assignment through review and merge.", "procedure-intro"),
    current, element("h3", "Procedure templates", "procedure-templates-title"), templates, form);
}
function renderProcedureQuestion(){
  const box=find("procedure-question"),board=data.workBoard;
  box.hidden=!(selected==="lead" && board?.procedureRequested && board.templates);
  if(box.hidden){questionKey="";choiceMode=undefined;return}
  const store=board!.templates!,mode=choiceMode ?? store.defaultMode,key=JSON.stringify([store.revision,mode,!!writeKey,board?.procedureRequested]);
  if(key===questionKey)return;questionKey=key;
  const publish=element("button","Use for new tickets","settings-button primary");publish.disabled=!writeKey;
  const message=element("small");publish.onclick=async()=>{publish.disabled=true;try{await saveProcedureChange("/publish",{mode,revision:store.revision,request:board?.procedureRequested})}catch(error){message.textContent=String(error);publish.disabled=!writeKey}};
  const cancel=element("button","Keep current procedure","settings-button");cancel.disabled=!writeKey;cancel.onclick=async()=>{
    try{await saveProcedureChange("/dismiss",{request:board?.procedureRequested})}catch(error){message.textContent=String(error)}
  };
  const profile=store.profiles[mode]!;
  const instructions=element("p","Task sizing · "+(profile.size==="Lead decides"?profile.size:profile.guidance)+(profile.extra?" · "+profile.extra:""));
  const actions=element("div",undefined,"procedure-actions");
  actions.append(publish,cancel,message);
  box.replaceChildren(element("h2","Which operating procedure should we use?"),procedureModes(mode,store.defaultMode,i=>{choiceMode=i;renderProcedureQuestion()}),procedureSteps(profile),instructions,actions);
}
const updateSettings = find<HTMLFormElement>("board-update-settings");
const updateWindow = find<HTMLInputElement>("board-update-window");
const updateStatus = find<HTMLParagraphElement>("board-update-status");
let savingUpdateSettings = false;

const approvalForm=find<HTMLFormElement>("lead-approval-settings");
const approvalSelect=find<HTMLSelectElement>("lead-approval-mode");
let savingApproval=false;
const workerDefault=find<HTMLSelectElement>("worker-default-mode");
const workerDefaultForm=find<HTMLFormElement>("worker-default-form");
const applyDefault=find<HTMLButtonElement>("apply-worker-default");
const confirmDefault=find("confirm-worker-default");
const workerFeedback=find("worker-approval-status");
let updatingWorkers=false;
function renderWorkerApprovals(){
  const staff=data.workBoard?.staffing,mode=staff?.defaultWorkerApproval;
  find("worker-approval-settings").hidden=!mode;
  if(!mode || !staff)return;
  const disabled=!writeKey || updatingWorkers;
  if(!writeKey || workerDefault.dataset.saved!==mode)workerDefault.value=mode;
  workerDefault.dataset.saved=mode;
  workerDefault.disabled=disabled;
  const dirty=workerDefault.value!==mode;
  workerDefaultForm.querySelector("button")!.disabled=disabled || !dirty;
  const workers=Object.entries(staff.managed).filter(([,info])=>info.editableApprovals);
  const targets=workers.filter(([,info])=>info.approvalMode!==mode);
  applyDefault.disabled=disabled || dirty || targets.length===0;
  const list=find("worker-approval-list");
  const signature=JSON.stringify([mode,disabled,workers.map(([name,info])=>[name,info.approvalMode])]);
  if(dirty || signature!==list.dataset.signature)confirmDefault.hidden=true;
  if(signature===list.dataset.signature)return;
  list.dataset.signature=signature;
  list.replaceChildren();
  for(const [name,info] of workers){
    const row=element("div",undefined,"setting-row");
    const portrait=element("span",undefined,"avatar worker agent-portrait");
    setAgentPortrait(portrait,name,data.workBoard?.roles[name]??"implementer",1+Math.max(0,workerNames().indexOf(name))%4);
    portrait.setAttribute("aria-hidden","true");
    const label=element("label",name);
    label.prepend(portrait);
    const select=element("select");
    select.id="worker-mode-"+name;
    label.htmlFor=select.id;
    select.add(new Option(approvalLabels["ask"],"ask"));
    select.add(new Option(approvalLabels["auto-approve"],"auto-approve"));
    if(info.approvalMode==="bypass-approvals"){
      const inherited=new Option(approvalLabels["bypass-approvals"],"bypass-approvals");
      inherited.disabled=true;
      select.add(inherited);
    }
    select.value=info.approvalMode??"ask";
    select.disabled=disabled;
    select.onchange=()=>void updateWorkerSettings(async()=>{
      await accessRequest("approval-mode",{name,mode:select.value,previous:info.approvalMode});
      return name+" updated for future calls.";
    });
    row.append(label,select);
    list.append(row);
  }
  if(!workers.length)list.append(element("p","No local workers with editable approvals.","worker-approval-note"));
  applyDefault.onclick=()=>{
    const count=targets.length;
    confirmDefault.querySelector("span")!.textContent="Switch "+count+" native worker"+(count===1?"":"s")+" to "+approvalLabels[mode]+"?";
    confirmDefault.hidden=false;
    find("cancel-worker-default").focus();
  };
  find("confirm-worker-apply").onclick=()=>void updateWorkerSettings(async()=>{
    const changes=await Promise.allSettled(targets.map(([name,info])=>accessRequest("approval-mode",
      {name,mode,previous:info.approvalMode,applyDefault:true})));
    const failed=targets.filter((_,i)=>changes[i]?.status==="rejected").map(([name])=>name);
    return failed.length?"Could not update "+failed.join(", ")+". Check their current modes.":"Default applied to all local native workers.";
  });
}
async function updateWorkerSettings(change:()=>Promise<string>){
  if(!writeKey || updatingWorkers)return;
  updatingWorkers=true;
  renderWorkerApprovals();
  workerFeedback.textContent="Saving…";
  try{workerFeedback.textContent=await change();}
  catch(error){workerFeedback.textContent=error instanceof Error?error.message:"Could not save worker approvals.";}
  finally{
    await refresh(false);
    updatingWorkers=false;
    renderWorkerApprovals();
  }
}
find("cancel-worker-default").onclick=()=>{confirmDefault.hidden=true;applyDefault.focus();};
workerDefault.onchange=()=>{workerFeedback.textContent="";renderWorkerApprovals();};
workerDefaultForm.onsubmit=event=>{
  event.preventDefault();
  const mode=workerDefault.value,previous=workerDefault.dataset.saved;
  void updateWorkerSettings(async()=>{
    await accessRequest("approval-default",{mode,previous});
    return "Default saved. Existing workers keep their current modes.";
  });
};
function renderApprovalSettings(){
  renderWorkerApprovals();
  const setting=data.approvalSettings;
  approvalForm.hidden=!setting;
  if(!setting)return;
  if(approvalSelect.dataset.saved!==setting.mode) approvalSelect.value=setting.mode;
  approvalSelect.dataset.saved=setting.mode;
  const bypass=approvalSelect.querySelector<HTMLOptionElement>('[value="bypass-approvals"]')!;
  bypass.disabled=!!setting.busy;
  if(setting.busy && approvalSelect.value===bypass.value)approvalSelect.value=setting.mode;
  approvalSelect.disabled=!setting.editable || (!!setting.busy && !setting.duringTurn) || !writeKey || savingApproval;
  const save=approvalForm.querySelector("button")!;
  save.disabled=approvalSelect.disabled || approvalSelect.value===setting.mode;
  save.textContent=savingApproval ? "Saving…" : "Save";
  let description = approvalHelp[approvalSelect.value as ApprovalMode] ?? "";
  if (!writeKey) description = "Open the operator link to change Lead approvals.";
  else if (!setting.editable) description = "This runtime’s approval mode is fixed for this session.";
  else if (setting.busy) description += setting.duringTurn ? " "+liveApprovalHelp : " You can change the mode when the Lead finishes this turn.";
  find("lead-approval-help").textContent = description;
}
approvalSelect.onchange=()=>{find("lead-approval-status").textContent="";renderApprovalSettings();};
find<HTMLSelectElement>("compose-mode").onchange=async event=>{
  const mode=(event.currentTarget as HTMLSelectElement).value;
  if(selected==="lead"){await saveApprovalMode(mode);return;}
  if(!writeKey || !selected.startsWith("worker:"))return;
  const name=selected.slice(7),agent=selected;
  const previous=data.workBoard?.staffing?.managed[name]?.approvalMode;
  savingApproval=true;find<HTMLSelectElement>("compose-mode").disabled=true;
  try{await accessRequest("approval-mode",{name,mode,previous});await refresh(false);}
  catch(error){if(selected===agent)find("agent-send-status").textContent=error instanceof Error?error.message:"Could not change approvals.";}
  finally{savingApproval=false;agentRevision="";renderAgent();}
};
approvalForm.onsubmit=event=>{
  event.preventDefault();if(!approvalSelect.disabled)void saveApprovalMode(approvalSelect.value);
};
async function saveApprovalMode(mode:string){
  if(savingApproval)return;
  savingApproval=true;renderApprovalSettings();find<HTMLSelectElement>("compose-mode").disabled=true;
  const status=find(selected==="lead"?"agent-send-status":"lead-approval-status");
  try{
    const response=await fetch("api/board-settings",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify({approvalMode:mode})});
    const result=await response.json();
    if(!response.ok)throw Error(result.error || "Could not save approval mode.");
    data.approvalSettings=result;
    status.textContent=result.busy ? "Saved for future tool calls." : "Saved for the next turn.";
  }catch(error){status.textContent=error instanceof Error?error.message:"Could not save approval mode.";}
  finally{savingApproval=false;renderApprovalSettings();if(selected==="lead"){agentRevision="";renderAgent();}}
}
function mountModelPicker(input:HTMLInputElement,runtime:string,inherited:string){
  if(input.previousElementSibling?.classList.contains("model-list"))input.previousElementSibling.remove();
  const box=element("span",undefined,"model-list"), filter=element("input"), list=element("select");
  const note=element("small");
  note.setAttribute("role","status");
  const board=data.workBoard;
  const roleDefault=board?.roleModels?.[runtime+"/"+agentRole.value] ?? board?.roleModels?.[runtime+"/*"];
  let touched=!!input.value;
  filter.type="search";filter.placeholder="Search compatible models";filter.setAttribute("aria-label",filter.placeholder);
  list.setAttribute("aria-label","Choose model");list.disabled=input.readOnly || input.disabled;filter.disabled=list.disabled;
  function draw(){
    const settings=data.modelSettings;
    const candidates=runtime==="openworker" ? settings?.providers.filter(p=>p.configured).flatMap(p=>p.models.map(m=>p.id+"/"+m)) : settings?.vendors[runtime];
    const preferred=roleDefault ?? (runtime==="openworker" ? settings?.nativeDefault : settings?.vendorDefaults?.[runtime]);
    // Keep native/role inheritance live. Pin vendor choices to the exact ID shown.
    if (!touched && !input.readOnly && runtime!=="openworker" && !roleDefault) input.value=preferred ?? "";
    const known=[...new Set([...(candidates ?? []),...(input.value?[input.value]:[])])];
    const fallback=roleDefault ?? (runtime==="openworker" ? preferred : undefined);
    const query=filter.value.toLowerCase().trim();
    filter.hidden=known.length<=10 && !query;
    list.replaceChildren();
    if (fallback || !preferred || !input.value) list.add(new Option(fallback ? inherited+" · "+modelName(fallback) : inherited,""));
    for(const model of known) {
      const label=runtime==="openworker" ? model.split("/")[0]+" · "+modelName(model.slice(model.indexOf("/")+1)) : modelName(model);
      if(!query || (model+" "+label).toLowerCase().includes(query) || model===input.value)
        list.add(new Option(label,model));
    }
    list.add(new Option("Enter custom model…","__manual"));
    list.value=input.hidden?input.value:"__manual";
  }
  filter.oninput=draw;
  list.onchange=()=>{
    touched=true;
    input.hidden=list.value!=="__manual";
    input.value=input.hidden?list.value:"";
    if(!input.hidden)input.focus();
  };
  input.hidden=true;
  box.append(filter,list);
  input.before(box);
  draw();
  if(runtime==="codex" && !list.disabled && writeKey && !board?.sandboxTeam){
    const refresh=modelButton("Refresh models",reload,"refresh-models");
    async function reload(){
      refresh.disabled=true;
      note.textContent="Checking Codex…";
      try {
        await updateModels({action:"codex-models"});
        if (!box.isConnected || !input.hidden) return;
        draw();
        note.textContent=list.options.length<=2 ? "No models returned. Enter a model ID." : "";
      } catch(error) { note.textContent=(error as Error).message; }
      finally {refresh.disabled=false;}
    }
    box.append(refresh,note);
    void reload();
  }
}
async function updateModels(args:Record<string,unknown>){
  const res=await fetch("api/model-settings",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify(args)});
  const body=await res.json();if(!res.ok)throw Error(body.error ?? "Model settings unavailable.");data.modelSettings=body;
}
type PublicModels=NonNullable<SessionViewSnapshot["modelSettings"]>;
type ProviderRow=PublicModels["providers"][number];
const providerDialog=find<HTMLDialogElement>("provider-dialog");
const providerBody=find("provider-body"),providerActions=find("provider-actions"),providerMessage=find("provider-message");
function modelButton(label:string,onClick:()=>void,cls?:string){
  const button=element("button",label,cls);button.type="button";button.onclick=onClick;return button;
}
function providerMark(id:string){
  const logos:Record<string,string>={codex:"openai",chatgpt:"openai",claude:"anthropic","openrouter-account":"openrouter"};
  const logo=logos[id] ?? id,mark=element("span",undefined,"provider-mark");
  if(["anthropic","openai","gemini","openrouter","fireworks","together","ollama","llamacpp","vllm"].includes(logo)){
    const img=element("img");img.src="providers/"+logo+".svg";img.alt="";mark.append(img);
  }else mark.append(activityIcon("runtime.tool"));
  return mark;
}
function dialogStep(title:string,context:string){
  find("provider-breadcrumb").textContent=context;find("provider-dialog-title").textContent=title;
  providerBody.replaceChildren();providerActions.replaceChildren();providerMessage.textContent="";
  if(!providerDialog.open)providerDialog.showModal();providerBody.scrollTop=0;
}
find("provider-close").onclick=()=>providerDialog.close();
function providerField(label:string,input:HTMLInputElement|HTMLSelectElement){
  const field=element("label",label);field.append(input);providerBody.append(field);
}
function commitButton(label:string,work:()=>Promise<void>){
  const button=modelButton(label,async()=>{
    button.disabled=true;providerMessage.textContent="Working…";
    try{await work();}catch(e){providerMessage.textContent=e instanceof Error?e.message:"Could not save changes.";}
    finally{button.disabled=false;}
  },"work-primary");providerActions.append(button);return button;
}
function llamaSetup() {
  dialogStep("llama.cpp","Local models");
  const endpoint=element("input"),key=element("input"),model=element("select");
  const previous=data.modelSettings?.providers.find(p=>p.id==="llamacpp");
  endpoint.placeholder="http://127.0.0.1:8080/v1";
  endpoint.value=previous?.address ?? "";
  key.type="password";
  key.autocomplete="off";
  providerField("Server base URL",endpoint);
  providerField("API key (optional)",key);
  const address=()=>endpoint.value.trim() || endpoint.placeholder;
  const hint=element("small","Connect to llama-server on the Board host. You can also use an SSH tunnel.");
  providerBody.append(hint);
  const discover=commitButton("Find models",async()=>{
    const request={action:"llama-models",endpoint:address(),key:key.value.trim()};
    const response=await fetch("api/model-settings",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify(request)});
    const body=await response.json();
    if (!endpoint.isConnected) return;
    if (!response.ok) throw Error(body.error || "Could not load models.");
    if (request.endpoint!==address() || request.key!==key.value.trim()) throw Error("Server details changed. Try again.");
    model.replaceChildren(...body.models.map((m:string)=>new Option(m,m)));
    if(previous?.defaultModel && body.models.includes(previous.defaultModel))model.value=previous.defaultModel;
    providerField("Model",model);
    hint.textContent="Test sends a short chat request. The selected model becomes the llama.cpp default.";
    providerMessage.textContent="";
    discover.remove();
    endpoint.readOnly=key.readOnly=true;
    providerActions.append(modelButton("Back",llamaSetup));
    commitButton("Test & connect",async()=>{
      await updateModels({action:"local",provider:"llamacpp",endpoint:address(),key:key.value.trim(),model:model.value});
      key.value="";
      providerDialog.close();
      renderModelSettings();
    });
  });
}
function localProviderSetup(id:"vllm"|"ollama"){
  dialogStep(id==="ollama"?"Ollama":"vLLM","Local models");
  const endpoint=element("input");
  endpoint.placeholder=id==="ollama"?"http://127.0.0.1:11434/v1":"http://127.0.0.1:8000/v1";
  providerField("Server base URL",endpoint);
  commitButton("Connect",async()=>{
    await updateModels({action:"local",provider:id,endpoint:endpoint.value.trim() || endpoint.placeholder});
    providerDialog.close();
    renderModelSettings();
  });
}
function providerSetup(p?:ProviderRow){
  const bedrock = p?.cloud === "bedrock", azure = p?.cloud === "azure";
  dialogStep(azure ? "Azure / Microsoft Foundry" : p?.label ?? "Add provider","API keys");
  const name=element("input"),address=element("input"),key=element("input"),protocol=element("select");
  if (p && (bedrock || azure)) {
    let connection = p;
    address.value = connection.address ?? "";
    address.placeholder = bedrock ? "us-west-2" : "https://my-resource.openai.azure.com";
    const model = element("input");
    model.value = bedrock ? "" : connection.models[0] ?? "";
    model.placeholder = bedrock ? "us.amazon.ergo-1.0" : "Your deployment name in Foundry";
    if (azure) {
      const choices = data.modelSettings!.providers.filter(row => row.cloud === "azure" && row.canSave);
      if (choices.length > 1) {
        protocol.replaceChildren(...choices.map(row => new Option(
          row.protocol === "responses" ? "Responses API" : "Chat Completions", row.id)));
        protocol.value = connection.id;
        protocol.onchange = () => {
          const selected = choices.find(row => row.id === protocol.value);
          if (!selected) return;
          if (address.value === (connection.address ?? "") && address.value !== (selected.address ?? "")) {
            address.value = selected.address ?? "";
            key.value = "";
          }
          if (model.value === (connection.models[0] ?? "")) model.value = selected.models[0] ?? "";
          connection = selected;
        };
        providerField("Azure API", protocol);
      }
    }
    providerField(bedrock ? "AWS region" : "Azure resource URL", address);
    if (bedrock) {
      const profiles = element("datalist");
      profiles.id = "bedrock-inference-profiles";
      profiles.append(...p.models.map(id => new Option(id)));
      model.setAttribute("list", profiles.id);
      providerBody.append(profiles);
    }
    providerField(bedrock ? "Inference profile ID" : "Deployment name", model);
    key.type = "password";
    key.autocomplete = "new-password";
    providerField(bedrock ? "Bedrock API key" : "Azure API key", key);
    providerBody.append(element("small","Credential storage · " + data.modelSettings!.storage));
    commitButton("Test & save", async () => {
      if (!key.value.trim()) throw Error("Enter an API key.");
      await updateModels({
        action: "configure", provider: connection.id, endpoint: address.value.trim() || (bedrock ? address.placeholder : ""),
        model: model.value.trim(), key: key.value.trim(),
      });
      key.value = "";
      providerDialog.close();
      renderModelSettings();
    });
    return;
  }
  if(!p){providerField("Provider ID",name);name.placeholder="my-provider";providerField("API base URL",address);address.placeholder="https://provider.example/v1";}
  else providerBody.append(element("p",p.endpoint));
  for(const [id,title] of [["chat-completions","Chat Completions"],["responses","Responses API"],["anthropic","Anthropic Messages"],["gemini","Gemini · generateContent API"]])protocol.add(new Option(title,id));
  protocol.value=p?.fixedProtocol ?? p?.protocol ?? "chat-completions";
  if(!p?.fixedProtocol)providerField("API protocol",protocol);
  key.type="password";key.autocomplete="new-password";providerField("API key",key);
  providerBody.append(element("small","Credential storage · "+data.modelSettings!.storage));
  if(p?.configured && !p.publicCatalog)providerActions.append(modelButton("Test connection",async()=>{
    try{await updateModels({action:"test",provider:p.id});providerMessage.textContent="Connection verified.";}catch(e){providerMessage.textContent=e instanceof Error?e.message:"Connection failed.";}
  }));
  commitButton(p?.publicCatalog ? "Save key" : "Test & save",async()=>{
    if(!key.value.trim())throw Error("Enter an API key.");
    const endpoint=address.value.trim() || (!p?.fixedProtocol && protocol.value==="gemini" && p?.protocol!=="gemini"?"https://generativelanguage.googleapis.com/v1beta":"");
    const credential=key.value;key.value="";
    await updateModels({action:"configure",provider:p?.id ?? name.value.trim(),protocol:protocol.value,endpoint,key:credential});
    providerDialog.close();renderModelSettings();
  });
}
function accountSetup(id:string,title:string){
  dialogStep(title,"Accounts & subscriptions");
  if(id==="openrouter-account"){
    providerBody.append(element("p","Authorize OpenWorker with your OpenRouter account. Usage is billed to your OpenRouter credits."));
    commitButton("Sign in with OpenRouter",async()=>{
      const response=await fetch("api/model-settings",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify({action:"account-start"})});
      if(!response.ok)throw Error("Could not start OpenRouter sign-in.");
      const {url}=await response.json();const link=element("a","Continue to OpenRouter ↗");link.href=url;link.target="_blank";link.rel="noopener noreferrer";
      providerMessage.replaceChildren(link);link.focus();
    });return;
  }
  providerBody.append(element("p",id==="claude"?"Sign in through the installed Claude Code CLI with your own eligible Claude plan.":"Sign in through the installed Codex CLI with your ChatGPT account."),element("code",id==="claude"?"claude auth login":"codex login"));
  commitButton("Check login",async()=>{await updateModels({action:"login-status",vendor:id});providerMessage.textContent=data.modelSettings!.vendorLogins[id]!;renderModelSettings();});
}
function defaultPicker(role:string,runtime:string,previous:string,workerRevision?:string){
  const settings=data.modelSettings!,board=data.workBoard!,lead=role==="Lead",key=runtime+"/"+role;
  const oldLimits=workerRevision!==undefined?board.workerControls?.[role]?.limits:lead?settings.lead.limits:board.roleLimits?.[key];
  const options=runtime==="openworker"?settings.providers.filter(p=>p.configured).map(p=>({id:p.id,name:p.label,models:p.models})):
    [{id:runtime,name:runtime==="codex"?"ChatGPT · Codex":runtime==="claude"?"Claude Code":fieldLabel(runtime),models:settings.vendors[runtime] ?? []}];
  let chosen=options.find(p=>previous.startsWith(p.id+"/")) ?? options[0];
  let model=previous,windowValue=oldLimits?.contextWindow.toString() ?? "",percent=oldLimits?.compactAtPercent.toString() ?? "";
  const supports=settings.customLimits.includes(runtime),caption=role==="*"?"Workspace":role;
  function pickProvider(){
    dialogStep("Choose a provider",caption+" · 1 of 3");
    if(!options.length)providerBody.append(element("p","Connect a provider in Connections to pick a model."));
    for(const p of options){
      const b=modelButton(p.name,()=>{if(chosen?.id!==p.id){model="";windowValue="";percent="";}chosen=p;pickModel();},"picker-choice");b.prepend(providerMark(p.id));providerBody.append(b);
    }
    providerActions.append(modelButton(workerRevision!==undefined?"Use role default":role!=="*" && !lead?"Inherit workspace default":"Use runtime default",()=>{model="";windowValue="";percent="";review();}));
  }
  function pickModel(){
    if(!chosen)return;
    dialogStep("Choose a model",caption+" · "+chosen.name+" · 2 of 3");
    const search=element("input");search.type="search";providerField("Search or enter a model ID",search);const list=element("div");providerBody.append(list);
    const prefix=runtime==="openworker"?chosen.id+"/":"";
    if (!model || !model.startsWith(prefix)) {
      const preferred = runtime==="openworker" ? settings.providers.find(p=>p.id===chosen!.id)?.defaultModel : settings.vendorDefaults?.[runtime];
      model = preferred ? prefix+preferred : "";
    }
    const next=modelButton("Continue",()=>{
      const typed=search.value.trim();
      if(typed)model=prefix+(chosen?.models.find(m=>modelName(m).toLowerCase()===typed.toLowerCase()) ?? typed);
      if(!model)return;
      review();
    },"work-primary");
    const paint=()=>{list.replaceChildren();const available=new Set([...chosen!.models,...(model && model.startsWith(prefix)?[model.slice(prefix.length)]:[])]);
      for(const m of available)if((m+" "+modelName(m)).toLowerCase().includes(search.value.toLowerCase())){
        const b=modelButton(modelName(m),()=>{model=prefix+m;search.value="";paint();},"picker-choice");b.setAttribute("aria-pressed",String(model===prefix+m));list.append(b);}
      next.disabled=!model && !search.value.trim();};
    search.oninput=paint;paint();providerActions.append(modelButton("Back",pickProvider),next);
    if (runtime==="codex" && !board.sandboxTeam) {
      const reload=modelButton("Refresh models",async()=>{
        reload.disabled=true;
        try {
          await updateModels({action:"codex-models"});
          if (!list.isConnected) return;
          chosen!.models=data.modelSettings?.vendors.codex ?? [];
          paint();
          providerMessage.textContent="Models refreshed.";
        } catch(error){if(list.isConnected)providerMessage.textContent=(error as Error).message;}
        finally {reload.disabled=false;}
      });
      providerBody.insertBefore(reload,list);
    }
  }
  function review(){
    dialogStep("Context & compaction",caption+" · 3 of 3");providerBody.append(element("strong",model ? modelName(model) : "Runtime default"));
    const window=element("input"),threshold=element("input"),trigger=element("small");
    const editable=supports && !!model;
    if(editable){
      for(const [input,min,max,value,caption] of [[window,runtime==="claude"?100000:1024,2000000,windowValue,runtime==="claude"?"Auto-compact window (tokens)":"Context window (tokens)"],[threshold,10,90,percent,"Auto-compact at (% of window)"]] as const){
        input.type="number";input.min=String(min);input.max=String(max);input.value=value;input.placeholder="Runtime default";providerField(caption,input);}
      const display=()=>{windowValue=window.value;percent=threshold.value;trigger.textContent=window.valueAsNumber && threshold.valueAsNumber?"Auto-compaction starts at "+Math.floor(window.valueAsNumber*threshold.valueAsNumber/100).toLocaleString()+" tokens"+(runtime==="openworker"?" (subject to the runtime cap).":runtime==="claude"?" (subject to Claude Code’s model limit).":"."):"Leave both fields empty to inherit runtime settings.";};
      window.oninput=threshold.oninput=display;display();providerBody.append(trigger);
    }else providerBody.append(element("p","The selected runtime manages its context window and auto-compaction."));
    providerActions.append(modelButton("Back",()=>{if(model)pickModel();else pickProvider();}));
    commitButton("Save default",async()=>{
      let limits=null;
      if(editable && (window.value || threshold.value)){
        if(!window.value || !threshold.value || !window.checkValidity() || !threshold.checkValidity())throw Error("Enter a valid token window and compaction percentage.");
        limits={contextWindow:window.valueAsNumber,compactAtPercent:threshold.valueAsNumber};
      }
      if(workerRevision!==undefined)await accessRequest("model",{name:role,revision:workerRevision,model,limits});
      else if(lead)await updateModels({action:"lead",model,limits});
      else await accessRequest("role-model",{role,runtime,previous,previousLimits:oldLimits??null,model,limits});
      providerDialog.close();await refresh(false);find("default-feedback").textContent="Saved for future work.";
    });
  }
  pickProvider();
}
async function editRoleSkills(role: string, fromTeam=false) {
  const { skills, assigned } = await accessRequest("role-skills", { role }) as {
    skills: { id: string; available: boolean; description: string }[]; assigned: string[];
  };
  dialogStep("Skills for " + fieldLabel(role), fromTeam?"Team":"Agent defaults");
  providerBody.append(element("p","Applies to every native agent in this role on its next turn. Tool permissions stay unchanged."));
  if(!skills.length)providerBody.append(element("p","No skills found. Add a SKILL.md under .agents/skills in the project."));
  const selected = new Set(assigned);
  for (const skill of skills) {
    const row = element("label"), check = element("input");
    check.type = "checkbox";
    row.className="role-skill-option";
    check.checked = selected.has(skill.id);
    check.disabled=!skill.available && !check.checked;
    check.onchange = () => { if (check.checked) selected.add(skill.id); else selected.delete(skill.id); };
    const [scope,name]=skill.id.split(":",2);
    const origin=scope==="project"?"Project":scope==="personal"?"Personal":scope==="bundled"?"Bundled":"Role";
    row.append(check,element("span",name || skill.id),
      element("small",[origin,skill.available?skill.description:"Missing · uncheck to remove"].filter(Boolean).join(" · ")));
    row.title=skill.id;
    providerBody.append(row);
  }
  commitButton("Save role skills", async () => {
    await accessRequest("set-role-skills", { role, previous: assigned, skills: [...selected] });
    providerDialog.close();
    const message="Skills saved for the role’s next turn.";
    if(fromTeam)find("team-inspector").querySelector(".agent-configuration")?.append(element("small",message));
    else find("default-feedback").textContent=message;
  });
}
async function editRoleTools(role: string) {
  const settings = await accessRequest("role-tools", { role }) as RoleToolSettings;
  dialogStep("Tools for " + fieldLabel(role), "Agent defaults");
  const read = mountConnectorChoices(providerBody, settings, async () => {
    const { connections } = await accessRequest("connector-list") as { connections: ConnectorView[] };
    void refreshConnectorSettings();
    return connections;
  });
  commitButton("Save role tools", async () => {
    await accessRequest("set-role-tools", { role, connectorTools: read(), previousTools: settings.assigned });
    providerDialog.close();
    find("default-feedback").textContent = "Role tools saved.";
  });
}

async function refreshConnectorSettings() {
  const list = find("connector-list"), status = find("connector-settings-status");
  status.textContent = "";
  try {
    const { connections } = await accessRequest("connector-list") as { connections: ConnectorView[] };
    if (!writeKey || find("connector-settings").hidden) return;
    list.replaceChildren();
    if (!connections.length) list.append(element("p", "No MCP connections yet."));
    for (const connection of connections) {
      const row = element("div", undefined, "setting-row"), description = element("div");
      const title = element("strong", connection.label);
      const count = connection.tools.length;
      const detail = element("small", connection.status === "connected" ? "Connected · " + count + (count === 1 ? " tool" : " tools") : fieldLabel(connection.status));
      description.append(title, detail, element("small", connection.endpoint, "connector-address"));
      const actions = element("div", undefined, "provider-toolbar");
      actions.append(modelButton("Reconnect", () => editConnection(connection)));
      if (connection.status !== "disconnected") actions.append(modelButton("Disconnect", async () => {
        try {
          await accessRequest("connector-disconnect", { connection: connection.id });
          await refreshConnectorSettings();
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : "Could not disconnect.";
        }
      }));
      row.append(description, actions);
      list.append(row);
    }
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "Could not load MCP connections.";
  }
}
function editConnection(connection?: ConnectorView) {
  dialogStep(connection?.label ?? "Add MCP connection", "MCP connections");
  connectorSetup(providerBody, async () => { providerDialog.close(); await refreshConnectorSettings(); }, connection, () => providerDialog.close());
}
let providerRevision="";
function renderOutputLimits(settings: PublicModels, board: NonNullable<typeof data.workBoard>) {
  const form = find<HTMLFormElement>("output-limits");
  const limits = settings.outputLimits;
  form.hidden = !limits;
  if (!limits) return;
  const id = find<HTMLInputElement>("output-model"), tokens = find<HTMLInputElement>("output-tokens");
  const save = find<HTMLButtonElement>("output-save"), reset = find<HTMLButtonElement>("output-reset");
  const status = find("output-status");
  const native = (row: {runtime:string}) => row.runtime === "openworker";
  const models = new Set([
    ...(native(settings.lead) ? [settings.lead.model] : []),
    ...Object.values(board.staffing?.managed ?? {}).filter(native).map(row => row.model ?? row.defaultModel),
    ...Object.values(board.staffing?.routes ?? {}).filter(native).map(row => row.model),
    ...Object.entries(board.roleModels ?? {}).filter(([key]) => key.startsWith("openworker/")).map(([,model]) => model),
    ...Object.keys(limits.overrides), ...Object.keys(limits.profile),
    ...settings.providers.filter(p => p.configured).flatMap(p => p.models.map(m => p.id + "/" + m)),
  ].filter((m): m is string => !!m && m.includes("/") && !m.startsWith("chatgpt/")));
  find("output-models").replaceChildren(...Array.from(models, m => new Option(m,m)));
  if (!id.value) id.value = models.values().next().value ?? "";
  id.disabled = !writeKey;
  tokens.max = String(limits.maximum);
  const display = () => {
    const model = id.value.trim(), inherited = limits.profile[model] ?? limits.defaultTokens;
    const valid = model.includes("/") && !model.startsWith("chatgpt/");
    tokens.value = String(limits.overrides[model] ?? inherited);
    tokens.disabled = save.disabled = !writeKey || !valid;
    reset.disabled = !writeKey || limits.overrides[model] === undefined;
    status.textContent = model.startsWith("chatgpt/") ? "ChatGPT plans manage their own output." :
      "Default for this model · " + inherited.toLocaleString() + " tokens";
  };
  id.oninput = display;
  display();
  const change = async (value: number | null) => {
    save.disabled = reset.disabled = true;
    try {
      await updateModels({ action:"output-limit", model:id.value.trim(), tokens:value });
      renderModelSettings();
      status.textContent = value === null ? "Restored default." : "Saved for the next turn.";
    } catch (error) {
      status.textContent = (error as Error).message;
    } finally {
      save.disabled = !writeKey;
      reset.disabled = !writeKey || data.modelSettings?.outputLimits?.overrides[id.value.trim()] === undefined;
    }
  };
  form.onsubmit = event => { event.preventDefault(); void change(tokens.valueAsNumber); };
  reset.onclick = () => { void change(null); };
}

function renderModelSettings(){
  const settings=data.modelSettings;
  if (!settings || !data.workBoard) return;
  const board=data.workBoard;
  const staff=board.staffing,signature=JSON.stringify([settings,board.roleModels,board.roleLimits,staff?.managed,staff?.routes,staff?.types,!!writeKey]);
  if(signature===providerRevision)return;providerRevision=signature;
  renderOutputLimits(settings, board);
  function tab(defaults:boolean){find("connections-pane").hidden=defaults;find("defaults-pane").hidden=!defaults;find("connections-tab").setAttribute("aria-pressed",String(!defaults));find("defaults-tab").setAttribute("aria-pressed",String(defaults));}
  find("connections-tab").onclick=()=>tab(false);find("defaults-tab").onclick=()=>tab(true);
  const search=find<HTMLInputElement>("provider-search"),box=find("provider-connections"),add=find<HTMLButtonElement>("provider-add");
  add.disabled=!writeKey || !!board.sandboxTeam;add.onclick=()=>providerSetup();
  const draw = () => {
    box.replaceChildren();
    function group(title:string,rows:{id:string;name:string;state:string;click?:()=>void}[]){
      rows=rows.filter(r=>r.name.toLowerCase().includes(search.value.trim().toLowerCase()));if(!rows.length)return;
      const grid=element("div",undefined,"provider-cards");box.append(element("h3",title),grid);
      for (const r of rows) {
        const connected = r.state === "Connected" || r.state.startsWith("Signed in") || r.state==="CLI uses API key";
        const interactive = r.click && writeKey && !board.sandboxTeam;
        const card = connected && !interactive ? element("div",undefined,"provider-card") :
          modelButton("",()=>r.click?.(),"provider-card");
        if (card instanceof HTMLButtonElement) card.disabled = !interactive;
        const copy = element("span");
        copy.append(element("strong",r.name),element("small",r.state));
        card.append(providerMark(r.id),copy);
        if (connected) {
          const tick = element("span","✓","account-check");
          tick.setAttribute("aria-hidden","true");
          card.append(tick);
        }
        grid.append(card);
      }
    }
    const azureChoices=settings!.providers.filter(p=>p.cloud==="azure");
    const azure=azureChoices.find(p=>p.configured) ?? azureChoices[0];
    const apiKeys=settings!.providers.filter(p=>!["openrouter-account","chatgpt","ollama","llamacpp","vllm"].includes(p.id)
      && (p.cloud!=="azure" || p===azure));
    group("API keys",apiKeys.map(p=>({
      id:p.id,
      name:p.cloud==="azure"?"Azure / Microsoft Foundry":p.label,
      state:p.configured && p.defaultModel ? "Default · "+modelName(p.defaultModel) : p.configured?"Configured · "+(p.cloud==="azure"
        ? new Set(azureChoices.flatMap(choice=>choice.models)).size : p.models.length)+" listed":"Add key",
      click:p.canSave?()=>providerSetup(p):undefined,
    })));
    group("Accounts & subscriptions",[...(settings!.providers.some(p=>p.id==="chatgpt") ? [{id:"chatgpt",name:"ChatGPT plan · native agents"}] : []),{id:"codex",name:"ChatGPT · Codex"},{id:"claude",name:"Claude Code"},{id:"openrouter-account",name:"OpenRouter account"}].map(a=>({...a,state:a.id==="chatgpt"?"Connected":a.id==="openrouter-account"?(settings!.providers.find(p=>p.id===a.id)?.configured?"Connected":"Sign in with credits"):settings!.vendorLogins[a.id]!,click:a.id==="chatgpt"?undefined:()=>accountSetup(a.id,a.name)})));
    group("Local hardware",(["ollama","llamacpp","vllm"] as const).map(id=>{
      const provider=settings!.providers.find(p=>p.id===id);
      const state = !provider?.configured ? "Connect" : id==="llamacpp" && !provider.verified ? "Configured" : "Connected";
      return {id,name:id==="llamacpp"?"llama.cpp":id==="vllm"?"vLLM":"Ollama",state,
        click:id==="llamacpp"?llamaSetup:()=>localProviderSetup(id)};
    }));
    if(!box.childElementCount)box.append(element("p","No matching providers."));
  };
  search.oninput=draw;draw();
  const role=find<HTMLSelectElement>("default-role"),runtime=find<HTMLSelectElement>("default-runtime"),button=find<HTMLButtonElement>("choose-role-model");
  const selected=role.value,priorRuntime=runtime.value;role.replaceChildren(...["Lead","*",...new Set([...Object.keys(staff?.catalog??{}),...Object.keys(staff?.types??{}),...Object.values(board.roles)])].map(r=>new Option(r==="*"?"Workspace":fieldLabel(r),r)));
  if([...role.options].some(o=>o.value===selected))role.value=selected;
  const selectModel = () => {const lead=role.value==="Lead",previous=lead?settings.lead.model:board.roleModels?.[runtime.value+"/"+role.value] ?? "";
    find("role-model-current").textContent=modelName(previous) || (!lead && role.value!=="*" && board.roleModels?.[runtime.value+"/*"]?"Workspace · "+board.roleModels[runtime.value+"/*"]:"Runtime default");button.disabled=!writeKey || (lead&&!settings!.lead.editable);
    const skills = find<HTMLButtonElement>("choose-role-skills");
    skills.disabled = !writeKey || role.value === "*" || runtime.value !== "openworker";
    skills.onclick = () => { void editRoleSkills(lead ? "lead" : role.value).catch(e => { find("default-feedback").textContent = e.message; }); };
    const tools = find<HTMLButtonElement>("choose-role-tools");
    tools.hidden = !settings!.roleConnectors;
    tools.disabled = skills.disabled;
    tools.onclick = () => { void editRoleTools(lead ? "lead" : role.value).catch(e => { find("default-feedback").textContent = e.message; }); };
    button.onclick=()=>defaultPicker(role.value,runtime.value,previous);};
  function selectRuntime(){const route=staff?.routes[role.value],choices=role.value==="Lead"?[settings!.lead.runtime]:route?[route.runtime]:staff?.runtimes ?? ["openworker"];runtime.replaceChildren(...choices.map(r=>new Option(r,r)));if(choices.includes(priorRuntime))runtime.value=priorRuntime;runtime.disabled=choices.length===1;selectModel();}
  role.onchange=selectRuntime;runtime.onchange=selectModel;selectRuntime();
}
find("add-connector").onclick = () => editConnection();
find("refresh-connectors").onclick = () => void refreshConnectorSettings();

const memoryPanel = leadMemoryPanel(() => writeKey);
const leadPreferenceForm = find<HTMLFormElement>("lead-preferences-form");
const leadPreferenceControls = find<HTMLFieldSetElement>("lead-preferences-fields");
const leadPreferenceOptions = find("lead-preference-options");
const leadPreferencePreview = find("lead-preferences-preview");
const leadPreferenceStatus = find("lead-preferences-status");
const leadPreferenceReload = find<HTMLButtonElement>("lead-preferences-reload");
const leadPreferenceSave = leadPreferenceForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
let leadPreferenceRequest: AbortController | undefined;
let savedLeadPreferences: SavedLeadPreferences | undefined;
let leadPreferenceDraft: LeadPreferences | undefined;

function resetLeadPreferences(): void {
  leadPreferenceRequest?.abort();
  leadPreferenceRequest = undefined;
  savedLeadPreferences = leadPreferenceDraft = undefined;
  leadPreferenceForm.hidden = leadPreferenceReload.hidden = true;
  leadPreferenceStatus.textContent = "";
  leadPreferenceOptions.replaceChildren();
  leadPreferencePreview.replaceChildren();
}

function updateLeadPreferenceSave(): void {
  leadPreferenceControls.disabled = !!leadPreferenceRequest;
  leadPreferenceSave.disabled = !!leadPreferenceRequest || !leadPreferenceReload.hidden ||
    JSON.stringify(savedLeadPreferences?.preferences) === JSON.stringify(leadPreferenceDraft);
}

function renderLeadPreferencePreview(preferences: LeadPreferences): void {
  const sections = leadPreferenceSections(preferences).map(({ heading, body }) => {
    const section = element("section");
    section.append(element("h4", heading), element("p", body));
    return section;
  });
  leadPreferencePreview.replaceChildren(...(sections.length ? sections : [element("p", "No preferences selected.")]));
}

function renderLeadPreferenceOptions(preferences: LeadPreferences): void {
  leadPreferenceOptions.replaceChildren(...leadPreferenceFields.map(({ id, label, presets, example }) => {
    const preference = preferences[id];
    const row = element("div", undefined, "lead-preference-row");
    const include = element("label", undefined, "lead-preference-include");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.checked = preference.enabled;
    checkbox.setAttribute("aria-label", "Include " + label);
    include.append(checkbox, element("span", label));

    const choices = element("fieldset");
    choices.append(element("legend", label + " instructions", "lead-preference-legend"));
    const custom = element("div", undefined, "lead-preference-custom");
    const textarea = element("textarea");
    textarea.setAttribute("aria-label", label + " custom instruction");
    textarea.placeholder = example;
    textarea.maxLength = leadPreferenceMaxLength;
    textarea.required = true;
    textarea.value = preference.custom;
    custom.append(textarea);

    const update = () => {
      choices.disabled = !preference.enabled;
      custom.hidden = textarea.disabled = !preference.enabled || preference.choice !== "custom";
      if (leadPreferenceReload.hidden) leadPreferenceStatus.textContent = "";
      renderLeadPreferencePreview(preferences);
      updateLeadPreferenceSave();
    };
    for (const [index, choice] of leadPreferenceChoices.entries()) {
      const option = element("label", undefined, "lead-preference-choice");
      const radio = element("input");
      radio.type = "radio";
      radio.name = "lead-preference-" + id;
      radio.checked = preference.choice === choice;
      radio.onchange = () => { preference.choice = choice; update(); };
      option.append(radio, element("span", presets[index] ?? "Custom instruction"));
      choices.append(option);
    }
    checkbox.onchange = () => { preference.enabled = checkbox.checked; update(); };
    textarea.oninput = () => { preference.custom = textarea.value; update(); };
    choices.disabled = !preference.enabled;
    custom.hidden = textarea.disabled = !preference.enabled || preference.choice !== "custom";
    choices.append(custom);
    row.append(include, choices);
    return row;
  }));
  renderLeadPreferencePreview(preferences);
}

async function requestLeadPreferences(save = false): Promise<void> {
  if (!writeKey || leadPreferenceRequest) return;
  const controller = new AbortController();
  leadPreferenceRequest = controller;
  leadPreferenceReload.hidden = true;
  leadPreferenceStatus.textContent = save ? "Saving…" : "Loading preferences…";
  updateLeadPreferenceSave();
  try {
    const headers = { "X-OpenWorker-Write": writeKey, "Content-Type": "application/json" };
    const response = await fetch("api/lead-preferences", {
      headers, cache: "no-store", signal: controller.signal,
      ...(save && { method: "POST", body: JSON.stringify({ revision: savedLeadPreferences!.revision, preferences: leadPreferenceDraft }) }),
    });
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) {
      leadPreferenceReload.hidden = save && response.status !== 409;
      throw Error(result.error ?? "Could not load Lead preferences.");
    }
    savedLeadPreferences = result as SavedLeadPreferences;
    if (!save) {
      leadPreferenceDraft = structuredClone(savedLeadPreferences.preferences);
      renderLeadPreferenceOptions(leadPreferenceDraft);
    }
    leadPreferenceForm.hidden = false;
    leadPreferenceStatus.textContent = save ? "Saved for the Lead’s next turn." : "";
  } catch (error) {
    if (controller.signal.aborted) return;
    if (!save) leadPreferenceReload.hidden = false;
    leadPreferenceStatus.textContent = error instanceof Error ? error.message : "Could not load Lead preferences.";
  } finally {
    if (!controller.signal.aborted) {
      leadPreferenceRequest = undefined;
      updateLeadPreferenceSave();
    }
  }
}

leadPreferenceForm.onsubmit = event => {
  event.preventDefault();
  if (!leadPreferenceSave.disabled) void requestLeadPreferences(true);
};
leadPreferenceReload.onclick = () => void requestLeadPreferences();

function renderBoardUpdateSettings(): void {
  const available = new Set<string>();
  if (data.workBoard?.templates) available.add("procedure");
  if (data.workBoard && writeKey) available.add(data.leadMemoryAvailable ? "memory" : "lead");
  if (requestedSettingsPane === "lead" && data.leadMemoryAvailable) requestedSettingsPane = "memory";
  if (data.workBoard && data.modelSettings) available.add("models");
  if (data.workBoard && data.modelSettings?.roleConnectors && writeKey) available.add("connections");
  if (data.approvalSettings || data.workBoard?.staffing?.defaultWorkerApproval || data.workBoard?.updateBatchSeconds !== undefined) available.add("approvals");
  available.add("appearance");
  const pane = requestedSettingsPane && available.has(requestedSettingsPane) ? requestedSettingsPane : [...available][0]!;
  const changed = activeSettingsPane !== pane;
  activeSettingsPane = pane;
  const settings = find("settings-page");
  for (const link of settings.querySelectorAll<HTMLElement>("[data-settings-link]")) {
    link.hidden = !available.has(link.dataset.settingsLink!);
    link.setAttribute("aria-current", link.dataset.settingsLink === pane ? "page" : "false");
  }
  for (const section of settings.querySelectorAll<HTMLElement>("[data-settings-pane]")) section.hidden = section.dataset.settingsPane !== pane;
  if (changed) settings.scrollTop = 0;
  if (!available.has("connections")) find("connector-list").replaceChildren();
  if (pane === "connections" && changed) void refreshConnectorSettings();
  if (pane === "memory" && changed) void memoryPanel.refresh();
  if (pane === "lead" && !savedLeadPreferences && leadPreferenceStatus.textContent === "") void requestLeadPreferences();
  if (pane === "models") renderModelSettings();
  if (pane === "procedure") renderProcedures();
  renderApprovalSettings();
  const current = data.workBoard?.updateBatchSeconds;
  updateSettings.hidden = current === undefined;
  if (current === undefined) return;
  const previous = updateWindow.dataset.saved;
  if (previous === undefined || updateWindow.value === previous) updateWindow.value = String(current);
  updateWindow.dataset.saved = String(current);
  updateWindow.disabled = !writeKey || savingUpdateSettings;
  updateSettings.querySelector("button")!.disabled = updateWindow.disabled;
}

updateSettings.addEventListener("submit", async event=>{
  event.preventDefault();
  if (!writeKey || savingUpdateSettings || !updateWindow.validity.valid) return;
  const seconds = updateWindow.valueAsNumber;
  savingUpdateSettings = true;
  renderBoardUpdateSettings();
  updateStatus.hidden = false;
  updateStatus.textContent = "Saving…";
  try {
    const response = await fetch("api/board-settings", {
      method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey},
      body:JSON.stringify({updateBatchSeconds:seconds}),
    });
    if (!response.ok) throw Error("Board settings were not saved.");
    if (data.workBoard) data.workBoard.updateBatchSeconds = seconds;
    updateStatus.textContent = "Saved.";
  } catch {
    updateStatus.textContent = "Could not save the Board update window. Try again.";
  } finally {
    savingUpdateSettings = false;
    renderBoardUpdateSettings();
  }
});

const newWork = find<HTMLButtonElement>("new-work");
const editor = find<HTMLFormElement>("work-editor");
const editorHome = editor.parentElement!;
const targetSelect = find<HTMLSelectElement>("work-target");
const routeInputs = [...editor.querySelectorAll<HTMLInputElement>("[name=route]")];
const saveWork = find<HTMLButtonElement>("save-work");
const workTitle = find<HTMLInputElement>("work-title");
const editorError = find<HTMLElement>("editor-error");
let editing: { id: string; revision: number } | undefined;
type PendingBoardCommand = { url: string; body: string };
const pendingKey = "openworker.pending." + location.pathname;
let pendingCommand: PendingBoardCommand | undefined;
function rememberCommand(command?: PendingBoardCommand): void {
  pendingCommand = command;
  try {
    if (command) sessionStorage.setItem(pendingKey, JSON.stringify(command));
    else sessionStorage.removeItem(pendingKey);
  } catch { /* Retain the request in memory if tab storage is unavailable. */ }
}
let checkedPending = false;
let sending = false;

const layouts = [...workView.querySelectorAll<HTMLInputElement>("[name=layout]")];
function setLayout(value: string, remember = false): void {
  workView.dataset.layout = value;
  workColumns.tabIndex = value === "board" ? 0 : -1;
  workColumns.setAttribute("role","region");
  workColumns.setAttribute("aria-label",value === "board" ? "Task columns" : "Task list");
  layouts.forEach(input => { input.checked = input.value === value; });
  if (remember) {
    try { document.cookie = "openworker_board_view=" + value + "; Max-Age=31536000; Path=/; SameSite=Strict"; } catch {}
  }
}
// A loopback cookie also survives a facilitator restart on a different ephemeral port.
let initialLayout = "board";
try { if (document.cookie.split("; ").some(c=>c==="openworker_board_view=cozy" || c==="openworker_board_view=list")) initialLayout = "list"; } catch {}
setLayout(initialLayout);
layouts.forEach(input => input.addEventListener("change", () => {
  setLayout(input.value,true);
  renderWork();
}));

const display = find<HTMLDetailsElement>("display-options");
const fieldInputs = [...display.querySelectorAll<HTMLInputElement>("input")];
try {
  const saved = document.cookie.split("; ").find(c=>c.startsWith("openworker_board_fields="));
  if(saved) {
    const names = saved.slice(saved.indexOf("=")+1).split(",");
    fieldInputs.forEach(input=>{input.checked=names.includes(input.value);});
  }
} catch { /* Browser preferences are optional. */ }
function showField(name:string):boolean { return !!fieldInputs.find(input=>input.value===name)?.checked; }
display.onchange=()=>{
  try {document.cookie="openworker_board_fields="+fieldInputs.filter(i=>i.checked).map(i=>i.value).join(",")+"; Max-Age=31536000; Path=/; SameSite=Strict";} catch {}
  workRevision=""; renderWork();
};
document.addEventListener("click",e=>{if(display.open && !display.contains(e.target as Node))display.open=false;});
display.onkeydown=e=>{if(e.key==="Escape"){display.open=false;display.querySelector("summary")?.focus();e.stopPropagation();}};

function workerAvailability(name: string): string {
  if (data.workBoard?.members?.[name]?.online === false) return "Offline";
  return data.tasks.some(t => t.worker === name && ["running","queued","waiting","needs_check"].includes(t.status)) ? "Busy" : "Available";
}

function refreshRouting(): void {
  if (editor.hidden) return;
  const board = data.workBoard!;
  const route = routeInputs.find(input => input.checked)!.value;
  const named = route === "person";
  const needsTarget = named || route === "role";
  const names = named ? Object.keys(board.roles).filter(name=>!board.workerControls?.[name] || board.workerControls[name]!.availability==="active") : board.routingRoles ?? [];
  const options = needsTarget ? names.map(name => [name, named ? name + " · " + workerAvailability(name) : name]) : [];
  const key = JSON.stringify([route, options]);
  if (targetSelect.dataset.options !== key) {
    const previous = targetSelect.value;
    targetSelect.replaceChildren(...options.map(([value,label]) => new Option(label, value)));
    if (options.some(([name]) => name === previous)) targetSelect.value = previous;
    targetSelect.dataset.options = key;
  }
  find("target-field").hidden = !needsTarget;
  const human=route==="human";
  find("note-field").hidden = human || route === "none";
  for (const id of ["work-strategy","mute-channels","work-auto-complete"]) find(id).closest("label")!.hidden=human;
  const busy = data.sessionTrace.turns.some(turn => turn.status === "running" || turn.status === "waiting");
  let message = "Save in Backlog. Nobody is notified.";
  if (human) message="This is your task. Mark it done on the Board when you finish. No agent will start.";
  if (route === "lead") message = busy ? "The Lead is working. Send this card and note at the next steering point, or queue them for its next turn."
    : "Wake the Lead with this card and your note so it can choose a worker.";
  if (route === "role") message = names.length ? "The CLI dispatches to an eligible worker as capacity becomes available." : "This Board has no configured worker roles.";
  if (named) message = !names.length ? "This Board has no registered workers." : workerAvailability(targetSelect.value) === "Available"
    ? "Reserve this card for " + targetSelect.value + " and dispatch when capacity is available."
    : "Wait for " + targetSelect.value + ". The reservation stays with this worker.";
  find("routing-preview").textContent = message;
  saveWork.disabled = sending || (!pendingCommand && needsTarget && !targetSelect.value);
}

function canParent(card:WorkItem) {
  return !card.humanTask && (!card.humanRequest || card.humanRequest.blocking===false) && !card.milestones?.length && card.strategy!=="single" && !card.verifies && !card.closes && card.status!=="done" && card.status!=="cancelled";
}
function openEditor(card?: WorkItem, parentId?:string): void {
  if (!writeKey) return;
  if (!editor.hidden) { (editor.querySelector("input:enabled") as HTMLInputElement | null)?.focus(); return; }
  editor.reset();
  const parents = find<HTMLSelectElement>("work-parent");
  parents.replaceChildren(new Option("None",""), ...(data.workBoard?.items ?? []).filter(canParent)
    .map(item=>new Option(item.id+" · "+item.title,item.id)));
  parents.value=parentId ?? "";
  const strategy = find<HTMLSelectElement>("work-strategy");
  strategy.replaceChildren(...Object.entries(strategies).map(([value,label])=>new Option(label,value)));
  strategy.value = card ? card.strategy ?? "auto" : data.workBoard?.published?.strategy ?? "auto";
  find<HTMLInputElement>("mute-channels").checked=card?.muteChannels ?? false;
  for (const control of editor.querySelectorAll<HTMLInputElement>("input,textarea,select,button")) control.disabled = false;
  pendingCommand = undefined;
  editing = card && { id: card.id, revision: card.revision };
  editorError.hidden = true;
  clearWorkReceipt();
  editor.hidden = false;
  workDetail.hidden = true;
  find("create-fields").hidden = !!card;
  workTitle.required = !card;
  find("editor-title").textContent = card ? "Route " + card.id : "New task";
  saveWork.textContent = card ? "Save routing" : "Create task";
  const route = card?.triage ? "lead" : card?.role && data.workBoard?.routingRoles?.includes(card.role) ? "role" : "none";
  routeInputs.find(input => input.value === route)!.checked = true;
  find<HTMLTextAreaElement>("work-note").value = card?.handoff ?? "";
  refreshRouting();
  if (route === "role") targetSelect.value = card!.role!;
  (card ? routeInputs.find(input => input.checked)! : workTitle).focus();
}

function closeEditor(): void {
  editor.hidden = true;
  editorHome.append(editor);
  rememberCommand();
  workRevision = "";
  renderWork();
}
newWork.onclick = () => openEditor();
find("cancel-edit").onclick = () => { if (!sending) { closeEditor(); (selected==="team"?find("backlog-create"):newWork).focus(); } };
routeInputs.forEach(input => input.addEventListener("change",refreshRouting));
targetSelect.addEventListener("change",refreshRouting);
editor.addEventListener("submit", async event => {
  event.preventDefault();
  if (sending || !writeKey) return;
  if (!pendingCommand) {
    const route = routeInputs.find(input => input.checked)!.value;
    const args = {
      requestId: crypto.randomUUID(), strategy:route==="human" ? undefined : find<HTMLSelectElement>("work-strategy").value, muteChannels:route!=="human" && find<HTMLInputElement>("mute-channels").checked, revision: editing?.revision, route,
      target: route === "role" || route === "person" ? targetSelect.value : undefined,
      title: editing ? undefined : workTitle.value.trim(),
      parentId: editing ? undefined : find<HTMLSelectElement>("work-parent").value || undefined,
      autoCompleteOnSubtasksDone: editing || route==="human" ? undefined : find<HTMLInputElement>("work-auto-complete").checked,
      criteria: editing ? undefined : find<HTMLTextAreaElement>("work-criteria").value.trim(),
      description: editing ? undefined : find<HTMLTextAreaElement>("work-description").value.trim(),
      note: route === "none" || route==="human" ? undefined : find<HTMLTextAreaElement>("work-note").value.trim(),
    };
    rememberCommand({ url: editing ? "api/cards/" + editing.id + "/assign" : "api/cards", body: JSON.stringify(args) });
  }
  const command = pendingCommand!;
  const submittedRoute = location.hash;
  sending = true;
  for (const control of editor.querySelectorAll<HTMLInputElement>("input,textarea,select,button")) control.disabled = true;
  try {
    const res = await fetch(command.url, { method:"POST", headers: { "Content-Type":"application/json", "X-OpenWorker-Write":writeKey }, body:command.body });
    const receipt = await res.json();
    if (!res.ok) {
      rememberCommand();
      if (res.status === 409 && editing && receipt.item?.status === "backlog") {
        editing.revision = receipt.item.revision;
        throw new Error("The card changed. Its current routing is " + assignmentLabel(receipt.item) + ". Review your choice and save again.");
      }
      throw new Error(receipt.error ?? "Could not save the task.");
    }
    if (submittedRoute !== location.hash) {
      rememberCommand();
      return;
    }
    if (selected === "team" && backlogOpen) {
      const submitted = JSON.parse(command.body);
      closeEditor();
      backlogFeedback(submitted.route==="lead" ? receipt.id+" sent to Lead for triage." :
        submitted.route==="human" ? receipt.id+" assigned to you." :
        submitted.route==="person" ? receipt.id+" assigned to "+submitted.target+"." :
        submitted.route==="role" ? receipt.id+" routed to "+submitted.target+"." : receipt.id+" saved in backlog.");
      find("backlog-create").focus();
      return;
    }
    selectedWork = receipt.id;
    clearWorkReceipt();
    receiptNotice = {id:receipt.id,revision:receipt.revision,timer:window.setTimeout(clearWorkReceipt,4500)};
    const status = find("work-receipt");
    status.textContent = (editing ? "Routing saved" : "Task created") + " · " + receipt.id;
    status.hidden = false;
    closeEditor();
    if(receipt.id)go("task/"+receipt.id);
    newWork.focus();
  } catch (error) {
    editorError.hidden = false;
    editorError.textContent = pendingCommand ? "Delivery is unconfirmed. Retry the same request to recover its receipt." : (error as Error).message;
  } finally {
    sending = false;
    for (const control of editor.querySelectorAll<HTMLInputElement>("input,textarea,select,button")) control.disabled = !!pendingCommand;
    saveWork.disabled = false;
    find<HTMLButtonElement>("cancel-edit").disabled = false;
    if (pendingCommand) saveWork.textContent = "Retry request";
    else saveWork.textContent = editing ? "Save routing" : "Create task";
    refreshRouting();
  }
});

function restorePendingCommand(): void {
  if (checkedPending || !writeKey) return;
  checkedPending = true;
  try {
    const saved = sessionStorage.getItem(pendingKey);
    if (!saved) return;
    const command: PendingBoardCommand = JSON.parse(saved);
    const endpoint = /^api\/cards(?:\/(work-[1-9]\d*)\/assign)?$/.exec(command.url);
    if (!endpoint || typeof command.body !== "string") return;
    const args = JSON.parse(command.body);
    if (typeof args.requestId !== "string") return;
    const id = endpoint[1];
    if (selected === "team" && backlogOpen) find("backlog-editor").append(editor);
    openEditor();
    editing = id ? { id, revision: args.revision } : undefined;
    find("editor-title").textContent = id ? "Recover routing for " + id : "Recover task creation";
    find<HTMLInputElement>("mute-channels").checked=args.muteChannels===true;
    workTitle.value = args.title ?? "";
    find<HTMLSelectElement>("work-parent").value=args.parentId ?? "";
    find<HTMLInputElement>("work-auto-complete").checked=!!args.autoCompleteOnSubtasksDone;
    workTitle.required = !id;
    find("create-fields").hidden = !!id;
    find<HTMLTextAreaElement>("work-description").value = args.description ?? "";
    find<HTMLTextAreaElement>("work-criteria").value = args.criteria ?? "";
    find<HTMLTextAreaElement>("work-note").value = args.note ?? "";
    if (args.strategy) find<HTMLSelectElement>("work-strategy").value=String(args.strategy);
    const route = routeInputs.find(input => input.value === args.route);
    if (route) route.checked = true;
    refreshRouting();
    if (args.target) targetSelect.value = args.target;
    pendingCommand = command;
    for (const control of editor.querySelectorAll<HTMLInputElement>("input,textarea,select")) control.disabled = true;
    editorError.hidden = false;
    editorError.textContent = "Recovering the receipt for your previous submission…";
    saveWork.textContent = "Retry request";
    queueMicrotask(() => editor.requestSubmit());
  } catch { /* Ignore an unreadable tab-local draft. */ }
}

function forOperator(item:WorkItem) {
  return item.humanTask && item.status==="assigned" || !!item.humanRequest;
}
let operatorOnly=false;
const operatorFilter=find<HTMLButtonElement>("for-operator");
operatorFilter.onclick=()=>{operatorOnly=!operatorOnly;workRevision="";renderWork();};

function assignmentLabel(item: WorkItem): string {
  if (item.humanTask) return writeKey ? "You" : "Local operator";
  return item.assignee ?? "Unassigned";
}

function operatorLabel(item:WorkItem) {
  if (item.humanRequest?.kind==="review") return writeKey ? "Waiting for your review" : "Waiting for operator review";
  if (item.humanRequest?.blocking===false) return "Optional question";
  if (item.humanRequest) return writeKey ? "Waiting for your answer" : "Waiting for operator input";
  if (item.humanTask && item.status==="assigned") return writeKey ? "Your task" : "Operator task";
  if (item.triage) return "Awaiting Lead assignment";
  return undefined;
}

function subtaskProgress(card: WorkItem) {
  const children=card.subtasks ?? [];
  const done=children.filter(child=>child.status==="done").length;
  const indicator=element("span",undefined,"subtask-progress");
  const bar=element("progress");
  bar.max=children.length;
  bar.value=done;
  bar.setAttribute("aria-label","Completed subtasks");
  indicator.append(bar, done+"/"+children.length);
  return indicator;
}

// Preserve the user's choice across Board refreshes until the group changes completion state.
const subtaskViews=new Map<string,{complete:boolean; expanded:boolean; all:boolean}>();
function taskRelationships(card:WorkItem, items:WorkItem[]) {
  const section=element("section",undefined,"subtasks");
  const heading=element("header");
  const children=items.filter(item=>item.parentId===card.id);
  const panel=element("div");
  panel.id="subtasks-"+card.id;
  if (children.length) {
    const complete=children.every(child=>child.status==="done");
    const saved=subtaskViews.get(card.id);
    const state=saved?.complete===complete ? saved : {complete,expanded:!complete,all:false};
    subtaskViews.set(card.id,state);
    const title=element("h3");
    const toggle=element("button","Subtasks","subtask-toggle");
    toggle.id="toggle-"+panel.id;
    toggle.setAttribute("aria-controls",panel.id);
    toggle.append(subtaskProgress(card));
    title.append(toggle);
    heading.append(title);
    const rows=children.map(child=>{
      const row=routeLink("","task/"+child.id,"subtask-row");
      row.append(element("small",child.id),element("span",child.title),element("small",workLabels[child.status]));
      return row;
    });
    panel.append(...rows);
    const more=element("button",undefined,"subtask-more");
    more.id="more-"+panel.id;
    const limit=3;
    if(rows.length>limit)panel.append(more);
    const update=()=>{
      panel.hidden=!state.expanded;
      toggle.setAttribute("aria-expanded",String(state.expanded));
      rows.forEach((row,index)=>{row.hidden=!state.all && index>=limit;});
      more.textContent=state.all ? "Show fewer" : "Show all "+rows.length+" subtasks";
      more.setAttribute("aria-expanded",String(state.all));
    };
    toggle.onclick=()=>{state.expanded=!state.expanded;update();};
    more.onclick=()=>{state.all=!state.all;update();};
    update();
  }
  if (writeKey && canParent(card)) {
    const add=element("button","＋ Add subtask","task-action");
    add.onclick=()=>openEditor(undefined,card.id);
    heading.append(add);
  }
  section.append(heading,panel);
  if (card.status!=="done" && card.status!=="cancelled" && (children.length || card.autoCompleteOnSubtasksDone)) {
    const label=element("label"), toggle=element("input");
    toggle.type="checkbox";
    toggle.checked=!!card.autoCompleteOnSubtasksDone;
    toggle.disabled=!writeKey || !canParent(card);
    label.append(toggle,"Mark Done once all subtasks are Done");
    const hint=element("small",card.subtaskGroup || !children.length
      ? "Leave unchecked for the Lead to review the combined result." : "This task also needs its own review and integration.");
    panel.append(label,hint);
    toggle.onchange=async()=>{
      if (!writeKey) return;
      toggle.disabled=true;
      try {
        const response=await fetch("api/cards/"+card.id+"/completion",{method:"POST",
          headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey},
          body:JSON.stringify({revision:card.revision,requestId:crypto.randomUUID(),autoCompleteOnSubtasksDone:toggle.checked})});
        if (!response.ok) throw Error((await response.json()).error);
        await refresh(false);
      } catch(error) {
        toggle.checked=!!card.autoCompleteOnSubtasksDone;
        toggle.disabled=!writeKey;
        hint.setAttribute("role","alert");
        hint.textContent=(error as Error).message || "Could not save completion settings.";
      }
    };
  }
  return section;
}

function workCard(item: WorkItem, list: boolean): HTMLButtonElement {
  const button = element("button", undefined, "work-card");
  button.type = "button";
  button.dataset.work = item.id;
  button.setAttribute("aria-pressed", String(item.id === selectedWork));
  if (showField("id")) button.append(element("span",item.id,"task-id"));
  if (list) {
    const status = element("span",undefined,"work-dot");
    status.title = workLabels[item.status];
    status.setAttribute("role","img");
    status.setAttribute("aria-label",workLabels[item.status]);
    button.append(status);
  }
  const title=element("strong",item.title);
  if(data.workBoard?.videos?.some(video=>video.card===item.id)){
    const badge=element("span"," ▷","video-indicator");
    badge.title="Includes video";badge.setAttribute("aria-label","Includes video");title.append(badge);
  }
  button.append(title);
  const attention=operatorLabel(item);
  if (item.subtasks?.length) button.append(subtaskProgress(item));
  if (item.milestones?.length) button.append(element("small",milestoneCount(item),"task-id"));
  if (item.parentId && !list) button.append(element("span","↳ "+item.parentId,"task-id"));
  const meta = element("span", undefined, "card-meta");
  const agentRole = !list && item.assignee ? data.workBoard?.roles[item.assignee] : undefined;
  const role = showField("role") ? item.role ?? agentRole : undefined;
  if (list) {
    if (attention) button.append(element("span",attention,"operator-label"));
    if (showField("owner") && !item.subtaskGroup) {
      const owner = element("span",assignmentLabel(item),"owner-pill");
      owner.dataset.initial = (item.assignee ?? "–").charAt(0).toUpperCase();
      owner.title = assignmentLabel(item);
      meta.append(owner);
    }
    if (role) meta.append(element("span",role,"role-pill"));
  } else {
    const owner = showField("owner") && !item.subtaskGroup ? assignmentLabel(item) : undefined;
    if (role || owner) {
      const pill = element("span", undefined, "agent-pill");
      if (item.assignee || role) {
        const icon = element("span", undefined, "robot-icon");
        icon.setAttribute("aria-hidden","true");
        icon.innerHTML = item.humanTask
          ? '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="5" r="3"/><path d="M2 15a6 5 0 0 1 12 0"/></svg>'
          : '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true"><path d="M8 2v2M2 8H1m14 0h-1"/><rect x="2.5" y="4.5" width="11" height="8.5" rx="2.4"/><path d="M5.7 8v1m4.6-1v1"/></svg>';
        pill.append(icon);
      }
      if (role) pill.append(element("span",role,"agent-role"));
      if (role && owner) pill.append(document.createTextNode(" "));
      if (owner) pill.append(element("span",owner,"agent-name"));
      pill.title = [role,owner].filter(Boolean).join(" · ");
      meta.append(pill);
    }
  }
  if (meta.childElementCount) button.append(meta);
  if (!list && attention) button.append(element("span",attention,"operator-label"));
  const usage=data.workBoard?.telemetry?.byCard[item.id];
  const exact=usage?.measured ? (usage.implementation+usage.review).toLocaleString()+" tokens"+(usage.partial?" · partial":"") : "";
  if (showField("usage") && exact && usage) {
    const compact=new Intl.NumberFormat(undefined,{notation:"compact",maximumFractionDigits:1}).format(usage.implementation+usage.review);
    button.dataset.usage=exact;
    const value=element("small",undefined,"usage-cell");
    value.append(element("span",compact+" tok"+(usage.partial?"*":""),"short-usage"),element("span",exact,"exact-usage"));
    value.title=exact;
    value.setAttribute("aria-label",exact);
    button.append(value);
  }
  button.title=[item.title,workLabels[item.status],showField("owner") && !item.subtaskGroup && assignmentLabel(item),attention,showField("role") && item.role,button.dataset.usage].filter(Boolean).join(" · ");
  return button;
}



const expandedDescriptions = new Set<string>();
let descriptionObserver: ResizeObserver | undefined;

function ticketDescription(card: WorkItem, board: TicketBoard): HTMLElement {
  const section = element("section", undefined, "ticket-description");
  const body = ticketMarkdown(card.description, {card:card.id, board});
  body.id = "description-" + card.id;
  const button = element("button", undefined, "ticket-description-toggle");
  button.id = "description-toggle-" + card.id;
  button.type = "button";
  button.setAttribute("aria-controls", body.id);
  const update = () => {
    const expanded = expandedDescriptions.has(card.id);
    body.classList.toggle("description-preview", !expanded);
    button.setAttribute("aria-expanded", String(expanded));
    button.textContent = expanded ? "Less" : "More…";
    const previewHeight = 6 * parseFloat(getComputedStyle(body).lineHeight);
    button.hidden = body.scrollHeight <= previewHeight + 1;
    const bottom = body.getBoundingClientRect().bottom;
    for (const link of body.querySelectorAll("a")) {
      link.tabIndex = !expanded && link.getBoundingClientRect().bottom > bottom + 1 ? -1 : 0;
    }
  };
  button.onclick = () => {
    if (expandedDescriptions.has(card.id)) expandedDescriptions.delete(card.id);
    else expandedDescriptions.add(card.id);
    update();
  };
  body.classList.toggle("description-preview", !expandedDescriptions.has(card.id));
  button.hidden = true;
  section.append(element("h3", "Description"), body, button);
  descriptionObserver = new ResizeObserver(update);
  descriptionObserver.observe(body);
  // Height of the text can change without changing the clipped container.
  for (const child of body.children) descriptionObserver.observe(child);
  return section;
}

const collapsedGroups = new Set<string>();

function renderWorkGroups(items: WorkItem[], list: boolean): HTMLElement[] {
  const groups: HTMLElement[] = [];
  for (const stage of workStages) {
    const statuses = list ? stage.statuses.map(status => [status]) : [stage.statuses];
    for (const group of statuses) {
      const cards = items.filter(item => group.includes(item.status));
      if ((list || operatorOnly) && !cards.length) continue;
      const column = element(list ? "details" : "section",undefined,"work-column");
      column.dataset.stage = stage.name;
      const key = group[0]!;
      column.dataset.status = key;
      const heading = element(list ? "summary" : "h2");
      if (column instanceof HTMLDetailsElement) {
        column.open = !collapsedGroups.has(key);
        column.ontoggle = () => {
          if (!column.isConnected) return;
          if (column.open) collapsedGroups.delete(key);
          else collapsedGroups.add(key);
        };
      }
      const dot = element("span",undefined,"work-dot");
      dot.setAttribute("aria-hidden","true");
      heading.append(dot,document.createTextNode(list ? workLabels[key] : stage.title),element("span",String(cards.length),"count"));
      column.append(heading,...cards.map(card=>workCard(card,list)));
      groups.push(column);
    }
  }
  if (!groups.length) groups.push(element("p","No tasks yet.","empty"));
  return groups;
}

function videoFigure(clip:VideoAttachment & {agent?:string;revision?:string}){
  const figure=element("figure",undefined,"evidence-figure");
  const player=element("video");
  player.controls=true;player.playsInline=true;player.preload="none";
  player.src="videos/"+clip.id+".mp4";player.poster="videos/"+clip.id+".png";
  player.setAttribute("aria-label",clip.caption);
  figure.append(player,element("figcaption",[clip.caption,Math.round(clip.seconds)+"s",clip.agent,clip.revision?.slice(0,8)].filter(Boolean).join(" · ")));
  return figure;
}
function screenshotFigure(image:{id:string;caption:string;agent?:string;revision?:string}, scope?: TicketTextScope){
  const figure = element("figure", undefined, "evidence-figure");
  const path = "images/" + image.id + ".png";
  const link = scope ? ticketImageLink({path,caption:image.caption},scope.card,scope.board) : openImageLink(path,image.caption);
  figure.append(link, element("figcaption", [image.caption,image.agent,image.revision?.slice(0,8)].filter(Boolean).join(" · ")));
  return figure;
}

function openImageLink(path: string, caption: string): HTMLAnchorElement {
  const link = element("a");
  link.href = path;
  link.target = "_blank";
  link.rel = "noopener";
  link.setAttribute("aria-label", "Open full-size image of " + caption);
  const image = element("img");
  image.src = link.href;
  image.alt = caption;
  image.loading = "lazy";
  link.append(image);
  return link;
}

type TicketBoard = NonNullable<SessionViewSnapshot["workBoard"]>;
type TicketImage = {path:string; caption:string};

function ticketImages(card: string, board: TicketBoard): TicketImage[] {
  const screenshots = (board.screenshots ?? []).filter(image => image.card === card)
    .map(image => ({path:"images/" + image.id + ".png", caption:image.caption}));
  const uploads = (board.artifacts ?? []).filter(file => file.card === card && file.mediaType.startsWith("image/"))
    .map(file => ({path:"artifacts/" + file.id, caption:file.caption}));
  return [...screenshots, ...uploads];
}

const ticketGallery = find<HTMLDialogElement>("ticket-gallery");
const galleryImage = find<HTMLImageElement>("ticket-gallery-image");
const galleryOriginal = find<HTMLAnchorElement>("ticket-gallery-open");
const galleryCount = find("ticket-gallery-count");
const galleryCaption = find("ticket-gallery-caption");
const galleryPrevious = find<HTMLButtonElement>("ticket-gallery-prev");
const galleryNext = find<HTMLButtonElement>("ticket-gallery-next");
let galleryItems: TicketImage[] = [];
let galleryIndex = 0;
let galleryTrigger: HTMLAnchorElement | undefined;

function showGalleryImage(index: number): void {
  const item = galleryItems[index];
  if (!item) return;
  galleryIndex = index;
  galleryImage.src = item.path;
  galleryImage.alt = item.caption;
  galleryOriginal.href = item.path;
  galleryCaption.textContent = item.caption;
  galleryCount.textContent = galleryItems.length > 1 ? (index + 1) + " / " + galleryItems.length : "";
  galleryPrevious.hidden = galleryNext.hidden = galleryItems.length < 2;
  galleryPrevious.disabled = index === 0;
  galleryNext.disabled = index === galleryItems.length - 1;
}

const galleryClose = find<HTMLButtonElement>("ticket-gallery-close");
galleryClose.onclick = () => ticketGallery.close();
galleryPrevious.onclick = () => showGalleryImage(galleryIndex - 1);
galleryNext.onclick = () => showGalleryImage(galleryIndex + 1);
ticketGallery.onkeydown = event => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  showGalleryImage(galleryIndex + (event.key === "ArrowRight" ? 1 : -1));
};
ticketGallery.addEventListener("close", () => {
  galleryImage.removeAttribute("src");
  const trigger = galleryTrigger?.isConnected ? galleryTrigger
    : [...workDetail.querySelectorAll<HTMLAnchorElement>("a[data-ticket-image]")]
      .find(link => link.href === galleryTrigger?.href && link.getClientRects().length);
  trigger?.focus({preventScroll:true});
  galleryTrigger = undefined;
});

function ticketImageLink(image: TicketImage, card: string, board: TicketBoard): HTMLAnchorElement {
  const link = openImageLink(image.path, image.caption);
  link.dataset.ticketImage = image.path;
  link.setAttribute("aria-label", "View " + image.caption + " in gallery");
  link.onclick = event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    galleryItems = ticketImages(card, board);
    const index = galleryItems.findIndex(item => item.path === image.path);
    if (index < 0) return;
    galleryTrigger = link;
    showGalleryImage(index);
    ticketGallery.showModal();
    galleryClose.focus();
  };
  return link;
}

function activityThumbnail(image: TicketImage, card: string, board: TicketBoard): HTMLAnchorElement {
  const link = ticketImageLink(image, card, board);
  link.classList.add("ticket-activity-thumbnail");
  return link;
}

function localPreviewLink(title:string,url:string) {
  const link=element("a",title);
  link.href=url;
  link.target="_blank";
  link.rel="noopener noreferrer";
  return link;
}

function artifactLink(artifact: TicketArtifact, title = artifact.caption, download=false): HTMLAnchorElement {
  if(!download && (artifact.previewUrl || artifact.mediaType.startsWith("image/") ||
      /\.(md|txt|json|csv|log|css|js|ts)$/i.test(artifact.filename)))
    return routeLink(title,"artifact/"+artifact.id+"/"+artifact.card);
  const link = element("a", title);
  link.href = "artifacts/" + artifact.id;
  link.download = artifact.filename;
  return link;
}

function artifactResource(artifact: TicketArtifact, board: TicketBoard): HTMLElement {
  if(artifact.previewUrl){
    const row=element("div",undefined,"operator-actions");
    row.append(artifactLink(artifact),artifactLink(artifact,"Download HTML",true));
    return row;
  }
  if (!artifact.mediaType.startsWith("image/")) return artifactLink(artifact);
  const figure = element("figure", undefined, "evidence-figure");
  const link = ticketImageLink({path:"artifacts/" + artifact.id,caption:artifact.caption},artifact.card,board);
  figure.append(link, artifactLink(artifact));
  return figure;
}

type TicketTextScope = {card:string; board:TicketBoard};

function appendTicketInline(target: HTMLElement, text: string, scope?: TicketTextScope): void {
  const markup = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|!?\[[^\]\n]+\]\\?\(artifact:[^\s)\\]+\\?\))/g;
  for (const token of text.split(markup)) {
    if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      target.append(element("code", token.slice(1,-1)));
    } else if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      const strong = element("strong");
      appendTicketInline(strong, token.slice(2,-2), scope);
      target.append(strong);
    } else if (token.startsWith("*") && token.endsWith("*") && token.length > 2) {
      const emphasis = element("em");
      appendTicketInline(emphasis, token.slice(1,-1), scope);
      target.append(emphasis);
    } else {
      const ref = /^(!?)\[([^\]\n]+)\]\\?\(artifact:([^\s)\\]+)\\?\)$/.exec(token);
      if (ref && scope) {
        const [,inline,label,id] = ref;
        const {card,board} = scope;
        const paths = ["artifacts/" + id, "images/" + id!.replace(/^art_/,"") + ".png"];
        const image = ticketImages(card, board).find(item => paths.includes(item.path));
        const file = board.artifacts?.find(item => item.card === card && item.id === id);
        const clip = board.videos?.find(item => item.card === card && item.id === id!.replace(/^art_/,""));
        if (image && inline) {
          const figure = element("span", undefined, "ticket-inline-image");
          figure.append(ticketImageLink({...image,caption:label!}, card, board), element("span",label));
          target.append(figure);
        } else if (file || image || clip) {
          const link = file ? artifactLink(file,label) : element("a",label);
          if (!file) link.href = image?.path ?? "videos/" + clip!.id + ".mp4";
          target.append(link);
        } else {
          target.append(element("span", label + " (attachment unavailable)", "ticket-missing-artifact"));
        }
      } else appendChatLinks(target, token);
    }
  }
}

function ticketMarkdown(text: string, scope?: TicketTextScope): HTMLElement {
  const body = element("div", undefined, "ticket-markdown");
  let list: HTMLUListElement | HTMLOListElement | undefined;
  let paragraph: HTMLParagraphElement | undefined;
  let code: HTMLElement | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (code) {
      if (/^\s*```\s*$/.test(line)) code = undefined;
      else code.append(document.createTextNode((code.textContent ? "\n" : "") + line));
      continue;
    }
    if (!line.trim() || /^\s*```[\w+-]*\s*$/.test(line)) {
      paragraph = list = undefined;
      if (line.trim()) {
        const pre = element("pre");
        code = element("code");
        pre.append(code);
        body.append(pre);
      }
      continue;
    }
    const heading = /^\s*#{1,6}\s+(.+)$/.exec(line);
    const bullet = /^\s*([-*+]|\d+\.)\s+/.exec(line);
    if (heading) {
      paragraph = list = undefined;
      const title = element("h4");
      appendTicketInline(title, heading[1]!, scope);
      body.append(title);
    } else if (bullet) {
      paragraph = undefined;
      const tag = /^\d/.test(bullet[1]!) ? "ol" : "ul";
      if (!list || list.localName !== tag) {
        list = element(tag);
        if (list instanceof HTMLOListElement) list.start = parseInt(bullet[1]!,10);
        body.append(list);
      }
      const item = element("li");
      appendTicketInline(item, line.slice(bullet[0].length), scope);
      list.append(item);
    } else {
      list = undefined;
      if (!paragraph) {
        paragraph = element("p");
        body.append(paragraph);
      } else paragraph.append(document.createTextNode("\n"));
      appendTicketInline(paragraph, line, scope);
    }
  }
  return body;
}

function ticketArtifactText(text: string, card: string, board: TicketBoard): HTMLElement {
  return ticketMarkdown(text, {card,board});
}

const reportLabels = {
  ready_for_review: "Ready for review", verification_passed: "Verification passed",
  implementation_changes_required: "Implementation changes required", blocked: "Blocked",
};

function ticketReport(report: NonNullable<WorkItem["report"]>, card: string, board: NonNullable<SessionViewSnapshot["workBoard"]>, showSummary = true): HTMLElement {
  const body = element("div", undefined, "ticket-report");
  const verdict = report.verdict ? reportLabels[report.verdict] : undefined;
  body.append(element("strong", [verdict, showSummary ? report.summary : undefined].filter(Boolean).join(" · ") || "Worker report"));
  const text = report.summary ? report.details : report.evidence;
  if (text) body.append(ticketArtifactText(text, card, board));
  if (report.git || report.commit) {
    const technical = element("details");
    const summary = element("summary", undefined, "ticket-disclosure");
    summary.append(element("span", "Git details"));
    technical.append(summary);
    if (report.git) technical.append(element("p", report.git.repository + " · " + report.git.branch));
    if (report.commit) technical.append(element("p", report.commit));
    body.append(technical);
  }
  return body;
}
function deliveryReference(value: string, label: string, sha = false) {
  const group = element("div", undefined, "delivery-ref");
  const code = element("code", sha ? value.slice(0, 8) : value);
  code.title = value;
  const button = element("button", undefined, "delivery-copy");
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.innerHTML = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><g><rect x="7" y="7" width="10" height="11" rx="2"/><path d="M4 14H3a1 1 0 0 1-1-1V4a2 2 0 0 1 2-2h8a1 1 0 0 1 1 1v2"/></g><path d="m3 10 5 5 9-10"/></svg>';
  const message = element("span", undefined, "delivery-feedback");
  message.setAttribute("role", "status");
  let timer: number;
  button.onclick = async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(value);
      button.classList.add("copied");
      button.title = message.textContent = "Copied";
      timer = window.setTimeout(() => {
        button.title = label;
        button.classList.remove("copied");
        message.textContent = "";
      }, 1500);
    } catch {
      // Clipboard access can be unavailable on a self-hosted HTTP Board.
      button.classList.remove("copied");
      button.title = label;
      code.textContent = value;
      message.textContent = "Select the full value to copy it manually.";
    }
  };
  group.append(code, button, message);
  return group;
}

function ticketDelivery(card: WorkItem, board: TicketBoard): HTMLElement[] {
  const list = element("dl", undefined, "ticket-delivery");
  function row(label: string, value: string | HTMLElement) {
    const line = element("div"), body = element("dd");
    body.append(value);
    line.append(element("dt", label), body);
    list.append(line);
    return body;
  }
  const submitted = card.submission?.commit ?? card.pushed?.commit;
  if (submitted) row("Submitted commit", deliveryReference(submitted, "Copy commit SHA", true));
  if (card.verification?.commit)
    row("Review target commit", deliveryReference(card.verification.commit, "Copy review target SHA", true));
  const checkout = (observed: { head: string; dirty: boolean }) =>
    "Observed HEAD " + observed.head + " · " + (observed.dirty ? "Working changes present" : "Clean checkout");
  if (card.verification?.observed) row("Workspace at review completion", checkout(card.verification.observed));
  if (card.integrated) {
    row("Integrated into", deliveryReference(card.integrated.branch, "Copy branch name"));
    if (card.integrated.commit !== submitted)
      row("Integrated commit", deliveryReference(card.integrated.commit, "Copy integrated SHA", true));
  }

  const report = card.report;
  const current = card.reviews?.filter(review => review.current) ?? [];
  const evidence = card.procedure?.reviewer === "Implementer evidence" && submitted &&
    report?.commit === submitted && report.verdict === "ready_for_review" &&
    (report.details || (card.assignmentRef && card.discussion?.some(c => c.actor === card.assignee && c.assignmentRef === card.assignmentRef)));
  if (report || submitted || current.length) {
    const label = current.length ? "Accepted review" : evidence ? "Implementer evidence" :
      report?.verdict && report.verdict !== "ready_for_review" ? reportLabels[report.verdict] :
      submitted ? "No accepted review for this commit." : "Worker report";
    const value = row(submitted || card.verifies || current.length ? "Verification" : "Worker result", element("span", label));
    if (report) {
      const panel = ticketReport(report, card.id, board);
      panel.id = "delivery-report-" + card.id;
      const button = element("button", undefined, "delivery-toggle");
      button.type = "button";
      button.setAttribute("aria-controls", panel.id);
      const show = (open: boolean) => {
        panel.hidden = !open;
        button.setAttribute("aria-expanded", String(open));
        button.textContent = open ? "Hide report" : "View report";
      };
      show(workDetail.querySelector("#" + CSS.escape(panel.id) + ":not([hidden])") !== null);
      button.onclick = () => show(panel.hidden);
      value.append(button, panel);
    }
  }
  if (!report && card.result) row(card.humanTask ? "Completion note" : "Result", ticketMarkdown(card.result, {card:card.id, board}));
  for (const review of card.reviews ?? []) {
    const kind = !review.builder ? "Reviewed" : review.builder === review.reviewer ? "Self-reviewed" : "Independently reviewed";
    row(review.current ? kind : "Prior review", [review.card, review.reviewer, review.commit && "Target " + review.commit,
      review.observed && checkout(review.observed)].filter(Boolean).join(" · "));
  }
  const decision = card.decisions?.at(-1);
  if (decision) row("Decision", decision.outcome === "accept" ? "Accepted by Lead" : "Reopened by Lead");
  return list.childElementCount ? [element("h3", "Delivery"), list] : [];
}

function denialSection(card:WorkItem, board:NonNullable<SessionViewSnapshot["workBoard"]>) {
  const watch=board.denialWatches?.[card.id];
  const section=element("section",undefined,"denial-watch");
  section.setAttribute("aria-label","OpenShell denials");
  const header=element("div",undefined,"denial-heading");
  header.append(element("h3","OpenShell denials"));
  section.append(header);
  const feedback=element("p",undefined,"denial-meta");
  const state=watch?.status;
  const time=(ts:number)=>new Date(ts).toLocaleTimeString();
  if (writeKey && !["done","cancelled"].includes(card.status)) {
    const button=element("button",watch?.enabled ? "Stop watching" : "Watch OpenShell denials","task-action");
    header.append(button);
    button.onclick=async()=>{
      button.disabled=true;
      try {
        const response=await fetch("api/cards/"+card.id+"/denial-watch",{method:"POST",
          headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},body:JSON.stringify({enabled:!watch?.enabled})});
        if(!response.ok)throw Error((await response.json()).error || "Could not change the watch.");
        await refresh();
      } catch(error){feedback.textContent=String(error);button.disabled=false;}
    };
  }
  feedback.textContent=state==="waiting" ? "Waiting for a sandbox assignment." :
    state==="listening" ? "Listening to sandbox denials · Watch started "+time(watch!.started) :
    state==="connecting" ? "Connecting to the sandbox…" :
    state==="interrupted" ? "Stream interrupted · Reconnecting…" :
    state==="stopped" ? "Watch stopped." : "Watch this ticket’s sandbox from the time you start.";
  section.append(feedback);
  if(watch?.saveFailed)section.append(element("p","Recent events could not be saved to disk.","denial-meta"));
  if(watch?.gap)section.append(element("p","Coverage gap at "+time(watch.gap)+". Events may be missing.","denial-meta"));
  if(watch?.events.length){
    const list=element("ul",undefined,"denial-events");
    for(const event of [...watch.events].reverse()){
      const row=element("li"), title=event.reason==="policy_dns_ineligible" ? "DNS lookup denied" : event.action.startsWith("NET:") ? "Network access denied" :
        event.action.startsWith("HTTP:") ? "HTTP request denied" : "Access denied";
      row.append(element("strong",title),element("time",time(event.at)));
      if(event.subject)row.append(element("code",event.subject));
      if(event.reason){
        const known:Record<string,string>={transparent_tcp_policy_denied:"Sandbox policy blocked the TCP connection.",policy_dns_ineligible:"Sandbox policy did not allow this hostname."};
        row.append(element("span",known[event.reason] ?? event.reason.replaceAll("_"," "),"denial-meta"));
      }
      row.append(element("small","Observed in "+event.sandbox+" · Attempt "+event.attempt+(event.count>1 ? " · "+event.count+" occurrences" : ""),"denial-meta"));
      list.append(row);
    }
    section.append(list);
  }else if(state==="listening")section.append(element("p","No denials observed yet.","denial-meta"));
  return section;
}

function milestoneCount(card:WorkItem) {
  const steps = card.milestones ?? [];
  return steps.filter(m=>m.completedAt).length+" of "+steps.length+" milestones complete";
}

function milestonePanel(card:WorkItem) {
  const steps = card.milestones;
  if (!steps?.length) return [];
  const list = element("ol",undefined,"milestone-list");
  const active = steps.find(m=>!m.completedAt);
  const external = card.execution && (card.execution.runtime!=="openworker" || card.execution.source==="joined" || card.runtimeManagedContext);
  const policy = card.procedure?.compactPolicy ?? "auto";
  for (const step of steps) {
    const row = element("li");
    const status = step.completedAt ? "Completed" : step===active ? "Current" : "Upcoming";
    const heading = element("strong",step.id+" · "+step.title);
    row.append(heading,element("small",status),element("p",step.criteria));
    if (step.compacted==="compacted") row.append(element("small","Context compacted"));
    if (step.progress) row.append(element("p",step.progress));
    if (step.evidence) row.append(element("p",step.evidence));
    for (const sha of step.commits ?? []) {
      const repository=card.pushed?.repository;
      if (repository && /^[a-z0-9_-]+\/[a-z0-9_-][a-z0-9_.-]*$/i.test(repository) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
        const link=element("a",sha.slice(0,12));
        link.href="https://github.com/"+repository+"/commit/"+sha;
        link.title=sha;
        link.rel="noreferrer";
        link.target="_blank";
        row.append(link);
      } else row.append(element("code",sha));
    }
    if (!external && !step.completedAt && step!==steps.at(-1) && (policy==="every" || policy==="selected" && step.compactAfter))
      row.append(element("small","Compact after this step"));
    list.append(row);
  }
  const panel:HTMLElement[] = [element("h3",milestoneCount(card))];
  if (external && card.execution) panel.push(element("p","Context compaction is managed by "+(runtimeNames[card.execution.runtime] ?? card.execution.runtime)+"."));
  return [...panel,list];
}
const ticketTabs = ["Milestones", "Acceptance", "Activity", "Resources"] as const;
type TicketTab = typeof ticketTabs[number];
const ticketTabChoices = new Map<string, TicketTab>();

function ticketDetailTabs(
  cardId: string,
  content: Record<TicketTab, HTMLElement[]>,
  resourceCount: number,
): HTMLElement {
  const section = element("div", undefined, "ticket-tabs");
  const list = element("div", undefined, "ticket-tab-list");
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", "Ticket details");
  section.append(list);
  const key = "openworker.ticket-tab." + location.pathname + "/" + cardId;
  let selected = ticketTabChoices.get(cardId);
  if (!selected) {
    try { selected = ticketTabs.find(tab => tab === localStorage.getItem(key)); }
    catch { /* Keep the in-memory selection when storage is unavailable. */ }
  }
  const tabs = ticketTabs.filter(label=>label!=="Milestones" || content.Milestones.length).map(label => {
    const suffix = cardId + "-" + label.toLowerCase();
    const button = element("button", label, "ticket-tab");
    button.type = "button";
    button.id = "ticket-tab-" + suffix;
    button.setAttribute("role", "tab");
    if (label === "Resources" && resourceCount) {
      button.append(element("span", String(resourceCount), "ticket-tab-count"));
      button.setAttribute("aria-label", "Resources (" + resourceCount + ")");
    }
    const panel = element("section", undefined, "ticket-tab-panel");
    panel.id = "ticket-panel-" + suffix;
    panel.tabIndex = 0;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", button.id);
    button.setAttribute("aria-controls", panel.id);
    panel.append(...content[label]);
    list.append(button);
    section.append(panel);
    return { label, button, panel };
  });
  const activate = (label: TicketTab) => {
    for (const tab of tabs) {
      const active = tab.label === label;
      tab.button.setAttribute("aria-selected", String(active));
      tab.button.tabIndex = active ? 0 : -1;
      tab.panel.hidden = !active;
      if (!active) for (const video of tab.panel.querySelectorAll("video")) video.pause();
    }
  };
  const choose = (label: TicketTab) => {
    ticketTabChoices.set(cardId, label);
    try { localStorage.setItem(key, label); }
    catch { /* Tab switching still works without storage. */ }
    activate(label);
  };
  for (const [index, tab] of tabs.entries()) {
    tab.button.onclick = () => choose(tab.label);
    tab.button.onkeydown = event => {
      let next: number;
      switch (event.key) {
        case "ArrowLeft": next = (index + tabs.length - 1) % tabs.length; break;
        case "ArrowRight": next = (index + 1) % tabs.length; break;
        case "Home": next = 0; break;
        case "End": next = tabs.length - 1; break;
        default: return;
      }
      event.preventDefault();
      const target = tabs[next]!;
      choose(target.label);
      target.button.focus();
    };
  }
  activate(selected && tabs.some(t=>t.label===selected) ? selected : tabs[0]!.label);
  return section;
}

function ticketActivity(card: WorkItem, board: NonNullable<SessionViewSnapshot["workBoard"]>): HTMLElement | undefined {
  const changes = (board.leadActivity ?? []).filter(change => change.card === card.id);
  const assignments = (board.assignments ?? []).filter(assignment => assignment.card === card.id);
  const attempts = new Map((board.telemetry?.attempts ?? [])
    .filter(attempt => attempt.card === card.id || attempt.sourceCard === card.id)
    .map(attempt => [attempt.ref, attempt]));
  const expanded = new Set([...workDetail.querySelectorAll<HTMLDetailsElement>("details[open][data-attempt]")]
    .map(row => row.dataset.attempt));
  const openDecisions = new Set([...workDetail.querySelectorAll<HTMLDetailsElement>("details[open][data-decision]")]
    .map(row => row.dataset.decision));
  const rows: { label: string; time: string; worker?: string; ref?: string; attempt?: Attempt; related?: string; content?: HTMLElement; attachment?: HTMLAnchorElement; decision?: {key:string;note:string} }[] = [];
  const matchedChanges = new Set<LeadBoardChange>();
  const decisions = card.decisions ?? [];
  for (const decision of decisions) {
    const action = decision.outcome === "reopen" ? "Reopened ticket" : card.verifies ? "Accepted review" : "Closed ticket";
    const mirror = changes.find(change => change.decisionRevision === decision.revision) ??
      changes.find(change => !matchedChanges.has(change) && change.decisionRevision === undefined && change.action === action &&
        Math.abs(Date.parse(change.time) - Date.parse(decision.at)) <= 1000);
    if (mirror) matchedChanges.add(mirror);
    rows.push({label: decision.outcome === "accept" ? "Accepted by Lead" : "Reopened by Lead", time:decision.at,
      decision:{key:card.id + "/" + decision.revision, note:decision.note}});
  }
  // Some older tickets kept only the latest note and its separate activity event.
  if (!decisions.length && card.reviewNote) {
    const change = changes.filter(change => ["Accepted review","Closed ticket","Reopened ticket"].includes(change.action)).at(-1);
    if (change) {
      matchedChanges.add(change);
      rows.push({label:change.action === "Reopened ticket" ? "Reopened by Lead" : "Accepted by Lead",time:change.time,
        decision:{key:card.id + "/" + change.time, note:card.reviewNote}});
    }
  }

  for (const change of changes) {
    if (matchedChanges.has(change)) continue;
    const worker = change.assignmentRef ? assignments.find(a=>a.ref===change.assignmentRef)?.worker
      : change.action.startsWith("Assigned to ") ? change.action.slice("Assigned to ".length) : undefined;
    const matches = worker ? assignments.filter(assignment => change.assignmentRef
      ? assignment.ref === change.assignmentRef
      : assignment.time === change.time && assignment.worker === worker) : [];
    const matchingChanges = worker && !change.assignmentRef ? changes.filter(candidate =>
      candidate.time === change.time && candidate.action === change.action) : [];
    const ref = matches.length === 1 && matchingChanges.length <= 1 ? matches[0]!.ref : undefined;
    const attempt = ref ? attempts.get(ref) : undefined;
    if (ref) attempts.delete(ref);
    rows.push({label: change.action, time: change.time, worker, ref, attempt});
  }
  for (const assignment of assignments) {
    for (const update of assignment.updates ?? []) {
      if (update.kind!=="submission") continue;
      const commit=element("code",update.text.slice(0,8));
      commit.title=update.text;
      rows.push({label:assignment.worker+" submitted a commit", time:update.time,
        worker:assignment.worker, ref:assignment.ref, content:commit});
    }
    if (rows.some(row => !row.content && row.ref === assignment.ref)) continue;
    if (rows.some(row => !row.content && row.worker === assignment.worker && row.time === assignment.time)) continue;
    const attempt = attempts.get(assignment.ref);
    attempts.delete(assignment.ref);
    rows.push({label: "Assigned to " + assignment.worker, time: assignment.time, worker: assignment.worker,
      ref: assignment.ref, attempt});
  }
  for (const attempt of attempts.values()) {
    const related = attempt.card === card.id ? undefined : attempt.card;
    rows.push({label: related ? "Verification on " + related : "Attempt by " + attempt.agent,
      time: new Date(attempt.started).toISOString(), worker: attempt.agent, ref: attempt.ref, attempt, related});
  }
  const handoffs = [...(card.comments ?? []), ...board.items.filter(i => i.verifies === card.id)
    .flatMap(i => (i.comments ?? []).filter(c => c.kind !== "pushed"))];
  for (const c of handoffs) {
    const body = element("div");
    body.append(element("small", c.repository + " · " + c.branch + " @ " + c.commit), ticketArtifactText(c.text, card.id, board));
    rows.push({ label: c.actor + " · " + c.kind, time: c.at, content: body });
  }
  for (const reply of card.humanHistory ?? []) {
    const label = reply.outcome === "approve" ? "Approved" : reply.outcome === "changes" ? "Changes requested" : "Answered";
    const body = element("div");
    body.append(element("p", reply.prompt));
    if (reply.note) body.append(element("p", reply.note));
    const feedback=card.artifactFeedback?.find(f=>f.at===reply.answeredAt);
    if(feedback)body.append(routeLink("Review feedback","artifact/"+feedback.artifactId+"/"+card.id));
    rows.push({ label: reply.by + " · " + label, time: reply.answeredAt, content: body });
  }
  for (const comment of card.discussion ?? [])
    rows.push({label: comment.actor + " commented", time: comment.at, content:ticketArtifactText(comment.text, card.id, board)});
  for (const artifact of board.artifacts ?? []) {
    if (artifact.card === card.id) {
      const label = artifact.agent + " attached " + artifact.caption;
      if (artifact.mediaType.startsWith("image/")) {
        rows.push({label, time: artifact.time, content:activityThumbnail({path:"artifacts/" + artifact.id,caption:artifact.caption}, card.id, board)});
      } else {
        rows.push({label, time: artifact.time, attachment:artifactLink(artifact,label)});
      }
    }
  }
  for (const capture of board.screenshotActivity ?? []) {
    const image = board.screenshots?.find(image => image.card === card.id && image.id === capture.id);
    if (capture.card === card.id && image) {
      const label = image.agent + " attached " + image.caption;
      rows.push({label, time: capture.time, content:activityThumbnail({path:"images/" + image.id + ".png",caption:image.caption}, card.id, board)});
    }
  }
  if (!rows.length) return;
  const timeline = element("ol", undefined, "ticket-timeline");
  timeline.setAttribute("aria-label", "Ticket activity");
  for (const row of rows.sort((a, b) => a.time.localeCompare(b.time))) {
    const item = element("li");
    const line = element("div", undefined, "ticket-event-line");
    const time = element("time", formatTurnDate.format(new Date(row.time)));
    time.dateTime = row.time;
    const assignment = row.ref && !row.content ? board.assignments?.find(entry => entry.ref === row.ref) : undefined;
    const task = row.ref ? data.tasks.find(t=>t.assignmentRef===row.ref && t.worker===row.worker) : undefined;
    const report = assignment?.updates?.filter(update => update.kind === "report").at(-1);
    const okReport = report && (report.report ?? {outcome:"review" as const,evidence:report.text});
    if (row.decision) {
      const details = element("details", undefined, "ticket-decision");
      details.dataset.decision = row.decision.key;
      details.open = openDecisions.has(row.decision.key);
      const summary = element("summary", undefined, "ticket-disclosure");
      summary.append(element("span", row.label));
      details.append(summary, ticketArtifactText(row.decision.note, card.id, board));
      line.append(details);
    } else if (row.attempt || okReport || (assignment && task)) {
      const details = element("details", undefined, "ticket-attempt");
      details.dataset.attempt = row.ref;
      details.open = expanded.has(row.ref);
      const summary = element("summary", undefined, "ticket-disclosure");
      summary.append(element("span", row.label));
      if (okReport?.summary) summary.append(element("small", okReport.summary, "ticket-attempt-summary"));
      details.append(summary);
      if (task?.text) details.append(element("strong","Lead handoff"),element("p",task.text));
      if (task?.result && !okReport) details.append(element("strong","Worker result"),element("p",task.result));
      if (okReport) details.append(ticketReport(okReport, row.related ?? card.id, board, false));
      const a = row.attempt;
      if (a) {
        const duration = a.ended == null ? "In progress" : Math.max(0, Math.round((a.ended - a.started) / 1000)) + "s";
        const outcome = a.outcome ? workLabels[a.outcome as WorkStatus] ?? a.outcome : undefined;
        details.append(element("p", [a.runtime, duration, outcome].filter(Boolean).join(" · ")));
        if (a.observations) {
          const tokens = `${a.input.toLocaleString()} input · ${a.output.toLocaleString()} output`;
          details.append(element("p", tokens + (a.cached == null ? "" : ` · ${a.cached.toLocaleString()} cached input`)));
        }
      }
      if (row.related) details.append(routeLink("Open " + row.related, "task/" + row.related));
      line.append(details);
    } else {
      const body = element("div", undefined, "ticket-event-content");
      body.append(row.attachment ?? element("span", row.label));
      if (row.content) body.append(row.content);
      line.append(body);
    }
    if (row.worker === "Lead") line.append(routeLink("Open agent session", "lead"));
    else if (row.worker && workerNames().includes(row.worker)) {
      const base = chatRoute("worker:" + row.worker);
      line.append(routeLink("Open agent session", task ? base + "/chat/" + task.id : base));
    }
    line.append(time);
    item.append(line);
    timeline.append(item);
  }
  return timeline;
}

function operatorPanel(card:WorkItem,board:NonNullable<typeof data.workBoard>) {
  const request=card.humanRequest;
  const panel=element("section",undefined,"operator-panel");
  const review=request?.kind==="review";
  panel.append(element("h3",request ? request.by+(review ? " requested a review" : " asked a question") :
    writeKey ? "Assigned to you" : "Assigned to the local operator"));
  if (request) panel.append(ticketMarkdown(request.prompt,{card:card.id,board}));
  const mock=review && board.artifacts?.slice().reverse().find(file=>file.card===card.id && file.previewUrl &&
    (request.prompt.includes("artifact:"+file.id) || request.prompt.includes(file.previewUrl)));
  if(mock){
    if(!request.prompt.includes("[View mock](artifact:"+mock.id+")"))panel.append(artifactLink(mock,"View mock"));
  }
  else if (review && [board.screenshots,board.videos,board.artifacts].some(files=>files?.some(file=>file.card===card.id))) {
    const resources=element("button","View attachments","task-action");
    resources.type="button";
    resources.onclick=()=>{
      const tab=find<HTMLButtonElement>("ticket-tab-"+card.id+"-resources");
      tab.click();
      tab.focus();
    };
    panel.append(resources);
  }
  if (!writeKey) {
    panel.append(element("small","Waiting for the local operator."));
    return panel;
  }
  const input=element("textarea");
  input.placeholder=!request ? "Completion note (optional)" : review ? "Feedback for the agent" : "Your answer";
  input.setAttribute("aria-label",input.placeholder);
  input.maxLength=4000;
  const actions=element("div",undefined,"operator-actions");
  const status=element("small");
  status.setAttribute("role","status");
  const choices=!request ? [["complete","Mark done"],["return","Return to backlog"]] :
    review ? [["approve","Approve"],["changes","Request changes"]] : [["answer","Send answer"]];
  for (const [action,label] of choices) {
    const button=element("button",label,"work-primary"+(actions.childElementCount ? "" : " primary"));
    button.type="button";
    button.onclick=async()=>{
      if (!writeKey) return;
      const note=input.value.trim();
      if (!note && (action==="answer" || action==="changes")) {
        status.textContent=review ? "Describe what should change." : "Enter your answer.";
        input.focus();return;
      }
      for (const b of actions.querySelectorAll("button")) b.disabled=true;
      try {
        const res=await fetch("api/cards/"+card.id+"/respond",{method:"POST",
          headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey},
          body:JSON.stringify({revision:card.revision,questionId:request?.questionId,action,note})});
        if (!res.ok) throw new Error((await res.json()).error);
        await refresh(false);
      } catch(error) {
        status.textContent=error instanceof Error ? error.message : "Refresh this task before trying again.";
        for (const b of actions.querySelectorAll("button")) b.disabled=false;
      }
    };
    actions.append(button);
  }
  if(request?.blocking===false)panel.append(element("small","Optional · Continuing with "+request.defaultAnswer));
  if(request?.choices?.length)panel.append(suggestedAnswers(request,input));
  if(request?.kind==="question"){
    const send=actions.querySelector("button")!;
    const change=()=>{send.disabled=!input.value.trim();};
    input.oninput=change;
    change();
  }
  panel.append(input,actions,status);
  return panel;
}

function renderWork(): void {
  const board = data.workBoard;
  if (!board) return;
  const notice = receiptNotice;
  if (notice && board.items.some(card=>card.id === notice.id && card.revision > notice.revision)) clearWorkReceipt();
  restorePendingCommand();
  refreshRouting();
  find("work-count").textContent = board.items.length + (board.items.length === 1 ? " task" : " tasks");
  const card = board.items.find((item) => item.id === selectedWork);
  const taskId = card?.taskId && data.tasks.find((task) => task.id === card.taskId)?.id;
  workView.classList.toggle("full-task",fullTask);
  const enteringBoard = !workColumns.querySelector("section.work-column");
  const list = workView.dataset.layout === "list";
  const handoffs=card && data.tasks.filter(t=>t.assignmentRef?.startsWith(card.id+"/")).map(t=>[t.id,t.result]);
  const key = JSON.stringify([board, selectedWork, taskId,handoffs,fullTask,list,!!writeKey]);
  if (workRevision === key || (fullTask && workDetail.dataset.card===card?.id && [...workDetail.querySelectorAll("video")].some(v=>!v.paused))) return;
  const draft=workDetail.dataset.card===card?.id && writeKey
    ? workDetail.querySelector<HTMLTextAreaElement>(".operator-panel textarea") : null;
  const restoreFocus=draft && draft===document.activeElement;
  workDetail.dataset.card=card?.id ?? "";
  workRevision = key;
  descriptionObserver?.disconnect();
  descriptionObserver = undefined;
  workNotice.hidden = !board.error;
  workNotice.textContent = board.error ?? "";
  const focused = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.work : undefined;
  const focusedGroup = document.activeElement?.closest("summary")?.parentElement?.dataset.status;
  const mine=board.items.filter(forOperator);
  if (!writeKey || !mine.length) operatorOnly=false;
  operatorFilter.hidden=!writeKey || !mine.length;
  operatorFilter.textContent="For you · "+mine.length;
  operatorFilter.setAttribute("aria-pressed",String(operatorOnly));
  workColumns.replaceChildren(...renderWorkGroups(operatorOnly ? mine : board.items,list));
  if (focusedGroup) workColumns.querySelector<HTMLElement>(`[data-status="${focusedGroup}"] summary`)?.focus({preventScroll:true});
  if (enteringBoard && !fullTask && !list) {
    const first = workColumns.querySelector<HTMLElement>(".work-column:has(.work-card)");
    if (first && first.getBoundingClientRect().right > workColumns.getBoundingClientRect().right)
      workColumns.scrollLeft += first.getBoundingClientRect().right - workColumns.getBoundingClientRect().right;
  }
  if (focused) [...workColumns.querySelectorAll<HTMLButtonElement>("button[data-work]")].find((button) => button.dataset.work === focused)?.focus();
  workDetail.hidden = (!card && !fullTask) || !editor.hidden;
  if (!card) {
    if(fullTask) workDetail.replaceChildren(element("p","This task is unavailable.","empty"),routeLink("Back to board","work"));
    return;
  }
  const content: HTMLElement[] = [
    element("h2", card.title),
  ];
  if (card.description && card.description.trim()!==card.title.trim()) content.push(ticketDescription(card, board));
  const writers={operator:"User",lead:"Lead",worker:"Worker",board:"Board",unknown:"Unknown"};
  if (card.handoff) {
    const note = element("details", undefined, "ticket-handoff");
    const from = card.authors?.handoff;
    note.append(element("summary", "Handoff note" + (from ? " · " + writers[from] : "")),
      ticketMarkdown(card.handoff, {card:card.id, board}));
    content.push(note);
  }
  if (card.integrationUncertain) {
    content.push(element("h3", "Integration needs checking"),
      element("p", "The recorded approval was used, but the team branch could not be confirmed at " + card.integrationUncertain + "."));
  }
  if (forOperator(card)) {
    const panel=operatorPanel(card,board);
    panel.dataset.prompt=card.humanRequest?.at ?? "task";
    const field=panel.querySelector("textarea");
    if (draft && field && draft.closest<HTMLElement>(".operator-panel")?.dataset.prompt===panel.dataset.prompt) {
      field.value=draft.value;
      field.dispatchEvent(new Event("input"));
      if (restoreFocus) queueMicrotask(()=>{field.focus({preventScroll:true});field.setSelectionRange(draft.selectionStart,draft.selectionEnd);});
    }
    content.push(panel);
  }
  const parent=board.items.find(item=>item.id===card.parentId);
  if (parent) content.unshift(routeLink("← "+parent.id+" · "+parent.title,"task/"+parent.id));
  if (card.subtasks?.length || (writeKey && canParent(card))) content.push(taskRelationships(card,board.items));
  const acceptance = card.criteria && card.criteria.trim()!==card.title.trim() ? [element("h3", "Acceptance criteria"), ticketMarkdown(card.criteria, {card:card.id, board})]
    : [element("p", "No acceptance criteria yet.", "ticket-empty")];
  const activity: HTMLElement[] = [];
  const resources = ticketDelivery(card, board);
  const properties=element("aside",undefined,"task-properties");
  const propertyList = element("dl");
  properties.append(element("h3","Properties"), propertyList);
  const property = (label: string, value?: string) => {
    if (!value) return;
    const entry = element("div");
    entry.append(element("dt", label), element("dd", value));
    propertyList.append(entry);
  };
  property("Status",card.humanTask && card.status==="assigned" ? "Assigned" : workLabels[card.status]);
  if (!card.subtaskGroup) property("Assignee",assignmentLabel(card));
  const usage = board.telemetry?.byCard[card.id];
  if (usage?.measured) {
    const total = usage.implementation + usage.review;
    const compact = new Intl.NumberFormat(undefined, {notation:"compact", maximumFractionDigits:1}).format(total);
    const entry = element("div"), value = element("dd"), details = element("details", undefined, "ticket-usage");
    details.append(element("summary", compact + " tokens" + (usage.partial ? " · partial" : "")),
      element("div", usage.implementation.toLocaleString() + " implementation"),
      element("div", usage.review.toLocaleString() + " review"),
      element("strong", total.toLocaleString() + " total"));
    value.append(details);
    entry.append(element("dt", "Token usage"), value);
    propertyList.append(entry);
  }
  if (card.humanRequest) {
    property(card.humanRequest.blocking===false?"Optional input":"Needs input",writeKey ? "You" : "Local operator");
    property("Requested by",card.humanRequest.by);
  } else if (card.triage) property("Triage",card.triage === "pending" ? "Queued for the Lead" : "Delivered to the Lead");
  if(!card.humanTask && card.procedure)property("Operating procedure", "Mode "+(card.procedure.mode+1)+" · "+modes[card.procedure.mode]);
  if (!card.humanTask && !card.verifies) property("Execution strategy",strategies[card.strategy ?? "auto"]);
  property("Created by",writers[card.authors?.title ?? "unknown"]);
  if(card.owners){
    property("Implements",card.owners.builder);
    property("Reviews",card.owners.reviewer);
    property("Merges and closes",card.owners.closer);
  }
  property("Role",card.role);
  property("Runtime",card.execution?.runtime);
  property("Model",card.execution?.model && modelName(card.execution.model));
  const linkedReviews = board.items.filter(ticket => ticket.verifies === card.id && !ticket.closes);
  for (const [label,id] of [["Replaces",card.replaces?.id],["Superseded by",card.supersededBy]] as const) {
    if (!id) continue;
    const row=element("div"), value=element("dd");
    value.append(routeLink(id,"task/"+id));
    row.append(element("dt",label),value);
    propertyList.append(row);
  }
  const relatedTickets = card.verifies ? [card.verifies] : linkedReviews.map(ticket => ticket.id);
  if (relatedTickets.length) {
    const entry = element("div");
    entry.append(element("dt", card.verifies ? "Verifies" : "Verification tickets"));
    for (const id of relatedTickets) {
      const ticket = board.items.find(item => item.id === id);
      const link = routeLink(id, "task/" + id);
      if (ticket) link.title = ticket.title;
      const value = element("dd");
      value.append(link);
      if (ticket) value.append(document.createTextNode(" · " + (ticket.supersededBy ? "Superseded by "+ticket.supersededBy : workLabels[ticket.status])));
      entry.append(value);
    }
    propertyList.append(entry);
  }
  const timeline = ticketActivity(card, board);
  if (timeline) activity.push(timeline);
  if (card.muteChannels) property("Channel updates", "Worker asked to mute during this attempt.");
  property("Depends on", card.dependencies.join(", "));
  if(board.denialWatches?.[card.id] || board.sandboxTeam || (card.procedure && card.procedure.mode>0) ||
    board.assignments?.some(a=>a.card===card.id && a.sandbox))resources.push(denialSection(card,board));
  for (const assignment of board.assignments ?? []) {
    if (assignment.card !== card.id || !assignment.sandbox) continue;
    const {name, id, gateway, gatewayWorkspace} = assignment.sandbox;
    resources.push(element("h3", "OpenShell sandbox · " + assignment.worker + " · " + assignment.ref),
      element("p", name + " (" + id + ")\nGateway " + gateway + " · Workspace " + gatewayWorkspace));
  }
  const preview=board.preview?.commit===card.integrated?.commit ? board.preview : undefined;
  if(preview){
    const row=element("div",undefined,"operator-actions");
    if(preview.url)row.append(localPreviewLink("Open app",preview.url));
    else row.append(element("span","Preview stopped"));
    row.append(element("small",preview.directory+" · "+preview.commit.slice(0,8)));
    if(writeKey){
      const button=element("button",preview.url?"Stop preview":"Restart preview","task-action");
      const status=element("span");
      status.setAttribute("role","status");
      button.onclick=async()=>{
        button.disabled=true;
        try {
          const response=await fetch("api/cards/"+card.id+"/preview",{method:"POST",
            headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},
            body:JSON.stringify({id:preview.id,action:preview.url?"stop":"restart"})});
          if(!response.ok)throw new Error((await response.json()).error);
          await refresh(false);
        }catch(error){status.textContent=error instanceof Error?error.message:"Could not change preview.";button.disabled=false;}
      };
      row.append(button,status);
    }
    resources.unshift(element("h3","Local preview"),row);
  }
  const clips=board.videos?.filter(clip=>clip.card===card.id) ?? [];
  const images=board.screenshots?.filter(image=>image.card===card.id) ?? [];
  if (images.length) {
    const gallery = element("div", undefined, "ticket-resource-gallery");
    for(const image of images){
      const figure=screenshotFigure(image,{card:card.id,board});
      figure.append(routeLink("Open viewer","artifact/art_"+image.id+"/"+card.id));
      gallery.append(figure);
    }
    resources.push(element("h3", "Screenshots"), gallery);
  }
  if (clips.length) resources.push(element("h3", "Videos"), ...clips.map(videoFigure));
  const artifacts = board.artifacts?.filter(file => file.card === card.id) ?? [];
  if (artifacts.length) {
    const files = element("div", undefined, "ticket-resource-gallery");
    files.append(...artifacts.map(artifact => artifactResource(artifact,board)));
    resources.push(element("h3", "Attachments"), files);
  }
  if(card.plans?.length){
    resources.push(element("h3","Plans"));
    for(const plan of [...card.plans].reverse()){
      const row=element("details");
      const current=plan===card.plans.at(-1);
      row.open=current;
      const filename=card.id+"-plan-v"+plan.version+".md";
      const download=element("a","Download Markdown","page-link");
      download.download=filename;
      download.href="data:text/markdown;charset=utf-8,"+encodeURIComponent(plan.markdown);
      row.append(element("summary","v"+plan.version+(current?" · Current":"")+" · "+new Date(plan.attachedAt).toLocaleString()),
        ticketMarkdown(plan.markdown),download);
      resources.push(row);
    }
  }
  if (!resources.length) resources.push(element("p", "No resources attached to this ticket yet.", "ticket-empty"));
  if (!activity.length) activity.push(element("p", "No activity recorded yet.", "ticket-empty"));
  content.push(ticketDetailTabs(card.id, {Milestones: milestonePanel(card), Acceptance: acceptance, Activity: activity, Resources: resources},
    images.length + clips.length + artifacts.length + Number(!!preview) + (card.plans?.length ?? 0)));
  if (writeKey && card.canResume) {
    const resume=element("button","Resume checkpoint","task-action");
    const status=element("p");
    status.setAttribute("role","status");
    resume.onclick=async()=>{
      if (card.status==="needs_check" && !confirm("Have you confirmed the previous worker stopped? Resume only after checking its actions.")) return;
      resume.disabled=true;
      try {
        const response=await fetch("api/cards/"+card.id+"/resume",{method:"POST",headers:{"Content-Type":"application/json","X-OpenWorker-Write":writeKey!},
          body:JSON.stringify({revision:card.revision})});
        if (!response.ok) throw Error((await response.json()).error);
        await refresh(false);
      } catch(error) {
        status.textContent=error instanceof Error ? error.message : "Could not resume.";
        resume.disabled=false;
      }
    };
    content.push(resume,status);
  }
  if (writeKey && (!card.humanRequest || card.humanRequest.blocking===false) && card.status === "backlog") {
    const change = element("button", "Change routing", "task-action");
    change.onclick = () => openEditor(card);
    content.push(change);
  }
  const task=data.tasks.find(t=>t.id===taskId);
  if(task)properties.append(routeLink("Open agent session",task.worker === "Lead" ? "lead" : chatRoute("worker:" + task.worker)+"/chat/"+task.id));
  const body=element("div",undefined,"inspect-body");
  const article=element("article",undefined,"issue-content");
  article.append(...content);
  body.append(article,properties);
  const detailKey = card.id + "/" + fullTask;
  const focusedControl = document.activeElement?.closest<HTMLButtonElement>(".ticket-tab,.ticket-description-toggle,.subtask-toggle,.subtask-more")?.id;
  const scroll = workDetail.dataset.detail === detailKey ? workDetail.querySelector(".inspect-body")?.scrollTop ?? 0 : 0;
  if (workDetail.dataset.detail === detailKey) {
    for (const selector of [".ticket-handoff", ".ticket-usage"]) {
      const details = body.querySelector<HTMLDetailsElement>(selector);
      if (details && workDetail.querySelector(selector + "[open]")) details.open = true;
    }
  }
  workDetail.dataset.detail = detailKey;
  workDetail.replaceChildren(body);
  body.scrollTop=scroll;
  if (focusedControl) document.getElementById(focusedControl)?.focus({preventScroll: true});

}

workColumns.addEventListener("click", (event) => {
  if (!(event.target instanceof HTMLElement)) return;
  const id = event.target.closest<HTMLButtonElement>("button[data-work]")?.dataset.work;
  if (!id) return;
  if (!editor.hidden) return;
  go("task/"+id);
});

function closeInspector() {
  const id=selectedWork;
  go("work");
  requestAnimationFrame(()=>workColumns.querySelector<HTMLButtonElement>(`[data-work="${id}"]`)?.focus({preventScroll:true}));
}
document.addEventListener("keydown",e=>{
  if(ticketGallery.open) return;
  if(e.key==="Escape" && selected==="work" && selectedWork && editor.hidden){e.preventDefault();closeInspector();}
});

function renderSnapshot(): void {
  renderArtifact();
  workLink.hidden = !data.workBoard;
  find("team-link").hidden = !data.workBoard;
  const screenAsked=!!data.screenRequests?.length;
  // A session without a team has no Approvals page, except while an agent holds
  // or asks for the screen: that page is where it is shown and ended.
  const screenKept=!!screenWaiting().length;
  find("approvals-link").hidden = !data.workBoard && !screenAccess() && !screenAsked && !screenKept;
  find("screen-badge").hidden=!screenAccess() && !screenAsked && !screenKept;
  find("screen-badge").textContent=data.screenQuestion ? "Answer needed" : screenAccess() ? "Screen in use" : screenAsked ? "Screen asked" : "Screen waiting";
  find("screen-badge").classList.toggle("asking",!!data.screenQuestion);
  renderScreenBanner();
  const pending=data.approvals?.length ?? 0;
  find("approval-count").hidden=!pending;
  find("approval-count").textContent=String(pending);
  if (chooseInitialView) {
    if (data.workBoard || !writeKey) chooseInitialView = false;
    applyRoute();
  }
  const names = workerNames();
  renderRoomNav();
  const roster = JSON.stringify([names,data.workBoard?.roles,data.workBoard?.staffing?.types,data.workBoard?.telemetry?.attempts.filter(a=>a.muted.length).map(a=>[a.agent,a.card,a.muted])]);
  if (rosterRevision !== roster) {
    workerViews.replaceChildren(...names.map(workerEntry));
    filterSidebarAgents();
    if (selected.startsWith("worker:") && !names.includes(selected.slice(7))) selected = "lead";
    selectView(selected);
    rosterRevision = roster;
  }
  storageNotice.textContent = [data.error, data.sessionTrace.error].filter(Boolean).join(" ");
  storageNotice.hidden = !storageNotice.textContent;
  renderProcedureQuestion();
  if (selected === "team") renderTeam();
  else if(selected.startsWith("room/")) { /* Room history refreshes independently. */ }
  else if(selected==="approvals") renderApprovalInbox();
  else if (selected === "work") renderWork();
  else if (selected === "settings") renderBoardUpdateSettings();
  else if (selected==="lead" || selected.startsWith("worker:")) renderAgent();
}

function setConnection(state: "live" | "offline", text: string): void {
  if (connection.dataset.state === state) return;
  connection.dataset.state = state;
  connection.textContent = text;
}

let lastRecentMinute=0;
async function refresh(scheduleNext=true): Promise<void> {
  try {
    const response = await fetch("snapshot.json", { cache: "no-store", ...(writeKey ? {headers:{"X-OpenWorker-Write":writeKey}} : {}) });
    if (!response.ok) throw new Error("Disconnected");
    const content = await response.text();
    if (revision !== content) {
      data = JSON.parse(content) as SessionViewSnapshot;
      renderSnapshot();
      revision = content;
    }
    if (selected==="lead" || selected.startsWith("worker:")) {
      const minute=Math.floor(Date.now()/60000);
      if(minute!==lastRecentMinute){
        lastRecentMinute=minute;
        const info=agentInfo(selected);
        renderInspectorPermissions(info);
        renderAgentTasks(info.tasks);
      }
    }
    const room=data.workBoard?.rooms?.find(r=>selected==="room/"+r.id);
    if(room) await showRoom(room);
    if(selected==="approvals")renderGrants();
    if (selected === "settings" && activeSettingsPane === "memory") void memoryPanel.refresh();
    if(selected==="lead" && scopeControl.matches(":hover,:focus-within"))renderScopeTooltip();
    setConnection("live", "Live");
  } catch {
    setConnection("offline", "Disconnected");
  } finally {
    if(scheduleNext)window.setTimeout(refresh, 750);
  }
}

void checkBrowserAccess();
void refresh();
