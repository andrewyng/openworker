import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { chromium } from "playwright-core";
import { Harness, Mailroom } from "@openworkerai/harness-sdk";
import { openMailroomView } from "../dist/ui.js";
import { WorkBoard } from "../dist/work-board.js";
import { formatLeadPreferences } from "../dist/lead-preferences.js";
import { SessionTrace } from "../dist/trace.js";
import { call, cli, plan, privateBoard, sandbox, skipWithoutHost, until } from "./helpers.mjs";

test("Lead composer and Settings switch mid-turn without deciding pending tool requests", {skip:skipWithoutHost,timeout:90000},async t=>{
  const f=await sandbox(t);
  let log="";
  const team=cli(["team","--approval-mode","ask"],{cwd:f.work,env:f.env,onStdout:s=>{log=s;}});
  t.after(()=>team.child.kill());
  team.child.stdin.write("/board-links\n");
  const board=await until(()=>privateBoard(log));
  const snapshot=async()=>(await fetch(new URL("snapshot.json",board.base))).json();
  const post=(path,body,key=board.key)=>fetch(new URL("api/"+path,board.base),{method:"POST",
    headers:{Origin:new URL(board.base).origin,"X-OpenWorker-Write":key,"Content-Type":"application/json"},body:JSON.stringify(body)});
  team.child.stdin.write(plan([call("coding__write_file",{path:"pending.txt",content:"new"})])+"\n");
  const pending=await until(async()=>(await snapshot()).approvals[0]);
  assert.equal((await snapshot()).approvalSettings.busy,true);
  assert.equal((await post("board-settings",{approvalMode:"auto-approve"},"viewer")).status,403);
  assert.equal((await post("board-settings",{approvalMode:"bypass-approvals"})).status,409);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(board.url+"&view=lead");
  const mode=page.locator("#compose-mode");
  await page.locator("#compose-mode:enabled").waitFor();
  assert.ok(await mode.locator('option[value="bypass-approvals"]').isDisabled());
  await mode.selectOption("auto-approve");
  await page.locator("#agent-send-status").filter({hasText:"Saved for future tool calls"}).waitFor();
  assert.equal((await snapshot()).approvalSettings.mode,"auto-approve");
  await page.goto(board.url+"&view=settings%2Fapprovals");
  const settings=page.locator("#lead-approval-mode");
  await page.locator("#lead-approval-mode:enabled").waitFor();
  assert.equal(await settings.inputValue(),"auto-approve");
  assert.ok(await settings.locator('option[value="bypass-approvals"]').isDisabled());
  await settings.selectOption("ask");
  await page.locator("#lead-approval-settings button").click();
  await until(async()=>(await snapshot()).approvalSettings.mode==="ask");
  assert.equal((await snapshot()).approvals[0].requestKey,pending.requestKey);
  assert.equal((await post("approval-decisions",{key:pending.requestKey,decision:"deny"})).status,200);
  await until(async()=>!(await snapshot()).approvalSettings.busy);
  await page.waitForFunction(()=>!document.querySelector('#lead-approval-mode option[value="bypass-approvals"]').disabled);
  team.child.stdin.end("/exit\n");
  assert.equal((await team).code,0);
});

test("Board session grant covers later shell commands but not file writes", {skip:skipWithoutHost,timeout:90000},async t=>{
  const f=await sandbox(t);
  let log="";
  const team=cli(["team","--approval-mode","ask"],{cwd:f.work,env:f.env,onStdout:s=>{log=s;}});
  t.after(()=>team.child.kill());
  team.child.stdin.write("/board-links\n");
  const board=await until(()=>privateBoard(log));
  const snapshot=async()=>(await fetch(new URL("snapshot.json",board.base))).json();
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(board.url+"&view=lead");
  const shell=command=>call("coding__run_shell",{command,timeout_seconds:5});
  team.child.stdin.write(plan([shell("echo first"),shell("echo second"),call("coding__write_file",{path:"pending.txt",content:"new"})])+"\n");
  const first=await until(async()=>(await snapshot()).approvals[0]);
  const post=(extra,key=board.key)=>fetch(new URL("api/approval-decisions",board.base),{method:"POST",
    headers:{Origin:new URL(board.base).origin,"X-OpenWorker-Write":key,"Content-Type":"application/json"},
    body:JSON.stringify({key:first.requestKey,decision:"session",...extra})});
  assert.equal((await post({},"viewer")).status,403);
  assert.equal((await post({minutes:30})).status,400);
  const card=page.locator("#agent-approvals");
  const grant=card.getByRole("button",{name:"Allow shell commands for this session"});
  await grant.waitFor();
  assert.equal(await card.locator(".approval-command code").textContent(),"echo first");
  assert.doesNotMatch(await card.innerText(),/timeout|request details/i);
  await grant.click();
  const next=await until(async()=>{const a=(await snapshot()).approvals[0];return a && a.requestKey!==first.requestKey && a;});
  assert.match(next.tool,/write_file/);
  assert.equal((await post({})).status,409);
  await card.getByRole("button",{name:"Allow file writes for this session"}).waitFor();
  await card.getByRole("button",{name:"Don’t allow"}).click();
  await until(async()=>(await snapshot()).sessionTrace.turns.at(-1)?.status==="completed");
  team.child.stdin.end("/exit\n");
  assert.equal((await team).code,0);
});

test("operator manages native approval defaults, individual modes and bulk changes independently of Lead", {skip:skipWithoutHost,timeout:90000},async t=>{
  const f=await sandbox(t);
  let log="";
  const team=cli(["team","--approval-mode","ask"],{cwd:f.work,env:f.env,onStdout:s=>{log=s;}});
  t.after(()=>team.child.kill());
  team.child.stdin.write("/board-links\n");
  const board=await until(()=>privateBoard(log));
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1260,height:820}});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  const url=new URL(board.url);
  url.hash="settings/approvals";
  await page.goto(url.href);
  const defaults=page.locator("#worker-default-mode"), first=page.locator("#worker-mode-implementer-1");
  const all=page.locator("#apply-worker-default");
  await first.waitFor();
  assert.ok(await first.isDisabled() && await defaults.isDisabled() && await all.isDisabled());
  const denied=await fetch(new URL("api/worker-access",url),{method:"POST",headers:{origin:url.origin,
    "Content-Type":"application/json","X-OpenWorker-Write":"viewer"},body:JSON.stringify({action:"approval-default",previous:"auto-approve",mode:"ask"})});
  assert.equal(denied.status,403);
  await page.goto(board.url+"&view=settings%2Fmodels");
  await page.locator("#defaults-tab").click();
  const model = page.locator("#output-model"), tokens = page.locator("#output-tokens");
  await model.fill("vllm/nvidia/nemotron");
  assert.equal(await tokens.inputValue(), "16384");
  await tokens.fill("32768");
  await page.locator("#output-save").click();
  await page.locator("#output-reset:enabled").waitFor();
  await page.reload();
  await page.locator("#defaults-tab").click();
  await model.fill("vllm/nvidia/nemotron");
  assert.equal(await tokens.inputValue(), "32768");
  await page.locator("#output-reset").click();
  await page.waitForFunction(() => document.getElementById("output-tokens").value === "16384");
  await page.goto(board.url+"&view=settings%2Fapprovals");
  await page.locator("#worker-default-mode:enabled").waitFor();
  assert.equal(await defaults.inputValue(),"auto-approve");
  assert.equal(await page.locator("#lead-approval-mode").inputValue(),"ask");
  assert.deepEqual(await first.locator("option").allTextContents(),["Ask me","Approve for me"]);
  assert.deepEqual(await page.locator("#lead-approval-mode option").allTextContents(),["Ask me","Approve for me","Bypass approvals"]);
  assert.deepEqual(await defaults.locator("option").allTextContents(),["Ask me","Approve for me"]);
  assert.match(await page.locator("#lead-approval-help").innerText(),/agent asks you/);
  await first.selectOption("ask");
  await page.getByText("implementer-1 updated for future calls.").waitFor();
  assert.equal(await first.inputValue(),"ask");
  assert.equal(await page.locator("#worker-mode-implementer-2").inputValue(),"auto-approve");
  await defaults.selectOption("ask");
  assert.ok(await all.isDisabled());
  await page.locator("#worker-default-form button").click();
  await page.getByText("Default saved.",{exact:false}).waitFor();
  await all.click();
  await page.getByText("Switch 2 native workers to Ask me?").waitFor();
  await page.locator("#cancel-worker-default").click();
  assert.equal(await page.locator("#worker-mode-implementer-2").inputValue(),"auto-approve");
  await all.click();
  await page.locator("#confirm-worker-apply").click();
  await page.getByText("Default applied to all local native workers.").waitFor();
  assert.deepEqual(await page.locator("#worker-approval-list select").evaluateAll(rows=>rows.map(row=>row.value)),["ask","ask","ask"]);
  await page.locator('[data-view="worker:implementer-1"]').first().click();
  await page.locator("#compose-model:enabled").filter({hasText:"Sonnet 5.5"}).waitFor();
  assert.equal(await page.locator("#compose-mode option:checked").innerText(),"Ask me");
  await page.locator("#compose-mode").selectOption("auto-approve");
  await page.locator("#compose-mode:enabled").waitFor();
  await page.locator("#compose-auth").hover();
  await page.locator("#auth-tooltip").filter({hasText:"AI reviews the agent’s tool calls"}).waitFor();
  assert.equal(await page.locator("#compose-mode option:checked").innerText(),"Approve for me");
  await page.goto(url.href);
  await page.waitForFunction(()=>document.querySelector("#worker-mode-implementer-1")?.value==="auto-approve");
  assert.equal(await defaults.inputValue(),"ask");
  assert.equal(await page.locator("#lead-approval-mode").inputValue(),"ask");
  assert.deepEqual(errors,[]);
  team.child.stdin.end("/exit\n");
  assert.equal((await team).code,0);
});

