import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sandbox, until } from "./helpers.mjs";
import { CliTeam } from "../dist/team.js";
import { GitTeam, commitReviewPaths, gitRepository, inspectLeadFile } from "../dist/git-team.js";
import { loadConfig } from "../dist/config.js";
import { TeamConnectors } from "../dist/team-connectors.js";
import { openMailroomView } from "../dist/ui.js";
import { WorkBoard } from "../dist/work-board.js";
import { SessionTrace } from "../dist/trace.js";
import { Mailroom } from "@openworkerai/harness-sdk";
import { defaultLeadPreferences, verificationChoices } from "../dist/lead-preferences.js";
import { initializeLeadMemory, leadMemoryScope, starterMemories } from "../dist/lead-memory.js";

test("managed preview facts refer only to the live owner and immutable public assets", async t=>{
  const {TeamPreviews}=await import("../dist/team-preview.js");
  const {work}=await sandbox(t),previews=new TeamPreviews();
  t.after(()=>previews.close());
  const git=(...args)=>execFileSync("git",["-C",work,...args]);
  git("init","-q");
  await mkdir(join(work,"public"));
  await writeFile(join(work,"public/index.html"),"original");
  await writeFile(join(work,"public/.private.html"),"private");
  git("add","public");
  git("-c","user.name=Test","-c","user.email=test@localhost","commit","-qm","site");
  await writeFile(join(work,"public/index.html"),"uncommitted");
  const {start,stop}=previews.tools(async()=>({owner:"Lead",path:work})).tools;
  const ctx={sessionId:"local",callId:"launch",signal:new AbortController().signal};
  const proposed=previews.evidence("local",{directory:"public"},"preview__start");
  assert.match(proposed[0].text,/only to 127\.0\.0\.1/);
  assert.match(proposed[0].text,/No live listener/);
  assert.deepEqual(previews.evidence("local",{directory:"public"},"coding__process_start"),[]);
  assert.ok((await start.execute({directory:"../public"},ctx)).error);
  const launch=await start.execute({directory:"public"},ctx);
  assert.ok(launch.url,launch.error);
  assert.equal(await (await fetch(launch.url)).text(),"original");
  assert.equal((await fetch(launch.url+".private.html")).status,404);
  const args={url:launch.url,token:"secret"};
  assert.deepEqual(previews.evidence("other",args),[]);
  assert.deepEqual(previews.evidence("local",{url:"http://example.invalid"}),[]);
  assert.ok(stop.execute({id:launch.id},{...ctx,sessionId:"other"}).error);
  const fact=previews.evidence("local",args)[0];
  assert.match(previews.evidence("local",{id:launch.id},"preview__check")[0].text,/fresh installed Chrome/);
  assert.equal(JSON.parse(fact.text).commit,launch.commit);
  assert.doesNotMatch(fact.text,/secret|uncommitted/);
  assert.equal(stop.execute({id:launch.id},ctx).status,"stopped");
  const other=createServer().listen(Number(new URL(launch.url).port),"127.0.0.1");
  t.after(()=>other.close());
  await new Promise((yes,no)=>other.once("listening",yes).once("error",no));
  assert.deepEqual(previews.evidence("local",args),[]);
});

test("commit review separates staged and unstaged paths without exposing file contents or untracked names", async t => {
  const {work} = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", work, ...args]);
  git("init", "-q");
  const name = "two versions.txt";
  await writeFile(join(work,name), "staged");
  git("add","--",name);
  await writeFile(join(work,name), "edited after staging");
  await writeFile(join(work,"untracked.txt"), "private");
  const controller = new AbortController();
  assert.deepEqual(await commitReviewPaths(work,controller.signal), {
    stagedPathsBeforeCommand:[name], unstagedTrackedPathsBeforeCommand:[name],
  });
  controller.abort();
  await assert.rejects(commitReviewPaths(work,controller.signal), {name:"AbortError"});
});

test("Lead memory seeds once, preserving explicit empty preferences and multilingual drafts", async t => {
  const f = await sandbox(t);
  const path = join(f.home, "lead-preferences.json");
  assert.notEqual(leadMemoryScope(f.work), leadMemoryScope(f.home));
  assert.deepEqual(starterMemories(path).filter(m => m.alwaysInclude).map(m => m.key), ["requirements", "planning", "ux", "testing"]);
  const saved = defaultLeadPreferences();
  saved.revision = 1;
  await writeFile(path, JSON.stringify(saved));
  assert.ok(starterMemories(path).every(m => !m.content && !m.alwaysInclude));
  saved.preferences.plan = { enabled: true, choice: "custom", custom: "測".repeat(1500) };
  saved.preferences.tests.custom = "Draft only";
  await writeFile(path, JSON.stringify(saved));
  let entries;
  let interrupted = true;
  const memory = {
    list: async () => ({ initialized: !!entries }),
    initialize: async seeds => {
      if (interrupted) throw Error("interrupted");
      entries = seeds;
    },
  };
  await assert.rejects(initializeLeadMemory(memory, path), /interrupted/);
  interrupted = false;
  await initializeLeadMemory(memory, path);
  assert.deepEqual(entries.filter(m => m.content).map(m => m.content), [saved.preferences.plan.custom]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), saved);
  entries.find(m => m.key === "planning").content = "Updated in chat";
  await initializeLeadMemory(memory, path);
  assert.equal(entries.find(m => m.key === "planning").content, "Updated in chat");
});

async function fixture(t, externalReview = false, seeded = false, concurrency = {}) {
  const f = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", f.work, ...args]);
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-qm", "seed");
  const manager = new GitTeam(await gitRepository(f.work), f.home);
  const ref = manager.newSession();
  await manager.lead(ref);
  const routes = seeded ? {} : { verifier: { runtime: "codex", model: "chosen" } };
  let env = {};
  if (externalReview) {
    const binary = join(f.root, "claude");
    await copyFile(new URL("./fixtures/review-worker.cjs", import.meta.url), binary);
    await chmod(binary, 0o700);
    env = { PATH: f.root + ":" + process.env.PATH };
    routes.implementer = { runtime: "claude", model: "fixture" };
  }
  const startTeam = () => new CliTeam([], f.home, {}, manager, () => { throw Error("unavailable"); }, true, concurrency, Object.values(routes).map(route => route.runtime), env, routes, "local/default", undefined, seeded, undefined, seeded);
  const team = startTeam();
  const room = team.createRoom({ model: { provider: "local", name: "lead" }, mode: "ask" });
  team.bindLead("s_test", room, ref);
  t.after(() => team.close());
  const board = team.board(room);
  const execute = (name, args) => board.execute({role:"lead"}, name, args, {sessionId:"s_test",turnId:"turn",callId:randomUUID()});
  return { ...f, team, board, execute, room, startTeam, ref };
}

test("queued Board decisions honor per-worker grants and never upgrade one-off or owner requests",async t=>{
  const {team,room}=await fixture(t);
  const control={signal:new AbortController().signal,waiting(){}};
  for(const [tool,onceOnly,eligible] of [
    ["coding__run_shell",false,true],["coding__run_shell",true,false],
    ["workspace.integrate",false,false],["workspace__finish_merge",false,false],
  ]){
    const id=randomUUID();
    const result=team.approval("finch",{kind:"approval",session_id:"worker",id,agent:"finch",tool,arguments:{}},
      control,room,"task-1",onceOnly);
    const [request]=team.approvalsFor(room);
    assert.equal(request.sessionLabel,eligible?"Allow shell commands for this session":undefined);
    assert.equal(team.decideApproval(room,"worker/"+id,"session"),eligible);
    if(!eligible)assert.equal(team.decideApproval(room,"worker/"+id,"deny"),true);
    assert.equal(await result,eligible?"session":"deny");
    assert.equal(team.decideApproval(room,"worker/"+id,"session"),false);
  }
});

test("local native assignments enforce role tools on a shared OAuth MCP connection", async t => {
  const f = await sandbox(t);
  const endpoint = await testMcpEndpoint(t);
  const credentials = new Map();
  const connectors = new TeamConnectors(f.home, {
    async read(id) { return structuredClone(credentials.get(id) ?? {}); },
    async save(id, value) { credentials.set(id, structuredClone(value)); },
    async remove(id) { credentials.delete(id); },
  });
  const git = new GitTeam(await gitRepository(f.work, true), f.home);
  const ref = git.newSession();
  await git.lead(ref);
  const observations = new Map();
  const spawnWorker = async name => {
    const session = { id: "session_" + name, async snapshot() { return {}; } };
    const context = { sessionId: session.id, signal: AbortSignal.timeout(3000) };
    return { shared: true, engine: {
      start(choice) {
        assert.equal(choice.connectorGrants,true);
        return {
        id: session.id,
        async ensureWorkerSession() { return session; },
        async runTurn() {
          const list = await gateway.list_tools.execute({}, context);
          const invoke = tool => gateway.call_tool.execute({ connection, tool, arguments: {} }, context);
          observations.set(name, {
            list: list.tools.map(tool => tool.name),
            read: await invoke("read_ticket"),
            write: await invoke("write_ticket"),
          });
          return { status: "completed", text: "Checked the role tools." };
        },
      }; },
    } };
  };
  const team = new CliTeam([], f.home, {}, git, spawnWorker, true, {}, [], {}, {}, "local/test",
    undefined, true, undefined, false, undefined, undefined, false, f.work, [], connectors);
  t.after(() => team.close());
  const room = team.createRoom({ model: { provider: "local", name: "test" }, mode: "ask" });
  const lead = "s_lead";
  team.bindLead(lead, room, ref);
  const board = team.board(room);
  const registrations = team.sharedRegistrations(Mailroom.tools("lead", () => room), team.mcp.tools("lead", () => ({ board, actor: { role: "lead" } })));
  const gateway = registrations.find(item => item.namespace === "connectors").tools;
  const personas=registrations.find(item=>item.namespace==="team").tools.personas;
  const catalog=async()=> (await personas.execute({connectorOffset:0},
    {sessionId:lead,turnId:"turn",signal:AbortSignal.timeout(3000)})).connectorTools;
  assert.equal(await catalog(),undefined);
  const view = await openMailroomView(room, new SessionTrace(), () => board, undefined, () => lead, undefined,
    (session, action, args) => team.workerAccess(session, action, args));
  t.after(() => view.close());
  const post = async (action, args = {}, write = view.writeKey) => fetch(view.url + "api/worker-access", {
    method: "POST",
    headers: { Origin: new URL(view.url).origin, "Content-Type": "application/json", "X-OpenWorker-Write": write },
    body: JSON.stringify({ action, ...args }),
  });
  const operator = async (action, args) => {
    const response = await post(action, args);
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result;
  };
  assert.equal((await post("connector-list", {}, "")).status, 403);
  const login = await operator("connector-connect", { label: "Project tracker", endpoint: endpoint.url });
  assert.equal(login.status, "sign-in");
  const authorization = new URL(login.url);
  const callback = new URL(authorization.searchParams.get("redirect_uri"));
  callback.searchParams.set("state", "forged");
  callback.searchParams.set("code", "fake");
  assert.equal((await fetch(callback)).status, 400);
  assert.equal((await fetch(authorization)).status, 200);
  await until(async () => {
    const result = await operator("connector-status", { attempt: login.attempt });
    assert.notEqual(result.status, "failed", result.error);
    return result.status === "connected";
  });
  const saved = await operator("connector-list");
  assert.doesNotMatch(JSON.stringify(saved), /fixture-token/);
  const connection = saved.connections[0].id;
  const anotherProject = new TeamConnectors(f.home);
  assert.deepEqual(anotherProject.connections(), saved.connections);
  anotherProject.close();
  const grant = tool => ({ connection, tool });
  const add = (name, role, tool) => operator("add", {
    name, role, connectorTools: [grant(tool)], previousTools: [],
  });
  await operator("set-role-tools",{role:"lead",connectorTools:[grant("read_ticket")],previousTools:[]});
  assert.deepEqual((await catalog()).tools.map(tool=>tool.name),["read_ticket"]);
  assert.equal(endpoint.calls.length,0);
  await add("builder", "implementer", "write_ticket");
  await operator("add", { name: "builder-two", role: "implementer" });
  await add("inspector", "verifier", "read_ticket");
  assert.equal((await post("set-role-tools", {
    role: "implementer", connectorTools: [grant("read_ticket")], previousTools: [],
  })).status, 409);
  const execute = (name, args) => board.execute({ role: "lead" }, name, args,
    { sessionId: lead, turnId: "turn", callId: randomUUID() });
  endpoint.expire();
  for (const worker of ["builder", "builder-two", "inspector"]) {
    const card = execute("create", { title: "Check " + worker, criteria: "Call the allowed tool" }).item;
    const assignment = execute("assign", { id: card.id, revision: card.revision, worker });
    assert.ok(assignment.item, assignment.error);
  }
  await until(() => observations.size === 3 && !board.snapshot().items.some(item => item.status === "running"));
  for (const name of ["builder", "builder-two"]) {
    assert.deepEqual(observations.get(name).list, ["write_ticket"]);
    assert.match(observations.get(name).read.error, /unavailable/);
    assert.deepEqual(observations.get(name).write.content, [{ type: "text", text: "write_ticket [redacted]" }]);
  }
  assert.deepEqual(observations.get("inspector").list, ["read_ticket"]);
  assert.deepEqual(observations.get("inspector").read.content, [{ type: "text", text: "read_ticket [redacted]" }]);
  assert.match(observations.get("inspector").write.error, /unavailable/);
  assert.deepEqual(endpoint.calls.sort(), ["read_ticket", "write_ticket", "write_ticket"]);
  assert.equal(endpoint.refreshes(), 1);
  const outside = { sessionId: "session_builder", signal: new AbortController().signal };
  assert.match((await gateway.call_tool.execute({ connection, tool: "write_ticket", arguments: {} }, outside)).error, /unavailable/);
  await operator("connector-disconnect", { connection });
  assert.equal(await catalog(),undefined);
  assert.equal(credentials.size, 0);
  assert.equal((await operator("connector-list")).connections[0].status, "disconnected");
});

