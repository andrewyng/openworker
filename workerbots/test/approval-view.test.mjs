import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { Mailroom } from "@openworkerai/harness-sdk";
import { openMailroomView } from "../dist/ui.js";
import { WorkBoard } from "../dist/work-board.js";
import { SessionTrace } from "../dist/trace.js";

test("approval cards describe the action and open the requesting agent's chat", async t => {
  const dir = await mkdtemp(join(tmpdir(),"ow-approval-view-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const room = new Mailroom();
  const board = new WorkBoard(join(dir,"board.json"),room,{qa:"verifier"},()=>true,()=>{});
  t.after(() => board.close());
  for (const title of ["Fix the Play button label","Verify the label"])
    board.execute({role:"lead"},"create",{title,criteria:"Check contrast"},
      {sessionId:"s_test",turnId:"request-turn",callId:title});
  const trace = new SessionTrace();
  for (const id of ["request-turn","later-turn"]) {
    trace.startManaged(id,"Claude Code","Check the Play button");
    trace.settle(id,{status:"completed",interruptions:[],finalOutput:"Checked the ticket."});
  }
  const commit = "b6354464396587b7b3f1013a9a62c24ff12e914f";
  const approvals = [
    {agent:"lead",tool:"workspace.integrate",turnId:"request-turn",requestKey:"fixture-merge",arguments:{id:"work-1",revision:6,commit}},
    {agent:"lead",tool:"work__cancel",arguments:{id:"work-2",revision:4}},
    {agent:"worker:qa",tool:"coding__run_shell",taskId:"task-1",arguments:{command:"echo '<hello>'"}},
  ];
  const view = await openMailroomView(room,trace,()=>board,()=>approvals);
  t.after(()=>view.close());
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1130,height:590}});
  const errors = [];
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto(view.url+"#approvals");
  const inbox = page.locator("#approval-inbox");
  const merge = inbox.locator("article").filter({hasText:"Fix the Play button label"});
  await merge.getByText(commit,{exact:true}).waitFor();
  assert.deepEqual(await merge.locator("dt").allTextContents(),["Ticket","Revision","Commit"]);
  assert.equal(await merge.getByRole("link",{name:"work-1"}).getAttribute("href"),"#task/work-1");
  assert.equal(await inbox.locator("pre").count(),0);
  await inbox.getByText("Cancel this ticket?").waitFor();
  await merge.getByText("View conversation").click();
  await page.waitForSelector('#agent-chat-link[aria-current="page"]');
  assert.equal(await page.evaluate(()=>document.activeElement?.closest("[data-chat-row]")?.dataset.chatRow),"work-request-turn");
  await page.getByRole("link",{name:"Board activity",exact:true}).click();
  await page.getByText("Lead tokens",{exact:true}).waitFor();
  await page.goto(view.url+"#lead/history/request-turn");
  await page.waitForURL("**/#lead/chat/request-turn");
  await page.waitForSelector('#agent-chat-link[aria-current="page"]');
  await page.goto(view.url+"#approvals");
  const worker=inbox.locator("article").filter({hasText:"qa"});
  await worker.getByText("Request details").click();
  await worker.getByText("echo '<hello>'",{exact:true}).waitFor();
  await worker.getByText("View conversation").click();
  await page.waitForURL("**/#worker/qa");
  await page.waitForSelector('#agent-chat-link[aria-current="page"]');
  assert.deepEqual(errors,[]);
});