test("procedure settings keep the saved template, workspace default and active procedure separate", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ow-procedure-settings-"));
  const room = new Mailroom();
  const board = new WorkBoard(join(dir, "board.json"), room, { qa: "verifier" }, () => false, () => {}, true, undefined, undefined, [], true);
  const view = await openMailroomView(room, new SessionTrace(), () => board, undefined, () => "s_test");
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(async () => {
    await browser.close();
    await view.close();
    board.close();
    await rm(dir, { recursive: true, force: true });
  });
  const old = board.execute({ role: "lead" }, "create", { title: "Existing ticket", criteria: "Check it" },
    { sessionId: "s_test", turnId: "test", callId: "existing" }).item;
  const page = await browser.newPage();
  await page.goto(view.url + "#write=" + view.writeKey + "&view=settings%2Fprocedure");
  await page.waitForURL(/#settings\/procedure$/);
  const editor = page.locator("#procedure-editor");
  const active = editor.locator(".procedure-current");
  await active.waitFor();
  assert.equal(await active.evaluate(el=>getComputedStyle(el).borderLeftWidth),"1px");
  await active.getByText("Local worktrees", { exact: true }).waitFor();
  assert.deepEqual(await editor.locator("form .procedure-step .step-label strong").allTextContents(), ["Assign", "Implement", "Review", "Merge and close"]);
  const templates = editor.getByRole("group", { name: "Procedure templates" });
  const github = templates.getByRole("button", { name: /GitHub branches/ });
  const publish = editor.getByRole("button", { name: "Use for new tickets" });
  await github.click();
  const notes = editor.getByLabel("Additional instructions");
  await editor.getByLabel("Execution strategy").selectOption("single");
  await editor.getByLabel("Review plans in chat before Lead dispatch").check();
  await editor.getByLabel("Native worker compaction").selectOption("selected");
  await notes.fill("Attach the GitHub Actions run.");
  assert.equal(await publish.isDisabled(), true);
  await templates.getByRole("button", { name: /Local worktrees/ }).click();
  await editor.getByLabel("Additional instructions").waitFor();
  assert.equal(await notes.inputValue(), "");
  await github.click();
  assert.equal(await notes.inputValue(), "Attach the GitHub Actions run.");
  await editor.getByRole("button", { name: "Save template" }).click();
  await editor.getByText("Template saved.", { exact: true }).waitFor();
  assert.equal(board.templates().profiles[2].extra, "Attach the GitHub Actions run.");
  assert.equal(board.templates().defaultMode, 0);
  assert.equal(board.publishedProcedure.mode, 0);
  await editor.getByRole("button", { name: "Make workspace default" }).click();
  await editor.getByText("Workspace default saved.", { exact: true }).waitFor();
  assert.equal(board.templates().defaultMode, 2);
  assert.equal(board.publishedProcedure.mode, 0);
  await publish.click();
  await active.getByText("GitHub branches", { exact: true }).waitFor();
  assert.equal(board.publishedProcedure.mode, 2);
  assert.equal(board.publishedProcedure.reviewPlan,true);
  assert.equal(board.publishedProcedure.strategy,"single");
  assert.equal(board.publishedProcedure.compactPolicy,"selected");
  assert.equal(board.snapshot().items.find(item => item.id === old.id).procedure.mode, 0);
  const planned = board.execute({role:"lead"},"plan_milestones",{
    id:old.id,revision:old.revision,milestones:[{title:"Design",criteria:"Document decisions"},{title:"Build",criteria:"Run tests"}]
  },{sessionId:"s_test",turnId:"plan",callId:"plan"});
  assert.ok(planned.item,planned.error);
  const ticket = await browser.newPage();
  await ticket.goto(view.url+"#task/"+old.id);
  await ticket.getByRole("tab",{name:"Milestones"}).click();
  await ticket.getByRole("heading",{name:"0 of 2 milestones complete"}).waitFor();
  await ticket.getByText("M1 · Design").waitFor();
  await ticket.getByRole("tab",{name:"Activity"}).click();
  await ticket.getByText("Lead · Planned milestones").waitFor();
  await ticket.close();

  const managed=await browser.newPage();
  const commit="b".repeat(40);
  await managed.route("**/snapshot.json",async route=>{
    const response=await route.fetch();
    const json=await response.json();
    const card=json.workBoard.items.find(i=>i.id===old.id);
    card.execution={runtime:"agy",source:"named"};
    card.procedure.compactPolicy="every";
    card.pushed={repository:"fixture/arcade",commit,branch:"test"};
    card.milestones[0].commits=[commit];
    await route.fulfill({response,json});
  });
  await managed.goto(view.url+"#task/"+old.id);
  await managed.getByRole("tab",{name:"Milestones"}).click();
  await managed.getByText("Context compaction is managed by Antigravity (agy).").waitFor();
  assert.equal(await managed.getByText("Compact after this step").count(),0);
  assert.equal(await managed.getByRole("link",{name:commit.slice(0,12)}).getAttribute("href"),
    "https://github.com/fixture/arcade/commit/"+commit);
  await managed.close();

  await page.getByRole("link", { name: "Appearance" }).click();
  await page.getByRole("heading", { name: "Appearance" }).waitFor();
  assert.equal(await editor.isVisible(), false);
  await page.goBack();
  await active.getByText("GitHub branches", { exact: true }).waitFor();
  const viewer = await browser.newPage();
  await viewer.goto(view.url + "#settings/procedure");
  await viewer.getByText("Active on this Board", { exact: true }).waitFor();
  assert.equal(await viewer.getByRole("combobox", { name: "Review" }).isDisabled(), true);
  assert.equal(await viewer.getByRole("button", { name: "Use for new tickets" }).isDisabled(), true);
});

test("Lead memory syncs with the native agent, protects unsaved drafts and blocks viewers", {
  skip: !process.env.OW_TS_TEST_HOST, timeout: 120000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "ow-memory-board-"));
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const room = new Mailroom();
  const board = new WorkBoard(join(dir, "board.json"), room, {}, () => false, () => {});
  const harness = await Harness.start({ executable: process.env.OW_TS_TEST_HOST, stateDir: join(dir, "state"), sandbox: "off", scripted: true });
  t.after(async () => {
    await harness.shutdown();
    board.close();
    await rm(dir, { recursive: true, force: true });
  });
  const session = await harness.createAgent({
    name: "lead", instructions: "Help plan.", memoryScope: "test/lead", approvals: { mode: "never" },
  }).newSession({ workspace });
  await board.bindLeadMemory(session.memory);
  const view = await openMailroomView(room, new SessionTrace(), () => board, undefined, () => session.id);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(async () => { await browser.close(); await view.close(); });
  const page = await browser.newPage({ viewport: { width: 1320, height: 1010 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  await page.goto(view.url + "#write=" + view.writeKey + "&view=settings%2Fmemory");
  const panel = page.locator("#lead-memory");
  const edit = name => panel.getByRole("button", { name, exact: true }).click();
  await panel.getByText("Requirements gathering").waitFor();
  assert.equal(await panel.getByRole("switch").count(), 6);
  assert.equal(await panel.getByRole("switch", { checked: true }).count(), 4);
  await edit("Add technical preferences");
  await panel.locator("#memory-content").fill("Prefer TypeScript in this project.");
  await edit("Save memory");
  await panel.getByText("Prefer TypeScript in this project.").waitFor();
  assert.equal((await session.memory.list()).entries.find(m=>m.summary==="Technical preferences").alwaysInclude,true);
  await edit("Edit Planning");
  const input = panel.getByRole("textbox", { name: "What should the Lead remember?" });
  await input.fill("Keep this draft.");
  const plan = (await session.memory.list()).entries.find(m => m.key === "planning");
  const run = await session.send("TEST_RESOURCE_GRANTS " + JSON.stringify([{
    name: "memory_update", arguments: { id: plan.id, expected_revision: plan.revision, summary: plan.summary, content: "Plan in chat." },
  }]));
  assert.equal((await run.result()).status, "completed");
  await panel.getByText(/This memory changed elsewhere/).waitFor();
  assert.equal(await input.inputValue(), "Keep this draft.");
  await edit("Reload saved version");
  await page.waitForFunction(() => document.querySelector("#memory-content").value === "Plan in chat.");
  await input.fill("Share a short plan before large changes.");
  await edit("Save memory");
  await panel.getByText("Share a short plan before large changes.").waitFor();
  assert.equal((await session.memory.read(plan.id)).content, "Share a short plan before large changes.");
  await edit("＋ Add memory");
  await panel.getByLabel("Start from an example").selectOption({ index: 1 });
  await edit("Save memory");
  const ordinary = panel.locator("#memory-list").getByText("Use pnpm for this project.");
  await ordinary.waitFor();
  const toggle = panel.getByRole("switch", { name: "Always include Package manager" });
  await toggle.click();
  await panel.getByRole("switch", { name: "Always include Package manager", checked: true }).waitFor();
  await edit("Edit Package manager");
  await edit("Delete");
  await ordinary.waitFor({ state: "hidden" });
  await edit("Edit Planning");
  await edit("Clear");
  await panel.getByRole("button", { name: "Add Planning" }).waitFor();
  await page.reload();
  await panel.getByRole("button", { name: "Add Planning" }).waitFor();
  assert.equal((await session.memory.read(plan.id)).alwaysInclude, false);
  await page.setViewportSize({ width: 430, height: 860 });
  assert.ok(await page.locator("#settings-page").evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.equal((await page.request.get(view.url + "api/lead-memory")).status(), 403);
  assert.equal((await page.request.post(view.url + "api/lead-memory", { data: {}, headers: { origin: new URL(view.url).origin } })).status(), 403);
  assert.doesNotMatch(await (await page.request.get(view.url + "snapshot.json")).text(), /Ask when a decision would materially/);
  await page.locator("#board-mode summary").click();
  await page.locator("#mode-viewer").click();
  assert.equal(await panel.isVisible(), false);
  assert.equal(await panel.locator(".memory-row").count(), 0);
  assert.deepEqual(errors, []);
});

test("Lead preferences preview and save workspace instructions with operator access", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ow-lead-preferences-"));
  const room = new Mailroom();
  const board = new WorkBoard(join(dir, "board.json"), room, {}, () => false, () => {});
  const view = await openMailroomView(room, new SessionTrace(), () => board, undefined, () => "s_test");
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(async () => {
    await browser.close();
    await view.close();
    board.close();
    await rm(dir, { recursive: true, force: true });
  });
  const operator = view.url + "#write=" + view.writeKey + "&view=settings%2Flead";
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(operator);
  const preview = page.locator("#lead-preferences-preview");
  const save = page.getByRole("button", { name: "Save preferences" });
  await preview.getByText("No preferences selected.").waitFor();
  assert.equal(await page.locator("#lead-preference-options input:checked[type=checkbox]").count(), 0);
  assert.equal(await save.isDisabled(), true);
  const second = await browser.newPage();
  await second.goto(operator);
  await second.getByText("No preferences selected.").waitFor();

  const plan = "Show me a plan for larger tasks and wait for my approval before starting.";
  const mock = "Present the screen design in chat.\nInclude the empty state.";
  await page.getByRole("checkbox", { name: "Include Plan" }).check();
  await page.getByRole("radio", { name: plan }).check();
  await page.getByRole("checkbox", { name: "Include UX and mocks" }).check();
  await page.getByRole("group", { name: "UX and mocks instructions" }).getByRole("radio", { name: "Custom instruction" }).check();
  await page.getByRole("textbox", { name: "UX and mocks custom instruction" }).fill(mock);
  assert.deepEqual(await preview.locator("h4").allTextContents(), ["Plan", "UX and mocks"]);
  assert.deepEqual(await preview.locator("p").allTextContents(), [plan, mock]);
  assert.equal(formatLeadPreferences(board.leadPreferences().preferences), "");
  await save.click();
  await page.getByText("Saved for the Lead’s next turn.").waitFor();
  assert.equal(formatLeadPreferences(board.leadPreferences().preferences), "### Plan\n\n" + plan + "\n\n### UX and mocks\n\n" + mock);

  await second.getByRole("checkbox", { name: "Include Tests" }).check();
  await second.getByRole("button", { name: "Save preferences" }).click();
  await second.getByText("Lead preferences changed in another window.").waitFor();
  assert.equal(await second.getByRole("checkbox", { name: "Include Tests" }).isChecked(), true);
  await second.getByRole("button", { name: "Reload saved preferences" }).click();
  await second.locator("#lead-preferences-preview").getByRole("heading", { name: "Plan" }).waitFor();

  await page.getByRole("checkbox", { name: "Include UX and mocks" }).uncheck();
  assert.deepEqual(await preview.locator("h4").allTextContents(), ["Plan"]);
  await save.click();
  await page.getByText("Saved for the Lead’s next turn.").waitFor();
  assert.equal(formatLeadPreferences(board.leadPreferences().preferences), "### Plan\n\n" + plan);
  await page.reload();
  await page.getByRole("checkbox", { name: "Include UX and mocks" }).check();
  assert.equal(await page.getByRole("textbox", { name: "UX and mocks custom instruction" }).inputValue(), mock);
  assert.equal(await page.getByRole("radio", { name: plan }).isChecked(), true);

  const viewer = await browser.newPage();
  await viewer.goto(view.url + "#settings/lead");
  await viewer.getByRole("heading", { name: "Operating procedure" }).waitFor();
  assert.equal(await viewer.locator('[data-settings-link="lead"]').isVisible(), false);
  assert.equal((await viewer.request.get(view.url + "api/lead-preferences")).status(), 403);
  assert.equal((await viewer.request.post(view.url + "api/lead-preferences", {
    headers: { origin: new URL(view.url).origin }, data: board.leadPreferences(),
  })).status(), 403);
  assert.deepEqual(errors, []);
});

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
  const longCommand="echo '<hello>' | "+"cat | ".repeat(45)+"cat\n"+"echo more\n".repeat(9);
  const approvals = [
    {agent:"lead",tool:"workspace.integrate",turnId:"request-turn",requestKey:"fixture-merge",arguments:{id:"work-1",revision:6,commit}},
    {agent:"lead",tool:"work__cancel",arguments:{id:"work-2",revision:4}},
    {agent:"worker:qa",tool:"coding__run_shell",taskId:"task-1",arguments:{command:longCommand,timeout_seconds:5},justification:"Check the pipeline.",reviewReason:"The destination is outside the assigned project."},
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
  assert.equal(await merge.locator("pre").count(),0);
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
  assert.equal(await worker.locator("code").textContent(),longCommand);
  assert.equal(await worker.locator("button").count(),0);
  await worker.getByText("Check the pipeline.").waitFor();
  await worker.getByText("Reviewer · The destination is outside the assigned project.").waitFor();
  assert.ok(await worker.locator(".approval-command").evaluate(el=>el.scrollWidth>el.clientWidth && el.scrollHeight>el.clientHeight));
  assert.doesNotMatch(await worker.innerText(),/timeout|request details/i);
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
  await page.goto(view.url+"#settings/approvals");
  await page.locator("#lead-approval-mode").waitFor();
  assert.equal(await page.locator("#lead-approval-mode").isDisabled(),true);
  await page.goto(view.url+"#write="+view.writeKey+"&view=settings%2Fapprovals");
  await page.locator("#lead-approval-mode").selectOption("ask");
  await page.locator("#lead-approval-settings button").click();
  await page.getByText("Saved for the next turn.").waitFor();
  assert.equal(mode,"ask");
  await page.goto(view.url+"?operator#approvals");
  await page.getByRole("button",{name:"Allow for…"}).click();
  assert.equal(await page.getByLabel("Scope",{exact:true}).inputValue(),"ticket");
  await page.getByLabel("Scope",{exact:true}).selectOption("board");
  await page.getByLabel("Duration",{exact:true}).selectOption("30");
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/approval-decisions") && response.ok()),
    page.getByRole("button",{name:"Allow for 30 minutes"}).click(),
  ]);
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