async function testMcpEndpoint(t) {
  let origin, redirect, challenge;
  const calls = [];
  const tools = ["read_ticket", "write_ticket"].map(name => ({ name, inputSchema: { type: "object" } }));
  let token = "fixture-token", expired = false, refreshes = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, origin);
    const json = (data, status = 200) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    const body = async () => {
      const parts = [];
      for await (const chunk of request) parts.push(chunk);
      return Buffer.concat(parts).toString("utf8");
    };
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json({ resource: origin + "/mcp", authorization_servers: [origin] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json({
        issuer: origin, authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/token",
        registration_endpoint: origin + "/register", response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === "/register") {
      const metadata = JSON.parse(await body());
      [redirect] = metadata.redirect_uris;
      return json({ ...metadata, client_id: "fixture-client" }, 201);
    }
    if (url.pathname === "/authorize") {
      challenge = url.searchParams.get("code_challenge");
      const callback = new URL(redirect);
      callback.searchParams.set("state", url.searchParams.get("state"));
      callback.searchParams.set("code", "fixture-code");
      callback.searchParams.set("iss", origin);
      return response.writeHead(302, { Location: callback.href }).end();
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await body());
      if (form.get("grant_type") === "refresh_token") {
        if (form.get("refresh_token") !== "fixture-refresh") return json({ error: "invalid_grant" }, 400);
        refreshes++;
        token = "fixture-token-renewed";
        expired = false;
        return json({ access_token: token, token_type: "Bearer", refresh_token: "fixture-rotated" });
      }
      if (form.get("code") !== "fixture-code" || form.get("redirect_uri") !== redirect ||
          createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== challenge)
        return json({ error: "invalid_grant" }, 400);
      return json({ access_token: token, token_type: "Bearer", refresh_token: "fixture-refresh" });
    }
    if (url.pathname !== "/mcp") return response.writeHead(404).end();
    if (expired || request.headers.authorization !== "Bearer " + token) {
      return response.writeHead(401, { "WWW-Authenticate": 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"' }).end();
    }
    if (request.method !== "POST") return response.writeHead(405).end();
    const { id, method, params } = JSON.parse(await body());
    if (id === undefined) return response.writeHead(202).end();
    let result;
    if (method === "initialize") result = {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    };
    if (method === "tools/list") result = { tools };
    if (method === "tools/call") {
      calls.push(params.name);
      result = { content: [{ type: "text", text: params.name + " " + token }] };
    }
    return json({ jsonrpc: "2.0", id, result });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  origin = "http://127.0.0.1:" + server.address().port;
  return { url: origin + "/mcp", calls, expire() { expired = true; }, refreshes: () => refreshes };
}

test("managed Lead inspection reads the committed blob and patch in its checkout", async t => {
  const f=await sandbox(t);
  const git=(...args)=>execFileSync("git",["-C",f.work,...args]);
  git("init","-q");
  const path="play button.html", signal=new AbortController().signal;
  await writeFile(join(f.work,path),"cream label\n");
  git("add","--",path);
  git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","-qm","Seed");
  await writeFile(join(f.work,path),"uncommitted change\n");
  const file=await inspectLeadFile(f.work,path,false,signal);
  assert.equal(file.text,"cream label\n");
  const diff=await inspectLeadFile(f.work,path,true,signal);
  assert.equal(diff.commit,file.commit);
  assert.match(diff.text,/^\+cream label$/m);
  assert.doesNotMatch(diff.text,/uncommitted change/);
  for(const invalid of ["../outside","/tmp/other",".git/config","HEAD:index.html"])
    assert.ok((await inspectLeadFile(f.work,invalid,false,signal)).error);
});

test("a tagged and an untagged assignment resolve independently of the lead model", async t => {
  const {execute} = await fixture(t);
  // Inspect role resolution with dispatch held until the prerequisite is accepted.
  const prerequisite = execute("create", { title: "Prepare checkout", criteria: "Ready for dispatch" }).item;
  for (const [role, runtime, model, source] of [["verifier","codex","chosen","mapped"], ["typo","openworker","local/default","default"], [undefined,"openworker","local/default","default"]]) {
    const card = execute("create", {title:"Check", criteria:"Report", dependencies:[prerequisite.id], ...(role ? {role}: {})}).item;
    const assigned = execute("assign", {id:card.id,revision:card.revision}).item;
    assert.deepEqual(assigned.execution, {runtime,model,source});
    assert.equal(assigned.role, role);
  }
});

test("verification choice is shared, staffs a persistent Verifier and affects prospective assignments", async t => {
  const {team,board,execute,startTeam,ref} = await fixture(t,false,true);
  const entries = [];
  const memory = {
    list: async () => ({ initialized:true, entries }),
    create: async entry => { entries.push(entry); },
  };
  await board.bindLeadMemory(memory);

  const gate = execute("create",{title:"Gate",criteria:"Ready"}).item;
  const create = () => execute("create",{title:"Feature",role:"implementer",criteria:"Tests",dependencies:[gate.id]}).item;
  const first = create();
  assert.equal(entries[0].content,verificationChoices[0]);
  const signal = new AbortController().signal;
  await Promise.all([board.beforeCoding(signal), board.beforeCoding(signal)]);
  assert.equal(entries.length,1);
  assert.equal(board.verificationStrategy,verificationChoices[0]);
  entries[0].content=verificationChoices[1];
  await board.refreshVerification();
  assert.equal(entries[0].alwaysInclude,true);
  const assigned = execute("assign",{id:first.id,revision:1}).item;
  assert.equal(assigned.owners.reviewer,"verifier-1");
  assert.notEqual(assigned.owners.builder,assigned.owners.reviewer);
  assert.equal(board.snapshot().staffing.managed["verifier-1"].approvalMode,"auto-approve");
  const spawn = team.leadTools().find(group => group.namespace === "team").tools.spawn;
  const context = {sessionId:"s_test",turnId:"turn",callId:randomUUID(),signal};
  assert.equal((await spawn.execute({name:"verifier-2",preset:"verifier"},context)).role,"verifier");
  assert.equal(board.snapshot().staffing.managed["verifier-2"].approvalMode,"auto-approve");
  entries[0].content = verificationChoices[2];
  await board.beforeCoding(signal);
  assert.equal(create().procedure.reviewer,"Implementer evidence");
  assert.equal(board.snapshot().items.find(item=>item.id===first.id).owners.reviewer,"verifier-1");
  await team.close();
  const resumed = startTeam();
  t.after(()=>resumed.close());
  const room=resumed.createRoom({model:{provider:"local",name:"lead"},mode:"ask"});
  resumed.bindLead("s_test",room,ref);
  const restored = resumed.board(room);
  await restored.bindLeadMemory(memory);

  await restored.beforeCoding(signal);
  assert.equal(restored.snapshot().roles["verifier-1"],"verifier");
  assert.equal(restored.snapshot().roles["verifier-2"],"verifier");
});

test("custom verification instructions, capacity and published procedures are respected", async t => {
  const {team,board,execute}=await fixture(t,false,true,{verifier:1});
  const entries=[{key:"verification",content:"Independently verify database changes.",alwaysInclude:true}];
  await board.bindLeadMemory({
    list:async()=>({initialized:true,entries}),
    create:async entry=>{entries.push(entry);},
  });
  const signal=new AbortController().signal;

  await board.beforeCoding(signal);
  assert.equal(board.verificationStrategy,"Independently verify database changes.");
  assert.equal(board.snapshot().roles["verifier-1"],undefined);
  entries[0].content=verificationChoices[1];
  await board.refreshVerification();
  const spawn=team.leadTools().find(group=>group.namespace==="team").tools.spawn;
  const result=await spawn.execute({name:"verifier-2",preset:"verifier"},{sessionId:"s_test",turnId:"turn",callId:randomUUID(),signal});
  assert.match(result.error,/capacity/);
  const templates=board.templates();
  const profile={...templates.profiles[0],reviewer:"Lead"};
  const save=board.saveProcedure({revision:templates.revision,profile,makeDefault:false});
  assert.equal(board.publishedProcedure.reviewer,"Fresh agent");
  assert.equal(board.publishProcedure(0,save.body.revision).status,200);
  assert.equal(execute("create",{title:"Manual review",criteria:"Lead checks it"}).item.procedure.reviewer,"Lead");
});

test("a new local roster is lazy, supports custom types, and resumes without reseeding", async t => {
  const {team,board,execute,startTeam,ref} = await fixture(t,false,true);
  assert.deepEqual(Object.keys(board.snapshot().roles),["implementer-1","implementer-2","implementer-3"]);
  assert.equal(board.publishedProcedure.reviewer,"Implementer evidence");
  const args={name:"journey-1",role:"journey",typeName:"Journey designer",summary:"Design onboarding flows.",system_prompt:"Check each flow with the keyboard.",tags:"Design,QA",skills:"keyboard-check",model:"local/design"};
  await assert.rejects(team.workerAccess("s_test","add",{...args,summary:"a\nb\nc\nd"}),/three/);
  assert.equal(board.snapshot().staffing.types.journey,undefined);
  await team.workerAccess("s_test","add",args);
  assert.equal((await team.workerAccess("s_test","add",args)).reused,true);
  await team.workerAccess("s_test","add",{name:"journey-2",role:"journey"});
  await assert.rejects(team.workerAccess("s_test","add",{name:"journey-2",role:"designer"}),/already exists/);
  const resumed=startTeam();
  t.after(()=>resumed.close());
  const room=resumed.createRoom({model:{provider:"local",name:"lead"},mode:"ask"});
  resumed.bindLead("s_test",room,ref);
  assert.equal(room.snapshot().tasks.length,0);
  const state=resumed.board(room).snapshot();
  assert.deepEqual(state.roles,board.snapshot().roles);
  assert.deepEqual(state.staffing.types.journey.tags,["Design","QA"]);
  assert.equal(state.staffing.types.journey.prompt,undefined);
  const dependency=execute("create",{title:"Approve design",criteria:"Approved"}).item;
  const card=execute("create",{role:"journey",title:"Design flow",criteria:"Keyboard works",dependencies:[dependency.id]}).item;
  const assigned=execute("assign",{id:card.id,revision:card.revision}).item;
  assert.equal(assigned.assignee,"journey-1");
  assert.equal(assigned.execution.model,"local/design");
  assert.deepEqual([assigned.owners.builder,assigned.owners.reviewer],["journey-1","journey-1"]);
});

test("Board defaults affect only future native workers and persist independently of Lead mode",async t=>{
  const {team,board,startTeam,ref}=await fixture(t,false,true);
  const access=(action,args)=>team.workerAccess("s_test",action,args);
  const staff=()=>board.snapshot().staffing;
  assert.equal(staff().defaultWorkerApproval,"auto-approve");
  await assert.rejects(access("approval-default",{mode:"bypass-approvals",previous:"auto-approve"}),/Ask me.*Approve for me/);
  await access("approval-default",{mode:"ask",previous:"auto-approve"});
  await assert.rejects(access("approval-default",{mode:"ask",previous:"auto-approve"}),/changed/);
  await assert.rejects(access("approval-mode",{name:"implementer-1",mode:"auto-approve",previous:"ask",applyDefault:true}),/default changed/);
  assert.equal(staff().managed["implementer-1"].approvalMode,"auto-approve");
  await access("duplicate",{source:"implementer-1",name:"implementer-4"});
  await access("add",{name:"designer-1",role:"designer",runtime:"openworker"});
  board.provisionVerifier();
  const resumed=startTeam();t.after(()=>resumed.close());
  const again=resumed.createRoom({model:{provider:"local",name:"lead"},mode:"bypass-approvals"});
  resumed.bindLead("s_test",again,ref);
  const snapshot=()=>resumed.board(again).snapshot().staffing;
  assert.equal(snapshot().defaultWorkerApproval,"ask");
  await resumed.workerAccess("s_test","approval-default",{mode:"auto-approve",previous:"ask"});
  for(const name of ["implementer-4","verifier-1","designer-1"])assert.equal(snapshot().managed[name].approvalMode,"ask");
  assert.equal(snapshot().managed["implementer-1"].approvalMode,"auto-approve");
});

test("a native Ask me default does not control external workers",async t=>{
  const {team,board}=await fixture(t);
  const access=(action,args)=>team.workerAccess("s_test",action,args);
  await access("approval-default",{mode:"ask",previous:"auto-approve"});
  await access("add",{name:"qa",role:"verifier",runtime:"codex"});
  const worker=board.snapshot().staffing.managed.qa;
  assert.equal(worker.approvalMode,"auto-approve");
  assert.equal(worker.editableApprovals,false);
  await assert.rejects(access("approval-mode",{name:"qa",mode:"ask",previous:"auto-approve",applyDefault:true}),/runtime manages/);
});

test("the screen cannot be given to a worker on another runtime, or to one that is idle",async t=>{
  const {team,room}=await fixture(t);
  await team.workerAccess("s_test","add",{name:"qa",role:"verifier",runtime:"codex"});
  await team.workerAccess("s_test","add",{name:"builder",role:"implementer",runtime:"openworker"});
  await assert.rejects(team.workerScreen(room,"qa"),/"qa" runs on codex\. Computer use is available only for workers that run on the OpenWorker engine\./);
  assert.equal((await (await team.workerScreen(room,"builder")).status()).enabled,false);
  await assert.rejects(team.workerScreen(room,"nobody"),/There is no worker named "nobody" on this team\./);
  assert.deepEqual(team.screenWorkers(room),[]);
});

test("Add agent can switch computer use on or off for one agent, ahead of the role switch",async t=>{
  const {team,board,room}=await fixture(t);
  const add=(name,role,more)=>team.workerAccess("s_test","add",{name,role,runtime:"openworker",...more});
  const kept=name=>team.persona(room,name).computerUse;
  // Not offered while the session has no computer use.
  assert.equal(board.snapshot().staffing.computerUse,undefined);
  await assert.rejects(add("early","researcher",{computerUse:true}),/Computer use is available only for workers that run on the OpenWorker engine on this computer/);
  await add("plain","researcher",{computerUse:false});
  assert.equal(kept("plain"),undefined);

  team.computerUseSetting=()=>({roles:["researcher"]});
  assert.deepEqual(board.snapshot().staffing.computerUse,{roles:["researcher"]});
  // The Lead reads who the person gave the screen to, in words, and that its own access is separate.
  assert.match(board.snapshot().staffing.screen.rule,/only the person gives it, by typing \/computer-use control \(or \/computer-use view\) in the terminal where they started owteams\. It cannot be given on the Board\./);
  assert.deepEqual(board.snapshot().staffing.screen.workers,{});
  await (await team.workerScreen(room,"plain")).enable({input:true,minutes:15,forSession:true});
  assert.deepEqual(board.snapshot().staffing.screen.workers,{plain:"may see and control the screen in each of its tasks until the time runs out"});
  // The same facts reach the Lead's instructions, so it does not have to look at the Board first.
  assert.match(team.screenNote(room),/do not refuse it because your own access is off: create the ticket and assign it\. The person has given the screen to: plain may see and control the screen in each of its tasks until the time runs out\./);
  await (await team.workerScreen(room,"plain")).disable();
  assert.match(team.screenNote(room),/No worker holds screen access for its next task right now\.$/);
  assert.deepEqual(board.snapshot().staffing.screen.workers,{});
  // Only a choice that differs from the role switch is stored.
  await add("same-on","researcher",{computerUse:true});
  await add("off","researcher",{computerUse:false});
  await add("same-off","implementer",{computerUse:false});
  await add("on","implementer",{computerUse:true});
  await add("unsaid","implementer");
  assert.deepEqual(["same-on","off","same-off","on","unsaid"].map(kept),[undefined,false,undefined,true,undefined]);
  await assert.rejects(add("bad","implementer",{computerUse:"on"}),/Choose whether this agent may be given the screen/);
  await assert.rejects(team.workerAccess("s_test","add",{name:"qa",role:"verifier",runtime:"codex",computerUse:true}),/Computer use is available only/);
});

test("duplicating a managed worker copies its configuration and starts fresh after resume",async t=>{
  const {team,board,room,startTeam,ref,home}=await fixture(t,false,true);
  const add=(action,args)=>team.workerAccess("s_test",action,args);
  await add("add",{name:"ux-1",role:"ux",typeName:"UX builder",summary:"Implement UI changes.",system_prompt:"Check keyboard navigation.",tags:"Coding,Design",skills:"keyboard-check"});
  const limits={contextWindow:64000,compactAtPercent:75};
  await add("model",{name:"ux-1",model:"local/design",limits,revision:board.workerControl("ux-1").revision});
  board.saveWorkerApproval("ux-1","ask");
  await add("pause",{name:"ux-1",revision:board.workerControl("ux-1").revision});
  await add("duplicate",{name:"ux-2",source:"ux-1"});
  await assert.rejects(add("duplicate",{name:"ux-2",source:"ux-1"}),/already exists/);
  await team.invite("s_test","guest","verifier",60);
  await assert.rejects(add("duplicate",{name:"guest-copy",source:"guest"}),/invitation/);
  await add("duplicate",{name:"implementer-4",source:"implementer-1"});
  await add("role-model",{role:"implementer",runtime:"openworker",model:"local/new-default",previous:""});
  assert.equal(board.snapshot().staffing.managed["implementer-4"].model,"local/new-default");
  const roster=JSON.parse(await readFile(join(home,"team-s_test.json"),"utf8"));
  assert.deepEqual(roster.names["ux-2"],roster.names["ux-1"]);
  assert.equal(room.snapshot().tasks.length,0);
  const resumed=startTeam();t.after(()=>resumed.close());
  const again=resumed.createRoom({model:{provider:"local",name:"lead"},mode:"ask"});
  resumed.bindLead("s_test",again,ref);
  const restored=resumed.board(again),state=restored.snapshot();
  assert.equal(state.staffing.managed["ux-1"].approvalMode,"ask");
  assert.equal(state.staffing.managed["ux-2"].approvalMode,"auto-approve");
  assert.equal(restored.workerControl("ux-2").availability,"active");
  assert.equal(restored.workerControl("ux-2").model,"local/design");
  assert.deepEqual(restored.workerControl("ux-2").limits,limits);
  assert.equal(again.snapshot().tasks.length,0);
});

test("custom roles inherit a preset prompt and load project and bundled skills separately",async t=>{
  const {team,board,work,home}=await fixture(t,false,true);
  const dir=join(work,".agents","skills","arcade-check");await mkdir(dir,{recursive:true});
  await writeFile(join(dir,"SKILL.md"),"Inspect the Arcade play label with keyboard focus.");
  const template=await team.workerAccess("s_test","role-template",{role:"journey-designer"});
  assert.equal(board.snapshot().staffing.presets.length,20);
  assert.ok(template.availableSkills.some(s=>s.name==="project:arcade-check" && s.source==="project"));
  await team.workerAccess("s_test","add",{role:"arcade-journey",typeName:"Arcade journey",name:"journey-agent",
    tags:"Design,QA",summary:"Check the player journey.",system_prompt:template.prompt,skills:"journey-mapping,arcade-check"});
  const roster=JSON.parse(await readFile(join(home,"team-s_test.json"),"utf8"));
  assert.equal(roster.names["journey-agent"].instructions,template.prompt);
  const {skillContext}=await import("../dist/skill-library.js");
  const context=skillContext(work,"arcade-journey",[]);
  assert.match(context["bundled:journey-mapping"].text,/Identify the user's starting condition/);
  assert.match(context["project:arcade-check"].text,/Inspect the Arcade play label with keyboard focus/);
  const saved=await team.workerAccess("s_test","role-template",{role:"arcade-journey"});
  assert.deepEqual(saved.skills,["bundled:journey-mapping","project:arcade-check"]);
  assert.equal(saved.prompt,template.prompt);
  assert.equal(board.snapshot().staffing.types["arcade-journey"].prompt,undefined);
});

test("starter evidence follows the submitted SHA and an explicit verification request takes precedence", async t => {
  const {board,execute}=await fixture(t,false,true);
  const source=execute("create",{title:"Change label",criteria:"Readable"}).item;
  const sha="a".repeat(40);
  const card={...source,assignee:"implementer-1",assignmentRef:"attempt-1",submission:{commit:sha},report:{verdict:"ready_for_review",commit:sha,summary:"Updated"}};
  assert.equal(board.currentReview(card),false);
  assert.equal(board.currentReview({...card,discussion:[{actor:"implementer-1",assignmentRef:"attempt-1",text:"Confirmed in Chromium."}]}),true);
  assert.equal(board.currentReview({...card,discussion:[{actor:"implementer-1",assignmentRef:"attempt-old",text:"Earlier check."}]}),false);
  card.report.details="Measured contrast in Chromium";
  assert.equal(board.currentReview(card),true);
  assert.equal(board.currentReview({...card,submission:{commit:"b".repeat(40)}}),false);
  execute("verify",{source:source.id,title:"Independent check",criteria:"Measure again"});
  assert.equal(board.currentReview(card),false);
});

test("the Lead can integrate a self-verified submission with a comment and formal handoff",async t=>{
  const {team,board,execute}=await fixture(t,true,true);
  const source=execute("create",{title:"Implement Arcade prompt",role:"implementer",criteria:"Check the committed prompt"}).item;
  assert.ok(execute("assign",{id:source.id,revision:source.revision}).item);
  const submitted=await until(()=>board.snapshot().items.find(c=>c.id===source.id && ["review","blocked"].includes(c.status)));
  assert.equal(submitted.status,"review",submitted.result);
  assert.equal(board.currentReview(submitted),true);
  assert.equal(submitted.report.commit,submitted.submission.commit);
  assert.equal(submitted.discussion[0].actor,submitted.assignee);
  const workspace=team.leadTools().find(ns=>ns.namespace==="workspace");
  const receipt=await workspace.tools.integrate.execute({id:submitted.id,revision:submitted.revision},{sessionId:"s_test",turnId:"turn",callId:randomUUID(),signal:new AbortController().signal});
  assert.equal(receipt.commit,submitted.submission.commit,receipt.error);
});

test("a missing report can be recovered with exact evidence and integrated after restart", async t => {
  const {team,board,execute,startTeam,ref:teamRef} = await fixture(t,true,true);
  board.setUpdateBatchSeconds(0);
  const source = execute("create",{title:"Interrupted handoff",role:"implementer",criteria:"Check game.txt"}).item;
  execute("assign",{id:source.id,revision:source.revision});
  const interrupted = await until(()=>board.snapshot().items.find(c=>c.id===source.id && c.status==="blocked"));
  assert.ok(interrupted.submission,interrupted.result);
  const notice = await until(()=>board.pendingNotices().find(n=>n.text.includes("work.recover_submission")));
  assert.ok(notice.text.includes(interrupted.submission.commit));
  const args = {id:source.id,revision:interrupted.revision,commit:interrupted.submission.commit,evidence:"Read game.txt in the submitted tree and verified the prompt."};
  assert.ok(execute("recover_submission",{...args,revision:1}).error);
  assert.ok(execute("recover_submission",{...args,commit:"b".repeat(40)}).error);
  assert.ok(execute("recover_submission",{...args,evidence:" "}).error);
  const recovered = execute("recover_submission",args);
  assert.equal(recovered.item?.status,"review",recovered.error);
  assert.equal(recovered.item.report.commit,args.commit);
  await team.close();
  const resumed = startTeam();
  t.after(()=>resumed.close());
  const room = resumed.createRoom({model:{provider:"local",name:"lead"},mode:"ask"});
  resumed.bindLead("s_test",room,teamRef);
  const workspace = resumed.leadTools().find(ns=>ns.namespace==="workspace");
  const receipt = await workspace.tools.integrate.execute({id:args.id,revision:recovered.item.revision},
    {sessionId:"s_test",turnId:"turn",callId:randomUUID(),signal:new AbortController().signal});
  assert.equal(receipt.commit,args.commit,receipt.error);
});

test("report-only retries recover only the previous builder's submission and still require independent review", async t => {
  const {home} = await sandbox(t);
  const path = join(home,"board.json");
  const commit = "a".repeat(40);
  const previous = {from:"blocked",outcome:"reopen",assignee:"dev",result:"The worker finished without a Board report.",
    submission:{id:"1".repeat(32),base:"b".repeat(40),commit}};
  const card = {id:"work-1",revision:10,title:"Build",description:"",criteria:"Checks pass",dependencies:[],
    assignee:"dev",status:"blocked",procedure:{mode:0,reviewer:"Fresh agent"},owners:{builder:"dev",reviewer:"qa",closer:"Lead"},
    report:{verdict:"ready_for_review",outcome:"review",evidence:"Report only"},decisions:[previous],
    result:"Implementation ended without a submitted revision."};
  await writeFile(path,JSON.stringify({version:1,items:[card,{...card,id:"work-2",assignee:"other"}],notices:[],operations:{}}));
  const board = new WorkBoard(path,new Mailroom(),{},()=>false,()=>{},true);
  t.after(()=>board.close());
  const recover = id=>board.execute({role:"lead"},"recover_submission",{id,revision:10,commit,evidence:"Inspected the submitted SHA and ran the checks."},
    {sessionId:"s_test",turnId:"t",callId:id});
  assert.ok(recover("work-2").error);
  assert.equal(recover("work-1").item.submission.commit,commit);
  assert.equal(recover("work-1").replayed,true);
  assert.throws(()=>board.readyForIntegration("work-1",11),/passing review/);
});

test("invalid role configs fail at startup", async t => {
  const f = await sandbox(t);
  await writeFile(join(f.home,"config.json"), JSON.stringify({workerRoles:{qa:{runtime:"bogus",model:"a"}}}));
  assert.throws(() => loadConfig(f.home), /workerRoles/);
});

test("independent MCP worker joins by invitation, finishes two named cards and loses access on revoke", async t => {
  const {team,board,execute,room} = await fixture(t);
  const {token} = await team.invite("s_test","alex","verifier",60);
  const [endpoint,bearer] = token.split("#");
  let session;
  async function rpc(method, params, key = bearer) {
    const r = await fetch(endpoint + "/mcp", {method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+key,...(session?{"mcp-session-id":session}:{})},
      body:JSON.stringify({jsonrpc:"2.0",id:randomUUID(),method,params})});
    session = r.headers.get("mcp-session-id") ?? session;
    if (!r.ok) return {status:r.status};
    return (await r.json()).result;
  }
  const call = async (name,args) => JSON.parse((await rpc("tools/call",{name,arguments:args})).content[0].text);
  const first = execute("create",{title:"Inspect first",criteria:"Record evidence",role:"verifier"}).item;
  execute("assign",{id:first.id,revision:first.revision,worker:"alex"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(board.snapshot().items[0].status,"assigned");
  assert.equal((await rpc("initialize",{}, "wrong")).status,403);
  await rpc("initialize",{protocolVersion:"2025-03-26"});
  assert.ok((await rpc("tools/list",{})).tools.some(t=>t.name==="join_request"));
  const identity = {client_id:randomUUID(),runtime:"codex",model:"self-reported"};
  assert.ok((await call("join_request",{...identity,name:"bob"})).error);
  assert.ok((await call("claim",{})).error);
  assert.equal((await call("join_request",{...identity,name:"alex"})).name,"alex");
  for (let n=0;n<2;n++) {
    const card = n ? execute("create",{title:"Inspect second",criteria:"Record evidence"}).item : first;
    if (n) execute("assign",{id:card.id,revision:card.revision,worker:"alex"});
    const claim = await until(()=>call("claim",{}));
    assert.equal((await call("claim",{})).claim,claim.claim);
    const active = (await call("work_get",{claim:claim.claim,id:card.id})).item;
    assert.deepEqual(active.execution,{source:"joined",runtime:"codex",model:"self-reported"});
    assert.ok((await call("work_report",{claim:"wrong",id:card.id,revision:active.revision,outcome:"review",evidence:"fixture"})).error);
    if (n) {
      assert.ok((await call("work_report",{claim:claim.claim,id:card.id,revision:active.revision,outcome:"review",evidence:"fixture"})).item);
    } else {
      const input = {claim:claim.claim,id:card.id};
      const unchanged = await call("work_get",{...input,known_ticket_revision:active.revision});
      assert.deepEqual(unchanged,{changed:false,ticket_revision:active.revision});
      assert.equal((await call("work_get",{...input,known_ticket_revision:0})).item.id,card.id);
      assert.ok((await call("work_get",{...input,id:"work-999",known_ticket_revision:active.revision})).error);
      const bytes = Buffer.alloc(48 * 1024, 65);
      const attached = await call("work_upload_artifact",{...input,filename:"test.log",data_base64:bytes.toString("base64")});
      assert.equal(attached.artifact.assignmentRef,room.snapshot().tasks[0].assignmentRef);
      assert.equal(attached.ticket_revision,active.revision);
      assert.deepEqual(board.journal.artifact(attached.artifactId).body,bytes);
      const comment = await call("work_comment",{...input,expected_ticket_revision:active.revision,text:"Working on it"});
      assert.equal(comment.ticket_revision,active.revision+1);
      const changed = await call("work_get",{...input,known_ticket_revision:active.revision});
      assert.equal(changed.changed,true);
      assert.equal(changed.item.revision,comment.ticket_revision);
      assert.equal(changed.item.discussion[0].text,"Working on it");
      const report = {...input,outcome:"ready_for_review",summary:"Completed without a code change",
        details:"[Test output](artifact:"+attached.artifactId+")"};
      const stale = await call("work_report",{...report,expected_ticket_revision:active.revision});
      assert.match(stale.error,/card changed/);
      assert.equal(stale.ticket_revision,comment.ticket_revision);
      const saved = await call("work_report",{...report,expected_ticket_revision:comment.ticket_revision});
      assert.equal(saved.item.report.summary,report.summary);
      assert.equal(saved.item.report.details,report.details);
      assert.equal(saved.ticket_revision,comment.ticket_revision+1);
    }
    assert.equal((await call("finish",{claim:claim.claim,status:"completed",text:"checked"})).status,"completed");
    await until(()=>board.snapshot().items.find(x=>x.id===card.id).status==="review");
  }
  assert.equal(room.snapshot().tasks.length,2);
  team.revokeInvite("s_test","alex");
  assert.equal((await rpc("tools/list",{})).status,403);
  const replacement = await team.invite("s_test","alex","verifier",60);
  assert.equal((await rpc("tools/list",{},replacement.token.split("#")[1])).status,404);
});

test("independently launched Codex joins using the skill and returns Board evidence", {
  skip: process.env.OW_LIVE_JOIN_CODEX !== "1" && "Opt in with OW_LIVE_JOIN_CODEX=1 for a real provider call",
  timeout: 180_000,
}, async t => {
  const { readFile } = await import("node:fs/promises");
  const { spawn } = await import("node:child_process");
  const { team, board, execute, work } = await fixture(t);
  const {token} = await team.invite("s_test","alex","researcher",240);
  const [endpoint,bearer] = token.split("#");
  const card = execute("create",{title:"Inspect the seed commit",criteria:"Use Git in the assigned checkout to read HEAD. Report its full hash."}).item;
  execute("assign",{id:card.id,revision:card.revision,worker:"alex"});
  const skill = await readFile(new URL("../skills/join-work-board/SKILL.md",import.meta.url),"utf8");
  const model = process.env.OPENWORKER_CODEX_MODEL ?? "gpt-5.6-sol";
  const prompt = `You are alex, runtime codex, model ${model}, client UUID ${randomUUID()}. The workboard MCP connection is already configured. Follow the skill below for one card and exit once finish succeeds.\n\n${skill}`;
  const child = spawn("codex", ["exec","--json","--sandbox","read-only","--model",model,
    "-c",'mcp_servers.workboard.url='+JSON.stringify(endpoint+"/mcp"),"-c",'mcp_servers.workboard.bearer_token_env_var="OPENWORKER_BOARD_TOKEN"',prompt],
    {cwd:work,env:{...process.env,OPENWORKER_BOARD_TOKEN:bearer},stdio:["ignore","ignore","ignore"],timeout:160_000});
  t.after(()=>child.kill());
  const code = await new Promise((resolve,reject)=>{child.on("error",reject);child.on("close",resolve);});
  assert.equal(code,0);
  const result = board.snapshot().items[0];
  assert.equal(result.status,"review",result.result);
  assert.match(result.report.evidence,new RegExp(execFileSync("git",["-C",work,"rev-parse","HEAD"],{encoding:"utf8"}).trim()));
  assert.deepEqual(result.execution,{source:"joined",runtime:"codex",model});
});

test("the same managed worker reviews in place or in a fresh checkout as directed by the Lead", { skip: process.platform === "win32" }, async t => {
  const { team, board, execute } = await fixture(t, true);
  const ctx = { sessionId: "s_test", signal: new AbortController().signal };
  const [staff, workspace] = team.leadTools();
  assert.equal((await staff.tools.spawn.execute({ name: "builder", preset: "implementer" }, ctx)).name, "builder");
  const get = id => execute("get", { id }).item;
  async function run(card) {
    assert.ok(execute("assign", { id: card.id, revision: card.revision, worker: "builder" }).item);
    if (card.title === "Build with browser guidance") {
      const task = await until(()=>get(card.id).taskId);
      assert.equal(board.messageAgent("worker:builder",{requestId:randomUUID(),task,text:"Check the mobile lobby"}).status,201);
    }
    await until(() => ["review", "blocked"].includes(get(card.id).status));
    const result = get(card.id);
    assert.equal(result.status, "review", result.result);
    return result;
  }
  const source = await run(execute("create", { title: "Build with browser guidance", criteria: "Submit" }).item);
  for (const checkout of [undefined, "fresh"]) {
    const review = await run(execute("verify", { source: source.id, title: "Review", criteria: "Record evidence",
      ...(checkout ? { checkout } : {}) }).item);
    assert.equal(review.verification.commit, source.submission.commit);
    assert.equal(review.verification.observed.head === source.submission.commit, Boolean(checkout));
    assert.equal(review.verification.observed.dirty, !checkout);
    assert.equal(source.report.evidence === review.report.evidence, !checkout);
    assert.ok(execute("review", { id: review.id, revision: review.revision, outcome: "accept", note: "Checked" }).item);
  }
  const integrated = await workspace.tools.integrate.execute({ id: source.id, revision: get(source.id).revision }, ctx);
  assert.equal(integrated.commit, source.submission.commit);
  const usage = board.workspaceSnapshot().telemetry.byCard[source.id];
  assert.equal(usage.implementation, 12);
  assert.equal(usage.review, 24);
});

test("dispatch binds the published responsibility choices to real workers and the Lead",async t=>{
  const {team,board,execute}=await fixture(t);
  const {choices,stageOwners}=await import("../dist/procedures.js");
  board.pauseDispatch();
  for(const builder of choices.builder)for(const reviewer of choices.reviewer)for(const closer of choices.closer){
    const saved=board.templates(),profile={...saved.profiles[0],builder,reviewer,closer};
    assert.equal(board.saveProcedure({profile,revision:saved.revision,makeDefault:true}).status,200);
    assert.equal(board.publishProcedure(0,saved.revision+1).status,200);
    const card=execute("create",{title:"Role routing",criteria:"Exercise the published responsibilities"}).item;
    const result=execute("assign",{id:card.id,revision:card.revision});
    assert.ok(result.item,result.error);
    const owners=result.item.owners, expected=stageOwners(profile), actual=["Lead",owners.builder,owners.reviewer,owners.closer];
    for(const [i,owner] of actual.entries()){
      if(expected[i]==="Lead")assert.equal(owner,"Lead");
      else assert.ok(board.snapshot().roles[owner]);
      for(let j=0;j<i;j++)assert.equal(owner===actual[j],expected[i]===expected[j]);
    }
    assert.equal(result.item.assignee,owners.builder);
  }
});

test("Lead uses a separate writable stage checkout for building and reviewing",async t=>{
  const {team,board,execute}=await fixture(t);
  const settings=board.templates();
  const profile={...settings.profiles[0],builder:"Lead",reviewer:"Same as implementer"};
  assert.equal(board.saveProcedure({revision:0,profile,makeDefault:true}).status,200);
  assert.equal(board.publishProcedure(0,1).status,200);
  const tools=team.leadTools().find(ns=>ns.namespace==="workspace").tools;
  const context={sessionId:"s_test",turnId:"turn",signal:new AbortController().signal};
  const perform=(tool,args)=>{
    const result=execute(tool,args);
    assert.ok(result.item,result.error);return result.item;
  };
  const card=perform("create",{title:"Correct label",criteria:"Label is readable"});
  perform("assign",{id:card.id,revision:card.revision});
  const open=async id=>{const result=await tools.lead_stage.execute({id,action:"open"},context);assert.ok(result.path,result.error);return result.path};
  const build=await open(card.id);
  await writeFile(join(build,"label.txt"),"Play");
  execFileSync("git",["-C",build,"add","label.txt"]);
  execFileSync("git",["-C",build,"-c","user.name=Fixture","-c","user.email=test@localhost","commit","-qm","Readable label"]);
  const finish=id=>tools.lead_stage.execute({id,action:"finish",evidence:"Inspected the label and commit."},context);
  const submitted=await finish(card.id);assert.equal(submitted.status,"review",submitted.error);
  const review=perform("verify",{source:card.id,title:"Review label",criteria:"Check exact revision"});
  perform("assign",{id:review.id,revision:review.revision});
  const inspect=await open(review.id);assert.notEqual(inspect,build);
  assert.equal(execFileSync("git",["-C",inspect,"rev-parse","HEAD"],{encoding:"utf8"}).trim(),submitted.submission.commit);
  const checked=await finish(review.id);assert.equal(checked.status,"review",checked.error);
  perform("review",{id:review.id,revision:checked.revision,outcome:"accept",note:"Readable."});
  const current=board.snapshot().items.find(c=>c.id===card.id);
  assert.equal((await tools.integrate.execute({id:card.id,revision:current.revision},context)).commit,submitted.submission.commit);
});

test("the implementer can review and close through a separately assigned merge stage",async t=>{
  const {team,board,execute}=await fixture(t,true);
  const profile={...board.templates().profiles[0],reviewer:"Same as implementer",closer:"Same as reviewer"};
  board.saveProcedure({revision:0,profile,makeDefault:true});board.publishProcedure(0,1);
  const perform=(name,args)=>{const r=execute(name,args);assert.ok(r.item,r.error);return r.item};
  const get=id=>board.snapshot().items.find(i=>i.id===id);
  const run=async card=>{
    perform("assign",{id:card.id,revision:card.revision});
    await until(()=>["review","blocked","done"].includes(get(card.id).status));
    const result=get(card.id);assert.notEqual(result.status,"blocked",result.result);return result;
  };
  const build=await run(perform("create",{title:"Implement",criteria:"Commit the change",role:"implementer"}));
  const review=await run(perform("verify",{source:build.id,title:"Verify",criteria:"Check fresh checkout"}));
  perform("review",{id:review.id,revision:review.revision,note:"Passed.",outcome:"accept"});
  assert.throws(()=>board.readyForIntegration(build.id,get(build.id).revision),/different closer/);
  await run(perform("close_attempt",{source:build.id,title:"Merge and close",criteria:"Integrate the passing SHA"}));
  assert.equal(get(build.id).status,"done");
  assert.equal(get(build.id).integrated.commit,build.submission.commit);
});

test("managed Claude Lead creates one ticket on replay and respects a denied action in the resumed session", async t => {
  const {team, board, root, work} = await fixture(t);
  const {runManagedLead} = await import("../dist/managed-lead.js");
  const {SessionTrace} = await import("../dist/trace.js");
  const binary = join(root, "claude");
  await copyFile(new URL("./fixtures/managed-lead.cjs", import.meta.url), binary);
  await chmod(binary, 0o700);
  const approvals = [];
  let session;
  let ready = 0;
  const invoke = text => runManagedLead({
    runtime:"claude",team,board,session:"s_test",turn:randomUUID(),workspace:work,
    signal:new AbortController().signal,trace:new SessionTrace(),env:{PATH:root+":"+process.env.PATH},
    cancel(){assert.fail("unexpected cancellation");}, resume:session, saveSession(id){session=id;}, onReady(){ready++;},granted:new Set(),
    handlers:{onApproval:async request=>{approvals.push(request);return "deny";}},
  },text,"",{inputTokens:0,outputTokens:0,cachedInputTokens:0});
  assert.equal(await invoke("Create the ticket"), "Created work-1.");
  assert.equal(await invoke("Cancel the ticket"), "Cancellation denied.");
  assert.equal(ready,2);
  assert.equal(board.snapshot().items.length,1);
  assert.equal(board.snapshot().items[0].status,"backlog");
  assert.deepEqual(approvals.map(a=>[a.tool,a.arguments.id]), [["work.cancel","work-1"]]);
});

test("managed Codex accepts a native reviewer receipt once for the exact arguments", async t => {
  const {team,board,root,work}=await fixture(t);
  const {runManagedLead}=await import("../dist/managed-lead.js");
  const {SessionTrace}=await import("../dist/trace.js");
  const binary=join(root,"codex");
  await copyFile(new URL("./fixtures/codex-lead.cjs",import.meta.url),binary);
  await chmod(binary,0o700);
  const asked=[];
  const result=await runManagedLead({runtime:"codex",approvalMode:"auto-approve",team,board,workspace:work,
    turn:"host-turn",session:"s_test",signal:new AbortController().signal,trace:new SessionTrace(),
    env:{PATH:root+":"+process.env.PATH},onReady(){},saveSession(){},granted:new Set(),cancel(){},
    handlers:{onEvent(){},onApproval:async request=>{asked.push(request.arguments.title);return "deny";}},
  },"receipt check","",{inputTokens:0,outputTokens:0,cachedInputTokens:0});
  assert.equal(result,"Checked receipts");
  assert.deepEqual(asked,["Other","Reviewed ticket"]);
  assert.deepEqual(board.snapshot().items.map(card=>card.title),["Reviewed ticket"]);
});

test("managed Codex native approvals, resumed identity and unexpected adapter exit", async t => {
  const f = await sandbox(t);
  const {runCodexLead} = await import("../dist/codex-lead.js");
  const binary = join(f.root, "codex");
  await copyFile(new URL("./fixtures/codex-lead.cjs",import.meta.url),binary);
  await chmod(binary,0o700);
  let resume;
  const events=[];
  const invoke = prompt=>runCodexLead({
    workspace:f.work,url:"http://127.0.0.1:1/fixture",prompt,instructions:"Test",resume,
    env:{PATH:f.root+":"+process.env.PATH},signal:new AbortController().signal,onReady:(id,model)=>{resume=id;assert.equal(model,"fixture-resolved");},
    onEvent:e=>events.push(e),confirm:async message=>{assert.equal(message,"Allow work_create?");return prompt==="allow in fixture";},
  });
  assert.equal(await invoke("deny in fixture"),"decline");
  assert.ok(resume);
  assert.equal(await invoke("allow in fixture"),"accept");
  assert.deepEqual(events,[]);
  await assert.rejects(invoke("exit"),/disconnected/);
});

test("pairing requires its initiating secret, one window, an owner role and one redemption", async () => {
  const {PairingWindow}=await import("../dist/pairing.js");
  let now=0, grants=0;
  const window=new PairingWindow(async(name,role)=>{
    assert.equal(name,"alex");assert.equal(role,"verifier");grants++;
    return {token:"test-only",expiresAt:"later"};
  },()=>now);
  const request=()=>window.handle("pair.request",{name:"alex",runtime:"OpenWorker",role:"lead"});
  assert.equal((await request()).status,410);
  window.start();
  const {code,key}=(await request()).result;
  const redeem=secret=>window.handle("pair.redeem",{code},"Bearer "+secret);
  assert.deepEqual((await redeem(key)).result,{pending:true});
  window.decide(code,"verifier");window.decide(code,"verifier");
  assert.throws(()=>window.decide(code,"implementer"),/approved role/);
  assert.equal((await redeem(code)).status,403);
  const replies=await Promise.all([redeem(key),redeem(key)]);
  assert.equal(replies.filter(r=>r.result?.token).length,1);assert.equal(grants,1);
  const other=(await request()).result;
  window.stop();window.start();assert.throws(()=>window.inspect(other.code),/Unknown/);
  const expired=(await request()).result;
  now+=300001;
  assert.equal((await window.handle("pair.redeem",{code:expired.code},"Bearer "+expired.key)).status,410);
});

test("ACP routes one-use decisions, excludes replay, cancels the peer and handles exit",async t=>{
  const {runAcp}=await import("../dist/acp.js");
  const {createServer}=await import("node:http");
  const {readFile}=await import("node:fs/promises");
  const f=await sandbox(t), peer=join(f.root,"codex-acp");
  await copyFile(new URL("./fixtures/acp-peer.cjs",import.meta.url),peer);
  await chmod(peer,0o700);
  let requests=0;
  const server=createServer((req,res)=>{requests++;req.resume();res.end("{}");});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const base={runtime:"codex",role:"worker",workspace:f.work,url:"http://127.0.0.1:"+server.address().port,
    env:{PATH:f.root+":"+process.env.PATH},instructions:"",ready(){},signal:AbortSignal.timeout(10000)};
  for(const allowed of [true,false]){
    const events=[];
    const reply=await runAcp({...base,resume:"fixture-session",prompt:"check",record:e=>events.push(e),confirm:async()=>allowed});
    assert.equal(reply,allowed?"Confirmed":"Denied");
    assert.deepEqual(events.filter(e=>e.callId).map(e=>[e.callId,e.detail]),[
      ["one","Started"],["one","Waiting for human decision"],["one",allowed?"Allowed · human":"Denied · human"],
      ["one",allowed?"Finished":"Failed"],
    ]);
    assert.equal(events.at(-1).finalReply,true);
    assert.equal(events.at(-1).commentary,reply);
    assert.ok(!JSON.stringify(events).includes("OLD REPLAY"));
    assert.equal(requests,1);
  }
  const claudePeer=join(f.root,"claude-agent-acp");
  await copyFile(peer,claudePeer);
  await chmod(claudePeer,0o700);
  const automatic={...base,runtime:"claude",claudeAutoReview:true,prompt:"check",
    confirm:async()=>assert.fail("An unattended worker must not ask the operator.")};
  await assert.rejects(runAcp({...automatic,url:base.url+"/unavailable",ready:()=>assert.fail("Unsupported mode"),record(){}}),
    /did not enter auto mode/);
  const autoEvents=[];
  await assert.rejects(runAcp({...automatic,record:e=>autoEvents.push(e)}),/using auto review alone/);
  assert.ok(autoEvents.some(e=>e.detail==="Client permission requested and declined"));
  const cancel=new AbortController();
  await assert.rejects(runAcp({...base,signal:cancel.signal,prompt:"cancel",record:()=>cancel.abort(),confirm:async()=>false}));
  await until(async()=>{try{return (await readFile(join(f.work,"cancel-received"),"utf8")).includes("cancel");}catch{return false;}});
  await assert.rejects(runAcp({...base,prompt:"exit",record(){},confirm:async()=>false}));
});

test("a joined worker distinguishes repository access refusal from a moved GitHub branch", async t=>{
  const f=await sandbox(t), realGit=execFileSync("which",["git"],{encoding:"utf8"}).trim();
  execFileSync(realGit,["-C",f.work,"init","-q"]);
  const repository="example/arcade", sha="1".repeat(40);
  execFileSync(realGit,["-C",f.work,"remote","add","origin","https://github.com/"+repository+".git"]);
  const git=new GitTeam({root:f.work,head:sha},f.home);
  const bin=join(f.root,"git");
  async function install(script){
    await writeFile(bin,'#!/bin/sh\ncase " $* " in\n'+script+'\nesac\nexec "'+realGit+'" "$@"\n');
    await chmod(bin,0o700);
  }
  const saved=process.env.PATH;process.env.PATH=f.root+":"+saved;
  t.after(()=>{process.env.PATH=saved;});
  await install('*" fetch "*) echo "fatal: Authentication failed" >&2; exit 128;;');
  await assert.rejects(git.joinedGithubCheckout(repository,sha,"review/play"),/Board connected. GitHub denied repository access/);
  await install('*" fetch "*) exit 0;;\n*" rev-parse FETCH_HEAD "*) echo '+("2".repeat(40))+'; exit 0;;');
  await assert.rejects(git.joinedGithubCheckout(repository,sha,"review/play"),/branch moved/);
});

test("gateway app-server dispatches scoped Board tools once and interrupts a live turn",async t=>{
  const {WebSocketServer}=await import("ws");
  const {WorkMcp}=await import("../dist/work-mcp.js");
  const {runCodexLead}=await import("../dist/codex-lead.js");
  const {once}=await import("node:events");
  const server=new WebSocketServer({host:"127.0.0.1",port:0});
  await once(server,"listening");
  const mcp=new WorkMcp();t.after(()=>{mcp.close();server.close();});
  let count=0,interrupts=0;
  const endpoint=await mcp.assignmentUrl([{name:"work_report",description:"Post evidence",inputSchema:{type:"object"}}],
    async(name,args)=>{assert.equal(name,"work_report");assert.equal(args.id,"work-2");count++;return {ok:true};});
  const host="default--qa.openshell.localhost:"+server.address().port;
  const target={name:"qa",gatewayWorkspace:"default",appServerUrl:"ws://"+host+"/"};
  server.on("connection",(ws,request)=>{
    assert.equal(request.headers.host,host);
    const send=m=>ws.send(JSON.stringify(m));
    const tool=(id,threadId)=>send({id,method:"item/tool/call",params:{threadId,turnId:"turn",callId:"one",tool:"work_report",arguments:{id:"work-2"}}});
    ws.on("message",bytes=>{
      const m=JSON.parse(bytes),ok=result=>send({id:m.id,result});
      switch(m.method){
        case "initialize":assert.equal(m.params.capabilities.experimentalApi,true);return ok({});
        case "config/read":return ok({config:{}});
        case "thread/start":
          assert.equal(m.params.dynamicTools[0].name,"work_report");
          assert.deepEqual(m.params.config.mcp_servers,{});
          assert.equal(m.params.approvalsReviewer,"auto_review");
          return ok({thread:{id:"thread"}});
        case "turn/start":
          ok({turn:{id:"turn"}});
          if (m.params.input[0].text==="cancel") return;
          tool(401,"wrong-thread");return;
        case "turn/interrupt":interrupts++;return ok({});
        default:
          if(m.id===401){assert.ok(m.error);tool(402,"thread");return;}
          if(m.id===402){assert.equal(m.result.success,true);tool(403,"thread");return;}
          if(m.id===403){assert.equal(m.result.success,true);send({method:"turn/completed",params:{threadId:"thread",turn:{id:"turn",status:"completed"}}});}
      }
    });
  });
  const base={worker:true,target,url:endpoint.url,workspace:"/sandbox/repo",env:{},instructions:"",prompt:"verify",
    signal:AbortSignal.timeout(10000),onReady(){},onEvent(){},confirm:async()=>false};
  await runCodexLead(base);assert.equal(count,1);
  const abort=new AbortController();
  await assert.rejects(runCodexLead({...base,prompt:"cancel",signal:abort.signal,onReady:()=>abort.abort()}),/stopped/);
  await until(()=>interrupts===1);
});

test("native harness ACP is explicit and only applies to an OpenShell Board Lead", async t=>{
  const f=await sandbox(t);
  const {execFile}=await import("node:child_process");
  const {promisify}=await import("node:util");
  const invoke=(...args)=>promisify(execFile)(process.execPath,[new URL("../dist/main.js",import.meta.url).pathname,...args],
    {cwd:f.root,env:{...process.env,OPENWORKER_CLI_HOME:join(f.root,"protocol-home")}});
  await assert.rejects(invoke("mode=team","--sandbox","off","--harness-protocol=acp"),/requires a native OpenWorker Lead on an OpenShell team/);
  await assert.rejects(invoke("mode=team","--harness-protocol=unknown"),/Choose native or acp/);
});

test("sandbox ACP coordinator can start and close without a local model runtime", async t=>{
  const {Engine}=await import("../dist/engine.js");
  const {projectPaths}=await import("../dist/config.js");
  const {GitTeam}=await import("../dist/git-team.js");
  const f=await sandbox(t), paths=projectPaths(f.root,f.root,"acp-control-test");
  const engine=await Engine.open({harnessProtocol:"acp",paths,env:{},specs:[],
    openshell:{id:"test",name:"test",workspace:"/sandbox/work"},boardRoles:{},
    git:new GitTeam({root:f.root,head:"1".repeat(40)},paths.dir),executable:"/missing/host-runtime"});
  try {assert.ok(engine.team);assert.throws(()=>engine.harness,/owned by its OpenShell ACP agent/);}
  finally {await engine.close();}
});

test("operator changes return waiting tickets, survive restart, and pin assignment models",async t=>{
  const {team,board,execute,startTeam,ref}=await fixture(t,false,true);
  board.pauseDispatch();
  const name="implementer-1";
  const create=title=>execute("create",{title,criteria:"Verify result",role:"implementer"}).item;
  const assign=(item,worker)=>execute("assign",{id:item.id,revision:item.revision,worker});
  const control=(action,revision,model)=>team.workerAccess("s_test",action,{name,revision,model});
  const first=assign(create("Arcade button"),name).item;
  await control("model",0,"local/new-model");
  assert.equal(board.snapshot().items[0].execution.model,"local/default");
  const second=assign(create("Arcade score"),name).item;
  assert.equal(second.execution.model,"local/new-model");
  await assert.rejects(control("pause",0),/changed/);
  const paused=await control("pause",1);
  assert.equal(paused.availability,"paused");
  assert.match(paused.message,/work-1, work-2/);
  const waiting=board.snapshot().items;
  assert.ok(waiting.every(c=>c.status==="backlog" && !c.assignee && !c.triage));
  assert.ok(board.workspaceSnapshot().assignments.every(a=>a.beforeStart.status==="backlog"));
  assert.match(assign(waiting[0],name).error,/unavailable/);
  assert.equal(assign(waiting[0],"implementer-2").item.assignee,"implementer-2");
  const resumed=startTeam();
  t.after(()=>resumed.close());
  const room=resumed.createRoom({model:{provider:"local",name:"lead"},mode:"ask"});
  resumed.bindLead("s_test",room,ref);
  const restored=resumed.board(room);restored.pauseDispatch();
  assert.deepEqual(restored.workerControl(name),paused);
  await resumed.workerAccess("s_test","resume",{name,revision:2});
  assert.equal(restored.workerControl(name).model,"local/new-model");
  assert.equal(restored.acceptingWorker(name),true);
  await assert.rejects(resumed.workerAccess("s_test","model",{name,revision:3,model:"bad"}),/provider\/model/);
  assert.deepEqual([first.id,second.id],["work-1","work-2"]);
});

test("an independent review released by a drain can be assigned to a replacement",async t=>{
  const {board,execute,team}=await fixture(t,false,true);
  board.pauseDispatch();
  const template=board.templates();
  board.saveProcedure({revision:template.revision,makeDefault:true,profile:{...template.profiles[0],reviewer:"Fresh agent",closer:"Same as reviewer"}});
  board.publishProcedure(0,template.revision+1);
  const run=(name,args)=>{const r=execute(name,args);assert.ok(r.item,r.error);return r.item;};
  const build=run("create",{title:"Arcade",criteria:"Readable"});
  const source=run("assign",{id:build.id,revision:build.revision,worker:"implementer-1"});
  const old=source.owners.reviewer;
  const review=run("verify",{source:source.id,title:"Verify contrast",criteria:"Use a fresh checkout"});
  run("assign",{id:review.id,revision:review.revision});
  await team.workerAccess("s_test","drain",{name:old,revision:0});
  await team.workerAccess("s_test","add",{name:"qa-two",role:"verifier"});
  const released=board.snapshot().items.find(c=>c.id===review.id);
  assert.equal(released.status,"backlog");
  assert.match(execute("assign",{id:review.id,revision:released.revision,worker:"implementer-1"}).error,/independent/);
  run("assign",{id:review.id,revision:released.revision,worker:"qa-two"});
  const updated=board.snapshot().items.find(c=>c.id===source.id);
  assert.equal(updated.owners.reviewer,"qa-two");
  assert.equal(updated.owners.closer,"qa-two");
  assert.equal(updated.revision,source.revision+1);
});

test("chat attachments persist once, remain scoped to their recipient and stay out of snapshots",async t=>{
  const {board,startTeam,ref}=await fixture(t,false,true);
  const requestId=randomUUID(),data=Buffer.from("fixture-attachment-secret").toString("base64");
  const args={requestId,text:"Read this note",attachment:{filename:"note.txt",data}};
  assert.equal(board.messageAgent("lead",args).status,201);
  assert.equal(board.messageAgent("lead",args).status,200);
  assert.equal(board.messageAgent("lead",{...args,attachment:{...args.attachment,filename:"other.txt"}}).status,409);
  assert.ok(!JSON.stringify(board.workspaceSnapshot()).includes(data));
  assert.equal(board.execute({role:"lead"},"read_attachment",{message:requestId}).text,"fixture-attachment-secret");
  for(const actor of [{role:"viewer"},{role:"worker",name:"implementer-1",taskId:"other"}])
    assert.ok(board.execute(actor,"read_attachment",{message:requestId}).error);
  assert.equal(board.messageAgent("lead",{...args,requestId:randomUUID(),attachment:{...args.attachment,filename:"../a"}}).status,400);
  const team=startTeam();t.after(()=>team.close());const room=team.createRoom({model:{provider:"local",name:"lead"},mode:"ask"});
  team.bindLead("s_test",room,ref);
  assert.equal(team.board(room).chatAttachment(requestId).body.toString(),"fixture-attachment-secret");
});

test("role model defaults are prospective and an individual override wins",async t=>{
  const {team,board,execute}=await fixture(t,false,true);board.pauseDispatch();
  const assign=title=>{const item=execute("create",{title,criteria:"Check",role:"implementer"}).item;return execute("assign",{id:item.id,revision:item.revision,worker:"implementer-1"}).item;};
  const old=assign("Original default");
  await team.workerAccess("s_test","role-model",{role:"implementer",runtime:"openworker",model:"local/next",previous:""});
  assert.equal(assign("New default").execution.model,"local/next");
  assert.equal(board.snapshot().items.find(c=>c.id===old.id).execution.model,old.execution.model);
  await assert.rejects(team.workerAccess("s_test","role-model",{role:"implementer",runtime:"openworker",model:"local/stale",previous:""}),/changed/);
  await team.workerAccess("s_test","model",{name:"implementer-1",revision:board.workerControl("implementer-1").revision,model:"local/override"});
  assert.equal(assign("Specific model").execution.model,"local/override");
});

test("provider settings validate credentials and expose only the model catalog",async t=>{
  const {createServer}=await import("node:http");
  const {BoardModelSettings}=await import("../dist/board-models.js");
  const f=await sandbox(t), key="test-only-"+randomUUID();
  const server=createServer((req,res)=>{
    if(req.headers.authorization!=="Bearer "+key){res.writeHead(401).end();return;}
    res.setHeader("content-type","application/json");res.end(JSON.stringify({data:[{id:"available-model"},{}]}));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const stored=[],checked=[];
  const spec={id:"local",label:"Fixture",api:"openai",baseUrl:"http://127.0.0.1:"+server.address().port,keyEnv:"FIXTURE_KEY"};
  const engine={options:{env:{CODEX_HOME:f.root},specs:[spec],paths:{dir:f.root}},
    harness:{setModelProvider:args=>{stored.push(args);},testModelProvider:model=>{checked.push(model);}}};
  const settings=new BoardModelSettings(engine,{});
  await assert.rejects(settings.change({action:"save",provider:"local",key:"incorrect"}),/Connection test failed/);
  assert.equal(stored.length,0);
  await settings.change({action:"save",provider:"local",key});
  assert.equal(stored[0].credentials.apiKey,key);
  assert.deepEqual(settings.read().providers[0].models,["available-model"]);
  assert.ok(!JSON.stringify(settings.read()).includes(key));
  assert.ok(!(await readFile(join(f.root,"model-catalogs.json"),"utf8")).includes(key));
  await new BoardModelSettings(engine,{}).change({action:"test",provider:"local"});
  assert.deepEqual(checked,[{provider:"local",name:"available-model"}]);
});

test("Codex worker activity pairs Board calls and excludes raw arguments and results",async()=>{
  const {codexActivity}=await import("../dist/external-worker.js");
  const events=[],activity=codexActivity(e=>events.push(e));
  const item={id:"call-1",type:"mcp_tool_call",server:"openworker",tool:"work_read_attachment",arguments:{message:"fixture-private"},result:{content:[{data:"fixture-private"}]}};
  activity({type:"item.started",item});activity({type:"item.completed",item});
  activity({type:"item.completed",item:{id:"call-2",type:"command_execution",exit_code:1,command:"fixture-private"}});
  assert.deepEqual(events.map(e=>[e.callId,e.label,e.detail]),[
    ["call-1","work.read_attachment","Started"],["call-1","work.read_attachment","Finished"],["call-2","coding.run_shell","Failed"]]);
  assert.ok(!JSON.stringify(events).includes("fixture-private"));
});

test("worker activity keeps safe targets and a specific failure reason for Codex and Claude",async()=>{
  const {codexActivity,claudeActivity}=await import("../dist/external-worker.js");
  const events=[],codex=codexActivity(e=>events.push(e)),claude=claudeActivity(e=>events.push(e));
  codex({type:"item.completed",item:{id:"1",type:"command_execution",command:"/bin/zsh -lc 'git diff -- index.html'",exit_code:0}});
  assert.equal(events[0].commandName,"git diff");
  assert.equal(events[0].fileName,"index.html");
  codex({type:"item.completed",item:{id:"2",type:"command_execution",command:"cat /private/fixture-private",exit_code:1,aggregated_output:"cat: fixture-private: No such file or directory"}});
  assert.match(events[1].failureReason,/missing.*Exit code 1/);
  claude({type:"assistant",message:{content:[{type:"tool_use",id:"3",name:"Bash",input:{command:"git status --short"}}]}});
  claude({type:"user",message:{content:[{type:"tool_result",tool_use_id:"3",is_error:true,content:"fixture-private: permission denied"}]}});
  assert.equal(events[2].commandName,"git status");
  assert.equal(events[3].failureReason,"Permission was denied.");
  codex({type:"item.completed",item:{id:"4",type:"mcp_tool_call",server:"openworker",tool:"work_upload_artifact",arguments:{id:"work-2",filename:"mobile.png",data_base64:"fixture-private"}}});
  assert.equal(events[4].cardId,"work-2");assert.equal(events[4].fileName,"mobile.png");
  assert.ok(!JSON.stringify(events).includes("fixture-private"));
});

test("OpenRouter account sign-in binds a single PKCE exchange to a separate credential",async t=>{
  const {BoardModelSettings}=await import("../dist/board-models.js");
  const {createHash}=await import("node:crypto");const f=await sandbox(t);
  const stored=[],engine={options:{env:{CODEX_HOME:f.root},specs:[{id:"openrouter-account",label:"OpenRouter account",api:"chat-completions",baseUrl:"https://openrouter.ai/api/v1",keyEnv:"ACCOUNT_TEST"}],paths:{dir:f.root}},harness:{setModelProvider:cred=>stored.push(cred)}};
  const manager=new BoardModelSettings(engine,{}),auth=new URL(manager.startAccount("http://127.0.0.1:4000/openrouter-callback"));
  await assert.rejects(manager.finishAccount("mock-code","wrong"),/invalid authorization/);
  const key="fixture-only-key";
  t.mock.method(globalThis,"fetch",async(url,opts)=>{
    if(String(url).endsWith("/auth/keys")){
      const body=JSON.parse(opts.body);assert.equal(body.code,"mock-code");assert.equal(body.code_challenge_method,"S256");
      assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"),auth.searchParams.get("code_challenge"));return Response.json({key});
    }
    assert.equal(opts.headers.authorization,"Bearer "+key);
    return String(url).endsWith("/models")?Response.json({data:[{id:"fixture"}]}):Response.json({data:{}});
  });
  await manager.finishAccount("mock-code",auth.searchParams.get("state"));await assert.rejects(manager.finishAccount("mock-code",auth.searchParams.get("state")),/invalid authorization/);
  assert.equal(stored[0].name,"openrouter-account");assert.ok(!JSON.stringify(manager.read()).includes(key));
});

test("role context limits are pinned to the assignment and a worker override can reset them",async t=>{
  const {team,board,execute}=await fixture(t,false,true);board.pauseDispatch();
  const assign=()=>{const c=execute("create",{title:"Arcade",criteria:"Report",role:"implementer"}).item;return execute("assign",{id:c.id,revision:c.revision,worker:"implementer-1"}).item;};
  const limits={contextWindow:64000,compactAtPercent:75};
  await team.workerAccess("s_test","role-model",{role:"implementer",runtime:"openworker",model:"local/model",previous:"",limits});
  const pinned=assign();assert.deepEqual(pinned.execution.limits,limits);
  await team.workerAccess("s_test","model",{name:"implementer-1",revision:0,model:"local/custom",limits:{...limits,compactAtPercent:55}});
  assert.equal(assign().execution.limits.compactAtPercent,55);
  assert.deepEqual(board.snapshot().items.find(c=>c.id===pinned.id).execution.limits,limits);
  await assert.rejects(team.workerAccess("s_test","model",{name:"implementer-1",revision:1,model:"local/custom",limits:{contextWindow:0,compactAtPercent:999}}),/threshold/);
  await team.workerAccess("s_test","model",{name:"implementer-1",revision:1,model:""});
  assert.deepEqual(assign().execution.limits,limits);
});

test("TUI provider setup selects the wire protocol and persists only endpoint metadata",async t=>{
  const {providerPicker}=await import("../dist/provider-picker.js"),{BoardModelSettings}=await import("../dist/board-models.js"),{loadProjectEndpoints}=await import("../dist/providers.js");
  const f=await sandbox(t),secret="fixture-prompt-secret";const settings={options:{env:{CODEX_HOME:f.root},specs:[],paths:{dir:f.root}},harness:{capabilities:{gemini_api:true},setModelProvider:async p=>assert.equal(p.credentials.apiKey,secret)}};
  const manager=new BoardModelSettings(settings,{}),choices=[0,3],answers=["fixture-gemini",secret,"http://127.0.0.1:4555/v1beta"],screen=[];
  t.mock.method(globalThis,"fetch",async(url,opts)=>{assert.equal(new URL(url).pathname,"/v1beta/models");assert.equal(opts.headers["x-goog-api-key"],secret);return Response.json({models:[{name:"models/test",supportedGenerationMethods:["generateContent"]}]})});
  const prompt={choose:async()=>choices.shift(),ask:async(label,opts)=>{if(label.includes("API key"))assert.equal(opts.secret,true);return answers.shift()}};
  assert.deepEqual(await providerPicker(manager,prompt,s=>screen.push(s)),{id:"fixture-gemini"});assert.ok(!screen.join("").includes(secret));
  const saved=[];loadProjectEndpoints(f.root,saved);assert.equal(saved[0].api,"gemini");assert.ok(!JSON.stringify(saved).includes(secret));
  assert.deepEqual(manager.read().providers[0].models,["test"]);
});

test("built-in API key setup uses each default protocol without a second choice",async t=>{
  const {providerPicker}=await import("../dist/provider-picker.js");
  const {BoardModelSettings}=await import("../dist/board-models.js");
  const {providerSpecs}=await import("../dist/providers.js");
  const f=await sandbox(t);
  const settings=new BoardModelSettings({options:{env:{CODEX_HOME:f.root},paths:{dir:f.root},specs:providerSpecs({},{})}});
  const providers=settings.read().providers.filter(p=>p.id!=="openrouter-account" && p.canSave);
  for(const [id,protocol] of Object.entries({openai:"responses",anthropic:"anthropic",gemini:"gemini",fireworks:"chat-completions",together:"chat-completions",openrouter:"chat-completions",nvidia:"chat-completions",huggingface:"chat-completions"})){
    let picks=0;
    const prompt={
      choose:async()=>{assert.equal(picks++,0);return providers.findIndex(p=>p.id===id);},
      ask:async(label,options)=>{assert.match(label,/API key/);assert.ok(options.secret);return "fixture-key";}
    };
    const manager={read:()=>settings.read(),change:async args=>{assert.equal(args.protocol,protocol);assert.equal(args.endpoint,"");}};
    assert.deepEqual(await providerPicker(manager,prompt,()=>{},true),{id});
  }
});

test("NVIDIA and Hugging Face share provider setup and keep credentials off their public catalogs", async t => {
  const { BoardModelSettings } = await import("../dist/board-models.js");
  const { listModels, providerSpecs, resolveModel } = await import("../dist/providers.js");
  const f = await sandbox(t);
  const env = { CODEX_HOME: f.root };
  const specs = providerSpecs({}, env);
  const key = "fixture-hosted-key";
  const nvidiaModel = "nvidia/nemotron-3.5-super-vl-120b-a12b";
  const hfModel = "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8";
  const keys = [];
  const settings = new BoardModelSettings({
    options: { env, specs, paths: { dir: f.root } },
    harness: { setModelProvider: async spec => keys.push(spec) },
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.authorization, undefined);
    const nvidia = String(url) === "https://integrate.api.nvidia.com/v1/models";
    if (!nvidia) assert.equal(String(url), "https://router.huggingface.co/v1/models");
    return Response.json({ data: (nvidia
      ? [nvidiaModel, "nvidia/nemotron-3.5-embed-1b", "nvidia/nemotron-3.5-content-safety", "openai/gpt-oss-20b"]
      : [hfModel, "deepseek-ai/DeepSeek-V4.1-Flash"]).map(id => ({ id })) });
  });
  for (const [provider, keyEnv, model, expected] of [
    ["nvidia", "NVIDIA_API_KEY", nvidiaModel, [nvidiaModel]],
    ["huggingface", "HF_TOKEN", hfModel, ["deepseek-ai/DeepSeek-V4.1-Flash", hfModel]],
  ]) {
    const spec = specs.find(p => p.id === provider);
    assert.equal(spec.keyEnv, keyEnv);
    assert.deepEqual(await listModels(spec, {}), expected);
    const action = { action: "configure", provider, key, endpoint: "" };
    await assert.rejects(settings.change({ ...action, protocol: "responses" }), /custom provider ID/);
    await settings.change({ ...action, protocol: "chat-completions" });
    const published = settings.read().providers.find(p => p.id === provider);
    assert.equal(published.fixedProtocol, "chat-completions");
    assert.equal(published.publicCatalog, true);
    assert.equal(published.configured, true);
    assert.deepEqual(published.models, expected);
    assert.deepEqual(resolveModel(`${provider}/${model}`, {}, specs, env), { provider, name: model });
  }
  assert.deepEqual(keys.map(spec => [spec.name, spec.api, spec.credentials.apiKey]), [
    ["nvidia", "chat-completions", key], ["huggingface", "chat-completions", key],
  ]);
  assert.ok(!JSON.stringify(settings.read()).includes(key));
  assert.ok(!(await readFile(join(f.root, "provider-endpoints.json"), "utf8")).includes(key));
});

test("cloud provider setup probes the selected deployment and keeps API keys out of project metadata", async t => {
  const { providerPicker } = await import("../dist/provider-picker.js");
  const { BoardModelSettings } = await import("../dist/board-models.js");
  const { loadProjectEndpoints, providerSpecs, resolveModel } = await import("../dist/providers.js");
  const f = await sandbox(t);
  const env = { CODEX_HOME: f.root };
  const specs = providerSpecs({}, env);
  const credentials = [];
  const settings = new BoardModelSettings({
    options: { env, specs, paths: { dir: f.root } },
    harness: { setModelProvider: async spec => credentials.push(spec) },
  });
  const key = "fixture-cloud-secret";
  const calls = [];
  let chatReply = "OK";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, "Bearer " + key);
    const body = JSON.parse(options.body);
    calls.push([String(url), body.model]);
    if (String(url).endsWith("/chat/completions")) {
      assert.deepEqual(body, {
        model: "deepseek-deployment", messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 8192,
      });
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: chatReply } }] });
    }
    assert.equal(body.store, false);
    assert.ok(body.max_output_tokens >= 8192);
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] });
  });

  const providers = settings.read().providers.filter(p => p.canSave && p.id !== "openrouter-account");
  const picks = [providers.findIndex(p => p.id === "bedrock"), 0];
  const answers = ["us-east-1", key];
  const screen = [];
  const prompt = {
    choose: async () => picks.shift(),
    ask: async (label, options) => {
      if (label.includes("key")) assert.equal(options.secret, true);
      return answers.shift();
    },
  };
  assert.deepEqual(await providerPicker(settings, prompt, line => screen.push(line), true),
    { id: "bedrock", model: "us.amazon.ergo-1.0" });

  const azure = { action: "configure", provider: "azure", model: "mai-flash-deployment", key };
  await assert.rejects(settings.change({ ...azure, endpoint: "https://example.com" }), /Azure.*resource URL/);
  await settings.change({ ...azure, endpoint: "https://my-resource.services.ai.azure.com/openai/v1/" });
  const chatEndpoint = "https://my-resource.services.ai.azure.com/openai/v1/chat/completions";
  const chatOptions = [];
  const chatPicks = [
    labels => {
      assert.deepEqual(labels.filter(label => label.includes("Microsoft Foundry")), ["Azure / Microsoft Foundry · configured"]);
      return labels.indexOf("Azure / Microsoft Foundry · configured");
    },
    labels => {
      chatOptions.push(...labels);
      return labels.indexOf("Chat Completions");
    },
    labels => labels.indexOf("Type a deployment name…"),
  ];
  answers.push(chatEndpoint, key, "deepseek-deployment");
  assert.deepEqual(await providerPicker(settings, {
    ...prompt, choose: async labels => chatPicks.shift()(labels),
  }, line => screen.push(line), true), { id: "azure-chat", model: "deepseek-deployment" });
  assert.deepEqual(chatOptions, ["Responses API", "Chat Completions"]);
  assert.deepEqual(calls, [
    ["https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses", "us.amazon.ergo-1.0"],
    ["https://my-resource.services.ai.azure.com/openai/v1/responses", "mai-flash-deployment"],
    [chatEndpoint, "deepseek-deployment"],
  ]);
  chatReply = "";
  await assert.rejects(settings.change({
    ...azure, provider: "azure-chat", endpoint: chatEndpoint, model: "deepseek-deployment",
  }), /did not return a completed reply/);
  assert.deepEqual(credentials.map(c => [c.name, c.api]), [
    ["bedrock", "responses"], ["azure", "responses"], ["azure-chat", "chat-completions"],
  ]);
  assert.deepEqual(settings.read().providers.filter(p => p.cloud === "azure").map(p => [p.id, p.fixedProtocol, p.models]), [
    ["azure", "responses", ["mai-flash-deployment"]], ["azure-chat", "chat-completions", ["deepseek-deployment"]],
  ]);
  assert.ok(!JSON.stringify(settings.read()).includes(key));
  assert.ok(!screen.join("\n").includes(key));
  assert.ok(!(await readFile(join(f.root, "provider-endpoints.json"), "utf8")).includes(key));

  const fresh = providerSpecs({}, {});
  loadProjectEndpoints(f.root, fresh);
  assert.equal(fresh.find(p => p.id === "azure").baseUrl, "https://my-resource.services.ai.azure.com/openai/v1");
  assert.equal(fresh.find(p => p.id === "azure-chat").baseUrl, "https://my-resource.services.ai.azure.com/openai/v1");
  assert.throws(() => resolveModel("azure/mai-flash-deployment", {}, providerSpecs({}, {}), { AZURE_OPENAI_API_KEY: key }), /AZURE_OPENAI_ENDPOINT/);
  assert.deepEqual(resolveModel("azure/mai-flash-deployment", {}, fresh, { AZURE_OPENAI_API_KEY: key }),
    { provider: "azure", name: "mai-flash-deployment" });
  const chatEnv = { AZURE_OPENAI_ENDPOINT: chatEndpoint, AZURE_OPENAI_API_KEY: key };
  assert.deepEqual(resolveModel("azure-chat/deepseek-deployment", {}, providerSpecs({}, chatEnv), chatEnv),
    { provider: "azure-chat", name: "deepseek-deployment" });
  const differentResource = { AZURE_OPENAI_ENDPOINT: "https://different.openai.azure.com", AZURE_OPENAI_API_KEY: key };
  const pinned = providerSpecs({}, differentResource);
  loadProjectEndpoints(f.root, pinned);
  assert.throws(() => resolveModel("azure/mai-flash-deployment", {}, pinned, differentResource), /differs from this project's saved endpoint/);
  const sandboxProviders = providerSpecs({}, {}, false);
  loadProjectEndpoints(f.root, sandboxProviders);
  assert.ok(!sandboxProviders.some(p => ["azure", "azure-chat", "bedrock"].includes(p.id)));
  const legacy = providerSpecs({ providers: [{
    id: "azure", api: "chat-completions", baseUrl: "https://example.test/v1", apiKeyEnv: "LEGACY_AZURE_KEY",
  }] }, {});
  loadProjectEndpoints(f.root, legacy);
  assert.equal(legacy.find(p => p.id === "azure").baseUrl, "https://example.test/v1");
});

