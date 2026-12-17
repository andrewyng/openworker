import { strategies, type Strategy, choices, describeProcedure, modes, type Procedure } from "./procedures.js";
import { type Prompter } from "./prompter.js";
import type { WorkBoard } from "./work-board.js";

export async function procedureSettings(board:WorkBoard, prompt:Prompter, say:(text:string)=>void,request?:string){
  const saved=board.templates();
  const select=async(label:string,options:readonly string[],initial=0)=>{
    say(label);
    const picked=await prompt.choose?.(options,initial);
    if(picked!==undefined)return picked;
    options.forEach((option,index)=>say("  "+(index===initial?"› ":"  ")+(index+1)+". "+option));
    for(;;){
      const answer=await prompt.ask("Number · Enter for selected · q to return › ");
      if(typeof answer!=="string" || answer.trim()==="q") return -1;
      if(!answer.trim())return initial;
      const value=Number(answer.trim())-1;
      if(Number.isInteger(value)&&value>=0&&value<options.length)return value;
    }
  };
  const mode=await select("Operating procedures",modes.map((m,i)=>"Mode "+(i+1)+" · "+m+(i===saved.defaultMode?" · workspace default":"")),saved.defaultMode);
  if(mode<0){if(request)board.dismissProcedure(request);return}
  if(request){
    say(describeProcedure(saved.profiles[mode]!));
    if((await prompt.ask("Publish for new tickets? [y/N] › "))==="y"){
      const result=board.publishProcedure(mode,saved.revision,request);
      say(result.status===200?"Published for new tickets.":String(result.body.error));
    }else board.dismissProcedure(request);
    return;
  }
  const profile={...saved.profiles[mode]!};
  let makeDefault=saved.defaultMode===mode;
  const labels=["Implement","Review","Merge and close","Task sizing","Additional instructions","Workspace default","Save settings","Publish saved procedure","Execution strategy"];
  const keys=["builder","reviewer","closer","size"] as const;
  for(;;){
    say(describeProcedure(profile));
    const field=await select("Procedure settings",labels.map((text,i)=>i===5?text+" · "+(makeDefault?"yes":"no"):text));
    if(field<0)return;
    if (field === 8) {
      const ids = Object.keys(strategies) as Strategy[];
      const n = await select("Execution strategy",Object.values(strategies),ids.indexOf(profile.strategy ?? "auto"));
      if (n >= 0) profile.strategy = ids[n];
    }else if(field<4){
      const key=keys[field]!,items:readonly string[]=choices[key];
      const n=await select(labels[field]!,items,items.indexOf(profile[key]));
      if(n<0)continue;
      if(key==="size" && items[n]==="Use my guidance"){
        const guidance=await prompt.ask("Task sizing guidance › ");
        if(typeof guidance!=="string"||!guidance.trim())continue;
        profile.guidance=guidance;
      }
      profile[key]=items[n]!;
    }else if(field===4){
      const note=await prompt.ask("Additional instructions › ");
      if(typeof note==="string")profile.extra=note;
    }else if(field===5)makeDefault=!makeDefault;
    else if(field===6){
      const result=board.saveProcedure({profile,revision:saved.revision,makeDefault});
      say(result.status===200?"Saved procedure.":String(result.body.error));return;
    }else{
      const stored:Procedure=saved.profiles[mode]!;
      say("Publish this saved procedure for new tickets?\n"+describeProcedure(stored));
      if((await prompt.ask("Publish? [y/N] › "))==="y"){
        const result=board.publishProcedure(mode,saved.revision);
        say(result.status===200?"Published procedure.":String(result.body.error));
      }
      return;
    }
  }
}