test("operator creates a subtask, edits completion and follows the same links as a viewer",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"ow-subtasks-"));
  const room=new Mailroom();
  const board=new WorkBoard(join(dir,"board.json"),room,{},()=>false,()=>{});
  const view=await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s");
  const browser=await chromium.launch({channel:"chrome"});
  t.after(async()=>{await browser.close();await view.close();board.close();await rm(dir,{recursive:true,force:true});});
  const page=await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(view.url+"#write="+view.writeKey+"&view=work");
  await page.locator("#new-work:enabled").click();
  await page.locator("#work-title").fill("Launch page");
  await page.locator("#work-description").fill("Make keyboard navigation accessible.");
  assert.equal(await page.locator("#work-description").getAttribute("rows"),"5");
  const weight=selector=>page.locator(selector).evaluate(field=>getComputedStyle(field).fontWeight);
  assert.equal(await weight("#work-editor label:has(#work-title)"),"600");
  for(const id of ["title","description","criteria","parent","strategy","note"])
    assert.equal(await weight("#work-"+id),"400",id);
  assert.equal(await page.locator("#work-auto-complete").isChecked(),false);
  await page.locator("#save-work").click();
  await page.getByRole("button",{name:/Add subtask/}).click();
  assert.equal(await page.locator("#work-parent").inputValue(),"work-1");
  await page.locator("#work-title").fill("Test counter");
  await page.locator("#save-work").click();
  await page.getByRole("link",{name:/work-1 · Launch page/}).click();
  await page.locator(".subtask-row").waitFor();
  assert.match(await page.locator(".subtask-row").textContent(),/Test counter/);
  const toggle=page.locator(".subtasks input");
  await Promise.all([page.waitForResponse(r=>r.url().endsWith("/completion") && r.ok()),toggle.check()]);
  assert.equal(board.snapshot().items[0].autoCompleteOnSubtasksDone,true);
  await page.locator("#back-board").click();
  await page.locator('[data-work="work-1"] .subtask-progress').waitFor();
  assert.equal(await page.locator('[data-work="work-1"] .subtask-progress').textContent(),"0/1");
  const viewer=await browser.newPage({viewport:{width:410,height:840}});
  viewer.setDefaultTimeout(7000);
  await viewer.goto(view.url+"#task/work-1");
  await viewer.locator(".subtasks input").waitFor();
  assert.ok(await viewer.locator(".subtasks input").isDisabled());
  assert.equal(await viewer.getByRole("button",{name:/Add subtask/}).count(),0);
  await viewer.locator(".subtask-row").click();
  await viewer.waitForURL(/#task\/work-2$/);
});


test("Add agent detects local runtimes without flags and refreshes the setup row", {
  skip: skipWithoutHost || process.platform === "win32", timeout: 60_000,
}, async t => {
  const fixture = await sandbox(t);
  const bin = join(fixture.root, "bin");
  const skill=join(fixture.work,".agents","skills","calendar");
  await mkdir(skill,{recursive:true});
  await writeFile(join(skill,"SKILL.md"),"Check calendar layouts.");
  await mkdir(bin);
  for (const name of ["claude", "codex", "opencode"]) {
    await writeFile(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  }
  let log = "";
  const team = cli(["team"], {
    cwd: fixture.work, env: { ...fixture.env, HOME: fixture.home, PATH: [bin, "/usr/bin", "/bin"].join(delimiter) },
    onStdout: text => { log = text; },
  });
  t.after(() => team.child.kill());
  team.child.stdin.write("/board-links\n");
  const board = await until(() => privateBoard(log));
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript(()=>localStorage.setItem("openworker.team.layout","readiness"));
  await page.goto(board.url + "&view=team");
  await page.locator('#team-roster[data-mode="list"] .team-card').first().waitFor();
  assert.deepEqual(await page.locator(".team-modes button").allTextContents(),["Tiles","List","Canvas"]);
  await page.locator(".team-card").filter({hasText:"implementer-1"}).click();
  await page.locator(".team-facts").getByText("Awaiting first run").waitFor();
  await page.locator("#team-role-skills").click();
  const calendar=page.locator('.role-skill-option[title="project:calendar"]');
  await calendar.getByRole("checkbox").check();
  await page.getByRole("button",{name:"Save role skills"}).click();
  await page.locator("#provider-dialog").waitFor({state:"hidden"});
  await page.locator("#team-role-skills").click();
  await calendar.waitFor();
  assert.ok(await calendar.getByRole("checkbox").isChecked());
  await page.keyboard.press("Escape");
  await page.getByRole("link",{name:"Close agent details"}).click();
  assert.equal(await page.locator(".nav-group h2").getByText("Workspace").count(),0);
  assert.equal(await page.locator("#work-link svg").count(),1);
  const appearance = await browser.newPage();
  await appearance.goto(board.url.split("#")[0]+"#settings/appearance");
  const collection = appearance.getByRole("radio",{ name:"Woodland Crew" });
  await collection.check();
  assert.equal(await appearance.locator("#avatar-options .avatar-samples").count(),4);
  await appearance.reload();
  await collection.waitFor();
  assert.ok(await collection.isChecked());
  await appearance.getByRole("radio",{name:"Mecha Squad"}).check();
  assert.ok(await appearance.locator("#avatar-variants .agent-portrait").count()>0);
  await appearance.close();
  const open = () => page.locator("#add-agent-open").click();
  const role = () => page.locator("#role-results").getByRole("button", { name: /Backend engineer/ }).click();
  const agy = page.locator(".runtime-choice").filter({ has: page.getByRole("radio", { name: "Antigravity (agy)" }) });
  await open();
  await role();
  assert.equal(await page.locator("#local-runtime-picker").evaluate(el=>getComputedStyle(el).borderTopWidth),"0px");
  for (const name of ["Claude Code", "Codex", "OpenCode"]) {
    const radio = page.getByRole("radio", { name, exact: true });
    assert.equal(await radio.isEnabled(), true);
  }
  assert.equal(await agy.getByRole("radio").isDisabled(), true);
  await agy.getByText("Not installed", { exact: true }).waitFor();
  assert.equal(await agy.getByRole("link", { name: "Setup guide for Antigravity (agy)" }).getAttribute("href"),
    "https://antigravity.google/docs/cli/getting-started/");

  await page.getByRole("radio",{name:"Claude Code",exact:true}).check();
  const picker=page.getByLabel("Choose model",{exact:true});
  assert.equal(await picker.inputValue(),"claude-sonnet-5-5");
  await picker.selectOption({label:"Fable 5.2"});
  assert.equal(await page.locator('#add-agent-form input[name=model]').inputValue(),"claude-fable-5-2");
  assert.ok((await picker.locator("option").allTextContents()).includes("Opus 5.5"));
  await page.locator('#add-agent-form input[name="name"]').fill("fable-worker");
  await page.locator("#add-agent-form button[type=submit]").click();
  await page.locator("#add-agent-dialog").waitFor({state:"hidden"});
  const saved = await (await fetch(new URL("snapshot.json",board.base))).json();
  assert.equal(saved.workBoard.staffing.managed["fable-worker"].model,"claude-fable-5-2");
  await page.locator('[data-view="worker:fable-worker"]').first().click();
  await page.locator("#compose-model").filter({hasText:"Fable 5.2"}).waitFor();
  await page.locator("#team-link").click();
  await open();
  await role();
  await page.getByRole("radio",{name:"Codex",exact:true}).check();
  await page.getByText(/Codex could not refresh/).waitFor();
  await page.locator("#add-agent-close").click();
  await page.locator('[data-view="worker:implementer-1"]').first().click();
  await page.locator("#compose-model").filter({hasText:"Sonnet 5.5"}).waitFor();
  await page.locator("#team-link").click();
  const empty=await browser.newPage();
  empty.setDefaultTimeout(8000);
  await empty.route("**/snapshot.json",async route=>{
    const response=await route.fetch(), json=await response.json();
    json.modelSettings.providers=[];
    delete json.modelSettings.nativeDefault;
    await route.fulfill({response,json});
  });
  await empty.goto(board.url+"&view=team");
  await empty.locator('[data-view="worker:implementer-1"]').first().click();
  await empty.getByRole("button",{name:"Click to configure model"}).click();
  await empty.locator("#provider-settings").waitFor();
  await empty.close();
  await writeFile(join(bin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await open();
  await role();
  await agy.getByText("Installed", { exact: true }).waitFor();
  assert.equal(await agy.getByRole("link").count(), 0);
  await agy.getByRole("radio").check();
  await page.locator("#add-agent-form button[type=submit]").click();
  await page.locator("#add-agent-dialog").waitFor({ state: "hidden" });
  const snapshot = await (await fetch(new URL("snapshot.json", board.base))).json();
  assert.equal(Object.values(snapshot.workBoard.staffing.managed).filter(worker => worker.runtime === "agy").length, 1);
  team.child.stdin.end("/exit\n");
  const result = await team;
  assert.equal(result.code, 0, result.stderr);
});

test("managed worker tool details and the final reply appear in the agent session", async t => {
  const f = await sandbox(t);
  const { codexActivity, claudeActivity } = await import("../dist/external-worker.js");
  const room = new Mailroom();
  const time = new Date().toISOString();
  const context = {sessionId:"s_test",turnId:"activity-turn",callId:"activity"};
  const board = new WorkBoard(join(f.root,"board.json"),room,{"worker-activity":"implementer"},()=>false,()=>{});
  t.after(() => board.close());
  board.execute({role:"lead"},"create",{title:"Arcade status",criteria:"Update the status file"},context);
  room.addWorker({name:"worker-activity",async run(_task, control) {
    const codex = codexActivity(control.record,true);
    const claude = claudeActivity(control.record,true);
    claude({type:"assistant",message:{content:[{type:"tool_use",id:"edit",name:"Edit",
      input:{file_path:"activity.txt",old_string:"pending",new_string:"ready"}}]}});
    claude({type:"user",message:{content:[{type:"tool_result",tool_use_id:"edit",content:"Updated"}]}});
    codex({type:"item.completed",item:{id:"command",type:"command_execution",command:"cat activity.txt",aggregated_output:"ready",exit_code:0}});
    claude({type:"assistant",message:{content:[{type:"text",text:"Arcade is ready."}]}});
    claude({type:"result",subtype:"success",result:"Arcade is ready."});
    control.record({kind:"tool",label:"workspace.submitted_diff",time,detail:"Finished",
      toolDetails:{patch:"@@ -1 +1 @@\n-pending\n+ready"}});
    return {status:"completed",text:"Submitted for review."};
  }});
  room.dispatch("worker-activity","Update the status file",context,"fixture-assignment");
  await until(() => room.snapshot().tasks[0]?.status === "completed");
  const view = await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s_test");
  t.after(() => view.close());
  const browser = await chromium.launch({channel:"chrome"});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(view.url+"#write="+view.writeKey+"&view=work");
  await page.locator("#mode-label").getByText("Operator mode",{exact:true}).waitFor();
  await page.goto(view.url+"?operator#worker/worker-activity");
  const feed = page.locator("#agent-feed");
  await feed.getByText("Arcade is ready.",{exact:true}).waitFor();
  await feed.locator(".worker-work > summary").click();
  assert.equal(await feed.getByText("Arcade is ready.",{exact:true}).count(),1);
  const command = feed.locator("details.activity-failure").filter({has:page.locator(".activity-command")});
  await command.locator("summary").click();
  await command.getByText("cat activity.txt",{exact:true}).waitFor();
  await command.getByText("Exit code 0",{exact:true}).waitFor();
  const diff = feed.locator("details.activity-failure").filter({hasText:"Submitted diff"});
  await diff.locator("summary").click();
  assert.deepEqual(await diff.locator(".patch-add code,.patch-remove code").allTextContents(),["-pending","+ready"]);
  const viewOnly = await browser.newPage();
  const payload = await (await viewOnly.request.get(view.url+"snapshot.json")).json();
  assert.ok(payload.tasks[0].trace.every(event => !event.toolDetails));
  await page.goto(view.url+"#task/work-1");
  await page.getByRole("tab",{name:"Activity"}).click();
  assert.equal(await page.locator(".activity-tool-details").count(),0);
});

async function properties(page) {
  return page.locator(".task-properties dl > div").evaluateAll(rows=>Object.fromEntries(
    rows.map(row=>[row.querySelector("dt").textContent,row.querySelector("dd").textContent])));
}

test("solo operator routes and completes personal work and answers from For you",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"ow-operator-"));
  const room=new Mailroom();
  const board=new WorkBoard(join(dir,"board.json"),room,{},()=>false,()=>{});
  const view=await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s");
  const browser=await chromium.launch({channel:"chrome"});
  t.after(async()=>{await browser.close();await view.close();board.close();await rm(dir,{recursive:true,force:true});});
  const page=await browser.newPage();
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.goto(view.url+"#write="+view.writeKey+"&view=work");
  await page.locator("#new-work:enabled").click();
  await page.locator("#work-title").fill("Test on my phone");
  await page.getByRole("radio",{name:"You",exact:true}).check();
  assert.ok(await page.locator("#work-strategy").isHidden());
  await page.locator("#save-work").click();
  await page.getByRole("heading",{name:"Assigned to you"}).waitFor();
  const owned=await properties(page);
  assert.equal(owned.Assignee,"You");
  assert.equal(owned.Status,"Assigned");
  assert.equal(owned["Needs input"],undefined);
  const viewer=await browser.newPage();
  viewer.setDefaultTimeout(5000);
  await viewer.goto(view.url+"#task/work-1");
  await viewer.getByText("Waiting for the local operator.").waitFor();
  assert.equal(await viewer.getByRole("button",{name:"Mark done"}).count(),0);
  const forbidden=await viewer.request.post(view.url+"api/cards/work-1/respond",{
    headers:{Origin:new URL(view.url).origin},data:{revision:1,action:"complete"}});
  assert.equal(forbidden.status(),403);
  await page.getByRole("button",{name:"Mark done"}).click();
  await page.locator(".operator-panel").waitFor({state:"hidden"});
  assert.equal(board.snapshot().items[0].status,"done");
  assert.equal(room.snapshot().tasks.length,0);
  const lead=(name,args)=>board.execute({role:"lead"},name,args,{sessionId:"s",turnId:"t",callId:crypto.randomUUID()});
  const task=lead("create",{title:"Design the landing page",criteria:"Review mock"}).item;
  const ask=(kind,prompt)=>{
    const revision=board.snapshot().items[1].revision;
    const result=lead("request_input",{id:task.id,revision,kind,prompt});
    assert.ok(result.item,result.error);
  };
  const file=lead("upload_artifact",{id:task.id,filename:"mobile-layout.txt",data_base64:Buffer.from("Play | Settings").toString("base64")});
  assert.ok(file.artifactId,file.error);
  ask("review","Does the layout work on mobile?");
  await page.locator("#back-board").click();
  await page.getByRole("button",{name:"For you · 1"}).click();
  assert.equal(await page.locator(".work-card").count(),1);
  await page.locator(".work-card").first().click();
  await page.getByRole("heading",{name:"Lead requested a review"}).waitFor();
  const triage=await properties(page);
  assert.equal(triage.Status,"Backlog");
  assert.equal(triage.Assignee,"Unassigned");
  assert.equal(triage["Needs input"],"You");
  assert.equal(triage["Requested by"],"Lead");
  await page.getByRole("button",{name:"View attachments"}).click();
  await page.getByRole("link",{name:"mobile-layout.txt"}).waitFor();
  await page.getByRole("button",{name:"Request changes"}).click();
  await page.getByText("Describe what should change.").waitFor();
  await page.getByLabel("Feedback for the agent").fill("Use a larger button");
  await page.getByRole("button",{name:"Request changes"}).click();
  await page.locator(".operator-panel").waitFor({state:"hidden"});
  ask("review","Approve the new button?");
  await page.getByRole("button",{name:"Approve",exact:true}).click();
  await page.locator(".operator-panel").waitFor({state:"hidden"});
  ask("question","What label should it have?");
  await page.getByLabel("Your answer").fill("Play now");
  await page.getByRole("button",{name:"Send answer"}).click();
  await page.locator(".operator-panel").waitFor({state:"hidden"});
  const answered=await properties(page);
  assert.equal(answered["Needs input"],undefined);
  assert.equal(answered["Requested by"],undefined);
  assert.equal(answered.Status,"Backlog");
  assert.deepEqual(board.snapshot().items[1].humanHistory.map(r=>r.outcome),["changes","approve","answer"]);
  assert.deepEqual(errors,[]);
});

