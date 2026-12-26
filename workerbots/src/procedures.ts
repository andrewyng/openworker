// This module is shared by the terminal, Board and browser renderer.
export const modes = ["Local worktrees", "OpenShell transfers", "GitHub branches"] as const;
export const choices = {
  builder: ["Fresh agent", "Lead"],
  reviewer: ["Fresh agent", "Same as implementer", "Lead", "Implementer evidence"],
  closer: ["Lead", "Fresh agent", "Same as implementer", "Same as reviewer"],
  size: ["Lead decides", "Use my guidance"],
} as const;
export const strategies = { auto: "Let the Lead decide", single: "Single agent", parallel: "Parallel agents" } as const;
export type Strategy = keyof typeof strategies;
export function isStrategy(value: unknown): value is Strategy {
  return typeof value === "string" && Object.hasOwn(strategies, value);
}
export const compactPolicies = { auto:"Automatic", selected:"At selected milestones", every:"After every milestone" };
export type Procedure = {
  strategy?: Strategy;
  planMilestones?: boolean;
  reviewPlan?: boolean;
  requireCommit?: boolean;
  compactPolicy?: keyof typeof compactPolicies; mode: number; builder: string; reviewer: string; closer: string; size: string; guidance: string; extra: string };
export type Templates = { revision: number; defaultMode: number; profiles: Procedure[] };
export const stages = ["Assign", "Implement", "Review", "Merge and close"];
export const stepDescriptions = [
  ["Select base", "Commit in worktree", "Test submitted SHA", "Integrate locally"],
  ["Send Git bundle", "Return submitted commit", "Test in fresh sandbox", "Integrate on host"],
  ["Select repository", "Push and report branch + SHA", "Test and report SHA", "Merge verified revision"],
];
export function defaults(): Templates {
  return {revision:0, defaultMode:0, profiles:modes.map((_,mode)=>({mode,builder:"Fresh agent",reviewer:"Fresh agent",closer:"Lead",size:"Lead decides",guidance:"",extra:""}))};
}
export function validProfile(value: unknown): value is Procedure {
  if (!value || typeof value !== "object") return false;
  const p = value as Procedure;
  return [p.planMilestones,p.reviewPlan,p.requireCommit].every(v=>v===undefined || typeof v==="boolean") &&
    (p.compactPolicy===undefined || Object.hasOwn(compactPolicies,p.compactPolicy)) &&
    (p.strategy === undefined || isStrategy(p.strategy)) && Number.isInteger(p.mode) && p.mode >= 0 && p.mode < modes.length &&
    Object.entries(choices).every(([k,options]) => (options as readonly string[]).includes(p[k as keyof typeof choices])) &&
    [p.guidance,p.extra].every(s=>typeof s==="string" && s.length<=2000) && (p.size!=="Use my guidance" || !!p.guidance.trim());
}
export function stageOwners(p: Procedure): string[] {
  const owners = ["Lead"];
  let fresh = 0;
  for (const rule of [p.builder,p.reviewer,p.closer]) {
    if (rule==="Fresh agent") owners.push("Fresh agent "+String.fromCharCode(65+fresh++));
    else if (rule==="Same as implementer" || rule==="Implementer evidence") owners.push(owners[1]!);
    else if (rule==="Same as reviewer") owners.push(owners[2]!);
    else owners.push("Lead");
  }
  return owners;
}
export function describeProcedure(p:Procedure):string {
  const owners=stageOwners(p);
  return [`Mode ${p.mode+1} · ${modes[p.mode]}`, ...stages.map((stage,i)=>stage+" → "+owners[i]+" · "+stepDescriptions[p.mode]![i]),
    p.reviewer==="Implementer evidence" ? "Ask the implementer to verify the result and record checks on the ticket. Assess that evidence before integrating. Request a separate verification ticket when needed." : "",
    "Execution strategy · "+strategies[p.strategy ?? "auto"],
    p.planMilestones===false ? "Plan milestones only on request." : "Plan milestones for substantial implementation tasks.",
    p.reviewPlan ? "Show the plan in Lead chat and wait for user approval before dispatch." : "",
    p.requireCommit ? "Include at least one full commit SHA per coding milestone." : "",
    "Context management · "+compactPolicies[p.compactPolicy ?? "auto"], "Task sizing · "+(p.size==="Lead decides"?p.size:p.guidance),p.extra].filter(Boolean).join("\n");
}
