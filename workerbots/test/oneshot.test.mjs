import { test } from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { call, cli, jsonLines, plan, sandbox, shell, skipWithoutHost } from "./helpers.mjs";

const opts = { skip: skipWithoutHost, timeout: 120_000 };
const write = (path, content) => call("coding__write_file", { path, content });
const read = (path) => call("coding__read_file", { path });

test("run: with nobody at the terminal, reads run and edits are refused", opts, async (t) => {
  const s = await sandbox(t);
  await writeFile(join(s.work, "hello.txt"), "hi\n");
  const r = await cli(["run", plan([read("hello.txt"), write("new.txt", "x\n")])], { cwd: s.work, env: s.env, input: "" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "Resource fixture finished; inspect actual tool results.\n", "only the agent's words go to standard output");
  assert.match(r.stderr, /● Read hello\.txt\n  └ 1 line/);
  assert.match(r.stderr, /Refused \(nobody to approve\): Write new\.txt \(1 line\)/);
  assert.match(r.stderr, /session [0-9a-f]{8}/);
  assert.equal(existsSync(join(s.work, "new.txt")), false);
});

test("run --format json: one event per line, then the result", opts, async (t) => {
  const s = await sandbox(t);
  const r = await cli(
    ["run", "--approval-mode", "bypass-approvals", "--format", "json", plan([write("a.txt", "one\n"), shell(process.platform === "win32" ? "[Console]::Write((Get-Content -Raw a.txt)); exit 4" : "cat a.txt; exit 4")])],
    { cwd: s.work, env: s.env, input: "" },
  );
  assert.equal(r.code, 0, r.stderr);
  const events = jsonLines(r.stdout);
  assert.deepEqual(events.map((e) => e.type), ["tool_start", "tool_end", "tool_start", "tool_end", "text", "text_end", "result"]);
  assert.deepEqual(events[0].args, { path: "a.txt", content: "one\n" });
  assert.equal(events[2].tool, "run_shell");
  const output = JSON.parse(events[3].output);
  assert.deepEqual([output.exit_code, output.stdout], [4, "one\n"]);
  const result = events.at(-1);
  assert.equal(result.status, "completed");
  assert.match(result.sessionId, /^s_/);
  assert.equal(result.approvalMode, "bypass-approvals");
  assert.equal(result.model, "anthropic/claude-sonnet-5-5");
  assert.equal(await readFile(join(s.work, "a.txt"), "utf8"), "one\n");
});

test("run: with nobody there, a refused approval is recorded and a question does not hold the run up", opts, async (t) => {
  const s = await sandbox(t);
  const ask = call("ask_user", { question: "Which colour?", options: ["red", "blue"] });
  const r = await cli(["run", "--format", "json", plan([write("no.txt", "x"), ask])], { cwd: s.work, env: s.env, input: "" });
  assert.equal(r.code, 0, r.stderr);
  const events = jsonLines(r.stdout);
  const approval = events.find((e) => e.type === "approval");
  assert.deepEqual([approval.tool, approval.decision], ["write_file", "refused"]);
  const refused = events.find((e) => e.type === "tool_end");
  assert.equal(refused.executed, false);
  assert.ok(events.some((e) => e.type === "notice" && /Nobody was there to answer/.test(e.text)));
  assert.equal(events.at(-1).status, "completed");
  assert.equal(existsSync(join(s.work, "no.txt")), false);
  const [entry] = JSON.parse((await cli(["session", "list", "--format", "json"], { cwd: s.work, env: s.env })).stdout);
  assert.equal(entry.autoAnswer, true);
});

test("run -c and -s add a turn to an existing session; --fork continues in a copy", opts, async (t) => {
  const s = await sandbox(t);
  const run = (args, message) => cli(["run", "--approval-mode", "bypass-approvals", "--format", "json", ...args, message], { cwd: s.work, env: s.env, input: "" });
  const sessions = async () => JSON.parse((await cli(["session", "list", "--format", "json"], { cwd: s.work, env: s.env })).stdout);

  const first = jsonLines((await run([], plan([write("a.txt", "1")]))).stdout).at(-1);
  const second = jsonLines((await run(["-c"], plan([write("b.txt", "2")]))).stdout).at(-1);
  assert.equal(second.sessionId, first.sessionId);
  let list = await sessions();
  assert.equal(list.length, 1);
  assert.equal(list[0].turns, 2);

  const byId = jsonLines((await run(["-s", first.sessionId.slice(2, 10)], plan([write("c.txt", "3")]))).stdout).at(-1);
  assert.equal(byId.sessionId, first.sessionId);

  const fork = jsonLines((await run(["-c", "--fork"], plan([write("d.txt", "4")]))).stdout).at(-1);
  assert.notEqual(fork.sessionId, first.sessionId);
  list = await sessions();
  assert.equal(list.length, 2);
  const copy = list.find((x) => x.id === fork.sessionId);
  assert.equal(copy.forkedFrom, first.sessionId);
  assert.equal(list.find((x) => x.id === first.sessionId).turns, 3, "the original is left as it was");
  for (const f of ["a.txt", "b.txt", "c.txt", "d.txt"]) assert.ok(existsSync(join(s.work, f)), f);

  const text = (await cli(["session", "list"], { cwd: s.work, env: s.env })).stdout;
  assert.match(text, new RegExp(`^${fork.sessionId.slice(2, 10)}  `, "m"));
});

test("run reads the message from a pipe, from --prompt and from --prompt-file", opts, async (t) => {
  const s = await sandbox(t);
  const base = ["run", "--approval-mode", "bypass-approvals"];
  const piped = await cli(base, { cwd: s.work, env: s.env, input: plan([write("pipe.txt", "p")]) });
  assert.equal(piped.code, 0, piped.stderr);
  await writeFile(join(s.root, "prompt.txt"), plan([write("file.txt", "f")]));
  const fromFile = await cli([...base, "--prompt-file", join(s.root, "prompt.txt")], { cwd: s.work, env: s.env, input: "" });
  assert.equal(fromFile.code, 0, fromFile.stderr);
  const flag = await cli([...base, "--prompt", plan([write("flag.txt", "g")])], { cwd: s.work, env: s.env, input: "" });
  assert.equal(flag.code, 0, flag.stderr);
  for (const f of ["pipe.txt", "file.txt", "flag.txt"]) assert.ok(existsSync(join(s.work, f)), f);
});

test("--dir works in another folder and keeps its sessions apart", opts, async (t) => {
  const s = await sandbox(t);
  const r = await cli(["run", "--dir", s.work, "--approval-mode", "bypass-approvals", plan([write("there.txt", "x")])], { cwd: s.root, env: s.env, input: "" });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(existsSync(join(s.work, "there.txt")));
  assert.match((await cli(["session", "list"], { cwd: s.root, env: s.env })).stdout, /No saved sessions/);
  assert.doesNotMatch((await cli(["session", "list", "--dir", s.work], { cwd: s.root, env: s.env })).stdout, /No saved sessions/);
});

test("mistakes on the command line exit with code 2 and say what to do", { skip: skipWithoutHost, timeout: 60_000 }, async (t) => {
  const s = await sandbox(t);
  const bad = async (args, pattern, env = s.env) => {
    const r = await cli(args, { cwd: s.work, env, input: "" });
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, pattern);
  };
  await bad(["run"], /The message is empty|Give a message/);
  await bad(["run", "--approval-mode", "yolo", "x"], /Unknown approval mode "yolo"/);
  await bad(["run", "-c", "x"], /no session to continue/);
  await bad(["run", "-s", "nope", "x"], /No session "nope"/);
  await bad(["run", "--fork", "x"], /--fork needs -c or -s/);
  await bad(["run", "-m", "nope/x", "x"], /Unknown provider "nope"/);
  await bad(["run", "-m", "openai/gpt", "x"], /No key for OpenAI/);
  await bad(["run", "--format", "xml", "x"], /--format must be/);
  await bad(["--format", "json"], /belong to `owteams-cli run`/);
  await bad(["run", "--bogus"], /Unknown option/);
  await bad(["run", "--dir", join(s.root, "missing"), "x"], /is not a folder/);
  const { ANTHROPIC_API_KEY: _key, ...noKey } = s.env;
  await bad(["run", "x"], /No model key found/, noKey);
});

