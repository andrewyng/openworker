import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { openMailroomView } from "../dist/ui.js";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { Mailroom } from "@openworkerai/harness-sdk";
import { buildAgent, projectInstructions } from "../dist/agent.js";
import { UsageError, loadConfig, loadEnvFile, projectPaths, runtimeExecutable } from "../dist/config.js";
import { Translator, shortTool } from "../dist/events.js";
import { openShellModelUrl } from "../dist/openshell.js";
import { projectSandboxName } from "../dist/openshell-setup.js";
import { OpenShellRun, openShellSessions, rememberSandbox, sandboxPaths } from "../dist/openshell-state.js";
import { INTERRUPTED, Prompter } from "../dist/prompter.js";
import { parseModel, providerSpecs, resolveModel, usable } from "../dist/providers.js";
import { pickAnswer, tildePath } from "../dist/interactive.js";
import { approvalPreview, sessionApprovalLabel, clip, makeStyle, planLines, toolDetail, toolLine, toolResult, usageLine } from "../dist/render.js";
import { fileApprovalPreview } from "../dist/file-approval.js";
import { TerminalDock } from "../dist/terminal-dock.js";
import { Screen } from "../dist/screen.js";
import { SessionIndex, ago, shortId, titleFrom } from "../dist/sessions.js";
import { SessionTrace, journalTrace } from "../dist/trace.js";
import { WorkBoard } from "../dist/work-board.js";
import { GitTeam, gitRepository } from "../dist/git-team.js";
import { presetWorker, workerPersona } from "../dist/team-personas.js";
import { CliTeam } from "../dist/team.js";
import { InvitedWorker } from "../dist/invited-worker.js";

const plain = makeStyle(false);

test("worker access renews under the original grant deadline and revokes immediately", async () => {
  const worker = new InvitedWorker("qa", { role: "verifier" }, () => {});
  const client = "00000000-0000-0000-0000-000000000001";
  const route = "http://127.0.0.1:1234/fixture/worker";
  const grant = worker.issue(route, 1);
  const authorization = "Bearer " + grant.token.split("#")[1];
  const first = (await worker.request("worker.renew", { client }, authorization)).result;
  const second = (await worker.request("worker.renew", { client }, authorization)).result;
  assert.notEqual(second.access, first.access);
  assert.equal(first.deadline, Date.parse(grant.expiresAt));
  assert.equal(second.expiresAt, first.deadline);
  assert.deepEqual(await worker.request("worker.claim", {}, "Bearer " + first.access), { result: null });
  await delay(Math.max(0, first.deadline - Date.now()) + 10);
  assert.equal((await worker.request("worker.renew", { client }, authorization)).status, 403);
  const fresh = worker.issue(route, 60);
  const renewed = (await worker.request("worker.renew", { client }, "Bearer " + fresh.token.split("#")[1])).result;
  assert.equal(renewed.name, "qa");
  worker.revoke();
  assert.equal((await worker.request("worker.claim", {}, "Bearer " + renewed.access)).status, 403);
});

async function temp(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ow-cli-unit-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function memory() {
  let text = "";
  const stream = new Writable({ write(chunk, _e, done) { text += chunk; done(); } });
  return { stream, get text() { return text; } };
}

test("local Git preparation recovers its unclaimed branch in a deep workspace", async (t) => {
  const root = await temp(t);
  const repo = join(root, "nested-project-".repeat(6), "project with spaces");
  const state = join(root, "nested-profile-".repeat(8), "state");
  await mkdir(repo, { recursive: true });
  await mkdir(state, { recursive: true });
  const repository = await gitRepository(repo, true);
  const team = new GitTeam({ ...repository, head: "" }, state);
  const ref = team.newSession();
  const branch = team.branch({ ...ref, base: repository.head });
  execFileSync("git", ["-C", repo, "branch", branch, repository.head]);

  const shellCwd = await team.sessionWorkspace(ref);
  const { path: lead, shellCwd: preparedCwd } = await team.prepareLocalLead(ref);
  assert.equal(preparedCwd, shellCwd);
  assert.notEqual(lead, shellCwd);
  assert.deepEqual(await team.prepareLocalLead(ref), { path:lead, shellCwd });
  assert.equal(ref.base, repository.head);
  assert.equal(await team.prepareProject(ref), lead);
  assert.equal(execFileSync("git", ["-c", "core.longpaths=true", "-C", lead, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), repository.head);
  const worker = await team.prepare(ref, "implementation");
  assert.equal(worker.base, repository.head);
  if (process.platform === "win32") {
    assert.match(basename(worker.path), /^[a-f0-9]{32}$/);
    assert.equal((await team.prepare(ref, "implementation")).path, worker.path);
  }
});

test("Git teams verify the submitted commit in a separate worktree and integrate without touching the user's checkout", async (t) => {
  const root = await temp(t);
  const repo = join(root, "repo");
  execFileSync("git", ["init", "--quiet", repo]);
  const git = (path, ...args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  git(repo, "config", "core.autocrlf", "false");
  const commit = (path, files, message) => {
    git(path, "add", "--", ...files);
    git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--quiet", "-m", message);
  };
  await writeFile(join(repo, "README"), "Base\n");
  commit(repo, ["README"], "base");
  const original = git(repo, "rev-parse", "HEAD");
  const team = new GitTeam(await gitRepository(repo), join(root, "state"));
  assert.equal(await team.localMetadataProject(), await realpath(repo));
  const linkedBase = join(root, "linked-base");
  git(repo, "worktree", "add", "--quiet", "--detach", linkedBase, original);
  const linkedTeam = new GitTeam(await gitRepository(linkedBase), join(root, "linked-state"));
  assert.equal(await linkedTeam.localMetadataProject(), undefined);
  const ref = team.newSession();
  const lead = await team.lead(ref);
  assert.deepEqual(await team.prepareLocalLead(ref), { path:lead, shellCwd:lead });
  const worker = await team.prepare(ref, "implementation");
  await writeFile(join(worker.path, ".openworker-coding.lock"), "");
  if (process.platform === "win32") {
    const cache = join(worker.path, "AppData", "Local", "Microsoft", "Windows", "PowerShell");
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, "StartupProfileData-NonInteractive"), "cache");
  }
  await writeFile(join(worker.path, "proof.txt"), "Proof\n");
  await assert.rejects(team.submit(ref, worker, "1".repeat(32)), /clean workspace/);
  commit(worker.path, ["proof.txt"], "proof");
  const submission = await team.submit(ref, worker, "1".repeat(32));
  const verifier = await team.prepare(ref, "verification", undefined, submission);
  assert.notEqual(worker.path, verifier.path);
  assert.equal(git(verifier.path, "rev-parse", "HEAD"), submission.commit);
  assert.equal(await readFile(join(verifier.path, "proof.txt"), "utf8"), "Proof\n");
  await writeFile(join(lead, ".openworker-coding.lock"), "");
  await team.checkVerification(verifier, submission.commit);
  await writeFile(join(verifier.path, "proof.txt"), "Drift\n");
  await assert.rejects(team.checkVerification(verifier, submission.commit), /tracked files/);
  assert.equal((await team.integrate(ref, submission)).commit, submission.commit);
  assert.equal((await team.integrate(ref, submission)).commit, submission.commit);
  assert.equal(git(lead, "rev-parse", "HEAD"), submission.commit);
  assert.equal(git(repo, "rev-parse", "HEAD"), original);
  assert.equal(git(repo, "status", "--porcelain"), "");
  const next = await team.prepare(ref, "follow-up");
  assert.equal(next.base, submission.commit);
  await writeFile(join(next.path, "follow-up.txt"), "Next\n");
  commit(next.path, ["follow-up.txt"], "follow-up");
  const followUp = await team.submit(ref, next, "2".repeat(32));
  const firstInspection=await team.checkoutSubmission(ref,submission);
  const secondInspection=await team.checkoutSubmission(ref,followUp);
  assert.notEqual(firstInspection.path,secondInspection.path);
  assert.equal(git(firstInspection.path,"rev-parse","HEAD"),submission.commit);
  assert.equal(git(secondInspection.path,"rev-parse","HEAD"),followUp.commit);
  await writeFile(join(firstInspection.path,"scratch.txt"),"Lead notes");
  assert.equal(git(secondInspection.path,"status","--porcelain"),"");
  await writeFile(join(lead, "parallel.txt"), "Concurrent integration\n");
  commit(lead, ["parallel.txt"], "parallel change");
  const changed = git(lead, "rev-parse", "HEAD");
  const merged=await team.integrate(ref,followUp);
  assert.equal(merged.submission,followUp.commit);
  assert.equal(git(lead,"rev-parse","HEAD^1"),changed);
  assert.equal(git(lead,"rev-parse","HEAD^2"),followUp.commit);
  assert.equal((await team.integrate(ref,followUp)).commit,merged.commit);
});

for (const sandbox of [false,true]) test("Arcade conflict keeps target clean and resumes the submitted workspace · "+(sandbox?"bundle transfer":"local"), async t => {
  const root=await temp(t), repo=join(root,"Arcade");
  const cmd=(cwd,...args)=>execFileSync("git",["-C",cwd,...args],{encoding:"utf8"}).trim();
  execFileSync("git",["init","--quiet",repo]);
  const commit=(cwd,message)=>cmd(cwd,"-c","user.name=Test","-c","user.email=test@localhost","commit","-qm",message);
  await writeFile(join(repo,"index.html"),"Arcade\n");
  cmd(repo,"add","index.html");commit(repo,"Initial title");
  const target=sandbox?{workspace:join(root,"sandbox")}:undefined;
  const gateway={uploadWorkspaceFile:(_t,local,remote)=>copyFile(local,remote),
    downloadWorkspaceFile:(_t,remote,local)=>copyFile(remote,local),
    workspaceExec:async(_t,[exe,...args])=>execFileSync(exe,args,{encoding:"utf8",stdio:["ignore","pipe","pipe"]})};
  const team=new GitTeam(await gitRepository(repo),join(root,"handoffs"),gateway);
  const ref=team.newSession(), lead=await team.lead(ref);
  const worker=await team.prepare(ref,"work-3/2",target);
  await writeFile(join(worker.path,"index.html"),"Nine Games\n");
  cmd(worker.path,"add","index.html");commit(worker.path,"Feature title");
  const feature=await team.submit(ref,worker,"3".repeat(32));
  await writeFile(join(lead,"index.html"),"After Dark\n");
  cmd(lead,"add","index.html");commit(lead,"Other ticket");
  const head=cmd(lead,"rev-parse","HEAD");
  await assert.rejects(team.integrate(ref,feature),error=>error.target===head && error.files.join()==="index.html");
  assert.equal(cmd(lead,"status","--porcelain"),"");
  assert.equal(cmd(lead,"rev-parse","HEAD"),head);
  const work=await team.prepareResolution(ref,"work-3/2",feature,head,target);
  assert.equal(work.path,worker.path);
  assert.equal(cmd(work.path,"rev-parse","MERGE_HEAD"),head);
  assert.equal(cmd(work.path,"status","--porcelain"),"UU index.html");
  assert.match(await readFile(join(work.path,"index.html"),"utf8"),/<<<<<<< HEAD/);
  await team.prepareResolution(ref,"work-3/2",feature,head,target);
  await writeFile(join(work.path,"index.html"),"After Dark | Nine Games\n");
  cmd(work.path,"add","index.html");commit(work.path,"Resolve both titles");
  const recovered=await team.prepareResolution(ref,"work-3/2",feature,head,target);
  const submission=await team.submit(ref,recovered,"4".repeat(32));
  assert.equal(cmd(work.path,"rev-parse","HEAD^1"),feature.commit);
  assert.equal(cmd(work.path,"rev-parse","HEAD^2"),head);
  assert.equal((await team.integrate(ref,submission)).commit,submission.commit);
  assert.equal(await readFile(join(lead,"index.html"),"utf8"),"After Dark | Nine Games\n");
});

test("worker personas accept either a preset or a lead-supplied prompt", () => {
  assert.match(workerPersona({ preset: "verifier" }).instructions, /independently/);
  assert.deepEqual(workerPersona({ role: "Migration specialist", system_prompt: "Trace the upgrade path." }),
    { role: "Migration specialist", instructions: "Trace the upgrade path." });
  assert.throws(() => workerPersona({ preset: "implementer", system_prompt: "Override" }), /Choose/);
  const local = buildAgent({ mode: "ask", mailroomRole: "lead", boardLead: true, gitTeam: "local" });
  const openshell = buildAgent({ mode: "ask", mailroomRole: "lead", boardLead: true, gitTeam: "openshell" });
  assert.notEqual(local.name, openshell.name);
  assert.match(local.instructions, /linked worktrees/);
  assert.match(openshell.instructions, /Git bundles/);
});

test("a configured preset cap queues work across boards and frees the next assignment automatically", async (t) => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "ow-cli-cap-")));
  const active = new Map();
  const roles = { first: "Researcher", second: "researcher", checker: "Verifier" };
  const workers = Object.entries(roles).map(([name, role]) => ({
    name,
    persona: presetWorker(role),
    open: () => new Promise((_resolve, reject) => active.set(name, () => reject(new UsageError("Fixture finished")))),
  }));
  const team = new CliTeam(workers, folder, roles, undefined, undefined, false, { researcher: 1 });
  const choice = { mode: "ask", model: { provider: "fixture", name: "fixture" } };
  const lead = { role: "lead" };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  t.after(async () => {
    const closed = team.close();
    for (const release of active.values()) release();
    try { await closed; } finally { await rm(folder,{recursive:true,force:true}); }
  });

  for (const [id, worker] of [["s_one", "first"], ["s_two", "second"], ["s_three", "checker"]]) {
    const room = team.createRoom(choice);
    team.bindLead(id, room);
    const board = team.board(room);
    const context = { sessionId: id, turnId: "turn" };
    const card = board.execute(lead, "create", { title: "Inspect repository", criteria: "Report evidence" },
      { ...context, callId: "create" }).item;
    board.execute(lead, "assign", { id: card.id, revision: card.revision, worker }, { ...context, callId: "assign" });
    await flush();
  }

  const queued = team.board(team.leadRoom("s_two"));
  assert.deepEqual([...active.keys()], ["first", "checker"]);
  assert.equal(queued.snapshot().items[0].status, "assigned");
  active.get("first")();
  await flush();
  assert.equal(queued.snapshot().items[0].status, "running");
  assert.equal(active.has("second"), true);
});

