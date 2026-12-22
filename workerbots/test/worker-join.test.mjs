import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { privateBoard, cli, sandbox, skipWithoutHost, until } from "./helpers.mjs";
import { workerAccessMs } from "../dist/invited-worker.js";

for (const pairedBuilder of [false,true]) test(pairedBuilder ? "paired Implementer and token Verifier complete separate process assignments" :
  "two CLI processes share a named worker across assignments and renew an expired connection", {
  skip: skipWithoutHost || (process.platform === "win32" && "Requires Unix SIGSTOP and SIGCONT"),
  timeout: 210_000,
}, async (t) => {
  const fixture = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", fixture.work, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet");
  await writeFile(join(fixture.work, "proof.txt"), "before\n");
  git("add", "proof.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "Starting checkout");
  const base = git("rev-parse", "HEAD");
  const starts = {};
  const leadUpdates = new Set();
  let assignmentsQueued = false;
  let secondStarted;
  let releaseSecond;
  const secondWaiting = new Promise(resolve => { secondStarted = resolve; });
  const secondHeld = new Promise(resolve => { releaseSecond = resolve; });
  let sourceCommit;
  let providerError;
  const model = createServer(async (req, response) => {
    try {
      const buffers = [];
      for await (const buffer of req) buffers.push(buffer);
      const payload = JSON.parse(Buffer.concat(buffers));
      const say = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
      if (payload.text?.format?.name === "action_verdict") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        return response.end("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed",
          output: [say(JSON.stringify({ verdict: "allow", reason: "The tool call belongs to the worker claim fixture." }))],
        } }) + "\n\n");
      }
      const input = payload.input;
      const output = input.filter(item => item.type === "function_call_output").at(-1);
      const raw = output && JSON.parse(output.output);
      const prior = raw?.structuredContent ?? (raw?.content?.[0]?.text ? JSON.parse(raw.content[0].text) : raw);
      assert.equal(prior?.error, undefined, prior?.error);
      const users = input.filter(item => item.role === "user").map(item => JSON.stringify(item.content));
      const isLead = payload.tools.some(tool => tool.name === "team__spawn");
      if (isLead) for (const card of ["work-2", "work-3"]) {
        if (users.some(text => text.includes(card + " is ready for review"))) leadUpdates.add(card);
      }
      // Retained skills can precede the delegated assignment in user-role messages.
      const workerCard = /Work board assignment (work-\d+)/.exec(users.join("\n"))?.[1];
      // A batched "worker joined" notice can become the last user-role
      // message between tool calls. Finish the scripted assignment exactly once.
      const assigning = isLead && !assignmentsQueued && users.some(text => text.includes("Assign the fixture"));
      const role = isLead ? (assigning ? "assignment" : "lead") : workerCard;
      assert(role);
      const step = starts[role] ?? 0;
      starts[role] = step + 1;
      const call = (name, args) => ({ type: "function_call", call_id: `${role}-${step}`, name, arguments: JSON.stringify(args) });
      let reply;
      if (role === "lead") {
        reply = say("Lead is ready.");
      } else if (role === "assignment") {
        const steps = [
          () => call("workspace__prepare", {}),
          ...pairedBuilder ? [] : [() => call("team__spawn", { name: "builder", preset: "implementer" })],
          () => call("work__create", { title: "Fixture implementation", criteria: "Commit the proof file." }),
          () => call("work__verify", { source: "work-1", title: "First verification", criteria: "Check the submitted commit and proof file." }),
          () => call("work__verify", { source: "work-1", title: "Second verification", criteria: "Check the submitted commit independently again." }),
          () => call("work__assign", { id: "work-1", revision: 1, worker: "builder" }),
          () => call("work__assign", { id: "work-2", revision: 1, worker: "qa-verifier" }),
          () => call("work__assign", { id: "work-3", revision: 1, worker: "qa-verifier" }),
          () => say("Fixture assignments queued."),
        ];
        reply = steps[step]();
        if (reply.type === "message") assignmentsQueued = true;
      } else if (role === "work-1") {
        const steps = [
          () => call("coding__write_file", { path: "proof.txt", content: "verified fixture\n" }),
          () => call("coding__run_shell", { command: "git add proof.txt && git -c user.name=Fixture -c user.email=fixture@localhost commit -qm proof" }),
          () => call("workspace__submit", {}),
          () => {
            sourceCommit = prior.submission.commit;
            return call("work__report", { id: role, revision: prior.item.revision, outcome: "review", evidence: "Submitted " + sourceCommit });
          },
          () => say("Implementation submitted."),
        ];
        assert(steps[step], "The implementation ran twice");
        reply = steps[step]();
      } else {
        const steps = [
          () => call("work__get", { id: role }),
          async () => {
            assert.equal(prior.item.verification.commit, sourceCommit);
            if (role === "work-3") {
              secondStarted();
              await secondHeld;
            }
            return call("coding__git_log", { limit: 1 });
          },
          () => {
            assert.match(prior.text, new RegExp("^" + sourceCommit));
            return call("coding__read_file", { path: "proof.txt" });
          },
          () => {
            assert.match(JSON.stringify(prior), /verified fixture/);
            return call("work__get", { id: role });
          },
          () => call("work__report", { id: role, revision: prior.item.revision, outcome: "review", evidence: "Verified " + sourceCommit }),
          () => say("Verified the assigned commit."),
        ];
        assert(steps[step], "The verification ran twice");
        reply = await steps[step]();
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (reply.type === "message")
        response.write("data: " + JSON.stringify({ type: "response.output_text.delta", delta: reply.content[0].text }) + "\n\n");
      response.end("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", usage: {input_tokens:100, output_tokens:10, input_tokens_details:{cached_tokens:20}}, output: [reply] } }) + "\n\n");
    } catch (error) {
      providerError = error;
      response.writeHead(500).end();
    }
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const env = { ...fixture.env, OPENWORKER_CLI_SCRIPTED: "", ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "fixture-key-only", OPENAI_BASE_URL: "http://127.0.0.1:" + model.address().port + "/v1" };
  const options = { cwd: fixture.work, env };
  let aOutput = "";
  let bOutput = "";
  let errors = "";
  const a = cli(["--board", "--approval-mode", "bypass-approvals", "-m", "openai/fixture"], {
    ...options, onStdout: value => { aOutput = value; }, onStderr: value => { errors = value; },
  });
  t.after(() => {
    releaseSecond();
    a.child.kill();
    model.closeAllConnections();
    model.close();
  });
  const check = (fn, ms = 70_000) => until(async () => {
    if (providerError) throw providerError;
    assert.equal(a.child.exitCode, null, errors);
    return await fn();
  }, ms);
  a.child.stdin.write("/ui\nStart the Board.\n");
  const url = await check(() => /Mailroom · (http:\/\/127\.0\.0\.1:\d+\/[^/]+\/)/.exec(aOutput)?.[1]);
  const snapshot = async () => (await fetch(url + "snapshot.json")).json();
  await check(async () => (await snapshot()).sessionTrace.turns.some(turn => turn.status === "completed"));
  let invite;
  if (pairedBuilder) {
    const key=(await check(()=>privateBoard(aOutput))).key;
    const owner=async(action,args={})=>{
      const res=await fetch(url+"api/worker-access",{method:"POST",headers:{origin:new URL(url).origin,
        "content-type":"application/json","x-openworker-write":key},body:JSON.stringify({action,...args})});
      const result=await res.json();assert.equal(res.status,200,result.error);return result;
    };
    const {url:address}=await owner("start");
    const builderHome=join(fixture.root,"builder-home");
    await mkdir(builderHome);
    let terminal="",builderOutput="";
    const builder=cli(["worker","pair",address,"builder","--approval-mode","bypass-approvals","-m","openai/fixture"],{
      ...options,env:{...env,OPENWORKER_CLI_HOME:builderHome},onStderr:text=>terminal=text,onStdout:text=>builderOutput=text});
    t.after(()=>builder.child.kill());
    const code=await check(()=>/Team pairing code · (\d{6})/.exec(terminal)?.[1]);
    assert.deepEqual(await owner("inspect",{code}),{name:"builder",runtime:"OpenWorker"});
    await owner("accept",{code,role:"implementer"});
    await check(()=>builderOutput.includes("Connected as builder"));
    await owner("stop");
    invite=(await owner("invite",{name:"qa-verifier",role:"verifier"})).token;
  } else {
    a.child.stdin.write("/board invite qa-verifier --ttl 180\n");
    invite = await check(() => /http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\/worker#[A-Za-z0-9_-]{43}/.exec(aOutput)?.[0]);
  }
  const homeB = join(fixture.root, "worker-home");
  await mkdir(homeB);
  const workerCommand = ["worker", "join", "--approval-mode", "bypass-approvals", "-m", "openai/fixture"];
  const b = cli(workerCommand, { ...options, env: { ...env, OPENWORKER_CLI_HOME: homeB }, input: invite + "\n",
    onStdout: value => { bOutput = value; } });
  t.after(() => { b.child.kill("SIGCONT"); b.child.kill(); });
  await check(() => bOutput.includes("Connected as qa-verifier"));
  const joined=(await snapshot()).workBoard.members["qa-verifier"];
  assert.equal(joined.online,true);
  assert.equal(joined.runtime,"openworker");
  assert.equal(joined.model,"openai/fixture");
  a.child.stdin.write("Assign the fixture.\n");
  // The first verification cannot start until the builder submits. Give
  // each process its own progress check within the existing test deadline.
  await check(() => sourceCommit);
  await check(() => bOutput.includes("Assignment task-2 · completed"));
  await Promise.race([secondWaiting, check(() => starts["work-3"] >= 2)]);
  const outsiderHome = join(fixture.root, "outsider-home");
  assert(b.child.kill("SIGSTOP"));
  try {
    await delay(workerAccessMs + 750);
    const waiting = await check(async () => (await snapshot()).tasks.find(task => task.id === "task-3" && task.status === "waiting"), 6000);
    assert.equal(waiting.status, "waiting");
    assert.match(waiting.detail, /reconnect/);
    const duplicate = await cli(workerCommand, { ...options, env: { ...env, OPENWORKER_CLI_HOME: outsiderHome }, input: invite + "\n" });
    assert.equal(duplicate.code, 2, duplicate.stderr);
    assert.match(duplicate.stderr, /different client already owns/);
  } finally { b.child.kill("SIGCONT"); }
  const reconnected = await check(async () => (await snapshot()).tasks.find(task => task.id === "task-3")?.trace
    ?.find(event => event.label === "Worker connection renewed"));
  assert.equal(reconnected.detail, "Resumed the current claim");
  releaseSecond();

  const finished = await check(async () => {
    const state = await snapshot();
    return state.workBoard?.items.length === 3 && state.workBoard.items.every(item => item.status === "review") && state;
  });
  assert.equal(finished.tasks.length, 3);
  assert.equal(starts["work-2"], 6);
  assert.equal(starts["work-3"], 6);
  await check(() => leadUpdates.size === 2);
  for (const card of finished.workBoard.items.slice(1)) {
    assert.equal(card.assignee, "qa-verifier");
    assert.equal(card.verification.commit, sourceCommit);
    assert.equal(card.report.evidence, "Verified " + sourceCommit);
  }
  const journal=finished.workBoard.telemetry;
  const reviewed=journal.attempts.filter(row=>row.sourceCard==="work-1");
  assert.equal(reviewed.length,2);
  assert.deepEqual(reviewed.map(a=>[a.agent,a.observations,a.input,a.output,a.cached]),[
    ["qa-verifier",6,600,60,120],["qa-verifier",6,600,60,120],
  ]);
  assert.deepEqual(journal.byCard["work-1"],{implementation:550,review:1320,measured:17,partial:false});
  assert.equal(journal.byCard["work-2"].review,660);
  assert.equal(journal.totals.tokens-journal.totals.coordination,1870);
  assert.equal((bOutput.match(/Working on task-3/g) ?? []).length, 1);
  assert.equal(git("rev-parse", "HEAD"), base);
  assert.equal(await readFile(join(fixture.work, "proof.txt"), "utf8"), "before\n");
  const credential = invite.split("#")[1];
  assert(!bOutput.includes(credential));
  assert(!JSON.stringify(finished).includes(credential));
  assert.equal((await readdir(join(homeB, "projects"))).length, 1);
  a.child.stdin.write("/board revoke qa-verifier\n");
  const stopped = await b;
  assert.equal(stopped.code, 2, stopped.stdout + stopped.stderr);
  assert.match(stopped.stderr, /expired or was revoked/);
  a.child.stdin.end("/exit\n");
  assert.equal((await a).code, 0, errors);
  // Reopen the persisted lead session in a new OS process, with no additional model turns.
  let reopenedOutput="",reopenErrors="";
  const resumed=cli(["-c"],{...options,onStdout:text=>{reopenedOutput=text;},onStderr:text=>{reopenErrors=text;}});
  t.after(()=>resumed.child.kill());
  resumed.child.stdin.write("/board\n");
  const reopenedUrl=await until(()=>{assert.equal(resumed.child.exitCode,null,reopenErrors);return privateBoard(reopenedOutput)?.base;},45000).catch(err=>{throw Error(String(err)+" "+reopenErrors+" "+reopenedOutput.slice(-700));});
  const restored=(await (await fetch(reopenedUrl+"snapshot.json")).json()).workBoard.telemetry;
  assert.deepEqual(restored.attempts,journal.attempts);
  assert.deepEqual(restored.byCard,journal.byCard);
  assert.equal(restored.totals.tokens-restored.totals.coordination,1870);
  resumed.child.stdin.end("/exit\n");
  assert.equal((await resumed).code,0);

});