test("a session keeps its model and mode unless you fork it", opts, async (t) => {
  const s = await sandbox(t);
  const first = await cli(["run", "--approval-mode", "bypass-approvals", plan([write("a.txt", "1")])], { cwd: s.work, env: s.env, input: "" });
  assert.equal(first.code, 0, first.stderr);
  const model = await cli(["run", "-c", "-m", "anthropic/claude-haiku-5-5", "x"], { cwd: s.work, env: s.env, input: "" });
  assert.equal(model.code, 2);
  assert.match(model.stderr, /Add --fork to continue in a copy with anthropic\/claude-haiku-5-5/);
  const mode = await cli(["run", "-c", "--approval-mode", "ask", "x"], { cwd: s.work, env: s.env, input: "" });
  assert.equal(mode.code, 2);
  const forked = await cli(["run", "-c", "--fork", "-m", "anthropic/claude-haiku-5-5", "--format", "json", plan([write("b.txt", "2")])], { cwd: s.work, env: s.env, input: "" });
  assert.equal(forked.code, 0, forked.stderr);
  assert.equal(jsonLines(forked.stdout).at(-1).model, "anthropic/claude-haiku-5-5");
});

test("a second OpenWorker in the same folder is turned away plainly", opts, async (t) => {
  const s = await sandbox(t);
  let second;
  const first = cli(["run", "--approval-mode", "bypass-approvals", plan([shell("sleep 4")])], {
    cwd: s.work,
    env: s.env,
    input: "",
    onStderr: (text) => {
      if (!second && text.includes("$ sleep 4")) second = cli(["run", "x"], { cwd: s.work, env: s.env, input: "" });
    },
  });
  const a = await first;
  assert.equal(a.code, 0, a.stderr);
  const b = await second;
  assert.equal(b.code, 2);
  assert.match(b.stderr, /already running in this project \(process \d+\)/);
  // Once the first one has gone, the folder is free again.
  const third = await cli(["run", "--approval-mode", "bypass-approvals", plan([write("free.txt", "x")])], { cwd: s.work, env: s.env, input: "" });
  assert.equal(third.code, 0, third.stderr);
});