test("the Work board gates assignments on acceptance and gives each worker scoped access", async (t) => {
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const standardLead = buildAgent({ mode: "ask", mailroomRole: "lead", multipleWorkers: true });
  assert.ok(standardLead.tools.includes("mailroom.delegate_to"));
  assert.ok(!standardLead.tools.some((tool) => tool.startsWith("work.")));
  const boardLead = buildAgent({ mode: "ask", mailroomRole: "lead", multipleWorkers: true, boardLead: true });
  assert.ok(boardLead.tools.includes("work.assign"));
  assert.ok(!boardLead.tools.includes("mailroom.delegate_to"));
  const boardWorker = buildAgent({ mode: "ask", mailroomRole: "worker", boardWorkerRole: "Verifier" });
  assert.ok(boardWorker.tools.includes("work.report"));
  assert.ok(!boardWorker.tools.includes("work.assign"));
  const folder = await temp(t);
  const started = new Map();
  const room = new Mailroom(["coder", "verifier"].map((name) => ({
    name,
    run: (task) => new Promise((finish) => started.set(name, { task, finish })),
  })));
  const roles = { coder: "Implementer", verifier: "Verifier" };
  const board = new WorkBoard(join(folder, "board.json"), room, roles, () => true, () => {});
  t.after(() => board.close());
  const lead = { role: "lead" };
  const ctx = (callId) => ({ sessionId: "lead", turnId: "turn-1", callId });
  const make = (title, dependencies, callId) => board.execute(lead, "create", { title, criteria: "Evidence recorded", dependencies }, ctx(callId));
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  const build = make("Implement", [], "create-1").item;
  assert.equal(make("Implement", [], "create-1").replayed, true);
  const verify = make("Verify", [build.id], "create-2").item;
  board.execute(lead, "assign", { id: verify.id, revision: 1, worker: "verifier" }, ctx("assign-2"));
  await flush();
  assert.equal(started.size, 0);
  board.execute(lead, "assign", { id: build.id, revision: 1, worker: "coder" }, ctx("assign-1"));
  await flush();
  const coder = { role: "worker", name: "coder", taskId: started.get("coder").task.id };
  const verifier = { role: "worker", name: "verifier", taskId: "unused" };
  const running = board.execute(coder, "get", { id: build.id }).item;
  const sandbox = {id:"sandbox-17", name:"build", gateway:"spark", gatewayWorkspace:"default"};
  board.recordAssignmentSandbox(coder.taskId, {...sandbox, sshConfig:"fixture-private"});
  assert.match(board.execute(verifier, "get", { id: build.id }).error, /Unknown/);
  assert.match(board.execute(coder, "review", { id: build.id }, ctx("review-other")).error, /cannot/);
  assert.match(board.execute(coder, "report", { id: build.id, revision: 1 }, ctx("stale")).error, /changed/);
  assert.ok(board.execute(coder, "report", {
    id: build.id, revision: running.revision, outcome: "review", evidence: "Implemented proof",
  }, ctx("report")).item);
  started.get("coder").finish({ status: "completed", text: "Complete" });
  await flush();
  assert.equal(started.has("verifier"), false);
  assert.equal(board.notice, undefined);
  t.mock.timers.tick(5000);
  assert.match(board.notice.text, /work-1 is ready for review/);
  board.acknowledge(board.notice.id);
  const review = board.execute(lead, "get", { id: build.id }).item;
  board.execute(lead, "review", {
    id: build.id, revision: review.revision, outcome: "accept", note: "Meets the criteria",
  }, ctx("review"));
  await flush();
  assert.equal(board.notice, undefined);
  verifier.taskId = started.get("verifier").task.id;
  assert.deepEqual(board.snapshot(verifier).items.map((item) => item.id), [verify.id]);
  assert.equal(board.execute(verifier, "get", { id: build.id }).item.report.evidence, "Implemented proof");
  started.get("verifier").finish({ status: "completed", text: "Verified" });
  await flush();
  t.mock.timers.tick(5000);
  board.acknowledge(board.notice.id);
  const restored = new WorkBoard(join(folder, "board.json"), room, roles, () => true, () => {});
  t.after(() => restored.close());
  assert.deepEqual(restored.snapshot().items.map((item) => item.status), ["done", "review"]);
  assert.deepEqual(restored.workspaceSnapshot().assignments.find(a => a.card === build.id).sandbox, sandbox);
  assert.equal(restored.workspaceSnapshot().assignments.find(a => a.card === verify.id).sandbox, undefined);
  assert.equal(restored.notice, undefined);
});

test("routine updates batch on the first arrival and survive a bounded snooze and restart", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
  const folder = await temp(t);
  const workers = new Map();
  const roles = {one:"Implementer",two:"Implementer"};
  const room = new Mailroom(Object.keys(roles).map(name=>({name,run:()=>new Promise(resolve=>workers.set(name,resolve))})));
  let wakes = 0;
  const open = () => new WorkBoard(join(folder,"board.json"),room,roles,()=>true,()=>wakes++);
  let board = open();
  t.after(()=>board.close());
  const flush = () => new Promise(resolve=>setImmediate(resolve));
  const lead = {role:"lead"};
  let id = 0;
  const call = (tool,args={}) => board.execute(lead,tool,args,{sessionId:"lead",turnId:"turn",callId:String(++id)});
  const make = (title,worker) => {
    const {item} = call("create",{title,criteria:"Observed"});
    call("assign",{id:item.id,revision:item.revision,worker});
    return item.id;
  };
  const one = make("One","one");
  make("Two","two");
  await flush();
  workers.get("one")({status:"failed",text:"Retry needed"});
  await flush();
  t.mock.timers.tick(4000);
  workers.get("two")({status:"completed",text:"Two done"});
  await flush();
  const blocked = call("get",{id:one}).item;
  call("assign",{id:one,revision:blocked.revision,worker:"one"});
  await flush();
  workers.get("one")({status:"completed",text:"One done"});
  await flush();
  assert.equal(board.notice,undefined);
  t.mock.timers.tick(1000);
  assert.equal(wakes,1);
  assert.deepEqual(board.notice.text.match(/work-\d+ is ready for review/g),["work-2 is ready for review","work-1 is ready for review"]);
  const batch = board.notice.id;
  board.close();
  board=open();
  assert.equal(board.notice.id,batch);
  board.acknowledge(batch);
  assert.match(call("snooze_updates",{seconds:301}).error,/300/);
  const snooze=call("snooze_updates",{seconds:300});
  make("Three","one");
  await flush();
  workers.get("one")({status:"completed",text:"Three done"});
  await flush();
  t.mock.timers.tick(10000);
  assert.deepEqual(call("snooze_updates",{seconds:300}),snooze);
  assert.equal(board.notice,undefined);
  board.close();
  board=open();
  assert.equal(board.notice,undefined);
  const direct=board.messageAgent("lead",{text:"Please check this",requestId:randomUUID()});
  assert.equal(direct.status,201);
  assert.ok(board.notice.userMessage);
  board.acknowledge(board.notice.id);
  const triage=board.browserCommand(undefined,{title:"Urgent triage",route:"lead",requestId:randomUUID()},"lead");
  assert.equal(triage.status,201);
  assert.match(board.notice.text,/User requested triage/);
  board.acknowledge(board.notice.id);
  t.mock.timers.tick(290000);
  assert.match(board.notice.text,/work-3 is ready for review/);
  board.acknowledge(board.notice.id);
  call("snooze_updates",{seconds:60});
  make("Four","one");
  await flush();
  workers.get("one")({status:"completed",text:"Four done"});
  await flush();
  assert.equal(board.notice,undefined);
  assert.deepEqual(call("resume_updates"),{resumed:true});
  t.mock.timers.tick(1);
  assert.match(board.notice.text,/work-5 is ready for review/);
});

test("browser routing saves once, restores triage, and reserves named or role assignments", async t => {
  const folder = await temp(t);
  const room = new Mailroom({ name: "qa", run: async () => ({status:"completed", text:"checked"}) });
  let available = false;
  let wakes = 0;
  const open = () => new WorkBoard(join(folder, "board.json"), room, { qa: "verifier" }, () => available,
    () => wakes++, false, (_card, named) => ({ assignee: named ?? "qa" }), undefined, ["verifier"]);
  let board = open();
  t.after(() => board.close());
  const view = await openMailroomView(room, new SessionTrace(), () => board, undefined, () => "s_browser");
  t.after(() => view.close());
  const headers = { Origin: new URL(view.url).origin, "Content-Type": "application/json", "X-OpenWorker-Write": view.writeKey };
  const send = (args, id, auth = headers) => fetch(view.url + (id ? "api/cards/" + id + "/assign" : "api/cards"),
    { method: "POST", headers: auth, body: JSON.stringify(args) });
  const quiet = { requestId: randomUUID(), title: "Quiet card" };
  assert.equal((await send(quiet, undefined, { ...headers, Origin: "https://example.org" })).status, 403);
  assert.equal((await send(quiet, undefined, { ...headers, "X-OpenWorker-Write": "" })).status, 403);
  assert.equal((await send(quiet)).status, 201);
  assert.equal(wakes, 0);
  const triage = { requestId: randomUUID(), route: "lead", title: "Verify recovery", note: "Use a separate worker" };
  const [first, retry] = await Promise.all([send(triage),send(triage)]);
  assert.deepEqual([first.status, retry.status].sort(), [200,201]);
  assert.equal(wakes, 1);
  assert.match(board.notice.text, /User requested triage for work-2 r1.*Use a separate worker/);
  board.close();
  board = open();
  assert.equal((await (await send(triage)).json()).replayed, true);
  assert.equal((await send({ ...triage, note: "Different request" })).status, 409);
  board.acknowledge(board.notice.id);
  assert.equal(board.snapshot().items[1].triage, "delivered");
  const reserve = { requestId: randomUUID(), route: "person", target: "qa", revision: 1, note: "Check the commit" };
  assert.equal((await send(reserve,"work-2")).status, 200);
  assert.equal(board.snapshot().items[1].status, "assigned");
  assert.equal(board.snapshot().items[1].triage, undefined);
  assert.match(board.execute({role:"lead"}, "assign", {id:"work-2", worker:"qa", revision:1},
    {sessionId:"lead",turnId:"turn",callId:"assign"}).error, /changed/);
  assert.equal((await send({...reserve,requestId:randomUUID()}, "work-2")).status, 409);
  assert.equal((await send({requestId:randomUUID(), title:"Role task", route:"role",target:"unknown"})).status, 400);
  assert.equal((await send({requestId:randomUUID(), title:"Role task", route:"role",target:"verifier"})).status, 201);
  assert.equal(room.snapshot().tasks.length, 0);
  available = true;
  board.schedule();
  await new Promise(resolve => setImmediate(resolve));
  const tasks = room.snapshot().tasks;
  assert.equal(tasks.length, 2);
  assert.match(tasks[0].text, /User handoff note: Check the commit/);
  assert.equal(board.snapshot().items[0].status, "backlog");
});

