import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { call, cli, plan, privateBoard, sandbox, skipWithoutHost, until } from "./helpers.mjs";

test("the native Board starts, prepares Git and resumes the same Lead", { skip: skipWithoutHost, timeout: 90_000 }, async t => {
  const fixture = await sandbox(t);
  let stdout = "", stderr = "";
  const lead = cli(["team", "--approval-mode", "bypass-approvals"], {
    cwd: fixture.work, env: fixture.env,
    onStdout: text => { stdout = text; },
    onStderr: text => { stderr = text; },
  });
  t.after(() => { if (lead.child.exitCode === null) lead.child.kill(); });
  lead.child.stdin.write("/board-links\n");
  const board = await until(() => {
    assert.equal(lead.child.exitCode, null, stderr);
    return privateBoard(stdout);
  });
  const snapshot = async () => {
    const response = await fetch(new URL("snapshot.json", board.base));
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal(existsSync(join(fixture.work, ".git")), false);
  assert.equal((await snapshot()).workBoard.items.length, 0);

  lead.child.stdin.write(plan([call("workspace__prepare", {})]) + "\n");
  const turn = await until(async () => {
    const state = await snapshot();
    const latest = state.sessionTrace.turns.at(-1);
    if (!latest || latest.status === "running") return;
    assert.equal(latest.status, "completed", latest.result);
    assert.ok(state.workBoard.leadActivity.some(event => event.action === "Prepared Git workspace"), latest.result);
    return latest;
  }, 40_000);
  assert.equal(existsSync(join(fixture.work, ".git")), true);
  lead.child.stdin.end("/exit\n");
  const finished = await lead;
  assert.equal(finished.code, 0, finished.stderr);

  const resumed = cli(["team", "-c"], {
    cwd: fixture.work, env: fixture.env,
    onStdout: text => { stdout = text; },
    onStderr: text => { stderr = text; },
  });
  t.after(() => { if (resumed.child.exitCode === null) resumed.child.kill(); });
  stdout = "";
  resumed.child.stdin.write("/board-links\n");
  const reopened = await until(() => {
    assert.equal(resumed.child.exitCode, null, stderr);
    return privateBoard(stdout);
  });
  const state = await (await fetch(new URL("snapshot.json", reopened.base))).json();
  assert.equal(state.sessionTrace.turns.at(-1)?.id, turn.id);
  resumed.child.stdin.end("/exit\n");
  const result = await resumed;
  assert.equal(result.code, 0, result.stderr);
});
