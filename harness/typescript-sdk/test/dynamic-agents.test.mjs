import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Harness } from "../dist/index.js";

const executable = process.env.OW_TS_TEST_HOST;
assert.ok(executable, "Set OW_TS_TEST_HOST to the real Linux sdk-test-host");
for (const database of ["sqlite", "postgres"]) {
  test(
    `dynamic agents on ${database}: register, approve, restart, model override`,
    {
      skip: database === "postgres" && !process.env.OW_PG_TEST_URL,
      timeout: 90_000,
    },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "ow-dynamic-ts-"));
      const workspace = join(root, "work");
      await mkdir(workspace);
      const storage =
        database === "postgres"
          ? {
              type: "postgres",
              connectionEnv: "OW_PG_TEST_URL",
              schema: "ow_dynamic_ts_" + randomUUID().replaceAll("-", ""),
              loopbackPlaintext: true,
            }
          : { type: "sqlite" };
      if (database === "postgres") {
        const config = join(root, "migrate.json");
        await writeFile(
          config,
          JSON.stringify({
            state_dir: join(root, "state"),
            runner: executable,
            coworkers: [],
            agents: [],
            sandbox: "off",
            storage: {
              kind: "postgres",
              connection_env: "OW_PG_TEST_URL",
              schema: storage.schema,
              loopback_plaintext: true,
            },
          }),
        );
        execFileSync(executable, ["sdk-test-migrate", config]);
      }
      const options = {
        executable,
        stateDir: join(root, "state"),
        sandbox: "off",
        scripted: true,
        storage,
      };
      let harness = await Harness.start(options);
      t.after(async () => {
        await harness.shutdown();
        await rm(root, { recursive: true, force: true });
      });
      assert.deepEqual(await harness.listAgents(), []);
      await harness.setModelProvider({
        name: "OpenAI",
        api: "responses",
        credentials: { apiKey: "not-a-real-api-key", storage: "memory" },
      });
      const definition = {
        name: "builder",
        instructions: "Use the probe.",
        tools: ["sdk.probe"],
      };
      const builder = harness.createAgent(definition);
      await builder.ready();
      assert.deepEqual(await harness.listAgents(), ["builder"]);
      await harness.createAgent(definition).ready();
      await assert.rejects(
        harness.createAgent({ ...definition, instructions: "Changed" }).ready(),
        e => e.code === "Remote" && e.context?.reason === "agent_definition_conflict" && e.context.agentId === "builder" && e.context.conflictingFields.includes("instructions"),
      );
      const session = await builder.newSession({ workspace });
      const ref = session.reference();
      const prompt =
        "TEST_RESOURCE_GRANTS " +
        JSON.stringify([{ name: "sdk__probe", arguments: { block: false } }]);
      const result = await session.run(prompt);
      assert.equal(result.status, "interrupted");
      await assert.rejects(readFile(join(workspace, "proof.txt")), {
        code: "ENOENT",
      });
      await session.respond(result.interruptions[0], { decision: "once" });
      assert.equal((await session.resume()).status, "completed");
      assert.equal(
        await readFile(join(workspace, "proof.txt"), "utf8"),
        "called\n",
      );
      const override = await builder.newSession({
        workspace,
        model: { provider: "OpenAI", name: "chosen-fixture" },
      });
      assert.equal((await override.snapshot()).session.model, "chosen-fixture");
      const defaults = harness.createAgent({
        ...definition,
        name: "defaults",
        defaultModel: { provider: "OpenAI", name: "default-fixture" },
      });
      await defaults.ready();
      assert.equal(
        (await (await defaults.newSession({ workspace })).snapshot()).session
          .model,
        "default-fixture",
      );
      await assert.rejects(
        defaults.resumeSession({ ...ref, agent: "defaults" }),
        { code: "InvalidInput" },
      );
      await harness.shutdown();
      harness = await Harness.start(options);
      assert.deepEqual(await harness.listAgents(), ["builder", "defaults"]);
      const restored = await harness.createAgent(definition).resumeSession(ref);
      assert.equal((await restored.snapshot()).session.coworker, "builder");
      assert.equal(
        await readFile(join(workspace, "proof.txt"), "utf8"),
        "called\n",
      );
    },
  );
}