test("model picker offers new OpenAI aliases and accepts an unlisted model for any catalog size",async()=>{
  const {pickProviderModel}=await import("../dist/provider-picker.js");
  for(const count of [0,2,30]){
    const catalog=count?["gpt-6.3-astra","gpt-6.1-terra",...Array.from({length:count},(_,i)=>"model-"+i)]:[];
    const prompt={choose:async labels=>{
      if(count)assert.match(labels[0],/^GPT-6.3 Astra .*gpt-6.3-astra$/);
      return labels.indexOf("Type a model name…");
    },ask:async()=>"  org/new-model  "};
    assert.equal(await pickProviderModel("openai",catalog,prompt),"org/new-model");
  }
});

test("local provider setup discovers Ollama and vLLM models at the selected loopback endpoint", async t=>{
  const {BoardModelSettings}=await import("../dist/board-models.js");
  const {loadProjectEndpoints}=await import("../dist/providers.js");
  const f=await sandbox(t);
  const specs=[],registrations=[];
  const manager=new BoardModelSettings({options:{env:{VLLM_API_KEY:"fixture-local-key"},specs,paths:{dir:f.root}},harness:{setModelProvider:async p=>registrations.push(p)}});
  t.mock.method(globalThis,"fetch",async (address,options)=>{
    const url=new URL(address);
    assert.equal(url.pathname,"/v1/models");
    assert.equal(options.headers.authorization,url.port==="8000"?"Bearer fixture-local-key":undefined);
    return Response.json({data:[{id:"local-tool-model"}]});
  });
  for(const id of ["ollama","vllm"])assert.deepEqual(await manager.connectLocal(id,""),["local-tool-model"]);
  assert.deepEqual(registrations.map(p=>p.api),["chat-completions","chat-completions"]);
  const saved=[];loadProjectEndpoints(f.root,saved);
  assert.deepEqual(saved.map(s=>s.id),["ollama","vllm"]);
  assert.ok(!JSON.stringify(saved).includes("fixture-local-key"));
  await assert.rejects(manager.connectLocal("vllm","https://example.org/v1"),/loopback/);
});