test("an interrupted Work board assignment requires reconciliation before that worker can run again", async (t) => {
  const folder = await temp(t);
  const path = join(folder, "board.json");
  let recorded;
  let finish;
  const worker = { name: "coder", run: () => new Promise((resolve) => { finish = resolve; }) };
  const room = new Mailroom(worker);
  room.restore(undefined, (state) => { recorded = structuredClone(state); });
  const board = new WorkBoard(path, room, { coder: "Worker" }, () => true, () => {});
  const lead = { role: "lead" };
  const ctx = { sessionId: "lead", turnId: "turn", callId: "create" };
  const card = board.execute(lead, "create", { title: "Implement", criteria: "Proof recorded" }, ctx).item;
  board.execute(lead, "assign", { id: card.id, revision: card.revision, worker: "coder" }, { ...ctx, callId: "assign" });
  await new Promise((resolve) => setImmediate(resolve));
  board.close();

  const reopened = new Mailroom({ name: "coder", run: () => { assert.fail("An interrupted assignment started again."); } });
  reopened.restore(recorded, () => {});
  const recovered = new WorkBoard(path, reopened, { coder: "Worker" }, () => true, () => {});
  t.after(() => recovered.close());
  finish({ status: "completed", text: "Original task settled after the snapshot" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(recovered.snapshot().items[0].status, "needs_check");
  assert.equal(reopened.canDispatch("coder"), false);
  assert.equal(reopened.resolveTask("task-1", "cancelled"), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(recovered.snapshot().items[0].status, "blocked");
  assert.equal(reopened.canDispatch("coder"), true);
});

test("a session trace preserves its turn and approval across restart without replaying tool payloads", async (t) => {
  const directory = await temp(t);
  const path = join(directory, "trace.json");
  const trace = new SessionTrace();
  trace.bind(path);
  const project = journalTrace("fixture/model");
  const item = (event_id, type, data = {}, summary = null) => ({
    agent: "lead", sessionId: "s_one",
    event: { event_id, turn_id: "t_one", session_id: "s_one", type, data },
    summary,
  });
  const started = item(1, "turn_started");
  trace.observe(started, project(started), "fixture/model", "Write the proof.");
  const pending = item(2, "interaction_required", { kind: "approval", call: { name: "coding__write_file", arguments: "UNRELEASED" } });
  trace.observe(pending, project(pending), "fixture/model");
  assert.equal(trace.snapshot().turns[0].status, "waiting");
  assert(!JSON.stringify(trace.snapshot()).includes("UNRELEASED"));

  const restored = new SessionTrace();
  restored.bind(path);
  assert.deepEqual(restored.unfinished(), { id: "t_one", cursor: 2 });
  assert.equal(restored.snapshot().turns[0].status, "interrupted");
  restored.observe(pending, project(pending), "fixture/model");
  assert.equal(restored.snapshot().turns[0].events.length, 1);
  const executed = item(3, "tool_finished", { result: { content: "RAW TOOL OUTPUT" } },
    { type: "tool_finished", tool: "coding__write_file", callId: "call-1" });
  restored.observe(executed, project(executed), "fixture/model");
  restored.settle("t_one", { status: "completed", interruptions: [], finalOutput: "Proof saved." });
  assert.deepEqual(restored.snapshot().turns.map(({ request, result, status }) => ({ request, result, status })),
    [{ request: "Write the proof.", result: "Proof saved.", status: "completed" }]);
  assert(!JSON.stringify(restored.snapshot()).includes("RAW TOOL OUTPUT"));
});

test("a saved OpenShell session is discoverable from its local project folder", async (t) => {
  const dir = await temp(t);
  const home = join(dir, "home");
  const project = projectPaths(home, dir);
  const lead = {
    id: "sandbox-identity", name: "team-lead", gateway: "local", gatewayWorkspace: "default",
    workspace: "/sandbox/work", executable: "/sandbox/openworker-harness", managed: true,
  };
  const paths = sandboxPaths(home, project, lead);
  rememberSandbox(project, paths, lead);
  const index = new SessionIndex(paths.indexFile);
  const timestamp = new Date().toISOString();
  const entry = {
    id: "s_saved", agent: "leader", model: "fixture/model", title: "Saved team",
    mode: "ask", createdAt: timestamp, updatedAt: timestamp, turns: 1,
    openshell: { lead, workers: [], keyless: false },
  };
  index.save(entry);
  index.save({ ...entry, id: "s_legacy", openshell: undefined });
  assert.deepEqual(openShellSessions(home, project), [entry]);
  assert.deepEqual(new SessionIndex(project.indexFile).list(), []);
});

test("managed sandbox recovery retries failed stops and ignores another gateway workspace", {
  skip: process.platform === "win32" && "OpenShell is supported on macOS and Linux",
}, async (t) => {
  const dir = await temp(t);
  const project = projectPaths(join(dir, "home"), dir);
  const directory = join(project.dir, "openshell-runs");
  await mkdir(directory);
  const staleFile = join(directory, "2147483647.json");
  const claim = { name: "worker", gateway: "local", gatewayWorkspace: "default", id: "worker-id" };
  const other = { claim: { ...claim, gatewayWorkspace: "another" }, worker: false };
  await writeFile(staleFile, JSON.stringify([{ claim, worker: true }, other]));
  const stopped = [];
  let fail = true;
  const run = new OpenShellRun(project, {
    gateway: "local", workspace: "default",
    async stopOwned(target, owner) {
      if (fail) throw Error("gateway unavailable");
      stopped.push({ target, owner });
    },
  });
  try {
    await assert.rejects(run.recover(), /Could not stop managed OpenShell sandboxes worker/);
    assert.equal(JSON.parse(await readFile(staleFile, "utf8")).length, 2);
    fail = false;
    await run.recover();
    assert.deepEqual(stopped, [{ target: claim, owner: project.workspace + "\0worker" }]);
    assert.deepEqual(JSON.parse(await readFile(staleFile, "utf8")), [other]);
    const address = { name: "lead", gateway: "local", gatewayWorkspace: "default" };
    run.track({ ...address, provision: "fda27bce-84df-4556-a882-e47b5b860935" });
    run.track({ ...address, id: "lead-id" });
  } finally {
    fail = false;
    await run.close();
  }
  assert.deepEqual(stopped.at(-1), {
    target: { name: "lead", gateway: "local", gatewayWorkspace: "default", id: "lead-id" },
    owner: project.workspace,
  });
});

test("guided OpenShell names are stable, valid and distinct for matching folder names", () => {
  const workspace = join(tmpdir(), "first", "My Long Project Name");
  const name = projectSandboxName(workspace);
  assert.match(name, /^ow-[a-z0-9-]{1,9}-[a-f0-9]{6}$/);
  assert(name.length <= 19);
  assert.equal(projectSandboxName(workspace), name);
  assert.notEqual(projectSandboxName(join(tmpdir(), "second", "My Long Project Name")), name);
});

test("models are written provider/model, and the model part may contain slashes", () => {
  assert.deepEqual(parseModel("anthropic/claude-sonnet-5-5"), { provider: "anthropic", name: "claude-sonnet-5-5" });
  assert.deepEqual(parseModel("openrouter/nvidia/nemotron:free"), { provider: "openrouter", name: "nvidia/nemotron:free" });
  for (const bad of ["claude", "/x", "x/"]) assert.throws(() => parseModel(bad), UsageError);
});

test("choosing a model: flag, then environment, then config, then the only sensible default", () => {
  const specs = providerSpecs({}, {});
  const env = { ANTHROPIC_API_KEY: "k" };
  assert.deepEqual(resolveModel("anthropic/claude-haiku-5-5", {}, specs, env), { provider: "anthropic", name: "claude-haiku-5-5" });
  assert.equal(resolveModel(undefined, {}, specs, { ...env, OPENWORKER_MODEL: "anthropic/a" }).name, "a");
  assert.equal(resolveModel(undefined, { model: "anthropic/b" }, specs, env).name, "b");
  assert.equal(resolveModel(undefined, {}, specs, env).name, "claude-sonnet-5-5");
  assert.throws(() => resolveModel(undefined, {}, specs, {}), /No model key found/);
  assert.equal(resolveModel(undefined, {}, specs, { OPENAI_API_KEY: "k" }).name, "gpt-6.3-astra");
  assert.throws(() => resolveModel("openai/gpt-x", {}, specs, env), /No key for OpenAI/);
  assert.throws(() => resolveModel("nope/x", {}, specs, env), /Unknown provider/);
});

test("providers: a local server and custom entries from config.json", () => {
  const specs = providerSpecs(
    { providers: [{ id: "spark", api: "chat-completions", baseUrl: "http://10.0.0.5:8000/v1" }] },
    { OPENWORKER_LOCAL_URL: "http://localhost:11434/v1" },
  );
  assert.ok(usable(specs.find((s) => s.id === "local"), {}));
  assert.ok(usable(specs.find((s) => s.id === "spark"), {}));
  assert.equal(usable(specs.find((s) => s.id === "openai"), {}), false);
  assert.throws(() => providerSpecs({ providers: [{ id: "Bad Id", api: "responses" }] }, {}), UsageError);
});

test("an env file sets names that are missing and never overrides the environment", async (t) => {
  const dir = await temp(t);
  const file = join(dir, "model.env");
  await writeFile(file, '# keys\nexport A_KEY="one"\nB_KEY=two\nC_KEY=\'three\'\nnot a line\n');
  const env = { B_KEY: "kept" };
  assert.deepEqual(loadEnvFile(file, env), ["A_KEY", "C_KEY"]);
  assert.deepEqual(env, { A_KEY: "one", B_KEY: "kept", C_KEY: "three" });
});

test("config.json is validated", async (t) => {
  const dir = await temp(t);
  assert.deepEqual(loadConfig(dir), {});
  await writeFile(join(dir, "config.json"), '{"approvalMode":"yolo"}');
  assert.throws(() => loadConfig(dir), /approvalMode must be one of/);
  await writeFile(join(dir, "config.json"), "{nope");
  assert.throws(() => loadConfig(dir), UsageError);
  const settings = { workerConcurrency: { researcher: 2, custom: 1 } };
  await writeFile(join(dir, "config.json"), JSON.stringify(settings));
  assert.deepEqual(loadConfig(dir), settings);
  for (const workerConcurrency of [{ research: 2 }, { verifier: 0 }, { custom: 1.5 }, null, [2]]) {
    await writeFile(join(dir, "config.json"), JSON.stringify({ workerConcurrency }));
    assert.throws(() => loadConfig(dir), /workerConcurrency must map/);
  }
});

test("each project folder gets its own state folder", async (t) => {
  const dir = await temp(t);
  await mkdir(join(dir, "a"));
  await mkdir(join(dir, "b"));
  const a = projectPaths(join(dir, "home"), join(dir, "a"));
  const b = projectPaths(join(dir, "home"), join(dir, "b"));
  assert.notEqual(a.stateDir, b.stateDir);
  assert.equal(projectPaths(join(dir, "home"), join(dir, "a")).stateDir, a.stateDir);
  const shell = projectPaths(join(dir, "home"), join(dir, "a"), "sandbox-1\0/sandbox/work");
  assert.notEqual(shell.indexFile, a.indexFile);
  assert.notEqual(projectPaths(join(dir, "home"), join(dir, "a"), "sandbox-2\0/sandbox/work").indexFile, shell.indexFile);
});

test("OpenShell model endpoints separate credentialed HTTPS and loopback fixtures", () => {
  assert.equal(openShellModelUrl(undefined, false), undefined);
  assert.equal(openShellModelUrl("http://127.0.0.1:3000/v1", true), "http://127.0.0.1:3000/v1");
  assert.equal(openShellModelUrl("https://api.openai.com/v1", false), "https://api.openai.com/v1");
  for (const url of [undefined, "http://example.com/v1", "http://user@127.0.0.1/v1", "http://127.0.0.1/v1?key=test", "https://api.openai.com/v1"])
    assert.throws(() => openShellModelUrl(url, true), UsageError);
});

test("the session list is newest first and finds a session by the start of its id", async (t) => {
  const dir = await temp(t);
  const index = new SessionIndex(join(dir, "sessions.json"));
  const base = { agent: "a", model: "anthropic/x", mode: "ask", turns: 1 };
  index.save({ ...base, id: "s_aaa111", title: "old", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
  index.save({ ...base, id: "s_aab222", title: "new", createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z" });
  assert.equal(index.latest().title, "new");
  assert.equal(index.find("aaa").title, "old");
  assert.equal(index.find("s_aab222").title, "new");
  assert.throws(() => index.find("aa"), /matches 2 sessions/);
  assert.throws(() => index.find("zzz"), /No session/);
  index.save({ ...index.find("aaa"), title: "renamed", updatedAt: "2026-01-03T00:00:00Z" });
  assert.deepEqual(index.list().map((s) => s.title), ["renamed", "new"]);
  assert.equal(shortId("s_0123456789abcdef"), "01234567");
  assert.equal(titleFrom("  fix   the\nbug  "), "fix the bug");
  assert.equal(titleFrom("x".repeat(100)).length, 60);
  assert.equal(ago("2026-01-01T00:00:00Z", Date.parse("2026-01-01T00:00:20Z")), "just now");
  assert.equal(ago("2026-01-01T00:00:00Z", Date.parse("2026-01-01T00:05:00Z")), "5 minutes ago");
  assert.equal(ago("2026-01-01T00:00:00Z", Date.parse("2026-01-01T03:00:00Z")), "3 hours ago");
  assert.equal(ago("2026-01-01T00:00:00Z", Date.parse("2026-01-03T00:00:00Z")), "2 days ago");
});

test("the coding agent: reads are free in ask mode, and each set of choices has its own name", () => {
  const ask = buildAgent({ mode: "ask" });
  assert.equal(ask.approvals.mode, "only");
  assert.ok(ask.approvals.tools.includes("coding.write_file"));
  assert.ok(ask.approvals.tools.includes("coding.run_shell"));
  assert.ok(!ask.approvals.tools.includes("coding.read_file"));
  assert.ok(ask.tools.includes("coding.run_shell"));
  assert.ok(ask.tools.includes("coding.process_start"));
  assert.ok(ask.tools.includes("coding.process_stop"));
  const bypass = buildAgent({ mode: "bypass-approvals" });
  assert.deepEqual(bypass.approvals, { mode: "never" });
  const auto = buildAgent({ mode: "auto-approve", reviewer: { provider: "anthropic", name: "r" } });
  assert.deepEqual(auto.approvals, { mode: "auto", reviewerModel: { provider: "anthropic", name: "r" } });
  assert.throws(() => buildAgent({ mode: "auto-approve" }), /reviewer/);
  assert.equal(new Set([ask.name, bypass.name, auto.name]).size, 3);
  assert.equal(buildAgent({ mode: "ask" }).name, ask.name);
  assert.match(ask.name, /^ow-coder-[0-9a-f]{12}$/);
});

test("AGENTS.md is passed along, and a missing or empty one is not", async (t) => {
  const dir = await temp(t);
  assert.equal(projectInstructions(dir), undefined);
  await writeFile(join(dir, "AGENTS.md"), "  \n");
  assert.equal(projectInstructions(dir), undefined);
  await writeFile(join(dir, "AGENTS.md"), "Use tabs.\n");
  assert.match(projectInstructions(dir), /AGENTS\.md says:\n\nUse tabs\./);
  await writeFile(join(dir, "AGENTS.md"), "x".repeat(40000));
  assert.match(projectInstructions(dir), /cut off here/);
});

test("whole-file and targeted edits compare against the specified working copy", async t => {
  const root = await mkdtemp(join(tmpdir(),"ow-local-diff-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const path = "levels.txt";
  await writeFile(join(root,path),"One\nTwo\nThree\n");
  const replace = {path,content:"One\nBonus\nThree\n"};
  const whole = await fileApprovalPreview("write_file", replace, root);
  const targeted = await fileApprovalPreview("edit_file", {path,old_text:"Two",new_text:"Bonus"}, root);
  assert.deepEqual(whole.details,targeted.details);
  assert.deepEqual(whole.details.map(x => x.trimStart()), ["1  One","2 -Two","2 +Bonus","3  Three"]);
  assert.equal(whole.diff,true);
  assert.match((await fileApprovalPreview("write_file", replace)).title,/comparison unavailable/);
  assert.equal((await fileApprovalPreview("write_file",{path:"absent.txt",content:"new"},root)).title,"Create file");
  assert.equal((await fileApprovalPreview("write_file",{path:"../levels.txt",content:"new"},root)).diff,undefined);
});

test("the question panel hides the draft, separates option descriptions and accepts custom text", () => {
  const render = (columns, rows, selected, answer = "", page = 0) => {
    const out = memory();
    Object.assign(out.stream, {columns, rows});
    const dock = new TerminalDock(out.stream, makeStyle(true));
    dock.draw("› ", "saved draft", 11, "approval footer", [], true, {
      title:"Lead · Verification", path:"", details:["Which checks should run before integration?"],
      choices:["Let the Lead decide — Choose based on risk.", "Always verify", "Type something else"],
      question:{custom:true, recommended:0}, selected, answer, cursor:answer.length, page,
    });
    return out.text;
  };
  const panel = render(100,32,0);
  assert.match(panel,/Ask · Lead · Verification/);
  assert.match(panel,/\x1b\[1mWhich checks should run before integration/);
  assert.match(panel,/\x1b\[36m +› 1\. Let the Lead decide \(Recommended\)/);
  assert.match(panel,/\x1b\[2m +Choose based on risk/);
  assert.doesNotMatch(panel,/saved draft|approval footer/);
  const narrow = render(33,12,2,"Test it locally");
  assert.match(narrow,/Test it locally/);
  assert.doesNotMatch(narrow,/saved draft|approval footer/);
});

test("only generated line numbers are dimmed, including when numeric file text wraps", () => {
  const panel = approvalPreview("write_file", {path:"a", content:"abc123  payload"});
  for (const color of [true, false]) {
    const out = memory();
    // Six available cells: "1  abc" on the first row and "123  p" on the next.
    out.stream.columns = 7;
    out.stream.rows = 40;
    const dock = new TerminalDock(out.stream, makeStyle(color));
    dock.draw("› ", "", 0, "", [], true, {...panel, choices:["Allow","Deny"], selected:0, page:0, answer:"", cursor:0});
    assert.ok(out.text.includes(color ? "\x1b[2m1 \x1b[22m abc" : "1  abc"));
    assert.ok(out.text.includes("123  p"));
    assert.ok(!out.text.includes("\x1b[2m123"));
  }
});

test("file approval previews retain paths and every proposed line", () => {
  const path = "games/" + "arcade-".repeat(20) + "levels.txt";
  const block = Array.from({length:200}, (_, i) => "level " + (i + 1)).join("\n") + "\n";
  const file = approvalPreview("write_file", {path, content:block, create_only:true});
  assert.equal(file.path, path);
  assert.equal(file.title, "Create file");
  assert.equal(file.details.length, 200);
  assert.equal(file.details.at(-1), "200  level 200");
  const edit = approvalPreview("edit_file", {path, old_text:block, new_text:block.replace("level 200", "bonus")});
  assert.equal(edit.details.length, 400);
  assert.equal(edit.details[199], "- level 200");
  assert.equal(edit.details.at(-1), "+ bonus");
  const patch = approvalPreview("apply_patch", {patch:"--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n"});
  assert.equal(patch.path, "old.txt");
  assert.equal(patch.details.at(-1), "-old");
  assert.equal(sessionApprovalLabel("edit_file"), "Allow file edits for this session");
});

test("tool calls read as one plain line", () => {
  assert.equal(shortTool("coding__read_file"), "read_file");
  assert.equal(shortTool("coding.read_file"), "read_file");
  assert.equal(shortTool("ask_user"), "ask_user");
  assert.equal(toolLine("read_file", { path: "src/a.ts" }), "Read src/a.ts");
  assert.equal(toolLine("read_file", { path: "a", offset: 40 }), "Read a from line 41");
  assert.equal(toolLine("write_file", { path: "a.txt", content: "1\n2\n" }), "Write a.txt (2 lines)");
  assert.equal(toolLine("edit_file", { path: "a.txt" }), "Edit a.txt");
  assert.equal(toolLine("apply_patch", { patch: "*** Begin Patch\n*** Update File: a.js\n*** Add File: b.js\n" }), "Patch a.js, b.js");
  assert.equal(toolLine("apply_patch", { patch: "--- a/x.py\n+++ b/x.py\n" }), "Patch x.py");
  assert.equal(toolLine("search_files", { query: "TODO", path: "src" }), 'Search "TODO" in src');
  assert.equal(toolLine("list_files", {}), "List .");
  assert.equal(toolLine("run_shell", { command: "npm test" }), "$ npm test");
  assert.equal(toolLine("git_diff", { staged: true }), "git diff --staged");
  assert.match(toolLine("mystery", { a: 1 }), /^mystery \{"a":1\}$/);
  assert.equal(clip("a  b\nc", 10), "a b c");
  assert.equal(clip("x".repeat(20), 10).length, 10);
});

test("an approval card shows the edit, the new file or the whole command", () => {
  assert.deepEqual(toolDetail("edit_file", { old_text: "a - b", new_text: "a + b" }, plain), ["- a - b", "+ a + b"]);
  const body = toolDetail("write_file", { content: Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n") }, plain);
  assert.equal(body.length, 15);
  assert.equal(body.at(-1), "  … 6 more lines");
  assert.deepEqual(toolDetail("run_shell", { command: "ls" }, plain), []);
  assert.deepEqual(toolDetail("run_shell", { command: "a\nb" }, plain), ["a", "b"]);
  assert.deepEqual(toolDetail("read_file", { path: "x" }, plain), []);
});

test("tool results are summarised", () => {
  assert.deepEqual(toolResult("read_file", true, JSON.stringify({ lines: ["a", "b"] }), plain), ["2 lines"]);
  assert.deepEqual(toolResult("search_files", true, JSON.stringify({ matches: [1, 2, 3] }), plain), ["3 matches"]);
  assert.deepEqual(toolResult("write_file", true, JSON.stringify({ written: true }), plain), []);
  assert.deepEqual(toolResult("run_shell", true, JSON.stringify({ exit_code: 0, stdout: "ok\n", stderr: "" }), plain), ["ok"]);
  assert.deepEqual(toolResult("run_shell", true, JSON.stringify({ exit_code: 2, stdout: "", stderr: "boom\n" }), plain), ["boom", "exit code 2"]);
  assert.deepEqual(toolResult("run_shell", true, JSON.stringify({ exit_code: null, stdout: "", stderr: "", timed_out: true }), plain), ["timed out"]);
  const processOutput = { status: "running", process_id: "process_example", exit_code: null, log_file: ".openworker-process_example.log" };
  assert.deepEqual(toolResult("process_start", true, JSON.stringify(processOutput), plain), [
    "running · process_example",
    "log · .openworker-process_example.log",
  ]);
  const long = toolResult("run_shell", true, JSON.stringify({ exit_code: 0, stdout: Array.from({ length: 30 }, (_, i) => i).join("\n") }), plain);
  assert.equal(long[0], "… 20 earlier lines");
  assert.equal(long.length, 11);
  assert.deepEqual(toolResult("edit_file", false, "File changed; read it again", plain), ["File changed; read it again"]);
});

test("a plan is shown as a checklist", () => {
  const lines = planLines({ revision: 2, steps: [{ id: "1", description: "Read", status: "completed" }, { id: "2", description: "Fix", status: "in_progress" }, { id: "3", description: "Test", status: "pending" }] }, plain);
  assert.deepEqual(lines, ["✓ Read", "▸ Fix", "· Test"]);
  assert.deepEqual(planLines(null, plain), []);
  assert.deepEqual(planLines(["a"], plain), ["· a"]);
});

test("the line after a turn gives model, tokens and time", () => {
  assert.equal(usageLine("anthropic/x", { inputTokens: 19267, outputTokens: 496, cachedInputTokens: 0 }, 5400), "anthropic/x · 19k in, 496 out · 5.4s");
  assert.equal(usageLine("m", { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, 75000), "m · 1m 15s");
  assert.equal(usageLine("m", { inputTokens: 1500, outputTokens: 2, cachedInputTokens: 0 }, 12000), "m · 1.5k in, 2 out · 12s");
});

const ev = (type, data = {}, summary = null, extra = {}) => ({ agent: "a", sessionId: "s", event: { event_id: 1, session_id: "s", turn_id: "t", type, data }, summary, ...extra });

test("runtime events become the smaller set the CLI shows", () => {
  const t = new Translator();
  assert.deepEqual(t.apply(ev("model_attempt_started", {}, { type: "model_attempt_started", attemptId: "1", attempt: 1 })), []);
  assert.deepEqual(t.apply(ev("x", {}, { type: "assistant_delta", attemptId: "1", text: "Hel" })), [{ type: "text", text: "Hel" }]);
  // Text that was streamed is not printed a second time when the whole message arrives.
  assert.deepEqual(t.apply(ev("assistant_message", { messages: [{ content: [{ type: "output_text", text: "Hello" }] }] })), [{ type: "text_end" }]);
  // A model that does not stream sends its text in the message.
  assert.deepEqual(t.apply(ev("assistant_message", { messages: [{ content: [{ type: "output_text", text: "Whole" }] }] })), [{ type: "text", text: "Whole" }, { type: "text_end" }]);
  assert.deepEqual(t.apply(ev("assistant_message", { messages: [] })), []);
  assert.deepEqual(
    t.apply(ev("tool_started", { arguments: { path: "a" } }, { type: "tool_started", tool: "coding__read_file", callId: "c1", arguments: { path: "a" } })),
    [{ type: "tool_start", callId: "c1", tool: "read_file", args: { path: "a" } }],
  );
  assert.deepEqual(
    t.apply(ev("tool_finished", { executed: true, result: { content: [{ type: "text", text: "{\"lines\":[]}" }], isError: false } }, { type: "tool_finished", tool: "coding__read_file", callId: "c1" })),
    [{ type: "tool_end", callId: "c1", tool: "read_file", ok: true, executed: true, output: '{"lines":[]}' }],
  );
  const refused = t.apply(ev("tool_finished", { executed: false, result: { content: [{ type: "text", text: "Action denied." }], isError: true } }, { type: "tool_finished", tool: "coding__write_file", callId: "c2" }));
  assert.equal(refused[0].executed, false);
  assert.equal(refused[0].ok, false);
  // The built-in question tool is shown as a question, not as a tool call.
  assert.deepEqual(t.apply(ev("tool_finished", { result: { answer: "a" } }, { type: "tool_finished", tool: "ask_user", callId: "c3" })), []);
  assert.deepEqual(t.apply(ev("tool_started", {}, { type: "tool_started", tool: "update_plan", callId: "c4", arguments: {} })), []);
  assert.equal(t.apply(ev("interaction_resolved", { kind: "question", origin: "question_policy" }))[0].type, "notice");
  assert.deepEqual(t.apply(ev("model_usage", { input_tokens: 10, output_tokens: 2, cached_input_tokens: 4 })), [{ type: "usage", inputTokens: 10, outputTokens: 2, cachedInputTokens: 4 }]);
  assert.deepEqual(t.apply(ev("x", {}, { type: "model_attempt_finished", attemptId: "1", status: "failed", failure: "overloaded" })), [{ type: "retry", reason: "overloaded", again: false }]);
  // Only a kind of failure the engine sends again is announced as "Trying again."
  assert.deepEqual(t.apply(ev("x", {}, { type: "model_attempt_finished", attemptId: "2", status: "failed", failure: "transport" })), [{ type: "retry", reason: "transport", again: true }]);
  assert.deepEqual(t.apply(ev("x", {}, { type: "model_attempt_finished", attemptId: "3", status: "failed", failure: "configuration" })), [{ type: "retry", reason: "configuration", again: false }]);
  assert.equal(t.apply(ev("compaction"))[0].type, "notice");
  assert.deepEqual(t.apply(ev("x", {}, { type: "plan_updated", plan: ["a"] })), [{ type: "plan", plan: ["a"] }]);
});

test("decisions made for the person are shown; their own are not repeated", () => {
  const t = new Translator();
  const d = (origin, verdict, reason) => ({ approvalDecision: { interactionId: "i", callId: "c", tool: "coding__write_file", origin, verdict, ...(reason ? { reason } : {}) } });
  assert.deepEqual(t.apply(ev("interaction_resolved", {}, null, d("human", "deny"))), []);
  assert.deepEqual(t.apply(ev("interaction_resolved", {}, null, d("app_policy", "allow"))), []);
  assert.deepEqual(t.apply(ev("interaction_resolved", {}, null, d("reviewer", "allow", "routine edit"))), [{ type: "decision", tool: "write_file", origin: "reviewer", verdict: "allow", reason: "routine edit" }]);
  assert.equal(t.apply(ev("interaction_resolved", {}, null, d("hard_policy", "deny")))[0].verdict, "deny");
});

test("a failed model request says 'Trying again.' only for a failure the engine sends again", () => {
  const out = memory();
  const screen = new Screen(out.stream, { style: plain, spinner: false, reasoning: false });
  screen.event({ type: "retry", reason: "transport", again: true });
  screen.event({ type: "retry", reason: "configuration", again: false });
  screen.settle();
  assert.match(out.text, /failed \(transport\)\. Trying again\./);
  assert.match(out.text, /failed \(configuration\)\.(?! Trying)/);
});

test("the screen keeps the agent's words and the tool lines apart", () => {
  const out = memory();
  const screen = new Screen(out.stream, { style: plain, spinner: false, reasoning: false });
  screen.event({ type: "tool_start", callId: "1", tool: "read_file", args: { path: "a.js" } });
  screen.event({ type: "tool_end", callId: "1", tool: "read_file", ok: true, executed: true, output: '{"lines":["x"]}' });
  screen.event({ type: "text", text: "The bug is " });
  screen.event({ type: "text", text: "here." });
  screen.event({ type: "text_end" });
  screen.event({ type: "reasoning", text: "hidden" });
  screen.rememberCard("edit_file", { path: "a.js", old_text: "a", new_text: "b" });
  screen.event({ type: "tool_start", callId: "2", tool: "edit_file", args: { path: "a.js", old_text: "a", new_text: "b" } });
  screen.event({ type: "tool_end", callId: "2", tool: "edit_file", ok: true, executed: true, output: "{}" });
  screen.event({ type: "tool_start", callId: "3", tool: "edit_file", args: { path: "b.js", old_text: "c", new_text: "d" } });
  screen.event({ type: "tool_end", callId: "4", tool: "write_file", ok: false, executed: false, output: "Action denied." });
  screen.event({ type: "text", text: "Done." });
  screen.settle();
  assert.equal(
    out.text,
    "● Read a.js\n  └ 1 line\n\nThe bug is here.\n\n● Edit a.js\n● Edit b.js\n    - c\n    + d\n\nDone.\n",
  );
});

test("interactive activity folds successful calls and retains failures and reviewer decisions", () => {
  const out = memory();
  const screen = new Screen(out.stream, { style: plain, spinner: false, conversation: true, reasoning: false });
  screen.startWork();
  screen.event({ type: "decision", origin: "reviewer", verdict: "allow", tool: "read_file", reason: "project file" });
  for (const [id, path] of [["1","score.txt"], ["2","rules.txt"]]) {
    screen.event({ type: "tool_start", callId: id, tool: "read_file", args: { path } });
    screen.event({ type: "tool_end", callId: id, tool: "read_file", executed: true, ok: true, output: "{}" });
  }
  screen.event({ type: "tool_start", callId: "3", tool: "run_shell", args: { command: "false" } });
  screen.event({ type: "tool_end", callId: "3", tool: "run_shell", executed: true, ok: true, output: '{"exit_code":1}' });
  for (const text of ["**One", " tie** in `sco", "re.txt`."]) screen.event({ type: "text", text });
  screen.event({ type: "text_end" });
  screen.stopWork();
  assert.match(out.text, /↳ Read 2 files\n.*× \$ false · exit 1/);
  assert.match(out.text, /● One tie in score.txt\./);
  assert.doesNotMatch(out.text, /project file|rules.txt/);
  assert.match(screen.details.join("\n"), /project file[\s\S]+Read rules.txt/);
});

test("Working leaves one temporary gap after replies and plans without padding the transcript", () => {
  const out = memory();
  const screen = new Screen(out.stream, {style: plain, spinner: true, conversation: true, reasoning: false});
  screen.line();
  screen.startWork();
  assert.match(out.text, /^\n\r\x1b\[2K\S Working/);
  screen.event({type:"text",text:"Checking the layout."});
  screen.event({type:"text_end"});
  assert.match(out.text, /Checking the layout\.\n\r\x1b\[2K\n\r\x1b\[2K\S Working/);
  screen.event({type:"plan",plan:["Review the changes"]});
  assert.match(out.text, /Review the changes\n\r\x1b\[2K\n\r\x1b\[2K\S Working/);
  screen.pauseWork();
  screen.resumeWork();
  screen.stopWork();
  assert.equal(out.text.match(/\x1b\[A/g)?.length, 3);
});

test("activity, mid-turn commentary, and the final reply each get their own paragraph", () => {
  const out = memory();
  const screen = new Screen(out.stream, { style: plain, spinner: false, conversation: true, reasoning: false });
  screen.startWork();
  screen.event({ type: "tool_start", callId: "1", tool: "list_files", args: {} });
  screen.event({ type: "tool_end", callId: "1", tool: "list_files", executed: true, ok: true, output: "{}" });
  for (const text of ["I found the game.", "Snake is ready."]) {
    screen.event({ type: "text", text });
    screen.event({ type: "text_end" });
  }
  screen.stopWork();
  assert.equal(out.text, "  ↳ Listed 1 directory\n\n● I found the game.\n\n● Snake is ready.\n");
});

test("one-shot output: the agent's words go to one stream and activity to the other", () => {
  const words = memory();
  const side = memory();
  const screen = new Screen(side.stream, { style: plain, spinner: false, reasoning: true, textOut: words.stream });
  screen.event({ type: "reasoning", text: "thinking" });
  screen.event({ type: "tool_start", callId: "1", tool: "run_shell", args: { command: "ls" } });
  screen.event({ type: "text", text: "All good." });
  screen.event({ type: "text_end" });
  screen.settle();
  assert.equal(words.text, "All good.\n");
  assert.equal(side.text, "thinking\n\n● $ ls\n");
});

test("hidden prompts keep secrets out of terminal output, recall and saved history", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ow-hidden-prompt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const historyFile = join(dir, "history.json");
  const previous = Array.from({ length: 200 }, (_, index) => "command " + index);
  await writeFile(historyFile, JSON.stringify(previous));
  const input = new PassThrough(), out = memory();
  const term = process.env.TERM;
  process.env.TERM = "xterm-256color";
  const prompt = new Prompter({ input, output: out.stream, isTTY: true, color: false, interactiveChoices: true }, historyFile);
  t.after(() => {
    prompt.close();
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  const hidden = () => prompt.ask("Key: ", { secret: true });
  const typed = hidden();
  input.write("fixture-secret\r");
  assert.equal(await typed, "fixture-secret");
  const skipped = hidden();
  input.write("\r");
  assert.equal(await skipped, "");
  const cancelled = hidden();
  input.write("discarded-key\x03\x03");
  assert.equal(await cancelled, INTERRUPTED);
  assert.deepEqual(JSON.parse(await readFile(historyFile, "utf8")), previous);
  const recalled = prompt.ask("> ");
  input.write("\x1b[A\r");
  assert.equal(await recalled, previous[0]);
  const next = prompt.ask("> ");
  // Ctrl+Y must not recover text cleared with Ctrl+C from the previous editor.
  input.write("\x19ordinary command\r");
  assert.equal(await next, "ordinary command");
  assert.deepEqual(JSON.parse(await readFile(historyFile, "utf8")), ["ordinary command", ...previous.slice(0, 199)]);
  assert.doesNotMatch(out.text, /fixture-secret|discarded-key/);
});

test("a hidden prompt works with history disabled during onboarding", async t => {
  const input = new PassThrough(), out = memory();
  const prompt = new Prompter({ input, output: out.stream, isTTY: true, color: false });
  t.after(() => prompt.close());
  const answer = prompt.ask("Key: ", { secret: true });
  input.write("fixture-key\r");
  assert.equal(await answer, "fixture-key");
  assert.doesNotMatch(out.text, /fixture-key/);
});

test("the prompt reader: lines, a trailing backslash, end of input and Ctrl-C", async () => {
  const input = new PassThrough();
  const out = memory();
  const prompter = new Prompter({ input, output: out.stream, isTTY: false, color: false });
  const first = prompter.ask("> ");
  input.write("hello\n");
  assert.equal(await first, "hello");
  const joined = prompter.ask("> ", { multiline: true });
  input.write("one \\\n");
  input.write("two\n");
  assert.equal(await joined, "one \ntwo");
  input.write("queued\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await prompter.ask("> "), "queued");
  const waiting = prompter.ask("> ");
  prompter.interrupt();
  assert.equal(await waiting, INTERRUPTED);
  let stopped = 0;
  prompter.onInterrupt = () => stopped++;
  prompter.interrupt();
  assert.equal(stopped, 1, "with no prompt open, Ctrl-C stops the running turn");
  const last = prompter.ask("> ");
  input.end();
  assert.equal(await last, null);
  assert.equal(await prompter.ask("> "), null);
  prompter.close();
  assert.match(out.text, /^> /);
});

test("ticket mentions insert a current Board ID at the caret and preserve the rest of the message", async () => {
  const input = new PassThrough(), out = memory();
  const previous = process.env.TERM;
  process.env.TERM = "xterm-256color";
  const tickets = [{id:"work-1",title:"Snake score"}, {id:"work-10",title:"Snake status"}];
  const prompt = new Prompter({input,output:out.stream,isTTY:true,color:false},undefined,
    [["/board","Open Board"]], new TerminalDock(out.stream,plain), () => tickets);
  try {
    const read = () => prompt.ask("› ",{multiline:true,status:"Lead"});
    const first = read();
    input.write("Compare  today");
    input.write("\x1b[D".repeat(6));
    input.write("@Snake\x1b[B\t");
    input.write("\x05 and @10\tplease\r");
    assert.equal(await first,"Compare @work-1 today and @work-10 please");
    const second = read();
    input.write("Mail qa@example.com or @unknown\r");
    assert.equal(await second,"Mail qa@example.com or @unknown");
    const third = read();
    input.write("Keep @Sn\x1b");
    await delay(550);
    input.write("\r");
    assert.equal(await third,"Keep @Sn");
    const sent = [];
    prompt.startBusy("Enter to steer Lead", text => sent.push(text));
    input.write("Check @score\tplease\r");
    assert.deepEqual(sent,["Check @work-1 please"]);
    prompt.endBusy();
  } finally {
    prompt.close();
    if (previous === undefined) delete process.env.TERM; else process.env.TERM = previous;
  }
});

test("a live worker status change preserves a partially edited terminal draft", async () => {
  const originalTerm = process.env.TERM;
  process.env.TERM = "xterm-256color";
  const input = new PassThrough();
  const out = memory();
  const prompt = new Prompter({ input, output: out.stream, isTTY: true, color: false }, undefined, [["/status", "Session status"]]);
  try {
    const pending = prompt.ask("› ", { multiline: true, status: "1 working" });
    input.write("check ard");
    input.write("\u001b[D".repeat(3));
    assert.equal(prompt.wakeIdle(), false);
    prompt.updateStatus("verifier / work-1 completed");
    input.write("bo\r");
    assert.equal(await pending, "check board");
    assert.match(out.text, /work-1 completed/);
    const paste = prompt.ask("› ", { multiline: true, status: "0 working" });
    input.write("one\rtwo\rthree\r");
    assert.equal(await paste, "one\ntwo\nthree");
  } finally {
    prompt.close();
    if (originalTerm === undefined) delete process.env.TERM;
    else process.env.TERM = originalTerm;
  }
});

test("the prompt reader drains piped commands even after EOF", async () => {
  const input = new PassThrough();
  const output = memory();
  const prompter = new Prompter({ input, output: output.stream, isTTY: false, color: false });
  const ended = once(input, "end");
  input.end("/compact\n/exit\n");
  await ended;
  assert.equal(await prompter.ask("> "), "/compact");
  assert.equal(await prompter.ask("> "), "/exit");
  assert.equal(await prompter.ask("> "), null);
  prompter.close();
});

test("finding the runtime: an explicit path wins, then the packaged one, then a source build", () => {
  assert.equal(runtimeExecutable({ OPENWORKER_EXECUTABLE: "/x/runtime" }, () => "/packaged"), "/x/runtime");
  assert.equal(runtimeExecutable({}, () => "/packaged"), undefined, "the SDK resolves the packaged runtime itself");
  const fallback = runtimeExecutable({}, () => { throw new Error("none"); });
  assert.ok(fallback === undefined || /target[\\/]release[\\/]openworker-harness/.test(fallback));
});

test("answers: a question with options takes one of them; one without takes any text", () => {
  assert.equal(pickAnswer(["red", "blue"], "2"), "blue");
  assert.equal(pickAnswer(["red", "blue"], " RED "), "red");
  assert.equal(pickAnswer(["red", "blue"], "purple"), undefined);
  assert.equal(pickAnswer(["red", "blue"], "3"), undefined);
  assert.equal(pickAnswer([], "anything at all"), "anything at all");
  assert.equal(pickAnswer([], "  "), undefined);
});

test("folders under home are shown with ~", () => {
  assert.equal(tildePath("/Users/me/code/app", "/Users/me"), "~/code/app");
  assert.equal(tildePath("/Users/me", "/Users/me"), "~");
  assert.equal(tildePath("/Users/meow/app", "/Users/me"), "/Users/meow/app");
  assert.equal(tildePath("/tmp/x", "/Users/me"), "/tmp/x");
});

test("assignment MCP exposes only the registered tools and expires after use", async (t) => {
  const { WorkMcp } = await import("../dist/work-mcp.js");
  const mcp = new WorkMcp();
  t.after(() => mcp.close());
  const calls = [];
  const bridge = await mcp.assignmentUrl([{ name: "work_get", description: "Read own card", inputSchema: { type: "object" } }],
    async (name, args) => { calls.push({ name, args }); return { item: { id: args.id } }; });
  const request = (method, params) => fetch(bridge.url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const list = await (await request("tools/list", {})).json();
  assert.deepEqual(list.result.tools.map(tool => tool.name), ["work_get"]);
  const refused = await (await request("tools/call", { name: "workspace_integrate", arguments: {} })).json();
  assert.equal(refused.error.code, -32602);
  const ok = await (await request("tools/call", { name: "work_get", arguments: { id: "work-1" } })).json();
  assert.equal(JSON.parse(ok.result.content[0].text).item.id, "work-1");
  assert.equal(calls.length, 1);
  bridge.close();
  assert.equal((await request("tools/list", {})).status, 404);
});

test("a Lead can accept self-review, reopen Done and audit prior commit evidence after restart", async t => {
  const folder = await temp(t);
  const path = join(folder, "board.json");
  const workers = new Map();
  const room = new Mailroom(["builder", "peer"].map(name => ({
    name, run: task => new Promise(finish => workers.set(name, { task, finish })),
  })));
  const open = () => new WorkBoard(path, room, { builder: "implementer", peer: "verifier" }, () => true, () => {}, true);
  let board = open();
  t.after(() => board.close());
  const lead = { role: "lead" };
  const execute = (actor, tool, args) => board.execute(actor, tool, args,
    { sessionId: "s_test", turnId: "turn", callId: randomUUID() });
  const get = id => execute(lead, "get", { id }).item;
  const perform = (tool, args) => {
    const response = execute(lead, tool, { revision: args.id && get(args.id).revision, ...args });
    assert.ok(response.item, response.error);
    return response.item;
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const build = perform("create", { title: "Game", criteria: "Playable" });
  const submission = { base: "1".repeat(40), commit: "2".repeat(40), id: "f".repeat(32) };
  async function finishCard(id, worker, submitted) {
    perform("assign", { id, worker });
    await flush();
    const { task, finish } = workers.get(worker);
    const actor = { role: "worker", name: worker, taskId: task.id };
    if (submitted) {
      const receipt = board.submit(task.id, submitted);
      board.close();
      board = open();
      assert.equal(board.submit(task.id, submitted).revision, receipt.revision);
      assert.deepEqual(get(id).submission, submitted);
    }
    const report = execute(actor, "report", { id, revision: get(id).revision, outcome: "review", evidence: "Played through restart" });
    assert.ok(report.item, report.error);
    assert.match(execute(actor, "review", { id, outcome: "accept" }).error, /cannot/);
    finish({ status: "completed", text: "Checked" });
    await flush();
    assert.equal(get(id).status, "review");
  }
  await finishCard(build.id, "builder", submission);
  assert.deepEqual(board.readyForIntegration(build.id, get(build.id).revision), submission);
  assert.throws(() => board.readyForIntegration(build.id, 1), /latest/);
  assert.match(execute(lead, "review", { id: build.id, revision: get(build.id).revision, outcome: "accept", note: "Ready" }).error, /integrate/i);
  for (const reviewer of ["builder", "peer"]) {
    const check = perform("verify", { source: build.id, title: "Play the game", criteria: "Can restart" });
    await finishCard(check.id, reviewer);
    perform("review", { id: check.id, outcome: "accept", note: "Checks passed" });
  }
  assert.deepEqual(get(build.id).reviews.map(r => [r.builder, r.reviewer, r.current]), [
    ["builder", "builder", true], ["builder", "peer", true],
  ]);
  // Vendor tool timeouts and restarts must preserve the exact proposal and never grant a second use.
  const revision = get(build.id).revision;
  const propose = () => board.authorizeLeadMerge(build.id,revision,"s_test","managed-turn");
  assert.equal(propose().status,"awaiting_owner");
  const pending = board.pendingLeadMerges[0];
  assert.equal(pending.sha,submission.commit);
  assert.equal(propose().status,"awaiting_owner");
  board.close();
  board = open();
  assert.deepEqual(board.pendingLeadMerges,[pending]);
  assert.equal(board.decideLeadMerge(pending.key,"once"),true);
  assert.equal(board.decideLeadMerge(pending.key,"once"),false);
  board.close();
  board = open();
  assert.equal(propose(),true);
  assert.match(propose().error,/already been used/);
  board.close();board=open();
  board.reconcileLeadMerge(board.unresolvedLeadMerges[0],"team/test",submission.base);
  assert.equal(get(build.id).integrationUncertain,submission.commit);
  assert.match(propose().error,/already been used/);
  board.reconcileLeadMerge(board.unresolvedLeadMerges[0],"team/test",submission.commit);
  assert.equal(get(build.id).integrated.commit,submission.commit);
  assert.equal(board.unresolvedLeadMerges.length,0);

  const integrated = { branch: "team/test", commit: submission.commit };
  board.recordIntegration(build.id, integrated);
  assert.equal(propose().status,"already_integrated");
  perform("review", { id: build.id, outcome: "accept", note: "Playable" });
  perform("review", { id: build.id, outcome: "reopen", note: "Add pause" });
  const followup = { ...submission, base: submission.commit, commit: "3".repeat(40), id: "e".repeat(32) };
  await finishCard(build.id, "builder", followup);
  board.close();
  board = open();
  const restored = get(build.id);
  assert.equal(restored.reviewNote, "Add pause");
  assert.deepEqual(restored.decisions.map(d => [d.outcome, d.note]), [["accept", "Playable"], ["reopen", "Add pause"]]);
  assert.deepEqual(restored.decisions[1].integrated, integrated);
  assert.equal(restored.decisions[0].report.evidence, "Played through restart");
  assert.ok(restored.reviews.every(r => !r.current && r.commit === submission.commit));
  assert.deepEqual(board.readyForIntegration(build.id, restored.revision), followup);
});

test("a Board can dispatch a linked review of work with no Git submission", async t => {
  const folder = await temp(t);
  const room = new Mailroom({ name: "writer", run: async () => ({ status: "completed", text: "Feedback recorded" }) });
  const board = new WorkBoard(join(folder, "notes.json"), room, { writer: "writer" }, () => true, () => {});
  t.after(() => board.close());
  const lead = { role: "lead" };
  const ctx = () => ({ sessionId: "s_notes", turnId: "turn", callId: randomUUID() });
  const run = (name, args) => board.execute(lead, name, args, ctx()).item;
  const source = run("create", { title: "Sketch the lobby", criteria: "Identify a layout" });
  run("assign", { id: source.id, revision: source.revision, worker: "writer" });
  await new Promise(resolve => setImmediate(resolve));
  const check = run("verify", { source: source.id, title: "Review layout", criteria: "Review the sketch in the conversation" });
  run("assign", { id: check.id, revision: check.revision, worker: "writer" });
  await new Promise(resolve => setImmediate(resolve));
  const reviewed = run("get", { id: check.id });
  assert.equal(reviewed.status, "review");
  assert.equal(reviewed.verification.source, source.id);
  assert.equal(reviewed.verification.commit, undefined);
});

test("browser agent messages target the Lead, next assignment or active worker and persist delivery receipts", async t => {
  const dir=await temp(t);
  let finish;
  const room=new Mailroom({name:"builder",run:()=>new Promise(resolve=>{finish=resolve;})});
  const open=()=>new WorkBoard(join(dir,"board.json"),room,{builder:"Implementer"},()=>true,()=>{});
  let board=open();
  t.after(()=>board.close());
  const ctx=(callId)=>({sessionId:"session",turnId:"turn",callId});
  const message=(text, task=null)=>({text,task,requestId:randomUUID()});
  const leadMsg=message("Please check the lobby.");
  assert.equal(board.messageAgent("lead",leadMsg).status,201);
  assert.equal(board.notice.text,leadMsg.text);
  assert.equal(board.notice.userMessage,true);
  board.acknowledge(board.notice.id);
  const next=message("Use the mobile viewport.");
  assert.equal(board.messageAgent("worker:builder",next).status,201);
  assert.equal(board.messageAgent("worker:builder",next).status,200);
  assert.equal(board.messageAgent("worker:other",message("wrong")).status,404);
  const lead={role:"lead"};
  const card=board.execute(lead,"create",{title:"Arcade",criteria:"Playable"},ctx("create")).item;
  board.execute(lead,"assign",{id:card.id,revision:1,worker:"builder"},ctx("assign"));
  await new Promise(resolve=>setImmediate(resolve));
  const task=room.snapshot().tasks[0];
  assert.match(task.text,/Message from the user: Use the mobile viewport/);
  assert.equal(board.messageAgent("worker:builder",message("stale idle form")).status,409);
  const hint=message("Try the restart button.",task.id);
  assert.equal(board.messageAgent("worker:builder",hint).status,201);
  const actor={role:"worker",name:"builder",taskId:task.id};
  const read=(id)=>board.execute(actor,"get",{id:card.id},ctx(id));
  assert.deepEqual(read("poll").userMessages,[{id:hint.requestId,text:hint.text}]);
  assert.deepEqual(read("poll").userMessages,[{id:hint.requestId,text:hint.text}]);
  assert.equal(read("later").userMessages,undefined);
  finish({status:"completed",text:"Done"});
  await new Promise(resolve=>setImmediate(resolve));
  board.close();board=open();
  assert.deepEqual(board.workspaceSnapshot().agentMessages.map(m=>m.delivery),["turn","assignment","tool"]);
});

test("Lead activity records committed changes once and excludes browser, reader and scheduler actions", async t=>{
  const folder=await temp(t);
  const room=new Mailroom({name:"qa",run:async()=>({status:"completed",text:"ok"})});
  const open=()=>new WorkBoard(join(folder,"board.json"),room,{qa:"verifier"},()=>false,()=>{});
  let board=open();t.after(()=>board.close());
  const actor={role:"lead"}, ctx={sessionId:"lead-session",turnId:"t1",callId:"create"};
  const args={title:"Play a game",criteria:"Try restart"};
  const first=board.execute(actor,"create",args,ctx).item;
  assert.equal(board.execute(actor,"create",args,ctx).replayed,true);
  board.browserCommand(undefined,{requestId:randomUUID(),title:"Operator card"},"session");
  board.execute(actor,"list",{},{...ctx,callId:"read"});
  const assign={id:first.id,worker:"qa",revision:first.revision};
  board.execute(actor,"assign",assign,{...ctx,callId:"assign"});
  assert(board.execute(actor,"assign",assign,{...ctx,callId:"stale"}).error);
  board.close();board=open();
  const changes=board.workspaceSnapshot().leadActivity;
  assert.deepEqual(changes.map(c=>[c.action,c.card,c.turn]),[["Created ticket",first.id,"t1"],["Assigned to qa",first.id,"t1"]]);
  assert.equal(changes[0].assignmentRef, undefined);
  assert.equal(changes[1].assignmentRef, board.workspaceSnapshot().assignments[0].ref);
});

test("Lead chat streams public text and retains progress across a tool approval",()=>{
  const trace=new SessionTrace(), model="fixture/model", project=journalTrace(model);
  const send=(id,type,data,summary)=>{
    const item={event:{event_id:id,turn_id:"turn",type,data},summary};
    trace.observe(item,project(item),model);
  };
  send(1,"model_attempt_started",{}, {type:"model_attempt_started",attempt:1});
  send(2,"assistant_delta",{}, {type:"assistant_delta",text:"Looking up "});
  send(3,"reasoning_delta",{}, {type:"reasoning_delta",text:"PRIVATE"});
  send(4,"assistant_delta",{}, {type:"assistant_delta",text:"the lobby."});
  assert.equal(trace.snapshot().turns[0].draft.text,"Looking up the lobby.");
  send(5,"assistant_message",{messages:[{role:"assistant",content:[{type:"output_text",text:"Looking up the lobby."},{type:"reasoning",text:"PRIVATE"}]}]});
  send(6,"interaction_required",{kind:"approval",call:{name:"workspace__integrate"}});
  const turn=trace.snapshot().turns[0];
  assert.equal(turn.status,"waiting");
  assert.equal(turn.draft,undefined);
  assert.deepEqual(turn.messages.map(m=>m.text),["Looking up the lobby."]);
  trace.settle("turn",{status:"completed",interruptions:[],finalOutput:"The lobby is ready."});
  assert.equal(turn.result,"The lobby is ready.");
  assert.ok(!JSON.stringify(turn).includes("PRIVATE"));
});

test("published procedures survive restart and switching preserves the workflow of an open ticket",async t=>{
  const {procedureSettings}=await import("../dist/procedure-settings.js");
  const folder=await temp(t);
  const room=new Mailroom({name:"builder",run:async()=>({status:"completed",text:"done"})});
  const open=()=>new WorkBoard(join(folder,"board.json"),room,{builder:"implementer"},()=>false,()=>{},true,undefined,undefined,[],true);
  let board=open();
  t.after(()=>board.close());
  const lead=(tool,args)=>board.execute({role:"lead"},tool,args,{sessionId:"s_test",turnId:"turn",callId:randomUUID()});
  assert.equal(board.publishedProcedure.mode,0);
  const card=lead("create",{title:"Existing ticket",criteria:"Check it"}).item;
  const profiles=board.templates();
  const profile={...profiles.profiles[2],reviewer:"Same as implementer",extra:"Attach both screenshots."};
  assert.equal(board.saveProcedure({revision:0,profile,makeDefault:true}).status,200);
  assert.equal(board.saveProcedure({revision:0,profile,makeDefault:true}).status,409);
  lead("choose_procedure",{});
  const request=board.pendingProcedureChoice;
  const answers=["3","y"];
  await procedureSettings(board,{ask:async()=>answers.shift()},()=>{},request);
  assert.equal(board.pendingProcedureChoice,undefined);
  assert.equal(board.publishProcedure(2,1,request).status,409);
  const next=lead("create",{title:"New ticket",criteria:"Verify the push"}).item;
  assert.deepEqual(next.procedure,profile);
  assert.equal(lead("verify",{source:card.id,title:"Check old ticket",criteria:"Old workflow"}).item.procedure.mode,0);
  board.close();board=open();
  assert.equal(board.templates().defaultMode,2);
  assert.deepEqual(board.publishedProcedure,profile);
  assert.equal(board.snapshot().items[0].procedure.mode,0);
});

test("role choices retain distinct workers across all 24 responsibility combinations",async()=>{
  const {defaults,stageOwners,choices}=await import("../dist/procedures.js");
  for(const profile of defaults().profiles){
    for(const builder of choices.builder)for(const reviewer of choices.reviewer)for(const closer of choices.closer){
      const rules=["Lead",builder,reviewer,closer];
      const owners=stageOwners({...profile,builder,reviewer,closer});
      for(const [i,rule] of rules.entries()){
        if(rule==="Fresh agent")assert.ok(!owners.slice(0,i).includes(owners[i]));
        if(rule==="Lead")assert.equal(owners[i],"Lead");
        if(rule==="Same as implementer")assert.equal(owners[i],owners[1]);
        if(rule==="Same as reviewer")assert.equal(owners[i],owners[2]);
      }
    }
  }
});

test("denial watches share by sandbox identity, follow reassignment, and release on completion", async t => {
  const {DenialWatches,parseDenial}=await import("../dist/denial-watch.js");
  const dir=await temp(t);
  const log=join(dir,"followers");
  await writeFile(log,"");
  await writeFile(join(dir,"openshell"), `#!${process.execPath}
const fs=require("node:fs");
const args=process.argv.slice(2);
const name=args[args.includes("logs") ? args.indexOf("logs")+1 : args.indexOf("get")+1];
if(args.includes("get"))console.log(JSON.stringify({id:name}));
else {
  const record=text=>fs.appendFileSync(${JSON.stringify(log)},text+" "+name+"\\n");
  record("start");
  setInterval(()=>console.log("["+ (Date.now()/1000).toFixed(3)+"] [sandbox] [OCSF ] [ocsf] NET:OPEN [MED] DENIED /bin/node(21) -> example.test:443 [reason:policy_denied]"),30);
  process.on("SIGTERM",()=>{record("end");process.exit(0)});
}`,{mode:0o700});
  const previousPath=process.env.PATH;
  process.env.PATH=dir+":"+previousPath;
  const saved=new Map();
  const monitor=new DenialWatches({},(card,watch)=>saved.set(card,structuredClone(watch)));
  t.after(()=>{monitor.close();process.env.PATH=previousPath;});
  const target=name=>({gateway:"spark",gatewayWorkspace:"default",id:name,name});
  const assignment=(ref,name)=>({ref,sandbox:target(name)});
  const wait=async fn=>{for(let i=0;i<150;i++){if(await fn())return;await delay(20);}assert.fail("Timed out waiting for watch");};
  monitor.toggle("work-1",true);
  monitor.sync("work-1",false);
  assert.equal(monitor.tickets["work-1"].status,"waiting");
  monitor.sync("work-1",false,assignment("work-1/2","review"));
  monitor.toggle("work-2",true);
  monitor.sync("work-2",false,assignment("work-2/2","review"));
  await wait(()=>monitor.tickets["work-2"].events[0]?.count>1);
  assert.equal(await readFile(log,"utf8"),"start review\n");
  monitor.sync("work-1",false,assignment("work-1/4","build"));
  await wait(()=>monitor.tickets["work-1"].events.some(e=>e.attempt==="work-1/4" && e.sandbox==="build"));
  monitor.sync("work-2",true);
  await wait(async()=>(await readFile(log,"utf8")).includes("end review"));
  assert.equal(monitor.tickets["work-2"].status,"stopped");
  monitor.toggle("work-1",false);
  monitor.sync("work-1",false);
  await wait(async()=>(await readFile(log,"utf8")).includes("end build"));
  monitor.close();
  assert.equal(saved.get("work-1").events[0].subject,"node → example.test:443");
  monitor.toggle("work-3",true);
  monitor.sync("work-3",false,{ref:"work-3/2",sandbox:{...target("review"),id:"replaced-id"}});
  await wait(()=>monitor.tickets["work-3"].status==="interrupted");
  assert.ok(monitor.tickets["work-3"].gap);
  assert.equal((await readFile(log,"utf8")).match(/start review/g).length,1);
  const prefix="[1796622759.200] [sandbox] [OCSF ] [ocsf] HTTP:POST [MED] ";
  assert.equal(parseDenial(prefix+"ALLOWED POST https://example.test/"),undefined);
  assert.equal(parseDenial(prefix+"DENIED POST https://user:secret@example.test/secret?token=secret").subject,"example.test");
});

test("structured Git reports work in all procedures and pin the verifier to the exact SHA", async t => {
  const folder = await temp(t);
  for (const mode of [0, 1, 2]) {
    await t.test("mode " + (mode + 1), async t => {
      const runs = new Map();
      const room = new Mailroom(["builder", "verifier"].map(name => ({
        name, run: task => new Promise(finish => runs.set(name, {task, finish})),
      })));
      const board = new WorkBoard(join(folder, "mode-" + mode + ".json"), room,
        {builder:"implementer", verifier:"verifier"}, () => true, () => {}, true);
      t.after(() => board.close());
      const lead = {role:"lead"};
      const call = (actor, name, args, callId = randomUUID()) => board.execute(actor, name, args,
        {sessionId:"session",turnId:"turn",callId});
      const tick = () => new Promise(resolve => setImmediate(resolve));
      const get = id => call(lead, "get", {id}).item;
      const assign = async (id, name) => {
        const receipt = call(lead, "assign", {id,revision:get(id).revision,worker:name});
        assert.ok(receipt.item, receipt.error);
        await tick();
        return {role:"worker", name, taskId:runs.get(name).task.id};
      };
      const settings = board.templates();
      const profile = settings.profiles[mode];
      assert.equal(board.saveProcedure({revision:settings.revision,profile,makeDefault:true}).status,200);
      assert.equal(board.publishProcedure(mode,settings.revision+1).status,200);
      const source = call(lead,"create",{title:"Fix the Play label",criteria:"At least 4.5:1"}).item;
      const builder = await assign(source.id, "builder");
      const commit = "a".repeat(40);
      const git = {repository:"owner/arcade",branch:"fix/play-label",commit};
      const submission = {id:"f".repeat(32),base:"0".repeat(40),commit};
      const report = (actor,id,outcome,extra = {}) => call(actor,"report",{
        id, outcome, expected_ticket_revision:get(id).revision, summary:"Fixture report",
        details:"Checked the assigned task.",...extra,
      });
      if (mode === 2) {
        assert.match(report(builder,source.id,"ready_for_review").error,/GitHub/);
        assert.deepEqual(report(builder,source.id,"ready_for_review",{git}).item.pushed,git);
      } else {
        assert.match(report(builder,source.id,"ready_for_review",{commit}).error,/workspace.submit/);
        assert.ok(board.submit(builder.taskId,submission));
        assert.equal(report(builder,source.id,"ready_for_review").item.report.summary,"Fixture report");
      }
      runs.get("builder").finish({status:"completed",text:"Submitted"});
      await tick();
      const check = call(lead,"verify",{source:source.id,title:"Measure contrast",criteria:"At least 4.5:1"}).item;
      const reviewer = await assign(check.id,"verifier");
      const target = sha => mode === 2 ? {git:{...git,commit:sha}} : {commit:sha};
      assert.match(report(reviewer,check.id,"ready_for_review",target(commit)).error,/verdict/);
      assert.match(report(reviewer,check.id,"verification_passed",target("b".repeat(40))).error,/exact/);
      assert.equal(report(reviewer,check.id,"implementation_changes_required",target(commit)).item.report.outcome,"blocked");
      runs.get("verifier").finish({status:"completed",text:"Contrast too low"});
      await tick();
      assert.equal(get(check.id).status,"blocked");
      assert.equal(board.currentReview(get(source.id)),false);
      if (mode !== 2) assert.throws(() => board.readyForIntegration(source.id,get(source.id).revision), /verification findings/);

      const retry = await assign(check.id,"verifier");
      assert.equal(report(retry,check.id,"verification_passed",target(commit)).item.report.commit,commit);
      runs.get("verifier").finish({status:"completed",text:"Checks passed"});
      await tick();
      assert.equal(board.currentReview(get(source.id)),false);
      assert.equal(call(lead,"review",{id:check.id,revision:get(check.id).revision,outcome:"accept",note:"Confirmed"}).item.status,"done");
      const decision = get(check.id).decisions.at(-1);
      const change = board.workspaceSnapshot().leadActivity.find(event => event.card === check.id && event.action === "Accepted review");
      assert.equal(change.decisionRevision, decision.revision);
      assert.equal(board.currentReview(get(source.id)),true);
      if(mode!==2){
        board.returnMergeConflict(source.id,get(source.id).revision,submission,"d".repeat(40),["index.html"]);
        await tick();
        const resolution={role:"worker",name:"builder",taskId:runs.get("builder").task.id};
        assert.notEqual(resolution.taskId,builder.taskId);
        const resolvedSha="c".repeat(40);
        assert.ok(board.submit(resolution.taskId,{id:"e".repeat(32),base:"d".repeat(40),commit:resolvedSha}));
        report(resolution,source.id,"ready_for_review",{commit:resolvedSha});
        runs.get("builder").finish({status:"completed",text:"Resolved title"});
        await tick();
        assert.equal(get(check.id).status,"running");
        const focus={role:"worker",name:"verifier",taskId:runs.get("verifier").task.id};
        assert.notEqual(focus.taskId,retry.taskId);
        assert.equal(get(check.id).verification.commit,resolvedSha);
        assert.throws(()=>board.readyForIntegration(source.id,get(source.id).revision),/passing review/);
        assert.equal(report(focus,check.id,"verification_passed",{commit:resolvedSha}).item.report.commit,resolvedSha);
        runs.get("verifier").finish({status:"completed",text:"Resolution verified"});
        await tick();
        call(lead,"review",{id:check.id,revision:get(check.id).revision,outcome:"accept",note:"Checked both title edits"});
        assert.equal(board.readyForIntegration(source.id,get(source.id).revision).commit,resolvedSha);
        assert.deepEqual(get(source.id).reviews.map(r=>[r.commit,r.current]),[[commit,false],[resolvedSha,true]]);
      }
    });
  }
});

test("timed Board approvals expire at the deadline and bind the session, tool, ticket and role",async()=>{
  const {TimedApprovals,ticketApprovalScope}=await import("../dist/timed-approvals.js");
  let now=100;
  const grants=new TimedApprovals(()=>now);
  const request={session_id:"first",agent:"lead",tool:"work__verify",arguments:{source:"work-5",role:"qa"}};
  const scope=ticketApprovalScope(request);
  grants.allow(scope,30);
  for(const change of [{session_id:"second"},{agent:"worker"},{tool:"work__get",arguments:{id:"work-5"}},
    {arguments:{source:"work-6",role:"qa"}},{arguments:{source:"work-5",role:"builder"}}])
    assert.equal(grants.allows(ticketApprovalScope({...request,...change})),false);
  assert.equal(ticketApprovalScope({...request,tool:"workspace.integrate"}),undefined);
  now+=30*60_000-1;
  assert.equal(grants.allows(scope),true);
  now++;
  assert.equal(grants.allows(scope),false);
});

test("a whole-Board grant keeps the Lead, tool and target scoped and expires independently",async()=>{
  const {TimedApprovals,ticketApprovalScope}=await import("../dist/timed-approvals.js");
  let now=100;
  const grants=new TimedApprovals(()=>now);
  const request={session_id:"lead-session",agent:"lead",tool:"work__verify",arguments:{source:"work-5",role:"qa"}};
  const scope=ticketApprovalScope(request);
  grants.allow(scope,30,"board");
  grants.allow(scope,60,"ticket");
  const another=ticketApprovalScope({...request,arguments:{source:"work-6",role:"qa"}});
  assert.equal(grants.allows(another),true);
  for(const other of [
    {...request,session_id:"other-board"},
    {...request,agent:"another-agent"},
    {...request,arguments:{source:"work-6",role:"implementer"}},
    {...request,tool:"work__assign",arguments:{id:"work-5",role:"qa"}},
  ])assert.equal(grants.allows(ticketApprovalScope(other)),false);
  now+=30*60_000;
  assert.equal(grants.allows(another),false);
  assert.equal(grants.allows(scope),true);
  assert.deepEqual(grants.list().map(g=>g.range),["ticket"]);
  assert.equal(grants.revoke(grants.list()[0].id),true);
  assert.equal(grants.allows(scope),false);
});

test("local team bootstrap preserves existing files, staged work and an existing HEAD", async t=>{
  const root=await mkdtemp(join(tmpdir(),"workerbots-init-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const git=(dir,...args)=>execFileSync("git",["-C",dir,...args],{encoding:"utf8"}).trim();
  for (const staged of [false,true]) {
    const dir=join(root,String(staged));
    await mkdir(dir);
    await writeFile(join(dir,"existing.txt"),"original");
    if(staged){git(dir,"init","-q");git(dir,"add","existing.txt");}
    const repo=await gitRepository(dir,true);
    assert.equal(git(dir,"ls-tree","--name-only","HEAD"),"");
    assert.equal(git(dir,"status","--porcelain"),staged?"A  existing.txt":"?? existing.txt");
    assert.equal((await gitRepository(dir,true)).head,repo.head);
    assert.equal(git(dir,"rev-list","--count","HEAD"),"1");
  }
});

test("a deferred Lead resumes before and after concurrent workspace preparation",async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),"workerbots-deferred-")));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const project=join(root,"project"), state=join(root,"state");
  await mkdir(project);
  const team=new GitTeam({root:project,head:""},state);
  const ref=team.newSession(),saved={...ref};
  const coordinator=await team.sessionWorkspace(ref);
  assert.equal(await team.sessionWorkspace(saved),coordinator);
  assert.deepEqual(await readdir(project),[]);
  const [one,two]=await Promise.all([team.prepareProject(ref),team.prepareProject(ref)]);
  assert.equal(one,two);
  const reopened=new GitTeam(await gitRepository(project),state);
  assert.equal(await reopened.sessionWorkspace(saved),coordinator);
  assert.equal(saved.base,ref.base);
  assert.equal(await reopened.prepareProject(saved),one);
  assert.equal(execFileSync("git",["-C",project,"rev-list","--count","HEAD"],{encoding:"utf8"}).trim(),"1");
});

test("only granted workers see discovery and local policy never preauthorizes connector calls",async()=>{
  const {Conversation}=await import("../dist/engine.js");
  const worker={mode:"ask",mailroomRole:"worker",boardWorkerRole:"implementer",gitTeam:"local"};
  const plain=buildAgent(worker);
  assert.ok(!plain.tools.includes("connectors.list_tools"));
  assert.ok(!plain.tools.includes("connectors.call_tool"));
  const granted=buildAgent({...worker,roleConnectorTools:true});
  assert.ok(granted.tools.includes("connectors.list_tools"));
  assert.ok(granted.approvals.tools.includes("connectors.call_tool"));
  assert.ok(!granted.approvals.tools.includes("connectors.list_tools"));
  const lead=buildAgent({mode:"ask",mailroomRole:"lead",boardLead:true,gitTeam:"local",roleConnectorTools:true});
  assert.ok(!lead.tools.includes("connectors.list_tools"));
  assert.ok(lead.approvals.tools.includes("connectors.call_tool"));
  let allowed;
  const local={engine:{harness:{capabilities:{local_tool_policy:true}},
    options:{boardWorkerRole:"implementer",gitWorker:true,roleConnectorTools:true}}};
  await Conversation.prototype.bindBoardPolicy.call(local,{setLocalToolPolicy:names=>{allowed=names;}},{});
  assert.deepEqual(allowed.filter(n=>n.startsWith("connectors.")),["connectors.list_tools"]);
});

test("reviewer explanations are bound to an escalation and respect withheld reasons",async()=>{
  const {escalation}=await import("../dist/engine.js");
  const data={id:"approval-a",kind:"approval",review:{verdict:"unsure",reason:"Missing project context."}};
  const review=extra=>escalation({type:"interaction_required",data:{...data,...extra}});
  assert.deepEqual(review({}),{id:data.id,reason:data.review.reason});
  assert.equal(review({review_reason_withheld:true}),undefined);
  assert.equal(review({review:{verdict:"approved",reason:"Done"}}),undefined);
  assert.equal(review({review:null}),undefined);
  assert.equal(review({kind:"question"}),undefined);
});