test("development tool edits preserve saved conversations and recheck approvals", {
  timeout: 180_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ow-edit-tools-"));
  const options = { executable, stateDir: root, sandbox: "off", scripted: true };
  const definition = {
    name: "app-worker",
    instructions: "Use the supplied app tool.",
    tools: ["files.move", "files.keep"],
  };
  let h;
  const calls = [];
  const schema = (property) => ({
    type: "object",
    properties: { [property]: { type: "string" } },
    required: [property],
    additionalProperties: false,
  });
  const tool = (name, property) => ({
    description: "Record the supplied value.",
    inputSchema: schema(property),
    execute: (args) => {
      calls.push({ name, args });
      return { ok: true };
    },
  });
  const files = (property) => ({
    namespace: "files",
    tools: { move: tool("move", property), keep: tool("keep", "value") },
  });
  const renamed = {
    namespace: "organize",
    tools: { relocate: tool("relocate", "destination") },
  };
  const newDefinition = { ...definition, tools: ["organize.relocate", "files.keep"] };
  const prompt = (name, args) =>
    "TEST_RESOURCE_GRANTS " + JSON.stringify([{ name, arguments: args }]);
  const approve = async (session, result, decision) => {
    assert.equal(result.status, "interrupted", JSON.stringify(result));
    await session.respond(result.interruptions[0], { decision });
    assert.equal((await session.resume()).status, "completed");
  };
  const restart = async (enabled) => {
    await h?.shutdown();
    h = await Harness.start({ ...options, ...(enabled ? { toolFingerprinting: false } : {}) });
  };
  t.after(async () => {
    await h?.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  await restart(false);
  await h.registerTools(files("name"));
  const session = await h.createAgent(definition).newSession();
  const original = prompt("files__move", { name: "original.txt" });
  await approve(session, await session.run(original), "session");
  await approve(session, await session.run(prompt("files__keep", { value: "one" })), "session");
  const refFile = join(root, "conversation.json");
  await writeFile(refFile, JSON.stringify(session.reference()));
  const saved = JSON.parse(await readFile(refFile, "utf8"));

  await restart(false);
  await assert.rejects(h.registerTools(files("path")), (error) =>
    error.code === "InvalidInput" && error.message.includes("`files.move`") && error.message.includes("input schema changed"));
  await h.registerTools(files("name"));
  await h.registerTools(renamed);
  await assert.rejects(h.createAgent(newDefinition).ready(), (error) =>
    error.context?.reason === "agent_definition_conflict");
  assert.equal((await h.createAgent(definition).resumeSession(saved)).id, session.id);

  await restart(true);
  await h.registerTools(files("path"));
  let resumed = await h.createAgent(definition).resumeSession(saved);
  assert.equal(resumed.id, session.id);
  // The old grant must not authorize the callback with its updated schema.
  const edited = await resumed.run(prompt("files__move", { path: "changed.txt" }));
  assert.equal(edited.status, "interrupted", JSON.stringify(edited));
  assert.equal(calls.length, 2);
  await approve(resumed, edited, "once");
  assert.deepEqual(calls.at(-1), { name: "move", args: { path: "changed.txt" } });
  assert.equal((await resumed.run(prompt("files__keep", { value: "two" }))).status, "completed");

  await restart(true);
  await h.registerTools(files("path"));
  await h.registerTools(renamed);
  await h.createAgent(newDefinition).ready();
  await assert.rejects(h.createAgent({ ...newDefinition, instructions: "Different" }).ready(),
    (error) => error.context?.conflictingFields.includes("instructions"));

  // Persist the renamed binding, then restart again before adopting it in
  // the saved session. Both the tool edit and its compatibility survive.
  await restart(true);
  await h.registerTools(files("path"));
  await h.registerTools(renamed);
  resumed = await h.createAgent(newDefinition).resumeSession(saved);
  assert.equal(resumed.id, session.id);
  const history = await h.request("history/read", { session_id: resumed.id, after: 0 });
  assert.ok(JSON.stringify(history).includes("original.txt"));
  const changed = await resumed.run(prompt("organize__relocate", { destination: "inbox" }));
  assert.equal(changed.status, "interrupted", JSON.stringify(changed));
  assert.equal(calls.length, 4);
  await approve(resumed, changed, "once");
  assert.deepEqual(calls.at(-1), { name: "relocate", args: { destination: "inbox" } });
  assert.equal((await resumed.run(prompt("files__keep", { value: "three" }))).status, "completed");
});
