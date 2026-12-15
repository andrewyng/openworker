// Run on a Windows OpenShell host with a ready MXC sandbox. The launcher
// supplies a read-only launch file and grants its separate state and workspace
// directories to the sandbox. Select the gateway using the OpenShell CLI.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { test } from "node:test";

const sandbox = process.env.OW_TEST_MXC_SANDBOX;
const executable = process.env.OW_TEST_MXC_HARNESS;
const config = process.env.OW_TEST_MXC_LAUNCH;

function assistantText(updates) {
  return updates.filter(update => update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text")
    .map(update => update.content.text).join("");
}

async function connect(workspace, fn) {
  const child = spawn(process.env.OW_TEST_OPENSHELL || "openshell", [
    "sandbox", "exec", sandbox, "--no-tty", "--timeout", "90", "--workdir", workspace,
    "--", executable, "acp", "--inside-mxc", config,
  ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const closed = once(child, "close");
  closed.catch(() => {});
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", text => { diagnostic = (diagnostic + text).slice(-1000); });
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let next = 0;
  const timer = setTimeout(() => child.kill(), 95_000);
  async function request(method, params) {
    const id = ++next;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const updates = [];
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, "ACP closed before responding. " + diagnostic);
      const message = JSON.parse(line.value);
      if (message.id === id && !message.method) return { ...message, updates };
      assert.equal(message.method, "session/update", "Unexpected ACP request or stdout message");
      updates.push(message.params.update);
    }
  }
  try {
    const init = await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(init.result?.protocolVersion, 1);
    assert.equal(init.result.agentCapabilities.loadSession, true);
    const result = await fn(request);
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, diagnostic);
    return result;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

test("native ACP opens and reloads a session inside MXC", {
  skip: process.platform !== "win32" || !sandbox,
}, async () => {
  assert.ok(executable && config, "Set OW_TEST_MXC_HARNESS and OW_TEST_MXC_LAUNCH");
  const { workspace, state_dir: state } = JSON.parse(await readFile(config, "utf8"));
  const control = spawnSync(executable, ["acp", "--inside-mxc", config], { encoding: "utf8", timeout: 5000 });
  assert.equal(control.status, 1);
  assert.match(control.stderr, /requires an AppContainer/);
  const prompt = process.env.OW_TEST_MXC_PROMPT;
  let reply;
  const id = await connect(workspace, async request => {
    const foreign = await request("session/new", { cwd: state, mcpServers: [] });
    assert.equal(foreign.error?.code, -32602);
    const created = await request("session/new", { cwd: workspace, mcpServers: [] });
    assert.equal(typeof created.result?.sessionId, "string", JSON.stringify(created.error));
    if (prompt) {
      const turn = await request("session/prompt", {
        sessionId: created.result.sessionId, prompt: [{ type: "text", text: prompt }],
      });
      assert.equal(turn.result?.stopReason, "end_turn", JSON.stringify(turn.error));
      reply = assistantText(turn.updates);
      assert.ok(reply.length > 0, "The turn must produce an assistant reply");
    }
    return created.result.sessionId;
  });
  await connect(workspace, async request => {
    const restored = await request("session/load", { sessionId: id, cwd: workspace, mcpServers: [] });
    assert.ok(restored.result, JSON.stringify(restored.error));
    if (prompt) {
      assert.ok(restored.updates.some(update => update.sessionUpdate === "user_message_chunk" && update.content?.text === prompt));
      assert.equal(assistantText(restored.updates), reply, "The restarted harness must replay the assistant reply");
    }
  });
});