test("an implementation question keeps its owner and workflow stage in Board, list and ticket views",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"ow-worker-question-"));
  const name="implementer-1";
  const room=new Mailroom([{name,run:async(task,control)=>{
    await new Promise(resolve=>setImmediate(resolve));
    board.recordWorkerSession(task.id,"test_session");
    const {id,revision}=board.assignment(task.id);
    const asked=board.execute({role:"worker",name,taskId:task.id},"request_input",{
      id,revision,kind:"question",prompt:"Should the leaderboard show ties?"
    },{sessionId:"test_session",turnId:"question",callId:crypto.randomUUID()});
    assert.ok(asked.item,asked.error);
    await board.waitForOperator(task.id,control.signal);
    return {status:"completed",text:"Answered"};
  }}]);
  const board=new WorkBoard(join(dir,"board.json"),room,{[name]:"implementer"},()=>true,()=>{},false,
    ()=>({assignee:name,execution:{runtime:"openworker",source:"named"}}));
  const view=await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s");
  const browser=await chromium.launch({channel:"chrome"});
  t.after(async()=>{await browser.close();await view.close();await room.close();board.close();await rm(dir,{recursive:true,force:true});});
  const command=board.browserCommand(undefined,{requestId:crypto.randomUUID(),title:"Add an arcade leaderboard",
    description:"Rank players by their best score and highlight the current player.",route:"person",target:name},"s");
  assert.equal(command.status,201);
  await until(()=>board.snapshot().items[0].humanRequest);
  const page=await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(view.url+"#write="+view.writeKey+"&view=work");
  const card=page.locator('[data-work="work-1"]');
  await card.getByText("Waiting for your answer").waitFor();
  assert.match(await card.textContent(),/implementer-1/);
  await page.locator(".view-switch").getByText("List",{exact:true}).click();
  await card.locator(".owner-pill").waitFor();
  assert.equal(await card.locator(".owner-pill").textContent(),name);
  assert.equal(await card.locator(".operator-label").textContent(),"Waiting for your answer");
  await card.click();
  await page.getByLabel("Your answer").waitFor();
  const current=await properties(page);
  assert.equal(current.Status,"In progress");
  assert.equal(current.Assignee,name);
  assert.equal(current["Needs input"],"You");
  assert.equal(current["Requested by"],name);
  const viewer=await browser.newPage({viewport:{width:410,height:840}});
  viewer.setDefaultTimeout(6000);
  await viewer.goto(view.url+"#task/work-1");
  await viewer.getByText("Waiting for the local operator.").waitFor();
  const readOnly=await properties(viewer);
  assert.equal(readOnly.Assignee,name);
  assert.equal(readOnly.Status,"In progress");
  assert.equal(readOnly["Needs input"],"Local operator");
  assert.equal(await viewer.getByRole("button",{name:"Send answer"}).count(),0);
  await page.getByLabel("Your answer").fill("Yes, use the same rank for equal scores.");
  await page.getByRole("button",{name:"Send answer"}).click();
  await page.locator(".operator-panel").waitFor({state:"hidden"});
  assert.equal((await properties(page)).Assignee,name);
  assert.equal((await properties(page))["Needs input"],undefined);
});

test("ticket Activity stays chronological and Delivery copies the full commit and branch in View mode", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ow-ticket-delivery-"));
  const room = new Mailroom();
  const board = new WorkBoard(join(dir, "board.json"), room, {}, () => false, () => {});
  const view = await openMailroomView(room, new SessionTrace(), () => board, undefined, () => "s_test");
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(async () => {
    await browser.close();
    await view.close();
    board.close();
    await rm(dir, {recursive:true, force:true});
  });
  const page = await browser.newPage({viewport:{width:1250,height:820},locale:"en-US"});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {value: {writeText: async text => {
      if (window.failCopy) throw Error("denied");
      window.copied = text;
    }}});
  });
  const commit = "abcd1234" + "e".repeat(32), branch = "feature/" + "x".repeat(85);
  const at = "2026-12-15T20:00:00Z";
  const snapshot = await (await page.request.get(view.url+"snapshot.json")).json();
  const card = {id:"work-1", title:"Fix leaderboard", status:"done", revision:7, dependencies:[],
    description:"Prevent duplicate submissions", criteria:"Exercise the regression test",
    handoff:"Keep changes local.", authors:{handoff:"operator"}, assignee:"implementer-1",
    procedure:{mode:0,reviewer:"Implementer evidence"}, submission:{commit}, integrated:{commit,branch},
    report:{commit,verdict:"ready_for_review",summary:"Fixed the duplicate.",details:"Regression test passed."},
    humanHistory:[{by:"Lead",prompt:"Keep the old record?",outcome:"answer",note:"Yes",answeredAt:at}],
    decisions:[{outcome:"accept",revision:7,note:"Checked the fix",at:"2026-12-15T20:02:00Z"}]};
  Object.assign(snapshot.workBoard, {items:[card], leadActivity:[], telemetry:{...snapshot.workBoard.telemetry,
    attempts:[], byCard:{"work-1":{implementation:211222,review:0,measured:1,partial:true}}}});
  await page.route("**/snapshot.json", route => route.fulfill({json:snapshot}));
  await page.goto(view.url+"#task/work-1");
  await page.getByRole("tab",{name:"Activity"}).click();
  const activity = page.getByRole("tabpanel",{name:"Activity"});
  assert.equal(await activity.locator(":scope > *").count(),1);
  assert.match(await activity.innerText(),/Answered[\s\S]*Accepted by Lead/);
  assert.doesNotMatch(await activity.innerText(),/Submitted commit|Handoff|Token usage|Integrated into/);
  assert.ok(await page.getByText("Keep changes local.").isHidden());
  await page.getByText("Handoff note · User").click();
  await page.getByText("Keep changes local.").waitFor();
  await page.getByText("211.2K tokens · partial",{exact:true}).click();
  await page.getByText("211,222 implementation").waitFor();
  await page.getByRole("tab",{name:"Resources"}).click();
  const delivery = page.locator(".ticket-delivery");
  await delivery.getByText("Implementer evidence").waitFor();
  await delivery.getByText("Accepted by Lead").waitFor();
  assert.equal(await delivery.locator("code").first().innerText(), "abcd1234");
  for (const [name, expected] of [["Copy commit SHA",commit],["Copy branch name",branch]]) {
    const copy = delivery.getByRole("button",{name});
    assert.equal(await copy.innerText(),"");
    await copy.press("Enter");
    assert.equal(await page.evaluate(() => window.copied), expected);
    assert.equal(await copy.getAttribute("title"),"Copied");
  }
  await delivery.getByRole("button",{name:"View report"}).click();
  await delivery.getByText("Regression test passed.").waitFor();
  await page.setViewportSize({width:390,height:844});
  assert.ok(await delivery.evaluate(e => e.scrollWidth <= e.clientWidth));
  await page.evaluate(() => { window.failCopy = true; });
  await delivery.getByRole("button",{name:"Copy commit SHA"}).click();
  await delivery.getByText("Select the full value to copy it manually.").waitFor();
  assert.equal(await delivery.locator("code").first().innerText(), commit);
  card.report.commit = "d".repeat(40);
  await page.reload();
  await page.getByRole("tab",{name:"Resources"}).click();
  await delivery.getByText("No accepted review for this commit.").waitFor();
  assert.deepEqual(errors,[]);
});