test("a local lead starts its selected runtime and blocks a clean exit without a Board report", {
  skip: skipWithoutHost || (process.platform === "win32" && "Requires an executable fixture with a shebang"),
  timeout: 45_000,
}, async (t) => {
  const { plan, call } = await import("./helpers.mjs");
  const fixture = await sandbox(t);
  const git = (...args) => execFileSync("git", ["-C", fixture.work, ...args]);
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-qm", "seed");
  const bin = join(fixture.root, "bin");
  await mkdir(bin);
  const leadEnv = join(fixture.root, "lead.env");
  await writeFile(leadEnv, "OPENAI_API_KEY=synthetic-lead-only\n");
  await writeFile(join(bin, "codex"), '#!/usr/bin/env node\nif (process.env.OPENAI_API_KEY) process.exit(3);\nconsole.log(JSON.stringify({type:"turn.completed"}));\n', { mode: 0o755 });
  let output = "";
  const lead = cli(["--board", "--env-file", leadEnv, "--worker-runtime", "codex", "--approval-mode", "bypass-approvals"], {
    cwd: fixture.work, env: { ...fixture.env, PATH: bin + ":" + fixture.env.PATH },
    onStdout: value => { output = value; },
  });
  t.after(() => lead.child.kill());
  lead.child.stdin.write("/ui\n" + plan([
    call("team__spawn", { name: "auditor", role: "Release auditor", system_prompt: "Check the release evidence.", runtime: "codex" }),
    call("work__create", { title: "Inspect seed", criteria: "Report the commit." }),
    call("work__assign", { id: "work-1", revision: 1, worker: "auditor" }),
  ]) + "\n");
  const url = await until(() => /Mailroom · (http:\/\/127\.0\.0\.1:\d+\/[^/]+\/)/.exec(output)?.[1]);
  const snapshot = await until(async () => {
    const value = await (await fetch(url + "snapshot.json")).json();
    return value.workBoard?.items[0]?.status === "blocked" && value;
  });
  assert.equal(snapshot.workBoard.roles.auditor, "Release auditor");
  assert.match(snapshot.workBoard.items[0].result, /without a Board report/);
  assert(snapshot.tasks[0].trace.some(event => event.label === "Started codex"));
  lead.child.stdin.end("/exit\n");
  assert.equal((await lead).code, 0);
});

test("mode=team accepts an MCP invitation before the first model turn", { skip: skipWithoutHost }, async t => {
  const fixture = await sandbox(t);
  execFileSync("git", ["init", "-q", fixture.work]);
  execFileSync("git", ["-C", fixture.work, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
    "commit", "--allow-empty", "-qm", "seed"]);
  const result = await cli(["mode=team"], { cwd: fixture.work, env: fixture.env,
    input: "/invite-token alex --role qa-specialist --ttl 2m\n/exit\n" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /MCP URL · http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\/worker\/mcp/);
  assert.match(result.stdout, /Bearer token · [A-Za-z0-9_-]{43}/);
});
