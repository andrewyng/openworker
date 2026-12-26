import { modelName } from "./model-catalog.js";
import type { Mailroom } from "@openworkerai/harness-sdk";
import type { BoardModels } from "./board-models.js";
import { approvalLabels, UsageError } from "./config.js";
import type { Prompter } from "./prompter.js";
import type { CliTeam } from "./team.js";
import { supportsWorkerReviewer, type TeamStaffing } from "./team-personas.js";
import type { WorkSnapshot } from "./work-board.js";

type RosterUI = {
  team: CliTeam; room: Mailroom; id: string; prompt: Prompter; rich: boolean;
  say: (text:string)=>void; models: ()=>BoardModels; refreshCodex?: ()=>Promise<void>; cycle: (name:string)=>Promise<string>;
};

function suggestedName(base:string, roles:Record<string,string>) {
  const stem=base.replace(/-\d+$/,"").slice(0,32);
  let n=1;
  while(Object.hasOwn(roles,stem+"-"+n))n++;
  return stem+"-"+n;
}

async function createFromRoster(ui:RosterUI, view:WorkSnapshot, staffing:TeamStaffing, source?:string) {
  const {prompt,say,team,id}=ui;
  const original=source ? staffing.managed[source] : undefined;
  const invite=!!source && !original;
  let role=source ? view.roles[source]! : "";
  let runtime=original?.runtime ?? "openworker";
  let model="";
  if(!source){
    const roles=[...new Set([...staffing.presets,...Object.keys(staffing.types)])];
    say("Choose a role");
    const pick=await prompt.choose(roles.map(r=>staffing.types[r]?.label ?? staffing.catalog?.[r]?.label ?? r),0);
    if(pick===undefined || pick<0)return;
    role=roles[pick]!;
    const route=staffing.routes[role];
    if(route){
      runtime=route.runtime;
    }else{
      if(staffing.runtimes.length>1){
        say("Choose a runtime");
        const picked=await prompt.choose(staffing.runtimes.map(r=>r==="openworker"?"OpenWorker":r),0);
        if(picked===undefined || picked<0)return;
        runtime=staffing.runtimes[picked]!;
      }
      say("Choose a model");
      if (runtime==="codex" && staffing.localRuntimes && ui.refreshCodex) {
        try { await ui.refreshCodex(); } catch { say("Using saved Codex models. You can enter a model ID."); }
      }
      const catalog=ui.models();
      const options=runtime==="openworker" ? catalog.providers.filter(p=>p.configured).flatMap(p=>p.models.map(m=>p.id+"/"+m))
        : runtime==="codex" || runtime==="claude" ? catalog.vendors[runtime] ?? [] : [];
      const preferred = catalog.vendorDefaults?.[runtime];
      const initial = preferred && options.includes(preferred) && !view.roleModels?.[runtime+"/"+role] && !view.roleModels?.[runtime+"/*"] ? options.indexOf(preferred)+2 : 0;
      const picked=await prompt.choose(["Use role default","Type a model name…",...options.map(id=>runtime==="openworker"?id:modelName(id))],initial);
      if(picked===undefined || picked<0)return;
      if(picked===1){
        const value=await prompt.ask(runtime==="openworker"?"Model (provider/model) › ":"Model › ",{initial:""});
        if(typeof value!=="string" || !value.trim())return;
        model=value.trim();
      }else model=options[picked-2] ?? "";
    }
  }
  say(source ? (invite?"Invite another external worker":"Duplicate "+source) : "Add worker");
  say("  Role       "+(staffing.types[role]?.label ?? staffing.catalog?.[role]?.label ?? role));
  if(!invite){
    say("  Runtime    "+(runtime==="openworker"?"OpenWorker":runtime));
    say("  Model      "+(modelName(model) || (source && view.workerControls?.[source]?.model) || staffing.routes[role]?.model || "Use role default"));
    say("  Approvals  "+(runtime==="openworker"?approvalLabels[staffing.defaultWorkerApproval??"auto-approve"]:supportsWorkerReviewer(runtime)?approvalLabels["auto-approve"]:"Managed by runtime"));
  }
  say(invite?"Enter to create invitation · Esc back":"Enter to create worker · Esc back");
  const value=await prompt.ask("  Name › ",{initial:suggestedName(source ?? role,view.roles)});
  if(typeof value!=="string" || !value.trim())return;
  const name=value.trim();
  if(Object.hasOwn(view.roles,name))throw new UsageError("That worker name already exists.");
  if(invite){
    const issued=await team.invite(id,name,role,3600);
    say("Worker invitation for "+name+" · expires "+issued.expiresAt);
    say(issued.token);
  }else if(source){
    await team.workerAccess(id,"duplicate",{name,source});
  }else{
    await team.workerAccess(id,"add",{name,role,runtime,model});
  }
  return name;
}

export async function workerRoster(ui:RosterUI):Promise<string|undefined>{
  const {team,room,say,prompt}=ui;
  let focus="";
  for(;;){
    const board=team.board(room);
    const names=room.snapshot().workers ?? [];
    const view=board?.snapshot();
    const staffing=view?.staffing;
    const add=!!staffing?.canAdd && ui.rich;
    if(!names.length && !add){say("No workers have joined this team yet.");return;}
    const width=Math.max(12,...names.map(n=>n.length))+2;
    const format=(name:string,ticket:string,status:string,mode:string)=>name.padEnd(width)+ticket.padEnd(11)+status.padEnd(15)+mode;
    const heading=format("Worker","Ticket","Status","Approvals");
    const rows=()=>{
      const current=board?.snapshot(), tasks=room.snapshot().tasks.slice().reverse();
      const cards=current?.items.slice().reverse();
      return names.map(name=>{
        const card=cards?.find(c=>c.assignee===name && ["running","assigned","blocked","needs_check"].includes(c.status));
        const task=tasks.find(t=>t.worker===name);
        const status=card?.status==="blocked" || card?.status==="needs_check" || task?.status==="waiting"?"Blocked":
          card?.status==="assigned" || task?.status==="queued"?"Queued":task?.status==="running" || card?.status==="running"?"Working":"Idle";
        const mode=current?.staffing?.managed[name]?.approvalMode;
        return format(name,card?.id ?? "—",status,mode?approvalLabels[mode]:"Runtime");
      }).concat(add?["+ Add worker…"]:[]);
    };
    const options=rows();
    if(!ui.rich){say(heading);for(const row of options)say(row);return;}
    let duplicate=false;
    const canCycle=(i:number)=>!!staffing?.managed[names[i] ?? ""]?.editableApprovals;
    const picked=await prompt.choose(options,Math.max(0,names.indexOf(focus)),{
      heading,canCycle,
      hint:i=>i===names.length ? "Enter add worker · Esc back" :
        [canCycle(i)?"Tab cycle approval mode":"", "Enter view activity",add?(staffing!.managed[names[i]!]?"D duplicate":"D invite another"):"","Esc back"].filter(Boolean).join(" · "),
      alternate:i=>{
        duplicate=add && i<names.length;
        return duplicate;
      },
      cycle:async i=>{
        const feedback=await ui.cycle(names[i]!);
        options.splice(0,options.length,...rows());
        return feedback;
      },
    });
    if(picked===undefined || picked<0)return;
    const name=names[picked];
    if(name && !duplicate)return name;
    focus=name ?? focus;
    try{
      const created=await createFromRoster(ui,view!,staffing!,name);
      if(created)focus=created;
    }catch(error){say(error instanceof Error?error.message:"Could not create the worker.");}
  }
}