test("operator can select a timed approval and a task receipt clears on navigation or timeout",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"ow-board-receipt-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const room=new Mailroom();
  const board=new WorkBoard(join(dir,"board.json"),room,{qa:"verifier"},()=>true,()=>{});
  t.after(()=>board.close());
  let decision;
  const request={agent:"lead",tool:"work__verify",requestKey:"verify-5",
    timedScope:"Request verification · work-5",arguments:{source:"work-5"}};
  let mode = "auto-approve";
  let activeGrants=[];

  const view=await openMailroomView(room,new SessionTrace(),()=>board,()=>decision?[]:[request],()=>"s_test",
    (key,action,minutes,scope)=>{decision={key,action,minutes,scope};activeGrants=[{id:"fixture",range:scope,ticket:scope==="ticket"?"work-5":undefined,action:"Request verification",minutes,expiresAt:Date.now()+minutes*60000}];return true;},undefined,
    {grants:()=>activeGrants,revoke:()=>{activeGrants=[];return true;},read:()=>({mode,editable:true}),change:next=>{mode=next;}});
  t.after(()=>view.close());
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  const page=await context.newPage();
  await page.goto(view.url+"#settings");
  await page.locator("#lead-approval-mode").waitFor();
  assert.equal(await page.locator("#lead-approval-mode").isDisabled(),true);
  await page.goto(view.url+"#write="+view.writeKey+"&view=settings");
  await page.locator("#lead-approval-mode").selectOption("ask");
  await page.locator("#lead-approval-settings button").click();
  await page.getByText("Saved for the next turn.").waitFor();
  assert.equal(mode,"ask");
  await page.goto(view.url+"?operator#approvals");
  await page.getByRole("button",{name:"Allow for…"}).click();
  assert.equal(await page.getByLabel("Scope",{exact:true}).inputValue(),"ticket");
  await page.getByLabel("Scope",{exact:true}).selectOption("board");
  await page.getByLabel("Duration",{exact:true}).selectOption("30");
  await page.getByRole("button",{name:"Allow for 30 minutes"}).click();
  assert.deepEqual(decision,{key:"verify-5",action:"once",minutes:30,scope:"board"});
  await page.goto(view.url+"?operator#lead");
  await page.locator("#compose-auth").hover();
  await page.locator("#auth-tooltip").waitFor();
  assert.match(await page.locator("#auth-tooltip").textContent(),/Whole Board.*Request verification[\s\S]*30m left/);
  await page.goto(view.url+"?operator#approvals");
  await page.getByRole("button",{name:"Revoke"}).click();
  await page.locator("#active-grants").waitFor({state:"hidden"});
  await page.goto(view.url+"?operator#work");
  const fresh=await browser.newContext();
  const outsider=await fresh.newPage();
  await outsider.goto(view.url+"#work");
  await outsider.locator("#board-mode summary").click();
  assert.equal(await outsider.locator("#mode-write").isDisabled(),true);
  assert.equal(await outsider.locator("#mode-help").innerText(),"Run /board in the CLI to get the operator URL.");
  await fresh.close();
  const viewer=await page.context().newPage();
  await viewer.goto(view.url+"#work");
  await viewer.locator("#new-work").waitFor();
  assert.ok(await viewer.locator("#new-work").isDisabled());
  assert.equal(await viewer.locator("#mode-label").innerText(),"View mode");
  assert.ok(await viewer.locator("#board-mode summary .icon-view").isVisible());
  const taskBounds=await viewer.locator("#new-work").boundingBox();
  const modeBounds=await viewer.locator("#board-mode summary").boundingBox();
  assert.ok(modeBounds.x >= taskBounds.x+taskBounds.width && modeBounds.x-taskBounds.x-taskBounds.width < 16);

  await viewer.locator("#board-mode summary").click();
  await viewer.locator("#mode-write").click();
  assert.equal(await viewer.locator("#mode-label").textContent(),"Operator mode");
  assert.ok(await viewer.locator("#board-mode summary .icon-operator").isVisible());
  assert.equal(await viewer.locator("#mode-help").textContent(),"Create tasks and manage agents.");
  assert.ok(await viewer.locator("#new-work").isEnabled());
  await viewer.locator("#board-mode summary").click();
  await viewer.locator("#mode-viewer").click();
  assert.ok(await viewer.locator("#new-work").isDisabled());
  assert.ok(await page.locator("#new-work").isEnabled());
  await viewer.goto(view.url+"#lead");
  await viewer.locator("#agent-text").waitFor();
  for(const id of ["agent-text","compose-mode","agent-send","agent-attach"])
    assert.ok(await viewer.locator("#"+id).isDisabled(),id);
  const denied=await viewer.evaluate(async()=> (await fetch("api/cards",{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status);
  assert.equal(denied,403);
  await page.reload();
  await page.locator("#new-work:enabled").waitFor();
  assert.equal(await page.getByRole("button",{name:"Share view-only link"}).count(),0);
  assert.ok(await page.locator("#new-work").isEnabled());
  async function create(title){
    await page.locator("#new-work").click();
    await page.locator("#work-title").fill(title);
    await page.locator("#save-work").click();
    await page.locator("#work-receipt").waitFor({state:"visible"});
  }
  await create("Receipt on ticket");
  await page.locator("#back-board").click();
  await page.locator("#work-receipt").waitFor({state:"hidden",timeout:1500});
  await create("Updated ticket");
  const card=board.snapshot().items.find(item=>item.title==="Updated ticket");
  const updated=board.browserCommand(card.id,{requestId:crypto.randomUUID(),route:"none",revision:card.revision},"s_test");
  assert.equal(updated.status,200);
  await page.locator("#work-receipt").waitFor({state:"hidden",timeout:3000});
  await page.locator("#back-board").click();
  await create("Transient receipt");
  await page.locator("#work-receipt").waitFor({state:"hidden",timeout:6000});
});