test("Board connects to a running llama.cpp server with discovery and a chat test", {skip:skipWithoutHost,timeout:60000},async t=>{
  const { createServer }=await import("node:http");
  const requests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    res.setHeader("Content-Type","application/json");
    if(req.url==="/v1/models")return res.end(JSON.stringify({data:[{id:"sample-a"},{id:"sample-b"}]}));
    if(req.url==="/v1/chat/completions"){
      requests.push(JSON.parse(Buffer.concat(chunks)).model);
      return res.end(JSON.stringify({choices:[{message:{content:"OK"}}]}));
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const f=await sandbox(t);
  let output="";
  const team=cli(["team"],{cwd:f.work,env:f.env,onStdout:text=>output=text});
  t.after(()=>team.child.kill());
  team.child.stdin.write("/board-links\n");
  const board=await until(()=>privateBoard(output));
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(board.url+"&view=settings%2Fmodels");
  const card=page.locator(".provider-card").filter({hasText:"llama.cpp"});
  await card.click();
  const dialog=page.locator("#provider-dialog");
  await dialog.getByLabel("Server base URL").fill("http://127.0.0.1:"+server.address().port);
  await dialog.getByRole("button",{name:"Find models"}).click();
  await dialog.locator("select").selectOption("sample-b");
  assert.deepEqual(requests,[]);
  await dialog.getByRole("button",{name:"Test & connect"}).click();
  await card.getByText("Connected").waitFor();
  assert.deepEqual(requests,["sample-b"]);
  assert.equal(await card.locator(".account-check").count(),1);
  team.child.stdin.end("/exit\n");
  assert.equal((await team).code,0);
});

async function inspectorFixture(t) {
  const dir=await mkdtemp(join(tmpdir(),"ow-inspect-"));
  const room=new Mailroom();
  const board=new WorkBoard(join(dir,"board.json"),room,{},()=>false,()=>{});
  const view=await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s_test");
  t.after(async()=>{await view.close(); board.close(); await rm(dir,{recursive:true,force:true});});
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1260,height:820},locale:"en-US"});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  const snapshot=await (await page.request.get(view.url+"snapshot.json")).json();
  const time="2026-12-15T20:00:00Z",ref="work-1/2";
  const task={id:"task-1",worker:"finch",text:"Check keyboard navigation.",result:"All checks passed.",
    assignmentRef:ref,status:"completed",createdAt:time};
  snapshot.tasks=[task];
  snapshot.messages=[
    {id:1,kind:"assignment",worker:"finch",from:"lead",to:"worker",taskId:task.id,text:task.text,time},
    {id:2,kind:"result",worker:"finch",from:"worker",to:"lead",taskId:task.id,text:task.result,time},
    {id:3,kind:"message",worker:"jay",from:"worker",to:"lead",text:"Jay only",time}
  ];
  Object.assign(snapshot.workBoard,{roles:{finch:"implementer",jay:"verifier"},
    rooms:[{id:"dm:"+"a".repeat(24),kind:"dm",members:["finch","jay"],title:"finch & jay"}],
    items:[{id:"work-1",title:"Keyboard navigation",status:"review",revision:4,dependencies:[],
      assignee:"finch",assignmentRef:ref,taskId:task.id,criteria:"Check focus order",description:"Check the menu"}],
    assignments:[{card:"work-1",title:"Keyboard navigation",ref,worker:"finch",time,
      updates:[{time:"2026-12-15T20:01:00Z",kind:"submission",text:"decaf123"+"0".repeat(32)}]}]});
  await page.route("**/snapshot.json",route=>route.fulfill({json:snapshot}));
  return {page,snapshot,view,errors};
}

test("task details keep tabs accessible and remember subtask expansion across refreshes",async t=>{
  const {page,snapshot,view,errors}=await inspectorFixture(t);
  const [parent]=snapshot.workBoard.items;
  parent.description=Array.from({length:9},(_,i)=>"- Requirement "+(i+1)).join("\n");
  const children=Array.from({length:4},(_,i)=>({
    id:"work-"+(i+2),parentId:parent.id,title:"Part "+(i+1),status:i===3?"running":"done",revision:1,dependencies:[],criteria:"Test"
  }));
  snapshot.workBoard.items.push(...children);
  parent.subtasks=children;
  await page.goto(view.url+"#task/work-1");
  const toggle=page.locator(".subtask-toggle");
  const visible=page.locator(".subtask-row:visible");
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"),"true");
  assert.equal(await visible.count(),3);
  assert.match(await toggle.innerText(),/3\/4/);
  const preview=page.locator(".ticket-description .description-preview");
  assert.ok(await preview.evaluate(el=>el.clientHeight<=6*parseFloat(getComputedStyle(el).lineHeight)+1));
  await page.locator(".ticket-description-toggle").click();
  assert.equal(await preview.count(),0);
  await page.locator(".ticket-description-toggle").click();
  await page.getByRole("button",{name:"Show all 4 subtasks"}).click();
  assert.equal(await visible.count(),4);
  await page.getByRole("button",{name:"Show fewer"}).click();
  assert.equal(await visible.count(),3);
  await toggle.click();
  assert.equal(await visible.count(),0);
  await page.getByRole("tab",{name:"Activity"}).click();
  assert.equal(await toggle.getAttribute("aria-expanded"),"false");
  await toggle.click();
  children[3].status="done";
  parent.status="done";
  parent.revision++;
  await toggle.filter({hasText:"4/4"}).waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"),"false");
  assert.equal(await page.locator(".subtasks input").count(),0);
  assert.ok(await page.getByRole("tab",{name:"Resources"}).evaluate(el=>el.getBoundingClientRect().bottom<innerHeight));
  await toggle.focus();
  await page.keyboard.press("Enter");
  assert.equal(await visible.count(),3);
  await page.getByRole("tab",{name:"Acceptance"}).click();
  assert.equal(await toggle.getAttribute("aria-expanded"),"true");
  assert.deepEqual(errors,[]);
});

test("desktop sidebar gives agent names room and leaves the composer usable with Inspect",async t=>{
  const {page,view,errors}=await inspectorFixture(t);
  await page.goto(view.url+"#write="+view.writeKey+"&view=lead");
  const sidebar=page.locator(".sidebar"),inspect=page.locator("#agent-tasks");
  await page.locator("#hide-sidebar").focus();
  await page.keyboard.press("Enter");
  await sidebar.waitFor({state:"hidden"});
  assert.ok(await page.locator("#show-sidebar").evaluate(el=>el===document.activeElement));
  await page.reload();
  await page.locator("#show-sidebar").waitFor();
  assert.ok((await page.locator(".workspace").boundingBox()).width>1200);
  await page.locator("#show-sidebar").click();
  await sidebar.waitFor();
  await page.locator("#agent-inspect").click();
  await inspect.waitFor();
  for(const [width,expected] of [[1440,260],[1260,260],[1100,231],[920,200]]){
    await page.setViewportSize({width,height:800});
    assert.equal((await sidebar.boundingBox()).width,expected);
    const input=await page.locator("#agent-text").boundingBox();
    const send=await page.locator("#agent-send").boundingBox();
    assert.ok(input.width>100 && input.x>=expected);
    assert.ok(send.x+send.width<=(await inspect.boundingBox()).x);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
  }
  assert.deepEqual(errors,[]);
});

test("Board mode menu aligns icons with each label and keeps the trigger borderless",async t=>{
  const {page,view,errors}=await inspectorFixture(t);
  await page.goto(view.url+"#write="+view.writeKey+"&view=lead");
  const trigger=page.locator("#board-mode summary");
  await trigger.getByText("Operator mode",{exact:true}).waitFor();
  const font=locator=>locator.evaluate(el=>{
    const style=getComputedStyle(el);
    return [style.fontFamily,style.fontSize,style.fontWeight];
  });
  const center=async locator=>{
    const box=await locator.boundingBox();
    return box.y+box.height/2;
  };
  const label=trigger.locator("#mode-label"),chevron=trigger.locator("svg.mode-chevron");
  assert.equal(await trigger.evaluate(el=>getComputedStyle(el).borderTopWidth),"0px");
  assert.equal(await center(chevron),await center(label));
  await trigger.press("Enter");
  assert.notEqual(await chevron.evaluate(el=>getComputedStyle(el).transform),"none");
  for(const id of ["mode-write","mode-viewer"]){
    const button=page.locator("#"+id),title=button.locator("span");
    assert.deepEqual(await font(title),await font(label));
    assert.equal(await center(button.locator("svg:first-child")),await center(title));
    assert.equal((await button.locator("small").boundingBox()).x,(await title.boundingBox()).x);
  }
  assert.equal(await center(page.locator("#mode-write .mode-check")),await center(page.locator("#operator-label")));
  assert.equal(await page.locator("#mode-viewer .mode-check").isVisible(),false);
  await page.locator("#mode-viewer").click();
  await trigger.click();
  assert.ok(await page.locator("#mode-viewer .mode-check").isVisible());
  assert.equal(await page.locator("#mode-write .mode-check").isVisible(),false);
  await page.keyboard.press("Escape");
  assert.ok(await page.locator(".mode-menu").isHidden());
  assert.deepEqual(errors,[]);
});

test("agent composer follows its draft, attachments and available width in both themes",async t=>{
  const {page,snapshot,view,errors}=await inspectorFixture(t);
  snapshot.modelSettings={lead:{runtime:"openworker",model:"chatgpt/gpt-6.2-sol",editable:true},
    providers:[{id:"chatgpt",configured:true}]};
  snapshot.approvalSettings={mode:"ask",editable:true};
  await page.emulateMedia({colorScheme:"light"});
  await page.goto(view.url+"#write="+view.writeKey+"&view=lead");
  const input=page.locator("#agent-text"),composer=page.locator("#agent-compose");
  const compact=async yes=>page.locator(yes?"#agent-compose.compact":"#agent-compose:not(.compact)").waitFor();
  const css=(selector,name,pseudo)=>page.locator(selector).first().evaluate((el,[n,p])=>getComputedStyle(el,p)[n],[name,pseudo]);
  await compact(true);
  assert.equal(await css(".sidebar","backgroundColor"),"rgb(249, 249, 249)");
  assert.equal(await css(".sidebar .nav-item","fontSize"),"13.4px");
  assert.equal(await css(".sidebar .nav-item","fontWeight"),"500");
  assert.ok(parseFloat(await css(".sidebar .nav-item","letterSpacing"))<0);
  assert.equal(await css(".sidebar .nav-group h2","fontWeight"),"450");
  assert.equal(await css("#agent-text","letterSpacing"),"normal");
  assert.equal(await css("#agent-compose","backgroundColor"),"rgb(255, 255, 255)");
  assert.equal(await css("#agent-scroll [aria-pressed=true]","backgroundColor"),"rgb(234, 234, 234)");
  assert.equal(await css("#agent-scroll .agent-portrait","backgroundColor"),"rgba(0, 0, 0, 0)");
  assert.match(await css("#agent-scroll .agent-portrait","clipPath","::after"),/^polygon/);
  assert.ok((await composer.boundingBox()).width<=816);
  const first=(await composer.boundingBox()).height;
  const glow=await css("#agent-compose","boxShadow");
  await input.fill("Check export.");
  assert.notEqual(await css("#agent-compose","boxShadow"),glow);
  await compact(true);
  await input.press("Shift+Enter");
  await compact(false);
  assert.equal(await input.inputValue(),"Check export.\n");
  await input.press("Backspace");await compact(true);
  await input.fill("A long instruction that should wrap. ".repeat(6));
  await compact(false);
  assert.ok((await composer.boundingBox()).height>first);
  await input.fill("Use this file");
  await compact(true);
  await page.locator("#agent-file").setInputFiles({name:"example.md",mimeType:"text/markdown",buffer:Buffer.from("Test data")});
  await compact(false);
  await page.locator('[data-view="worker:finch"]').click();
  await page.locator("#compose-attachment").waitFor({state:"hidden"});
  await input.fill("Worker draft");
  await page.locator('[data-view="lead"]').click();
  await page.locator("#compose-attachment").waitFor({state:"visible"});
  assert.equal(await input.inputValue(),"Use this file");
  await page.locator("#compose-attachment").getByRole("button",{name:"Remove attachment"}).click();
  await compact(true);
  await page.emulateMedia({colorScheme:"dark"});
  assert.equal(await css(".sidebar","backgroundColor"),"rgb(32, 32, 32)");
  assert.equal(await css("#agent-compose","backgroundColor"),"rgb(23, 23, 23)");
  await page.setViewportSize({width:390,height:844});
  await compact(false);
  assert.equal(await page.locator(".room-nav-empty:visible").count(),0);
  const send=await page.locator("#agent-send").boundingBox();
  assert.ok(send.y+send.height<=844 && send.x+send.width<=390);
  await page.setViewportSize({width:1260,height:820});
  await compact(true);
  assert.equal(await input.inputValue(),"Use this file");
  assert.deepEqual(errors,[]);
});