test("Ctrl-C stops the run, kills the command and exits with 130", { ...opts, skip: opts.skip || (process.platform === "win32" && "Requires a Unix SIGINT") }, async (t) => {
  const s = await sandbox(t);
  const r = await cli(["run", "--approval-mode", "bypass-approvals", plan([shell("sleep 30; echo late > late.txt")])], {
    cwd: s.work,
    env: s.env,
    input: "",
    onStderr: (text, child) => {
      if (text.includes("$ sleep 30") && !child.signalled) {
        child.signalled = true;
        setTimeout(() => child.kill("SIGINT"), 300);
      }
    },
  });
  assert.equal(r.code, 130, r.stderr);
  assert.match(r.stderr, /Stopped\./);
  assert.equal(existsSync(join(s.work, "late.txt")), false);
});

test("help, version, providers and models need no runtime", { timeout: 30_000 }, async (t) => {
  const s = await sandbox(t);
  const env = { ...s.env, OPENWORKER_EXECUTABLE: "/nonexistent" };
  const help = await cli(["--help"], { cwd: s.work, env });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /owteams-cli run \[options\] \[message\]/);
  assert.match((await cli(["--version"], { cwd: s.work, env })).stdout, /^owteams-cli \d+\.\d+\.\d+/);
  const providers = await cli(["providers"], { cwd: s.work, env });
  assert.match(providers.stdout, /anthropic\s+ready/);
  assert.match(providers.stdout, /openai\s+no key \(set OPENAI_API_KEY\)/);
  assert.doesNotMatch(providers.stdout + providers.stderr, /test-not-a-real-key/, "a key is never printed");
  const joinCommand = await cli(["join", "fixture-enrollment-link"], { cwd: s.work, env });
  assert.equal(joinCommand.code, 2);
  assert.match(joinCommand.stderr, /Python command `openworker join`/);
  assert.doesNotMatch(joinCommand.stderr + joinCommand.stdout, /fixture-enrollment-link/);
  const models = await cli(["models", "nope"], { cwd: s.work, env });
  assert.equal(models.code, 2);
});

