// Tests against a real model. They cost a little and need a key:
//   OW_CLI_LIVE_ENV_FILE=/path/to/model.env npm run test:live
// or set ANTHROPIC_API_KEY. OW_CLI_LIVE_MODEL picks the model (default anthropic/claude-haiku-5-5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI, cli, here, jsonLines } from "./helpers.mjs";

const envFile = process.env.OW_CLI_LIVE_ENV_FILE;
const MODEL = process.env.OW_CLI_LIVE_MODEL ?? "anthropic/claude-haiku-5-5";
const skip = envFile || process.env.ANTHROPIC_API_KEY ? false : "Set OW_CLI_LIVE_ENV_FILE or ANTHROPIC_API_KEY to run the live tests";
const opts = { skip, timeout: 300_000 };
const keyArgs = envFile ? ["--env-file", envFile] : [];

async function project(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ow-cli-live-")));
  const work = join(root, "work");
  await mkdir(work);
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await writeFile(join(work, name), text);
  const env = { ...process.env, OPENWORKER_CLI_HOME: join(root, "home"), NO_COLOR: "1" };
  delete env.OPENWORKER_CLI_SCRIPTED;
  // Set by this test runner. A nested `node --test`, ours or the agent's, misreports with it.
  delete env.NODE_TEST_CONTEXT;
  return { root, work, env };
}
const run = (p, args, message) => cli(["run", ...keyArgs, "-m", MODEL, ...args, message], { cwd: p.work, env: p.env, input: "" });

const BUGGY = {
  "package.json": '{"type":"module","scripts":{"test":"node --test"}}\n',
  "calc.js": "export function add(a, b) {\n  return a - b;\n}\n\nexport function multiply(a, b) {\n  return a * b;\n}\n",
  "calc.test.js":
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add, multiply } from "./calc.js";\n\ntest("add", () => assert.equal(add(2, 3), 5));\ntest("multiply", () => assert.equal(multiply(2, 3), 6));\n',
};
const testsPass = (dir) => {
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  try {
    execFileSync(process.execPath, ["--test"], { cwd: dir, stdio: "ignore", env });
    return true;
  } catch {
    return false;
  }
};

test("live: one run finds and fixes a failing test, and the next run remembers it", opts, async (t) => {
  const p = await project(t, BUGGY);
  assert.equal(testsPass(p.work), false);
  const r = await run(p, ["--approval-mode", "bypass-approvals", "--format", "json"], "The test in calc.test.js fails. Find the bug, fix it, and run the tests to confirm.");
  assert.equal(r.code, 0, r.stderr);
  const events = jsonLines(r.stdout);
  const result = events.at(-1);
  assert.equal(result.status, "completed");
  assert.ok(result.usage.inputTokens > 0 && result.usage.outputTokens > 0, "token counts are reported");
  const tools = events.filter((e) => e.type === "tool_start").map((e) => e.tool);
  assert.ok(tools.includes("read_file"), tools.join(","));
  assert.ok(tools.some((x) => ["edit_file", "write_file", "apply_patch"].includes(x)), tools.join(","));
  assert.ok(tools.includes("run_shell"), "it ran the tests: " + tools.join(","));
  assert.ok(events.some((e) => e.type === "text"), "the answer streamed");
  assert.match(await readFile(join(p.work, "calc.js"), "utf8"), /a \+ b/);
  assert.ok(testsPass(p.work), "the project's tests pass afterwards");

  const again = await run(p, ["-c"], "Which file did you change? Answer with the file name only.");
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /calc\.js/);
});

test("live: the project's AGENTS.md is followed", opts, async (t) => {
  const p = await project(t, { "AGENTS.md": "House rule: end every reply with the exact word PINEAPPLE on its own line.\n" });
  const r = await run(p, [], "Say hello in five words or fewer.");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /PINEAPPLE/);
});

test("live: with nobody there, an edit is refused and the file is not written", opts, async (t) => {
  const p = await project(t, {});
  const r = await run(p, ["--format", "json"], "Create a file named notes.txt containing the word hello. If you are not allowed to, say so and stop.");
  assert.equal(r.code, 0, r.stderr);
  const events = jsonLines(r.stdout);
  assert.ok(events.some((e) => e.type === "approval" && e.decision === "refused"));
  assert.equal(existsSync(join(p.work, "notes.txt")), false);
});

test("live: auto-approve lets a reviewer model allow a routine edit", opts, async (t) => {
  const p = await project(t, {});
  const r = await run(p, ["--approval-mode", "auto-approve", "--format", "json"], "Create a file named notes.txt containing the single word hello.");
  assert.equal(r.code, 0, r.stderr);
  const events = jsonLines(r.stdout);
  const decision = events.find((e) => e.type === "decision");
  assert.ok(decision, "a reviewer decision was recorded: " + events.map((e) => e.type).join(","));
  assert.deepEqual([decision.origin, decision.verdict], ["reviewer", "allow"]);
  assert.match(await readFile(join(p.work, "notes.txt"), "utf8"), /hello/);
});

test("live: an interactive session in a real terminal, with an approval", { ...opts, skip: skip || (process.platform === "win32" ? "Needs a Unix terminal" : false) }, async (t) => {
  const p = await project(t, {});
  const steps = [
    { expect: "› $", send: "Create a file named hi.txt containing the word hi. Then stop.\r" },
    { expect: "› 1. Allow once", send: "y\r", timeout: 120 },
    { expect: "\\ds\\s+› $", send: "/exit\r", timeout: 120 },
  ];
  const screen = await new Promise((resolve, reject) =>
    execFile("python3", [join(here, "pty_drive.py"), JSON.stringify(steps), process.execPath, CLI, "solo", ...keyArgs, "-m", MODEL], { cwd: p.work, env: { ...p.env, NO_COLOR: "" }, maxBuffer: 8 * 1024 * 1024 }, (e, out) =>
      e ? reject(e) : resolve(out),
    ),
  );
  assert.match(screen, /\[pty\] ok, exit status 0/, screen.slice(-600));
  assert.match(screen, /Allow this\? Write hi\.txt/);
  assert.match(await readFile(join(p.work, "hi.txt"), "utf8"), /hi/);
});
