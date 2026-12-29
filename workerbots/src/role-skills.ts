import {readFileSync} from "node:fs";
import {discoverSkills} from "./skill-library.js";

/** Preserve the custom role prompt for vendor-managed workers. */
export function roleInstructions(prompt:string,names:string[],project?:string):string {
  if(!names.length)return prompt;
  const available=discoverSkills(project);
  return [prompt,...names.map(name=>{
    const skill = name.includes(":") ? available.get(name) : available.get("project:" + name) ?? available.get("bundled:" + name);
    return skill ? "Skill · "+name+"\n"+readFileSync(skill.file,"utf8").trim() : "Use installed skill "+name+" when available.";
  })].join("\n\n");
}