test("keys can come from an env file", opts, async (t) => {
  const s = await sandbox(t);
  const { ANTHROPIC_API_KEY: _key, ...env } = s.env;
  const file = join(s.root, "model.env");
  await writeFile(file, "ANTHROPIC_API_KEY=from-file\n");
  const r = await cli(["run", "--env-file", file, "--approval-mode", "bypass-approvals", plan([write("k.txt", "x")])], { cwd: s.work, env, input: "" });
  assert.equal(r.code, 0, r.stderr);
  await writeFile(join(s.home, "env"), "ANTHROPIC_API_KEY=from-home\n");
  assert.match((await cli(["providers"], { cwd: s.work, env })).stdout, /anthropic\s+ready/);
});

test("run attaches a local UTF-8 file through the SDK", opts, async (t) => {
  const s = await sandbox(t);
  const file = join(s.root, "notes.txt");
  await writeFile(file, "A note for the agent.\n");
  let request;
  const server = createServer(async (incoming, response) => {
    const parts = [];
    for await (const part of incoming) parts.push(part);
    request = Buffer.concat(parts).toString();
    const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Reviewed." }] }];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output } }) + "\n\n");
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1").once("listening", resolve).once("error", reject));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const env = {
    ...s.env, OPENWORKER_CLI_SCRIPTED: "", OPENAI_API_KEY: "fixture-key-not-real",
    OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
  };
  const result = await cli(["run", "-m", "openai/fixture", "--format", "json", "-f", file, "Review the attachment."], {
    cwd: s.work, env, input: "",
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(request, /A note for the agent/);
  assert.match(result.stdout, /Reviewed/);
});

test("project MCP configuration adds, exposes and removes an explicit tool", {
  ...opts, timeout: process.platform === "darwin" ? 180_000 : opts.timeout,
}, async (t) => {
  const s = await sandbox(t);
  const fixture = join(s.root, "mcp.cjs");
  await writeFile(fixture, [
    "const rl = require('node:readline').createInterface({input:process.stdin});",
    "rl.on('line', line => {",
    " const {id, method} = JSON.parse(line); if (id === undefined) return;",
    " const result = method === 'initialize' ? {protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}",
    " : method === 'tools/list' ? {tools:[{name:'ping',description:'Returns pong',inputSchema:{type:'object'}}]}",
    " : {content:[{type:'text',text:'pong'}]};",
    " console.log(JSON.stringify({jsonrpc:'2.0',id,result})); });",
  ].join("\n"));
  const run = (args) => cli(args, { cwd: s.work, env: s.env, input: "" });
  const added = await run(["mcp", "add", "extras", "stdio", process.execPath, "--tool", "ping", "--", fixture]);
  assert.equal(added.code, 0, added.stderr);
  assert.match((await run(["mcp", "list"])).stdout, /extras\s+stdio\s+ping/);
  const prompt = plan([call("extras__ping", {})]);
  const result = await run(["run", "--approval-mode", "bypass-approvals", "--format", "json", prompt]);
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.ok(jsonLines(result.stdout).some((e) => e.type === "tool_end" && e.output.includes("pong")), result.stdout);
  assert.equal((await run(["mcp", "remove", "extras"])).code, 0);
  const resume = await run(["run", "-c", "Next turn"]);
  assert.equal(resume.code, 2);
  assert.match(resume.stderr, /MCP tools changed/);
});