test("message bubbles fit the text and show delivery details on demand while pending stays visible",async t=>{
  const {page,snapshot,view,errors}=await inspectorFixture(t);
  const time=new Date().toISOString();
  snapshot.workBoard.agentMessages=[
    {id:"one",text:"Hey",agent:"lead",time,delivery:"turn"},
    {id:"two",text:"Check export",agent:"lead",time,source:"CLI",delivery:"steering"},
    {id:"three",text:"Please wait",agent:"lead",time},
    {id:"four",text:"OK",agent:"worker:finch",time,delivery:"tool"},
  ];
  await page.goto(view.url+"#lead");
  const row=id=>page.locator('#agent-feed [data-chat-row="'+id+'"]');
  const opacity=id=>row(id).locator("header").evaluate(el=>getComputedStyle(el).opacity);
  await row("one").waitFor();
  await page.mouse.move(8,8);
  assert.equal(await opacity("one"),"0");
  assert.ok((await row("one").locator(".chat-content").boundingBox()).width<95);
  await row("one").locator(".chat-content").hover();
  assert.equal(await opacity("one"),"1");
  assert.match(await row("one").innerText(),/Browser · Delivered/);
  await row("one").focus();
  await page.mouse.move(8,8);
  assert.equal(await opacity("one"),"1");
  await page.locator("#agent-inspect").focus();
  assert.equal(await opacity("one"),"0");
  for(const id of ["two","three"])assert.equal(await opacity(id),"1");
  assert.match(await row("two").innerText(),/CLI · Steering requested/);
  assert.match(await row("three").innerText(),/Queued for Lead/);
  await page.locator('[data-view="worker:finch"]').click();
  await row("four").waitFor();
  assert.equal(await opacity("four"),"0");
  await row("four").locator(".chat-content").click();
  await page.mouse.move(8,8);
  assert.equal(await opacity("four"),"1");
  assert.deepEqual(errors,[]);
});

test("agent chat shows elapsed work, safe links in bold text and a live clock independent of the timeline",async t=>{
  const {page,snapshot,view,errors}=await inspectorFixture(t);
  const start=new Date(Date.now()-240000).toISOString();
  const end=new Date(Date.parse(start)+115000).toISOString();
  const event={kind:"tool",time:start,label:"coding.run_shell",detail:"Finished"};
  const finished={id:"first",time:start,finishedAt:end,status:"completed",model:"test",events:[event],
    result:"**PixelBoard is ready. [Open the local preview](http://127.0.0.1:54766/).** All checks passed.\n\n**[Unsafe](javascript:alert)**"};
  const running={id:"second",time:new Date(Date.now()-45000).toISOString(),status:"running",
    model:"test",events:[{...event,detail:"Started"}]};
  snapshot.sessionTrace.turns=[finished,running];
  snapshot.tasks[0].trace=[event];
  snapshot.tasks[0].createdAt=start;
  snapshot.messages[1].time=end;
  await page.goto(view.url+"#lead");
  const feed=page.locator("#agent-feed");
  const summary=feed.locator(".lead-work > summary").first();
  await summary.waitFor();
  assert.equal(await summary.innerText(),"Worked for 1m 55s");
  assert.equal(await summary.evaluate(el=>getComputedStyle(el).fontWeight),"400");
  const link=feed.getByRole("link",{name:"Open the local preview"});
  assert.equal(await link.getAttribute("href"),"http://127.0.0.1:54766/");
  assert.equal(await link.evaluate(el=>el.closest("strong") && getComputedStyle(el.parentElement).fontWeight),"600");
  assert.equal(await feed.locator('a[href^="javascript:"]').count(),0);
  assert.equal(await feed.locator(".chat-body header strong").first().evaluate(el=>getComputedStyle(el).fontWeight),"500");
  assert.equal(await feed.locator(".chat-avatar").first().evaluate(el=>getComputedStyle(el).backgroundColor),"rgba(0, 0, 0, 0)");
  await summary.click();
  await feed.getByText("Ran a command",{exact:true}).waitFor();
  const clock=feed.locator("[data-working-since]");
  const initial=await clock.innerText();
  await page.waitForFunction(value=>document.querySelector("#agent-feed [data-working-since]").textContent!==value,initial);
  assert.equal(await feed.locator(".lead-work[open]").count(),2);
  const dot=feed.locator(".working-dots span").first();
  await page.emulateMedia({reducedMotion:"no-preference"});
  assert.equal(await dot.evaluate(el=>getComputedStyle(el).animationName),"work-pulse");
  await page.emulateMedia({reducedMotion:"reduce"});
  assert.equal(await dot.evaluate(el=>getComputedStyle(el).animationName),"none");
  snapshot.approvals=[{agent:"lead",turnId:"second",tool:"coding__run_shell"}];
  await feed.locator(".work-status").filter({hasText:"Waiting for your approval"}).waitFor();
  assert.equal(await clock.count(),0);
  await page.locator('[data-view="worker:finch"]').first().click();
  await feed.locator(".worker-work > summary").filter({hasText:"Worked for 1m 55s"}).waitFor();
  snapshot.tasks[0].status="running";
  await feed.locator(".worker-work .working-dots").waitFor();
  assert.deepEqual(errors,[]);
});

test("Inspect scopes handoffs and conversations, keeps ticket submissions and redirects Diagnostics bookmarks",async t=>{
  const {page,view,errors}=await inspectorFixture(t);
  await page.goto(view.url+"#mailroom");
  const panel=page.locator("#agent-tasks");
  await panel.getByText("Jay only").waitFor();
  assert.equal(await page.getByText("Diagnostics",{exact:true}).count(),0);
  assert.equal(await panel.locator("#agent-rooms a").count(),0);
  await page.locator('[data-view="worker:finch"]').click();
  await panel.waitFor({state:"visible"});
  await panel.locator("#agent-messages > summary").click();
  const mail=panel.locator("#agent-mail");
  await mail.getByText("All checks passed.").waitFor();
  assert.doesNotMatch(await mail.innerText(),/Jay only/);
  assert.match(await mail.innerText(),/finch → Lead[\s\S]*Lead → finch/);
  assert.match(await panel.locator("#agent-rooms").innerText(),/finch & jay/);
  await mail.getByText("All checks passed.").click();
  await mail.getByRole("link",{name:"work-1"}).click();
  await page.getByRole("tab",{name:"Activity"}).click();
  const activity=page.getByRole("tabpanel",{name:"Activity"});
  await activity.getByText("Assigned to finch").click();
  assert.match(await activity.innerText(),/Check keyboard navigation.[\s\S]*All checks passed.[\s\S]*finch submitted a commit[\s\S]*decaf123/);
  await page.goto(view.url+"#trace");
  await page.locator("#agent-history").waitFor();
  assert.equal(new URL(page.url()).hash,"#lead/activity");
  assert.deepEqual(errors,[]);
});

test("Inspect shows per-agent usage, milestones, tools, MCP access and scoped approvals",async t=>{
  const {page,view,errors,snapshot}=await inspectorFixture(t);
  const board=snapshot.workBoard;
  snapshot.modelSettings={lead:{runtime:"openworker",model:"chatgpt/gpt-6.2-sol"},
    providers:[{id:"chatgpt",configured:true}],roleConnectors:true};
  snapshot.approvalSettings={mode:"ask"};
  snapshot.approvalGrants=[{range:"board",action:"Read ticket",expiresAt:Date.now()+600000}];
  snapshot.approvals=[{agent:"worker:finch",tool:"coding__run_shell",taskId:"task-1",arguments:{command:"npm test"}}];
  board.staffing={managed:{finch:{runtime:"openworker",model:"chatgpt/gpt-6.2-sol",approvalMode:"auto-approve"},
    jay:{runtime:"codex"}},types:{}};
  board.items[0].milestones=[{title:"Plan",completedAt:"2026-12-15T20:00:00Z"},{title:"Check focus order"}];
  board.telemetry.contexts=[{agent:"finch",used:96000,capacity:200000,compactions:2,
    skills:[{name:"accessibility",description:"Test keyboard controls.",source:"project"}],
    tools:["work__get","workspace__submit","coding__run_shell"]}];
  snapshot.tasks.push({id:"task-2",text:"Review",worker:"jay",status:"running",
    createdAt:"2026-12-15T20:00:00Z",trace:[{kind:"tool",time:"2026-12-15T20:00:01Z",label:"review.check",detail:"Started"}]});
  const requests=[];
  await page.route("**/api/worker-access",async route=>{
    const {action,role}=route.request().postDataJSON();
    requests.push([action,role]);
    await route.fulfill({json:{assigned:[{connection:"docs",tool:"search"}],connections:[
      {id:"docs",label:"Project docs",status:"connected",tools:[{name:"search"},{name:"delete_page"}]},
      {id:"other",label:"Other account",status:"connected",tools:[]}
    ]}});
  });
  await page.goto(view.url+"#write="+view.writeKey+"&view=lead");
  await page.locator('[data-view="worker:finch"]').click();
  const inspect=page.getByRole("button",{name:"Inspect session"});
  const closed=await inspect.boundingBox();
  assert.equal((await inspect.textContent()).trim(),"");
  assert.equal(await page.locator(".agent-controls").evaluate(el=>getComputedStyle(el).borderBottomWidth),"0px");
  await inspect.click();
  const panel=page.locator("#agent-tasks");
  await panel.getByText("48%").waitFor();
  assert.deepEqual(await inspect.boundingBox(),closed);
  assert.equal((await panel.boundingBox()).y,(await page.locator(".agent-controls").boundingBox()).y);
  const composer=await page.locator("#agent-compose").boundingBox();
  assert.ok(composer.x+composer.width<=(await panel.boundingBox()).x);
  assert.match(await panel.innerText(),/Awaiting approval/);
  assert.match(await panel.innerText(),/6\.2/);
  assert.match(await panel.innerText(),/Milestone 2 of 2/);
  assert.match(await panel.innerText(),/96,000 \/ 200,000/);
  assert.match(await panel.innerText(),/2 compactions recorded/);
  assert.equal(await panel.locator("meter").getAttribute("max"),"200000");
  assert.deepEqual(requests,[]);
  await panel.locator("#agent-skills > summary").click();
  await panel.getByText("accessibility",{exact:true}).click();
  await panel.getByText("Test keyboard controls.").waitFor();
  await panel.locator("#agent-permissions > summary").click();
  assert.match(await panel.locator("#inspect-permissions").innerText(),/Approve for me[\s\S]*coding.run_shell/);
  assert.doesNotMatch(await panel.innerText(),/Read ticket/);
  await panel.locator("#agent-tools > summary").click();
  await panel.getByText("Project docs · Connected").click();
  await panel.getByText("search",{exact:true}).waitFor();
  assert.deepEqual(requests,[["role-tools","implementer"]]);
  assert.doesNotMatch(await panel.textContent(),/Other account|delete_page/);
  await panel.getByText("Workspace · 1",{exact:true}).click();
  await panel.getByText("workspace.submit",{exact:true}).waitFor();
  await page.locator("#board-mode > summary").click();
  await page.locator("#mode-viewer").click();
  await panel.getByText("Connection details are available in Operator mode.").waitFor();
  assert.doesNotMatch(await panel.textContent(),/Project docs|workspace.submit/);
  await page.locator('[data-view="worker:jay"]').click();
  assert.equal(await inspect.getAttribute("aria-expanded"),"true");
  await panel.locator("#agent-tools > summary").click();
  await panel.getByText("Tools seen in activity").waitFor();
  assert.match(await panel.textContent(),/review.check/);
  assert.doesNotMatch(await panel.textContent(),/finch|Project docs|accessibility/);
  snapshot.workBoard.telemetry.contexts.push({agent:"lead",used:25,capacity:24000});
  await page.locator('[data-view="lead"]').click();
  assert.ok(await panel.isVisible());
  await panel.getByText("<1%",{exact:true}).waitFor();
  await panel.locator("#agent-permissions > summary").click();
  assert.match(await panel.innerText(),/Read ticket · Whole Board/);
  await page.setViewportSize({width:390,height:800});
  const size=await panel.boundingBox();
  assert.ok(size.x>=0 && size.width+size.x<=391);
  await inspect.click();
  await panel.waitFor({state:"hidden"});
  assert.deepEqual(errors,[]);
});

