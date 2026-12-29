import type { ReviewEvidence } from "@openworkerai/harness-sdk";
import type { AgentMessage, WorkItem, WorkNotice } from "./work-board.js";

export type ReviewScope = { tickets:string[]; messages:string[]; direct?:string; delegated:boolean };
export type ReviewState = { scopes:Record<string,ReviewScope>; integration?:string };

export function addNotice(scope:ReviewScope,notice:WorkNotice) {
  const tickets=notice.itemIds ?? (notice.itemId?[notice.itemId]:[]);
  const messages=notice.userMessage && notice.id.startsWith("chat-") ? [notice.id.slice(5)] : [];
  return {...scope,tickets:[...new Set([...scope.tickets,...tickets])],
    messages:[...new Set([...scope.messages,...messages])]};
}

export function taskEvidence(
  state:ReviewState,items:WorkItem[],messages:AgentMessage[],
  scope:ReviewScope,worker?:{name:string;taskId:string},
):ReviewEvidence[]{
  const evidence:ReviewEvidence[]=[];
  const seen=new Set<string>(), cards=new Map(items.map(item=>[item.id,item]));
  function add(source:ReviewEvidence["source"],reference:string,text?:string){
    if(!text?.trim() || seen.has(reference))return;
    seen.add(reference);
    evidence.push({source,reference,text});
  }
  const operator=(id:string)=>{
    const message=messages.find(m=>m.id===id && m.agent==="lead");
    if(!message || message.writer!=="operator")throw Error("Unconfirmed operator message");
    add("operator_request","message/"+id,message.text);
  };
  for(const id of scope.messages)operator(id);
  const roots=new Set<string>(), visited=new Set<string>();
  const queue=[...scope.tickets];
  for(const id of queue){
    if(visited.has(id))continue;
    visited.add(id);
    const card=cards.get(id);
    if(!card || card.status==="cancelled")throw Error("Task unavailable");
    const ref=card.id+"/r"+card.revision;
    const parent=card.parentId ?? card.verifies;
    if(parent)queue.push(parent);else roots.add(id);
    const facts={status:card.status,parentId:card.parentId,verifies:card.verifies,assignee:card.assignee,
      submitted:card.submission?.commit ?? card.pushed?.commit,integrated:card.integrated?.commit,
      reviewTarget:card.verification?.commit,role:card.role};
    add("application_fact",ref,JSON.stringify(facts));
    const origin=card.requestRef && state.scopes[card.requestRef];
    for(const id of card.operatorNotes??[])operator(id);
    if(origin){
      add("operator_request","request/"+card.requestRef,origin.direct);
      for(const m of origin.messages)operator(m);
    }
    for(const field of ["title","description","criteria","handoff"] as const){
      const edits=card.edits?.filter(edit=>edit.field===field) ?? [];
      for(const edit of edits){
        add(edit.writer==="operator"?"operator_request":"collaborator",
          id+"/r"+edit.revision+"/"+field,edit.text);
      }
      if(!edits.length)add("collaborator",ref+"/unknown/"+field,card[field]);
    }
    add("collaborator",ref+"/report",card.report?.evidence);
    add("collaborator",ref+"/decision",card.reviewNote);
  }
  if(roots.size>1)throw Error("Multiple unrelated requests");
  if(worker){
    const current=items.find(i=>i.taskId===worker.taskId && i.assignee===worker.name && i.status==="running");
    if(!current || !visited.has(current.id))throw Error("Assignment changed");
    for(const message of messages){
      if(message.agent!=="worker:"+worker.name || message.writer!=="operator")continue;
      if(message.task===worker.taskId || (current.assignmentRef && message.assignment===current.assignmentRef))
        add("operator_request","message/"+message.id,message.text);
    }
  }else {
    add("application_fact","integration-checkout",state.integration);
    add("operator_request","current-request",scope.direct);
  }
  if(scope.delegated && !evidence.some(e=>e.source==="operator_request"))throw Error("No verified request for delegated work");
  return evidence;
}