test("role skill edits apply across native agents and stay scoped to the assigned role",async t=>{
  const {team,work}=await fixture(t,false,true);
  const {skillContext,roleAssignments}=await import("../dist/skill-library.js");
  const dir=join(work,".agents","skills","shared");
  await mkdir(dir,{recursive:true});
  const file=join(dir,"SKILL.md");
  await writeFile(file,"original\r\n");
  for(const role of ["journey-designer","verifier"]){
    const {assigned}=await team.workerAccess("s_test","role-skills",{role});
    await team.workerAccess("s_test","set-role-skills",{role,previous:assigned,skills:["project:shared"]});
    assert.deepEqual(roleAssignments(work,role),["project:shared"]);
  }
  assert.deepEqual(Object.keys(skillContext(work,"lead",[])),["bundled:artifact-design"]);
  await writeFile(file,"edited\r\n");
  for(const role of ["journey-designer","verifier"])
    assert.equal(skillContext(work,role,[])["project:shared"].text,"edited\r\n");
  await assert.rejects(team.workerAccess("s_test","set-role-skills",{role:"verifier",previous:[],skills:[]}),/changed/);
  await team.workerAccess("s_test","set-role-skills",{role:"verifier",previous:["project:shared"],skills:[]});
  assert.deepEqual(skillContext(work,"verifier",[]),{});
  assert.equal(skillContext(work,"verifier",["project:shared"])["project:shared"].text,"edited\r\n");
});