test("scheduler regression: one answer in Lead chat unblocks planning without steering",async t=>{
  const {home}=await sandbox(t);
  const room=new Mailroom();
  const board=new WorkBoard(join(home,"board.json"),room,{},()=>false,()=>{});
  const view=await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s");
  t.after(async()=>{await view.close();board.close();await room.close();});
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(7000);
  const lead=(name,args)=>board.execute({role:"lead"},name,args,{sessionId:"s",turnId:"t",callId:crypto.randomUUID()});
  const task=lead("create",{title:"Build me a scheduler app",criteria:"Build me a scheduler app"}).item;
  const ask=(card)=>lead("request_input",{id:card.id,revision:card.revision,kind:"question",
    recommended:0,choices:["Personal calendar — Manage your events","Appointment booking — Let others book","Team shifts — Schedule work","Something else — Describe your needs"],prompt:"What kind of scheduler should I build: a personal calendar, an appointment booking app, or a staff shift planner?"}).item;
  const pending=ask(task);
  const plan=revision=>lead("plan_milestones",{id:task.id,revision,milestones:[
    {title:"Build the personal weekly calendar",criteria:"Edit events"},{title:"Verify and submit",criteria:"Events survive reload"}]});
  assert.match(plan(pending.revision).error,/operator/);
  await page.goto(view.url+"#write="+view.writeKey+"&view=lead");
  await page.locator("#ticket-reply").getByText(/personal calendar/).waitFor();
  const answer="start with a personal calendar with a weekly view, editable events, and storage in your browser.";
  const panel=page.locator("#ticket-reply");
  const choices=panel.locator(".question-choices button");
  await panel.getByText("Recommended").waitFor();
  const tops=await choices.evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().top));
  assert.equal(new Set(tops).size,4);
  assert.ok(await panel.evaluate(n=>n.scrollHeight<=n.clientHeight));
  await choices.first().click();
  const draft=await page.locator("#agent-text").inputValue();
  assert.match(draft,/^Personal calendar/);
  await panel.getByText("Answer later").click();
  assert.equal(await page.locator("#agent-text").inputValue(),"");
  await page.reload();
  await panel.locator("select").waitFor();
  assert.equal(await panel.locator("select").inputValue(),"");
  await page.locator("#agent-text").fill("A separate message");
  await page.locator("#agent-text").press("Enter");
  await until(()=>board.snapshot().items[0].humanRequest && board.workspaceSnapshot().agentMessages.length===1);
  await page.waitForFunction(()=>!document.querySelector("#ticket-reply").inert && !document.querySelector("#agent-text").value);
  await panel.locator("select").selectOption({index:1});
  assert.equal(await page.locator("#agent-text").inputValue(),draft);
  await page.locator("#agent-text").fill(answer);
  await page.locator("#agent-text").press("Enter");
  await page.locator("#ticket-reply").waitFor({state:"hidden"});
  const updated=board.snapshot().items[0];
  assert.equal(updated.humanRequest,undefined);
  assert.deepEqual(updated.humanHistory.map(r=>r.note),[answer]);
  assert.equal(board.pendingNotices().filter(n=>n.text.includes("answered")).length,1);
  assert.throws(()=>board.respondAsOperator(task.id,{action:"answer",revision:pending.revision,note:answer}));
  assert.equal(plan(updated.revision).item.milestones.length,2);
  await page.reload();
  await page.locator("#agent-feed").getByText(answer).waitFor();
  const other=ask(lead("create",{title:"Second",criteria:"Check"}).item);
  await page.locator("#ticket-reply").waitFor();
  await page.locator("#agent-text").fill("draft");
  const third=lead("create",{title:"Calendar preferences",criteria:"Set a default"}).item;
  const advisory=lead("request_input",{id:third.id,revision:third.revision,kind:"question",
    prompt:"Start the week on which day?",blocking:false,defaultAnswer:"Monday"}).item;
  const target=panel.locator("select");
  await panel.locator("option").filter({hasText:"Answer "+third.id}).waitFor({state:"attached"});
  const secondKey=await target.inputValue();
  await target.selectOption({label:"Answer "+third.id+" · Lead"});
  await panel.getByText("Optional · Continuing with Monday").waitFor();
  assert.equal(await page.locator("#agent-text").inputValue(),"");
  await page.locator("#agent-text").fill("Sunday");
  await target.selectOption(secondKey);
  assert.equal(await page.locator("#agent-text").inputValue(),"draft");
  board.respondAsOperator(other.id,{revision:other.revision,action:"answer",note:"Elsewhere"});
  await page.locator("#ticket-reply").getByText(/draft is saved/).waitFor();
  assert.equal(await page.locator("#agent-text").inputValue(),"draft");
  await target.selectOption({label:"Answer "+third.id+" · Lead"});
  assert.equal(await page.locator("#agent-text").inputValue(),"Sunday");
  await page.locator("#agent-text").press("Enter");
  await panel.waitFor({state:"hidden"});
  assert.equal(board.snapshot().items.find(item=>item.id===advisory.id).humanHistory[0].note,"Sunday");
});

test("operator previews a Lead reply and explicitly attaches Markdown to the chosen backlog ticket",async t=>{
  const {home}=await sandbox(t);
  const room=new Mailroom();
  const board=new WorkBoard(join(home,"board.json"),room,{},()=>false,()=>{});
  for(const title of ["Calendar","Booking"])board.execute({role:"lead"},"create",{title,criteria:"Weekly view"},
    {sessionId:"s",turnId:"t",callId:crypto.randomUUID()});
  const trace=new SessionTrace();
  trace.startManaged("proposal","Lead","Discuss the journey");
  trace.settle("proposal",{status:"completed",interruptions:[],finalOutput:"## Calendar journey\n\nCreate an event, then reload."});
  const view=await openMailroomView(room,trace,()=>board,undefined,()=>"s");
  t.after(async()=>{await view.close();board.close();await room.close();});
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5500);
  await page.goto(view.url+"#write="+view.writeKey+"&view=lead");
  const attach=page.getByRole("button",{name:"Attach as plan"});
  await attach.click();
  await page.locator("#plan-preview").getByText(/Create an event/).waitFor();
  assert.ok(await page.locator("#plan-save").isDisabled());
  await page.locator("#plan-cancel").click();
  assert.equal(board.snapshot().items[0].plans,undefined);
  await attach.click();
  await page.locator("#plan-ticket").selectOption("work-1");
  await page.locator("#plan-save").click();
  await page.getByText("Plan on work-1").click();
  await page.getByRole("tab",{name:"Resources"}).click();
  assert.equal(await page.getByText("Download Markdown").getAttribute("download"),"work-1-plan-v1.md");
  assert.equal(board.snapshot().items[1].plans,undefined);
  assert.equal(room.snapshot().tasks.length,0);
});

