// Live, opt-in smoke test. Uses the selected installed CLIs and their normal provider accounts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {loadConfig} from "../dist/config.js";
import { CliTeam } from "../dist/team.js";
import { GitTeam, gitRepository } from "../dist/git-team.js";
import { isWorkerRuntime } from "../dist/external-worker.js";

const [builder = "claude", reviewer = "codex"] = process.argv.slice(2);
assert(isWorkerRuntime(builder) && isWorkerRuntime(reviewer), "Choose claude, codex or opencode for each role.");
const root = await realpath(await mkdtemp(join(tmpdir(), "openworker-local-team-")));
console.log("Proof directory", root);
const project = join(root, "project");
const state = join(root, "board");
await mkdir(project);
await mkdir(state);
const git = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" }).trim();
git("init", "-q");
git("config", "user.name", "OpenWorker Fixture");
git("config", "user.email", "fixture@localhost");
await writeFile(join(project, "clamp.cjs"), "exports.clamp = (n, low, high) => Math.min(high, n);\n");
await writeFile(join(project, "clamp.test.cjs"), `const assert = require('node:assert/strict');
const test = require('node:test');
const {clamp} = require('./clamp.cjs');
for (const [input, expected] of [[-1,0],[5,5],[12,10]]) {
  test('clamp ' + input, () => assert.equal(clamp(input, 0, 10), expected));
}
`);
// Explicit project-level permissions for this synthetic task alone.
process.env.OPENWORKER_CLAUDE_SETTINGS = join(root, "claude-settings.json");
await writeFile(process.env.OPENWORKER_CLAUDE_SETTINGS, JSON.stringify({ permissions: { allow: [
  `Edit(/${project}/.openworker/worktrees/*/clamp.cjs)`, `Write(/${project}/.openworker/worktrees/*/clamp.cjs)`, "Bash(node --test clamp.test.cjs)", "Bash(git add clamp.cjs)", "Bash(git commit -m fix-clamp)",
] } }));
git("add", ".");
git("commit", "-qm", "Add failing clamp boundary test");
const repo = await gitRepository(project);
const work = new GitTeam(repo, state);
const ref = work.newSession();
await work.lead(ref);
const models = { claude: "sonnet", codex: process.env.OPENWORKER_CODEX_MODEL ?? "gpt-5.6-sol", opencode: process.env.OPENWORKER_PROBE_OPENCODE_MODEL ?? "opencode/deepseek-v4.1-flash-free" };
await writeFile(join(state, "config.json"), JSON.stringify({ workerRoles: {
  researcher: { runtime: reviewer, model: models[reviewer] },
  implementer: { runtime: builder, model: models[builder] },
  verifier: { runtime: reviewer, model: models[reviewer] },
} }));
const roles = loadConfig(state).workerRoles;
const team = new CliTeam([], state, {}, work, () => { throw new Error("Unexpected native worker"); },
  true, {}, Object.values(roles).map(role => role.runtime), process.env, roles);
const room = team.createRoom({ mode: "ask", model: { provider: "fixture", name: "fixture" } });
const sessionId = "s_proof";
team.bindLead(sessionId, room, ref);
const board = team.board(room);
const lead = { role: "lead" };
const context = () => ({ sessionId, turnId: "proof", callId: randomUUID(), signal: new AbortController().signal });
const [, workspace] = team.leadTools();
function boardCall(method, args) {
  const result = board.execute(lead, method, args, context());
  assert(!result.error, result.error);
  return result.item;
}
async function waitForReview(id) {
  const deadline = Date.now() + 240_000;
  let previous = "";
  while (Date.now() < deadline) {
    const item = board.snapshot().items.find(item => item.id === id);
    const task = room.snapshot().tasks.find(task => task.id === item.taskId);
    const label = task?.trace?.at(-1)?.label ?? item.status;
    if (previous !== label) console.log(id, label);
    previous = label;
    if (item.status === "review") return item;
    if (["blocked", "needs_check", "cancelled"].includes(item.status)) throw new Error(item.report?.evidence ?? item.result ?? item.status);
    await delay(500);
  }
  throw new Error("Timed out waiting for " + id);
}
try {
  const research = boardCall("create", { role: "researcher", title: "Triage a lower-bound regression", criteria: "Run node --test clamp.test.cjs, report the failing case and cause. Preserve files." });
  boardCall("assign", { id: research.id, revision: research.revision });
  const findings = await waitForReview(research.id);
  boardCall("review", { id: research.id, revision: findings.revision, outcome: "accept", note: findings.report.evidence.slice(0, 1000) });
  const source = boardCall("create", { role: "implementer", dependencies: [research.id], title: "Fix clamp lower bound", criteria: "Fix only clamp.cjs, run node --test clamp.test.cjs (3 cases), git add clamp.cjs and git commit -m fix-clamp, submit and report." });
  const verification = boardCall("verify", { role: "verifier", source: source.id, title: "Independently verify clamp", criteria: "Read clamp.cjs, run node --test clamp.test.cjs, report the observed test count, result and exact HEAD. Preserve all files." });
  boardCall("assign", { id: source.id, revision: source.revision });
  boardCall("assign", { id: verification.id, revision: verification.revision });
  const implemented = await waitForReview(source.id);
  const verified = await waitForReview(verification.id);
  assert.equal(verified.verification.commit, implemented.submission.commit);
  console.log("Verifier evidence", verified.report.evidence);
  boardCall("review", { id: verification.id, revision: verified.revision, outcome: "accept", note: "Independent verification returned." });
  const integrated = await workspace.tools.integrate.execute({ id: source.id, revision: implemented.revision }, context());
  assert(!integrated.error, integrated.error);
  assert.equal(integrated.commit, implemented.submission.commit);
  const integratedDir = await work.integration(ref);
  assert.deepEqual(git("diff", "--name-only", repo.head, integrated.commit), "clamp.cjs");
  execFileSync(process.execPath, ["--test", "clamp.test.cjs"], { cwd: integratedDir, stdio: "inherit" });
  boardCall("review", { id: source.id, revision: integrated.item.revision, outcome: "accept", note: "Integrated and checked all three cases." });
  assert.equal(git("rev-parse", "HEAD"), repo.head);
  assert((await readFile(join(project, "clamp.cjs"), "utf8")).includes("Math.min(high, n)"));
  console.log("Verified and integrated", integrated.commit, "on", integrated.branch);
} finally {
  await team.close();
}