test("legacy role migration keeps unavailable references and respects later unassignment", async t => {
  const {home, work, startTeam, ref} = await fixture(t, false, true);
  const file = join(home, "team-s_test.json");
  const roster = JSON.parse(await readFile(file, "utf8"));
  roster.types = { designer: {label:"Designer",summary:"Design",tags:["Design"],skills:["journey-mapping","Legacy:Custom"],prompt:"Use the design brief."} };
  await writeFile(file, JSON.stringify(roster));
  const reopen = () => {
    const next = startTeam();
    const room = next.createRoom({ model:{provider:"local",name:"lead"}, mode:"ask" });
    next.bindLead("s_test",room,ref);
    t.after(()=>next.close());
    return next;
  };
  const next = reopen();
  const result = await next.workerAccess("s_test","role-skills",{role:"designer"});
  assert.ok(result.skills.some(row=>row.id==="project:Legacy:Custom" && row.assigned && !row.available));
  assert.deepEqual(result.assigned,["bundled:journey-mapping","project:Legacy:Custom"]);
  await next.workerAccess("s_test","set-role-skills",{role:"designer",previous:result.assigned,skills:[]});
  assert.deepEqual((await reopen().workerAccess("s_test","role-skills",{role:"designer"})).assigned,[]);
  const {skillContext}=await import("../dist/skill-library.js");
  assert.deepEqual(skillContext(work,"designer",[]),{});
});

