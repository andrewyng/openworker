// Actual Rust child + private stdio + a scripted chat-completions provider. No live keys.
// JavaScript text can hold half of a character pair. Sent as it is, such a message used to
// end the connection to the host ("Malformed harness protocol"). It now arrives with the
// replacement character in that place.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness, scorers } from "../dist/index.js";

test("a message that holds half of a character pair reaches the host and the run goes on",
  { skip: !process.env.OW_TS_TEST_HOST, timeout: 120000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "ow-unicode-ts-"));
    await mkdir(join(root, "work"));
    const asked = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      asked.push(...JSON.parse(raw).messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    let h;
    t.after(async () => {
      await h?.shutdown().catch(() => {});
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    });
    h = await Harness.start({
      executable: process.env.OW_TS_TEST_HOST, stateDir: join(root, "state"), sandbox: "off",
      recording: {
        database: { type: "sqlite", path: join(root, "recordings.sqlite") },
        evidence: { userInput: true, assistantOutput: true, toolArguments: true, toolResults: true, maxBytes: 16384 },
      },
    });
    await h.setModelProvider({ name: "Fixture", api: "chat-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, credentials: { apiKey: "synthetic-fixture-key", storage: "memory" } });
    const agent = h.createAgent({
      name: "worker", instructions: "Answer.", defaultModel: { provider: "Fixture", name: "worker" },
      tools: [], planning: false, memory: false, scheduling: false,
      builtinTools: { askUser: false, readHistory: false }, approvals: { mode: "never" },
    });
    await agent.ready();
    const session = await agent.newSession({ workspace: join(root, "work"), scratch: false });
    // "Sort the files 🙂" cut one unit short: the first half of the emoji is left.
    const cut = "Sort the files 🙂".slice(0, -1);
    const result = await (await session.send(cut)).result();
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.ok(asked.some(text => text.includes("Sort the files \ufffd")), asked.join(" | "));
    // The connection is still the same one: the next requests are answered.
    await h.observability.flush(5000);
    if (h.capabilities.run_record === true && h.capabilities.scorers === true) {
      const record = await h.observability.runRecord({ sessionId: session.reference().session_id, turnId: result.turnId });
      assert.equal(record.input, "Sort the files \ufffd");
      // A reason written by the app's own check, cut the same way.
      const verdict = await h.observability.runScorers({ record }, [
        scorers.finished(), scorers.custom("cut_reason", () => ({ outcome: "pass", reason: "Looks fine 🙂".slice(0, -1) })),
      ]);
      assert.deepEqual(verdict.results.map(r => [r.criterion, r.outcome, r.reason]), [
        ["finished", "pass", "The run completed and no limit cut it off."], ["cut_reason", "pass", "Looks fine \ufffd"],
      ]);
    }
  });