test("live tools group around commentary, fold on completion and preview only known local references",async t=>{
  const {page,view,snapshot,errors}=await inspectorFixture(t);
  const time=i=>new Date(Date.now()-20000+i*1000).toISOString();
  const events=[1,2,4,5,6].map(i=>({kind:"tool",label:"coding.run_shell",detail:i===6?"Failed":"Finished",
    time:time(i),callId:"call-"+i,commandName:"git status"}));
  const turn={id:"tools",time:time(0),status:"running",model:"test",events,messages:[
    {time:time(3),text:"Checking the second folder."}]};
  snapshot.sessionTrace.turns=[turn];
  snapshot.workBoard.items[0].integrated={commit:"abcdef12"+"0".repeat(32),branch:"demo"};
  await page.goto(view.url+"#lead");
  const feed=page.locator("#agent-feed"),groups=feed.locator(".activity-group");
  await groups.first().waitFor();
  assert.equal(await groups.count(),2);
  assert.equal(await groups.first().locator("summary").first().innerText(),"2 shell commands");
  await feed.getByText("Checking the second folder.").waitFor();
  await groups.first().locator("summary").first().click();
  assert.equal(await groups.first().locator(".turn-tool:visible").count(),2);
  Object.assign(turn,{status:"completed",finishedAt:time(9),result:"Ask finch about work-1 and \x60abcdef12\x60. No link for work-99."});
  await feed.getByText(/Worked for 9s/).waitFor();
  assert.equal(await feed.locator("details.lead-work[open]").count(),0);
  await feed.getByText("1 failed or denied").waitFor();
  const ref=name=>feed.getByRole("link",{name,exact:true});
  const tip=page.getByRole("tooltip");
  await ref("finch").hover();
  await tip.getByText(/Implementer/).waitFor();
  await ref("work-1").focus();
  await tip.getByText("Keyboard navigation").waitFor();
  await page.keyboard.press("Escape");
  await tip.waitFor({state:"hidden"});
  await ref("abcdef12").hover();
  await tip.getByText(/Integrated/).waitFor();
  assert.equal(await ref("work-99").count(),0);
  await ref("work-1").click();
  await page.waitForURL(/#task\/work-1$/);
  assert.deepEqual(errors,[]);
});

test("scheduler HTML mock runs outside the Board, keeps its download and opens from the terminal",async t=>{
  const {TerminalReply}=await import("../dist/terminal-turn.js");
  const {makeStyle}=await import("../dist/render.js");
  const {home}=await sandbox(t);
  const room=new Mailroom(), file=join(home,"board.json");
  let board=new WorkBoard(file,room,{},()=>false,()=>{});
  t.after(async()=>{board.close();await room.close()});
  const lead=(name,args)=>board.executeTool({role:"lead"},name,args,{sessionId:"s",turnId:"t",callId:crypto.randomUUID()});
  const {item}=await lead("create",{title:"Build me a scheduler app",criteria:"Monthly view"});
  const id=item.id;
  const upload=(filename,text)=>lead("upload_artifact",{id,filename,data_base64:Buffer.from(text).toString("base64")});
  const plan=await upload("plan.md","# Scheduler");
  assert.equal(plan.previewUrl,undefined);
  const html='<title>Scheduler mock</title><button id="month" onclick="this.textContent=\'Agenda\'">Month</button>';
  assert.ok((await lead("upload_artifact",{id,filename:"wrong.md",html})).error);
  assert.ok((await lead("upload_artifact",{id,filename:"wrong.html",html,data_base64:"eA=="})).error);
  const mock=await lead("upload_artifact",{id,filename:"scheduler.html",html});
  assert.match(mock.previewUrl,/^http:\/\/127\.0\.0\.1:\d+\//);
  const prompt="Review the [personal scheduler wireframe](artifact:"+mock.artifactId+").";
  const request=await lead("request_input",{id,revision:item.revision,kind:"review",prompt});
  assert.ok(request.item,request.error);
  let output="";
  const reply=new TerminalReply(makeStyle(false),()=>100,s=>output+=s,id=>board.mocks.url(id));
  for(const c of prompt)reply.push(c);
  reply.finish();
  assert.ok(output.includes(mock.previewUrl));
  assert.doesNotMatch(output,/art_/);
  board.close();
  board=new WorkBoard(file,room,{},()=>false,()=>{});
  const view=await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s");
  t.after(()=>view.close());
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5500);
  await page.goto(view.url+"#write="+view.writeKey+"&view=task%2F"+id);
  const link=page.getByRole("link",{name:"View mock",exact:true});
  const viewerUrl=new URL(await link.getAttribute("href"),page.url());
  assert.equal(viewerUrl.origin,new URL(view.url).origin);
  assert.ok(!viewerUrl.href.includes(view.writeKey));
  const url=board.mocks.url(mock.artifactId);
  assert.notEqual(new URL(url).origin,viewerUrl.origin);
  assert.notEqual(url,mock.previewUrl);
  const raw=await fetch(view.url+"artifacts/"+mock.artifactId);
  assert.match(raw.headers.get("content-disposition"),/^attachment/);
  assert.equal(await raw.text(),html);
  assert.equal((await fetch(url+"x")).status,404);
  assert.equal((await fetch(url,{method:"POST"})).status,404);
  const errors=[];page.on("pageerror",e=>errors.push(e.message));
  await link.click();
  const dialog=page.getByRole("dialog",{name:"Artifact viewer"});
  const mockPage=page.frameLocator(".av iframe");
  await dialog.getByRole("button",{name:"Annotate"}).waitFor();
  await mockPage.getByRole("button",{name:"Month"}).press("Enter");
  await mockPage.getByRole("button",{name:"Agenda"}).waitFor();
  assert.equal(await mockPage.locator("button").evaluate(()=>{try{localStorage.getItem("x");return false}catch{return true}}),true);
  const viewer=await browser.newPage();
  await viewer.goto(view.url+viewerUrl.hash);
  await viewer.locator(".av iframe").waitFor();
  assert.equal(await viewer.locator(".av button").count(),0);
  const revision=board.snapshot().items[0].revision;
  const questionId=request.item.humanRequest.questionId;
  const submit={revision,questionId,action:"approve",artifactId:mock.artifactId,pins:[]};
  assert.throws(()=>board.respondAsOperator(id,{...submit,artifactId:plan.artifactId}));
  assert.throws(()=>board.respondAsOperator(id,{...submit,questionId:"wrong"}));
  assert.throws(()=>board.respondAsOperator(id,{...submit,action:"changes",pins:[{x:2,y:1,text:"bad"}]}));
  assert.equal((await page.request.post(view.url+"api/cards/"+id+"/respond",{data:submit,
    headers:{Origin:viewerUrl.origin,"X-OpenWorker-Write":"wrong"}})).status(),403);
  assert.equal(board.snapshot().items[0].humanRequest.kind,"review");
  await dialog.getByRole("button",{name:"Annotate"}).click();
  const target=dialog.locator(".av-target");
  await target.hover({position:{x:27,y:17}});
  await dialog.locator(".av-outline").waitFor();
  await dialog.getByRole("button",{name:"Free pin",exact:true}).click();
  await target.click({position:{x:27,y:17}});
  assert.equal(await dialog.locator(".av-note code").count(),0);
  await dialog.getByLabel("Pin 1 feedback").fill("Put Agenda first");
  await target.click({position:{x:282,y:120}});
  const rows=dialog.locator(".av-list .av-note");
  assert.equal(await dialog.locator(".av-list .av-note[open]").count(),1);
  await rows.first().getByText("Put Agenda first").waitFor();
  await dialog.getByLabel("Pin 2 feedback").fill("Make today easier to find");
  await rows.first().locator("summary").click();
  assert.equal(await dialog.getByLabel("Pin 2 feedback").isVisible(),false);
  await dialog.getByLabel("Remove pin 1").click();
  assert.equal(await dialog.getByLabel("Pin 1 feedback").inputValue(),"Make today easier to find");
  await dialog.getByRole("button",{name:"Element",exact:true}).click();
  await target.click({position:{x:27,y:17}});
  assert.equal(await dialog.locator(".av-note code").textContent(),"#month");
  const longNote="Put Agenda first and preserve the selected date when switching between views.\nKeep keyboard focus.";
  await dialog.getByLabel("Pin 2 feedback").fill(longNote);
  assert.equal(await dialog.getByRole("button",{name:"Approve design"}).isEnabled(),false);
  await dialog.getByLabel("General feedback").fill("Use the weekend layout.");
  assert.equal(await dialog.locator(".av-list .av-note[open]").count(),0);
  await page.reload();
  const second=rows.nth(1).locator("summary");
  await second.waitFor();
  assert.equal(await dialog.locator(".av-list .av-note[open]").count(),0);
  assert.equal(await rows.first().evaluate(r=>r.offsetHeight),await rows.nth(1).evaluate(r=>r.offsetHeight));
  assert.ok(await second.locator(".av-snippet").evaluate(n=>n.scrollWidth>n.clientWidth));
  await second.press("Enter");
  assert.equal(await dialog.getByLabel("Pin 2 feedback").inputValue(),longNote);
  await second.click();
  assert.equal(await dialog.locator(".av-list .av-note[open]").count(),0);
  await dialog.getByRole("button",{name:"Edit pin 2"}).click();
  assert.ok(await dialog.getByLabel("Pin 2 feedback").evaluate(t=>t===document.activeElement));
  await dialog.getByLabel("Pin 2 feedback").fill("Put Agenda first");
  await dialog.getByRole("button",{name:/Request changes/}).click();
  await until(()=>!board.snapshot().items[0].humanRequest);
  const saved=board.snapshot().items[0];
  assert.equal(saved.humanHistory.length,1);
  assert.equal(saved.humanHistory[0].outcome,"changes");
  assert.match(saved.humanHistory[0].note,/weekend layout.*Pin 1.*Make today.*Pin 2.*Agenda/s);
  assert.equal(saved.artifactFeedback[0].artifactId,mock.artifactId);
  const [plain,element]=saved.artifactFeedback[0].pins;
  assert.equal(plain.target,undefined);
  assert.equal(element.target.label,"Agenda");
  assert.equal(element.target.selector,"#month");
  assert.match(saved.humanHistory[0].note,/Agenda \[#month\]/);
  assert.ok(saved.artifactFeedback[0].imageId,"saved annotated screenshot");
  const image=await lead("read_attachment",{message:saved.artifactFeedback[0].imageId});
  assert.equal(image.mediaType,"image/png");
  const {WorkMcp}=await import("../dist/work-mcp.js");
  const mcp=new WorkMcp();
  t.after(()=>mcp.close());
  mcp.nativeImages=true;
  const tool=mcp.tools("lead",()=>({board,actor:{role:"lead"}})).tools.read_attachment;
  const args={message:saved.artifactFeedback[0].imageId};
  const result=await tool.execute(args,{sessionId:"s",turnId:"t",callId:"feedback",signal:AbortSignal.timeout(5000)});
  assert.equal(result.image.base64,image.imageData);
  assert.ok(board.execute({role:"worker",name:"other",taskId:"other"},"read_attachment",args).error);
  assert.equal(board.pendingNotices().length,1);
  assert.throws(()=>board.respondAsOperator(id,submit));
  await dialog.getByText("Changes requested",{exact:true}).waitFor();
  const sent=dialog.locator(".av-previous .av-note").nth(1);
  assert.equal(await sent.locator(".av-note-body").isVisible(),false);
  await sent.locator("summary").click();
  await sent.getByText("#month",{exact:true}).waitFor();
  await page.reload();
  await dialog.getByText("Open annotated image").waitFor();
  const next=await lead("request_input",{id,revision:saved.revision,kind:"review",prompt});
  assert.ok(next.item,next.error);
  await dialog.getByRole("button",{name:"Approve design"}).click();
  await until(()=>board.snapshot().items[0].humanHistory.length===2);
  assert.equal(board.snapshot().items[0].humanHistory.at(-1).outcome,"approve");
  assert.deepEqual(errors,[]);
});

test("Daymark delivery binds Resources to the integration revision and restricts restarts to its operator",async t=>{
  const {execFileSync}=await import("node:child_process");
  const {TeamPreviews}=await import("../dist/team-preview.js");
  const {home,work}=await sandbox(t);
  const git=(...args)=>execFileSync("git",args,{cwd:work,encoding:"utf8"}).trim();
  git("init","-q");
  await mkdir(join(work,"public"));
  await writeFile(join(work,"public/index.html"),"<title>Daymark</title><button>Agenda</button>");
  const commit=()=>git("-c","user.name=Fixture","-c","user.email=test@localhost","commit","--allow-empty","-qm","Daymark");
  git("add","public");commit();
  const sha=git("rev-parse","HEAD");
  const room=new Mailroom(),file=join(home,"board.json");
  const seed=new WorkBoard(file,room,{},()=>false,()=>{});
  const item=seed.execute({role:"lead"},"create",{title:"Build me a scheduler app",criteria:"Month and agenda"},{sessionId:"s",turnId:"t",callId:"create"}).item;
  seed.close();
  const {readFile}=await import("node:fs/promises");
  const state=JSON.parse(await readFile(file,"utf8"));
  Object.assign(state.items[0],{status:"done",integrated:{commit:sha,branch:"openworker/test"}});
  await writeFile(file,JSON.stringify(state));
  const board=new WorkBoard(file,room,{},()=>false,()=>{});
  const previews=new TeamPreviews();
  board.bindPreviews("s",previews);
  const view=await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s");
  t.after(async()=>{previews.close();await view.close();board.close();await room.close()});
  const {start}=previews.tools(async()=>({owner:"Lead",path:work})).tools;
  const launch=await start.execute({directory:"public"},{sessionId:"s",callId:"launch",signal:AbortSignal.timeout(10000)});
  assert.equal(launch.commit,sha);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(view.url+"#write="+view.writeKey+"&view=task%2F"+item.id);
  await page.getByRole("tab",{name:"Resources"}).click();
  const link=page.getByRole("link",{name:"Open app",exact:true});
  assert.equal(await link.getAttribute("href"),launch.url);
  const api=view.url+"api/cards/"+item.id+"/preview";
  const post=(key,id,action)=>fetch(api,{method:"POST",headers:{origin:new URL(view.url).origin,
    "Content-Type":"application/json","X-OpenWorker-Write":key},body:JSON.stringify({action,id})});
  assert.equal((await post("viewer",launch.id,"stop")).status,403);
  assert.equal(await board.controlPreview("work-2","s",launch.id,"stop"),false);
  assert.equal(await board.controlPreview(item.id,"wrong",launch.id,"stop"),false);
  await page.getByText("Stop preview",{exact:true}).click();
  await page.getByText("Restart preview",{exact:true}).click();
  const url=await link.getAttribute("href");
  assert.match(await (await fetch(url)).text(),/Daymark/);
  assert.equal((await post(view.writeKey,launch.id,"stop")).status,409);
  const current=previews.current("s");
  assert.equal((await post(view.writeKey,current.id,"stop")).status,200);
  commit();
  assert.equal((await post(view.writeKey,current.id,"restart")).status,409);
  assert.equal(previews.current("s"),undefined);
});

test("artifact viewer supports standalone image feedback without approving a ticket",async t=>{
  const {home}=await sandbox(t);
  const room=new Mailroom(), file=join(home,"board.json");
  const board=new WorkBoard(file,room,{},()=>false,()=>{});
  const lead=(name,args)=>board.executeTool({role:"lead"},name,args,{sessionId:"s",turnId:"test",callId:crypto.randomUUID()});
  const {item}=await lead("create",{title:"Daymark screenshot",criteria:"Review focus"});
  const browser=await chromium.launch({channel:"chrome"});
  const view=await openMailroomView(room,new SessionTrace(),()=>board,undefined,()=>"s");
  t.after(async()=>{await browser.close();await view.close();board.close();await room.close()});
  const page=await browser.newPage({viewport:{width:1200,height:750}});
  page.setDefaultTimeout(6000);
  await page.setContent("<h1>Daymark</h1><button>New event</button>");
  const png=await page.screenshot();
  const {artifactId}=await lead("upload_artifact",{id:item.id,filename:"daymark.png",data_base64:png.toString("base64")});
  const route="artifact/"+artifactId+"/"+item.id;
  await page.goto(view.url+"#write="+view.writeKey+"&view="+encodeURIComponent(route));
  const viewer=page.locator(".av");
  await viewer.getByRole("button",{name:"Annotate"}).click();
  await viewer.locator(".av-target").click({position:{x:75,y:82}});
  await viewer.getByLabel("Pin 1 feedback").fill("Increase contrast");
  assert.equal(await viewer.getByText("Approve design").count(),0);
  await viewer.getByRole("button",{name:/Send feedback/}).click();
  await viewer.getByText("Feedback sent").waitFor();
  const card=board.snapshot().items[0];
  assert.equal(card.status,"backlog");
  assert.equal(card.discussion.length,1);
  assert.match(card.discussion[0].text,/Increase contrast/);
  const reply=card.artifactFeedback[0];
  assert.ok(reply.imageId);
  assert.equal(reply.pins.length,1);
  const recorded=board.feedbackImage(reply.imageId);
  assert.notDeepEqual(recorded,png);
  assert.equal(board.pendingNotices().length,1);
  await page.reload();
  await viewer.locator(".av-previous summary").getByText("Increase contrast").waitFor();
  await viewer.locator(".av-previous img").evaluate(img=>img.decode());
});