test("a named MXC roster binds independent stage owners and the Lead closer", async t => {
  const f = await sandbox(t);
  const { defaults } = await import("../dist/procedures.js");
  const templates = defaults();
  templates.revision = 1;
  templates.defaultMode = 2;
  await writeFile(join(f.home, "operating-procedures.json"), JSON.stringify(templates));
  const roles = {"implementer-1":"implementer","verifier-1":"verifier"};
  const workers = Object.entries(roles).map(([name, role]) => ({
    name, persona:{role}, open(){ throw Error("dispatch paused"); },
  }));
  const team = new CliTeam(workers, f.home, roles, undefined, undefined, false, {}, [], {}, {},
    undefined, undefined, true, {transport:"mxc"}, true, f.home, "acp");
  t.after(() => team.close());
  const room = team.createRoom({model:{provider:"local",name:"test"},mode:"ask"});
  team.bindLead("s_namedmxc", room, {base:"a".repeat(40),scope:"b".repeat(32)});
  const board = team.board(room);
  board.pauseDispatch();
  const execute = (tool, args) => board.execute({role:"lead"}, tool, args,
    {sessionId:"s_namedmxc", turnId:"qualification", callId:randomUUID()});
  for (const title of ["First ticket", "Second ticket"]) {
    const {item} = execute("create",{title,criteria:"Check the pushed SHA",role:"implementer"});
    const result = execute("assign",{id:item.id,revision:item.revision,worker:"implementer-1"});
    assert.deepEqual(result.item?.owners,{builder:"implementer-1",reviewer:"verifier-1",closer:"Lead"},result.error);
  }
});

