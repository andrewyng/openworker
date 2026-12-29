import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadProject } from "../dist/index.js";
const path = fileURLToPath(new URL("../../tests/project/", import.meta.url));
const bindings = {
  models: { "support-model": { provider: "Local", name: "qwen3-coder-next" } },
  tools: ["billing.list_charges", "billing.get_refund_policy", "billing.open_case"],
};
test("same identities as Rust, no quality tree, no shared mutation", async () => {
  const p = await loadProject(path, bindings);
  const a = p.agent("support-assistant"),
    v = p.agent("support-assistant", "case-first");
  assert.equal(a.name, "support-assistan-12cdab032a7b00079e960b92041cd7bb");
  assert.equal(v.name, "support-assistan-e7df871cbdb86d8620edcf6af1d3f2fd");
  v.tools.pop();
  assert.equal(p.agent("support-assistant", "case-first").tools.length, 3);
  assert.throws(() => p.agent("support-assistant", "missing"));
  await assert.rejects(loadProject(path, { ...bindings, tools: [] }), /unavailable tool/);
  assert.notEqual(
    (await loadProject(path, { ...bindings, revision: "2" })).agent("support-assistant").name,
    a.name,
  );
});
test("server-only snapshots cannot silently lose guardrails", async () => {
  const p = await loadProject(
    fileURLToPath(new URL("../../tests/project-snapshot/", import.meta.url)),
    bindings,
  );
  assert.equal(
    p.definitions.at(-1).digest,
    "8b4234c2ab9734544ef5cdd31aa10daadaeb62cc409cc402339856db15ec9cd3",
  );
  assert.throws(() => p.agent("support-assistant", "case-first"), /require openworker-server/);
  assert.ok(p.agent("support-assistant"));
});
