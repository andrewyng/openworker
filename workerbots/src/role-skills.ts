import {lstatSync,readFileSync,readdirSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

export function roleSkills(project?:string) {
  const result=new Map<string,{file:string;source:string}>();
  const roots=[[fileURLToPath(new URL("../skills/",import.meta.url)),"Bundled"]];
  if(project)roots.push([join(project,".agents","skills"),"Project"]);
  for(const [root,source] of roots){
    if(!root || !source || !lstatSync(root,{throwIfNoEntry:false})?.isDirectory())continue;
    for(const dir of readdirSync(root,{withFileTypes:true})){
      if(!dir.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(dir.name))continue;
      const file=join(root,dir.name,"SKILL.md");
      const stat=lstatSync(file,{throwIfNoEntry:false});
      if(stat?.isFile() && stat.size<=16384)result.set(dir.name,{file,source});
    }
  }
  return result;
}

export function roleInstructions(prompt:string,names:string[],project?:string):string {
  if(!names.length)return prompt;
  const available=roleSkills(project);
  return [prompt,...names.map(name=>{
    const skill=available.get(name);
    return skill ? "Skill · "+name+"\n"+readFileSync(skill.file,"utf8").trim() : "Use installed skill "+name+" when available.";
  })].join("\n\n");
}