test("a checkpoint survives restart and resumes the original checkout once", async t=>{
  const f=await sandbox(t);
  const git=new GitTeam(await gitRepository(f.work,true),f.home);
  const ref=git.newSession();
  await git.lead(ref);
  let checkout,starts=0,resumes=0,sessionMissing=true,interrupted=true;
  const identity="session_original";
  const policies=[];
  const session={id:identity,async snapshot(){return {}},async setLocalApprovalMode(mode,future){policies.push([mode,future])}};
  let board, room;
  const get=()=>board.snapshot().items[0];
  const action=(name,args)=>board.execute({role:"lead"},name,args,{sessionId:"s_test",turnId:"lead",callId:randomUUID()});
  const worker=(name,args)=>board.execute({role:"worker",taskId:get().taskId,name:"implementer-1"},name,
    {id:get().id,revision:get().revision,...args},{sessionId:identity,turnId:"builder",callId:randomUUID()});
  const spawn=async()=>({shared:true,engine:{
    start(_choice,path){
      starts++;
      checkout=path;
      return {id:identity,ensureWorkerSession:async()=>session,async runTurn(){
        await writeFile(join(path,"draft.txt"),"saved work");
        const result=worker("complete_milestone",{milestone:"M1",evidence:"Draft saved"});
        assert.ok(result.item,result.error);
        return {status:"failed",failure:"Provider offline"};
      }};
    },
    async resumeWorker(id,_choice,path){
      assert.equal(id,identity);
      assert.equal(path,checkout);
      if (sessionMissing) throw Error("Session expired");
      resumes++;
      return {id,ensureWorkerSession:async()=>session,unfinished:async()=>interrupted ? [{id:"approval"}] : undefined,
        async continueTurn(_handlers,pending){
          assert.equal(pending[0].id,"approval");
          interrupted=false;
          return {status:"cancelled"};
        },
        async runTurn(prompt){
          assert.match(prompt,/Draft saved/);
          assert.equal(await readFile(join(path,"draft.txt"),"utf8"),"saved work");
          assert.ok(worker("complete_milestone",{milestone:"M2",evidence:"Tested"}).item);
          return {status:"failed",failure:"Stop before submission"};
        }};
    },
  }});
  const open=()=>{
    const team=new CliTeam([],f.home,{},git,spawn,true,{},[],{},{},"local/test",undefined,true,undefined,true,undefined,undefined,true);
    room=team.createRoom({model:{provider:"local",name:"fixture"},mode:"ask"});
    team.bindLead("s_test",room,ref);
    board=team.board(room);
    return team;
  };
  const first=open();
  const created=action("create",{title:"Draft",criteria:"Verify",strategy:"single"}).item;
  const planned=action("plan_milestones",{id:created.id,revision:created.revision,
    milestones:[{title:"Draft",criteria:"Write"},{title:"Check",criteria:"Read"}]}).item;
  action("assign",{id:created.id,revision:planned.revision,worker:"implementer-1"});
  const stopped=()=>until(()=>get().status==="blocked");
  await stopped();
  assert.equal(get().canResume,true);
  await first.close();
  // Simulate a crash between the checkpoint write and the next model turn.
  const journal=join(f.home,"mailroom-s_test.json");
  const previous=JSON.parse(await readFile(journal,"utf8"));
  previous.tasks[0].status="running";
  await writeFile(journal,JSON.stringify(previous));
  const statePath=join(f.home,"work-board-s_test.json");
  const state=JSON.parse(await readFile(statePath,"utf8"));
  state.items[0].status="running";
  delete state.items[0].result;
  await writeFile(statePath,JSON.stringify(state));
  const second=open();
  t.after(()=>second.close());
  await until(()=>get().status==="needs_check");
  const resume=()=>{
    const {id,revision}=get();
    board.resumeCheckpoint(id,revision,"s_test");
    assert.throws(()=>board.resumeCheckpoint(id,revision,"s_test"),/Refresh/);
  };
  assert.ok(action("assign",{id:created.id,revision:get().revision,worker:"implementer-2"}).error);
  resume();
  await stopped();
  assert.match(get().result,/unavailable/);
  assert.equal(resumes,0);
  sessionMissing=false;
  await second.workerAccess("s_test","approval-mode",{name:"implementer-1",previous:"auto-approve",mode:"ask"});
  policies.length=0;
  resume();
  await stopped();
  assert.equal(room.snapshot().tasks.at(-1).status,"cancelled");
  assert.equal(resumes,1);
  resume();
  await stopped();
  assert.equal(resumes,2);
  assert.deepEqual(policies,[["ask",true],["ask",true]]);
  assert.equal(starts,1);
  assert.equal(get().milestones[1].evidence,"Tested");
  const {rename}=await import("node:fs/promises");
  await rename(checkout,checkout+"-unavailable");
  resume();
  await stopped();
  assert.match(get().result,/missing/);
  assert.equal(resumes,2);
  assert.equal(starts,1);
  assert.equal(board.workspaceSnapshot().leadActivity.filter(e=>e.tool==="work.complete_milestone").length,2);
});

