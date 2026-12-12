export const workshopRoles = [
  ["lead","Lead"], ["implementer","Implementer"], ["verifier","Verifier"],
  ["designer","Designer"], ["researcher","Researcher"], ["release-engineer","Release engineer"], ["technical-writer","Technical writer"],
] as const;
export const machineRoles = workshopRoles.filter(([id])=>["lead","implementer","verifier","designer","researcher"].includes(id));
export const avatarThemes = {workshop:workshopRoles, "animal-machines":machineRoles};
export const avatarShades=["#405469","#694556","#436252","#695538","#564c6d","#39666a"];

/** Numbered siblings cycle through the palette. Named agents keep a stable shade across views. */
export function avatarShade(name:string):number{
  const suffix=name.match(/-(\d{1,9})$/);
  if(suffix && Number(suffix[1])>0)return (Number(suffix[1])-1)%avatarShades.length;
  let hash=0;
  for(const char of name)hash=(Math.imul(hash,31)+char.charCodeAt(0))>>>0;
  return hash%avatarShades.length;
}

export function portraitRole(role:string,category?:string,tags:readonly string[]=[]){
  if(workshopRoles.some(([id])=>id===role))return role;
  if(category==="Quality")return "verifier";
  if(category==="Design")return "designer";
  if(category==="Research")return "researcher";
  if(category==="Engineering")return "implementer";
  if(tags.includes("QA"))return "verifier";
  if(tags.includes("Design"))return "designer";
  if(tags.includes("Research"))return "researcher";
  if(tags.includes("Coding"))return "implementer";
  return "robot";
}