test("two managed builders resume their own milestones and integrate both parallel subtasks",async t=>{
  const {team,board,execute,room,work}=await fixture(t,true,true);
  const perform=(name,args)=>{const r=execute(name,args);assert.ok(r.item,r.error);return r.item};
  const get=id=>board.snapshot().items.find(item=>item.id===id);
  const parent=perform("create",{title:"Release",criteria:"Merge both files",strategy:"parallel",autoCompleteOnSubtasksDone:true});
  const children=["One","Two"].map(title=>{
    const card=perform("create",{title,criteria:"Verify the file",parentId:parent.id,strategy:"single",role:"implementer"});
    return perform("plan_milestones",{id:card.id,revision:card.revision,milestones:[
      {title:"Draft",criteria:"Write the file",compactAfter:true},{title:"Finish",criteria:"Commit and check",coding:true},
    ]});
  });
  for (const name of ["builder-1","builder-2"])
    await team.workerAccess("s_test","add",{role:"implementer",name,runtime:"claude"});
  children.forEach(({id,revision},i)=>perform("assign",{id,revision,worker:"builder-"+(i+1)}));
  await until(()=>children.every(({id})=>["review","blocked","needs_check"].includes(get(id).status)));
  assert.equal(room.snapshot().tasks.length,2);
  const workspace=team.leadTools().find(group=>group.namespace==="workspace").tools;
  let merged;
  for (const [index,{id}] of children.entries()) {
    const card=get(id);
    assert.equal(card.status,"review",card.result);
    assert.equal(card.assignee,"builder-"+(index+1));
    assert.deepEqual(card.milestones.map(m=>m.evidence),["Drafted "+id+".txt","Checked "+id+".txt"]);
    assert.deepEqual(card.milestones[1].commits,[card.submission.commit]);
    assert.equal(card.milestones[0].compacted,undefined);
    assert.equal(board.workspaceSnapshot().telemetry.byCard[id].implementation,24);
    assert.equal(get(parent.id).status,"running");
    const receipt=await workspace.integrate.execute({id,revision:card.revision},
      {sessionId:"s_test",turnId:"turn",callId:randomUUID(),signal:new AbortController().signal});
    assert.ok(receipt.commit,receipt.error);
    merged=receipt.commit;
    perform("review",{id,revision:get(id).revision,outcome:"accept",note:"Checked the commit"});
  }
  assert.equal(get(parent.id).status,"done");
  assert.equal(board.workspaceSnapshot().leadActivity.filter(e=>e.tool==="work.complete_milestone").length,4);
  for(const {id} of children)
    assert.equal(execFileSync("git",["-C",work,"show",merged+":"+id+".txt"],{encoding:"utf8"}).trim(),"draft for "+id);
});

test("managed builder resumes the same assignment for changes and human sign-off",async t=>{
  const {team,board,execute,room}=await fixture(t,true,true);
  const card=execute("create",{title:"Human sign-off",role:"implementer",criteria:"Review before implementation"}).item;
  assert.ok(execute("assign",{id:card.id,revision:card.revision}).item);
  const get=()=>board.snapshot().items[0];
  const waiting=()=>until(()=>room.snapshot().tasks[0]?.status==="waiting" && get().humanRequest);
  assert.equal((await waiting()).prompt,"Mock 1");
  const {taskId,assignee,revision}=get();
  board.respondAsOperator(card.id,{action:"changes",revision,note:"Larger"});
  assert.equal((await waiting()).prompt,"Mock 2");
  assert.equal(get().taskId,taskId);
  assert.equal(get().assignee,assignee);
  assert.equal(get().submission,undefined);
  assert.throws(()=>board.respondAsOperator(card.id,{action:"approve",revision}));
  board.respondAsOperator(card.id,{action:"approve",revision:get().revision});
  await until(()=>["review","blocked"].includes(get().status));
  assert.equal(get().status,"review",get().result);
  assert.ok(get().submission.commit);
  assert.equal(room.snapshot().tasks.length,1);
  assert.equal(get().taskId,taskId);
});

test("output limits are scoped to the full model ID and inherit profile settings on reset", async t => {
  const { ModelOutputLimits } = await import("../dist/output-limits.js");
  const f = await sandbox(t);
  const model = "vllm/nvidia/nemotron";
  const limits = new ModelOutputLimits(f.root, { [model]: 24000 });
  assert.equal(limits.forModel(model).maxOutputTokensPerCall, 24000);
  assert.equal(limits.forModel("ollama/nvidia/nemotron").maxOutputTokensPerCall, 16384);
  assert.equal(limits.forModel("chatgpt/example"), undefined);
  limits.set(model, 32768);
  for (const value of [0, 1.5, -1, 255489, "8192", undefined]) assert.throws(() => limits.set(model, value));
  assert.throws(() => limits.set("model", 1234));
  assert.throws(() => limits.set("chatgpt/example", 1234));
  assert.equal(new ModelOutputLimits(f.root).forModel(model).maxOutputTokensPerCall, 32768);
  limits.set(model, null);
  assert.equal(limits.forModel(model).maxOutputTokensPerCall, 24000);
});

test("Codex refresh preserves live order, pagination and defaults, with a safe fallback", {skip:process.platform==="win32"},async t=>{
  const { BoardModelSettings }=await import("../dist/board-models.js");
  const f=await sandbox(t);
  await writeFile(join(f.root,"models_cache.json"),JSON.stringify({models:[{slug:"cached"},{slug:"hidden",visibility:"hide"}]}));
  const executable=join(f.root,"codex");
  await writeFile(executable,"#!"+process.execPath+"\n"+[
    'require("readline").createInterface({input:process.stdin}).on("line",line=>{',
    ' const {id,method,params}=JSON.parse(line);',
    ' if(method==="initialized")return;',
    ' if(method==="initialize")return console.log(JSON.stringify({id,result:{}}));',
    ' if(method!=="model/list" || params.includeHidden)process.exit(2);',
    ' const result=params.cursor==="two"?{data:[{id:"gpt-6.2-sol",isDefault:true}]}:',
    ' {data:[{id:"gpt-6.3-astra"},{id:"hidden",hidden:true}],nextCursor:"two"};',
    ' console.log(JSON.stringify({id,result}));',
    '});'
  ].join("\n"),{mode:0o700});
  const settings=new BoardModelSettings({options:{env:{CODEX_HOME:f.root,HOME:f.root,PATH:f.root},paths:{dir:f.root},specs:[]}});
  assert.deepEqual(settings.read().vendors.codex,["cached"]);
  assert.deepEqual(settings.read().vendors.claude,["claude-sonnet-5-5","claude-opus-5-5","claude-fable-5-2","claude-haiku-5-5"]);
  await settings.change({action:"codex-models"});
  assert.deepEqual(settings.read().vendors.codex,["gpt-6.3-astra","gpt-6.2-sol"]);
  assert.equal(settings.read().vendorDefaults.codex,"gpt-6.2-sol");
  await chmod(executable,0o600);
  await assert.rejects(settings.change({action:"codex-models"}),/saved list/);
  assert.equal(settings.read().vendors.codex.length,2);
});

test("per-provider defaults preserve actual model IDs across restarts",async t=>{
  const { modelName,suggestedModel }=await import("../dist/model-catalog.js");
  const { loadProjectEndpoints,providerSpecs }=await import("../dist/providers.js");
  const { BoardModelSettings }=await import("../dist/board-models.js");
  const f=await sandbox(t);
  const env={CODEX_HOME:f.root,OPENAI_API_KEY:"test"};
  const specs=providerSpecs({},env);
  const settings=new BoardModelSettings({options:{paths:{dir:f.root},env,specs}});
  assert.equal(suggestedModel("openai",["text-embedding-3-small","gpt-6.3-astra"]),"gpt-6.3-astra");
  assert.equal(suggestedModel("ollama",["embedding-small","my-local-model"]),"my-local-model");
  assert.equal(suggestedModel("chatgpt",["my-plan-model","other"]),"my-plan-model");
  assert.equal(suggestedModel("azure",["deployment-x"]),"deployment-x");
  assert.equal(modelName("claude-opus-5-5"),"Opus 5.5");
  assert.equal(modelName("claude-fable-5-2"),"Fable 5.2");
  assert.equal(modelName("chatgpt/gpt-6.2-sol"),"GPT-6.2 Sol");
  settings.rememberModel("openai","gpt-6.2-sol");
  const reloaded=providerSpecs({},env);
  loadProjectEndpoints(f.root,reloaded);
  assert.equal(reloaded.find(p=>p.id==="openai").defaultModel,"gpt-6.2-sol");
  assert.equal(settings.read().nativeDefault,"openai/gpt-6.2-sol");
});

test("llama.cpp verifies chat and the selected model before saving a local credential", async t=>{
  const { BoardModelSettings } = await import("../dist/board-models.js");
  const { loadProjectEndpoints } = await import("../dist/providers.js");
  const f=await sandbox(t),key=randomUUID(),stored=[],specs=[];
  const manager=new BoardModelSettings({options:{env:{CODEX_HOME:f.root},specs,paths:{dir:f.root}},
    harness:{setModelProvider:p=>{stored.push(p);}}});
  let good=false;
  t.mock.method(globalThis,"fetch",async(address,options)=>{
    const url=new URL(address);
    assert.equal(url.origin,"http://127.0.0.1:8080");
    assert.equal(options.headers.authorization,"Bearer "+key);
    assert.equal(options.redirect,"error");
    if(url.pathname==="/v1/models")return Response.json({data:[{id:"first"},{id:"chosen"}]});
    assert.equal(url.pathname,"/v1/chat/completions");
    assert.equal(JSON.parse(options.body).model,"chosen");
    return Response.json({choices:good?[{message:{content:"OK"}}]:[]});
  });
  await assert.rejects(manager.discoverLlama("http://remote.example/v1",key),/loopback/);
  await assert.rejects(manager.connectLlama("",key,"unknown"),/currently loaded/);
  await assert.rejects(manager.connectLlama("",key,"chosen"),/chat reply/);
  assert.equal(stored.length,0);
  assert.equal(manager.read().providers.length,0);
  good=true;
  await manager.connectLlama("http://127.0.0.1:8080",key,"chosen");
  assert.equal(stored[0].credentials.apiKey,key);
  const row=manager.read().providers[0];
  assert.equal(row.verified,true);
  assert.equal(row.defaultModel,"chosen");
  assert.equal(manager.read().nativeDefault,"llamacpp/chosen");
  assert.ok(!JSON.stringify(row).includes(key));
  const reloaded=[];
  loadProjectEndpoints(f.root,reloaded);
  assert.equal(reloaded[0].defaultModel,"chosen");
  assert.equal(reloaded[0].baseUrl,"http://127.0.0.1:8080/v1");
  for(const filename of ["provider-defaults.json","provider-endpoints.json","model-catalogs.json"])
    assert.ok(!(await readFile(join(f.root,filename),"utf8")).includes(key));
});

test("an advisory question does not suspend the managed worker or block submission",async t=>{
  const {board,execute,room}=await fixture(t,true,true);
  const card=execute("create",{title:"Advisory preference",role:"implementer",criteria:"Save the result"}).item;
  assert.ok(execute("assign",{id:card.id,revision:card.revision}).item);
  const get=()=>board.snapshot().items[0];
  await until(()=>get().humanRequest?.blocking===false);
  assert.equal(get().humanRequest.defaultAnswer,"Monday");
  await until(()=>["review","blocked"].includes(get().status));
  assert.equal(get().status,"review",get().result);
  assert.ok(get().submission.commit);
  assert.equal(room.snapshot().tasks.length,1);
});

test("bundled artifact-design defaults respect explicit role choices across native and managed agents",async t=>{
  const {work}=await sandbox(t);
  const {managedDesignSkill,roleAssignments,setRoleSkills,skillChoices,skillContext}=await import("../dist/skill-library.js");
  const id="bundled:artifact-design";
  for(const role of ["lead","implementer"]){
    const skill=skillChoices(work,role).find(s=>s.id===id);
    assert.ok(skill.available && skill.assigned && skill.description);
    assert.equal(managedDesignSkill(work,role),skillContext(work,role,[])[id].text);
    setRoleSkills(work,role,[],[id]);
    assert.deepEqual(roleAssignments(work,role),[]);
    assert.equal(managedDesignSkill(work,role),"");
    assert.deepEqual(skillContext(work,role,[]),{});
    assert.ok(skillContext(work,role,[id])[id]);
    setRoleSkills(work,role,[id],[]);
    assert.deepEqual(roleAssignments(work,role),[id]);
  }
  assert.equal(managedDesignSkill(work,"verifier"),"");
});
