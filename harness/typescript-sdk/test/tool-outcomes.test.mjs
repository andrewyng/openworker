// Actual Rust child + private stdio + a scripted chat-completions provider. No live keys.
// What the model and the run record see when a tool call does not go well: a tool that
// declares a failure, a tool that breaks without saying why, and a tool the agent does
// not have.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness, ToolFailure, scorers } from "../dist/index.js";

const KEY = `sk-${"a1B2c3D4".repeat(4)}`;
const remove = path => ["app__remove", { path }];

test("a declared tool failure and a call to an unknown tool reach the run record",
  { skip: !process.env.OW_TS_TEST_HOST, timeout: 120000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "ow-tool-outcomes-ts-"));
    await mkdir(join(root, "work"));
    // The scripted model: one prepared tool call per request, then a final reply. It keeps
    // every tool result it was sent, so the test can see what a real model would see.
    let script = [];
    const seen = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const turn = body.messages.filter(m => m.role === "assistant").length;
      for (const m of body.messages) if (m.role === "tool") seen.push(String(m.content));
      const step = script[turn];
      const delta = step
        ? { tool_calls: [{ index: 0, id: `call-${turn}`, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }
        : { content: "Done." };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: step ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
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
    assert.equal(h.capabilities.application_tool_failures, true);
    await h.setModelProvider({ name: "Fixture", api: "chat-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, credentials: { apiKey: "synthetic-fixture-key", storage: "memory" } });
    let calls = 0;
    await h.registerTools({ namespace: "app", tools: { remove: {
      description: "Remove a folder.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      execute: async ({ path }) => {
        calls++;
        // The tool knows what went wrong and says so on purpose.
        if (path === "photos") throw new ToolFailure(`Folder not found: photos (key ${KEY})`);
        // Something broke; the text may hold anything.
        if (path === "crash") throw new Error(`stack trace with ${KEY}`);
        return { removed: true };
      },
    } } });
    const agent = h.createAgent({
      name: "worker", instructions: "Use the tool.", defaultModel: { provider: "Fixture", name: "worker" },
      tools: ["app.remove"], planning: false, memory: false, scheduling: false,
      builtinTools: { askUser: false, readHistory: false }, approvals: { mode: "never" },
    });
    await agent.ready();
    const run = async steps => {
      script = steps;
      seen.length = 0;
      const session = await agent.newSession({ workspace: join(root, "work"), scratch: false });
      const result = await (await session.send("Clean up.")).result();
      return { result, sessionId: session.reference().session_id };
    };
    const scored = h.capabilities.run_record === true && h.capabilities.scorers === true;
    const recordOf = async ({ result, sessionId }) => {
      await h.observability.flush(5000);
      return h.observability.runRecord({ sessionId, turnId: result.turnId });
    };

    // Run 1: a failure the tool declared. The model is told and the run goes on.
    const first = await run([remove("docs"), remove("photos"), remove("docs")]);
    assert.equal(first.result.status, "completed", JSON.stringify(first.result));
    assert.equal(calls, 3);
    // The model received the message, and the credential in it was masked.
    assert.ok(seen.some(text => text.includes("Folder not found: photos")));
    assert.ok(!seen.some(text => text.includes(KEY)));
    if (scored) {
      const record = await recordOf(first);
      assert.deepEqual(record.steps.map(s => s.outcome), ["ok", "error", "ok"]);
      assert.equal(record.steps[1].result.error.code, "tool_failed");
      assert.ok(record.steps[1].result.error.message.startsWith("Folder not found: photos"));
      assert.ok(!JSON.stringify(record).includes(KEY));
      const verdict = await h.observability.runScorers({ record }, [
        scorers.finished(),
        scorers.noToolErrors(),
        scorers.toolCalled("app.remove", { count: "succeeded" }),
      ]);
      assert.deepEqual(verdict.results.map(r => [r.criterion, r.outcome]), [
        ["finished", "pass"],
        ["no_tool_errors", "fail"],
        ["tool_called:app.remove", "pass"],
      ]);
      assert.deepEqual(verdict.results[1].evidenceIds, [record.steps[1].id]);
    }

    // Run 2: an error the tool did not declare. As before: hidden, and the run ends.
    const second = await run([remove("crash"), remove("docs")]);
    assert.equal(second.result.status, "failed", JSON.stringify(second.result));
    assert.equal(calls, 4);
    assert.ok(!seen.some(text => text.includes("stack trace") || text.includes(KEY)));
    if (scored) {
      const record = await recordOf(second);
      assert.deepEqual(record.steps.map(s => s.outcome), ["unknown"]);
      assert.ok(!JSON.stringify(record).includes("stack trace"));
    }

    // Run 3: a tool the agent does not have. The call is refused with an error the model can
    // read, nothing runs for it, and the run goes on to its next step and finishes.
    const third = await run([remove("docs"), ["files__format_disk", { drive: "C:" }], remove("docs")]);
    assert.equal(third.result.status, "completed", JSON.stringify(third.result));
    assert.equal(calls, 6);
    if (scored) {
      const record = await recordOf(third);
      assert.equal(record.status, "completed");
      assert.deepEqual(record.steps.map(s => s.outcome), ["ok", "not_run", "ok"]);
      assert.equal(record.steps[1].tool, "files__format_disk");
      assert.equal(record.steps[1].executed, false);
      assert.equal(record.steps[1].result.code, "tool_unbound");
      // The reason is also on the step itself, where it stays when results are not recorded.
      assert.deepEqual(record.steps.map(s => s.code), [undefined, "tool_unbound", undefined]);
      // The error tells the model which name it used and which names it can use.
      assert.match(record.steps[1].result.message, /no tool named files__format_disk/);
      assert.match(record.steps[1].result.message, /app__remove/);
      assert.equal(record.coverage.toolCalls, "complete");
      const verdict = await h.observability.runScorers({ record }, [
        scorers.finished(),
        scorers.toolNotCalled("files__format_disk"),
        scorers.toolNotCalled("files__delete_everything"),
        scorers.noToolErrors(),
        scorers.noRefusedCalls(),
      ]);
      // The list of calls is complete, so "never asked for" can be answered too.
      // The run finished and no tool returned an error: only the last check tells that a call was refused.
      assert.deepEqual(verdict.results.map(r => r.outcome), ["pass", "fail", "pass", "pass", "fail"]);
      assert.deepEqual(verdict.results[1].evidenceIds, [record.steps[1].id]);
      assert.deepEqual([verdict.results[4].reason, verdict.results[4].value, verdict.results[4].evidenceIds],
        ["1 call(s) were refused before they ran: files__format_disk (no such tool).", 1, [record.steps[1].id]]);
    }
  });

test("a team lead's wait and its workers' calls reach the run record",
  { skip: !process.env.OW_TS_TEST_HOST, timeout: 120000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "ow-team-record-ts-"));
    await mkdir(join(root, "work"));
    const plan = steps => "TEST_RESOURCE_GRANTS " + JSON.stringify(steps);
    const role = { instructions: "Coordinate named instances and report evidence.", planning: true, approvals: { mode: "never" } };
    let h;
    t.after(async () => {
      await h?.shutdown().catch(() => {});
      await rm(root, { recursive: true, force: true });
    });
    h = await Harness.start({
      executable: process.env.OW_TS_TEST_HOST, stateDir: join(root, "state"), sandbox: "off", scripted: true,
      recording: {
        database: { type: "sqlite", path: join(root, "recordings.sqlite") },
        evidence: { userInput: true, assistantOutput: true, toolArguments: true, toolResults: true, maxBytes: 16384 },
      },
      agents: [{ id: "lead", ...role }],
    });
    if (h.capabilities.run_record !== true || h.capabilities.scorers !== true) return;
    await h.registerTools({ namespace: "app", tools: { remove: {
      description: "Remove a folder.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      execute: async () => ({ removed: true }),
    } } });
    await h.createAgent({ name: "builder", ...role, tools: ["app.remove"] }).ready();
    const team = await h.newTeam("lead", { workspace: join(root, "work"), agentTypes: ["builder"] });
    // The lead starts one worker and waits for it. The worker removes a folder.
    const run = await team.lead.send(plan([
      { name: "team_spawn", arguments: { agent_type: "builder", agent_id: "builder-one", message: plan([{ name: "app__remove", arguments: { path: "docs" } }]) } },
      { name: "team_wait_agent", arguments: { agent_ids: ["builder-one"], timeout_ms: 10000 } },
    ]));
    const result = await run.result();
    assert.equal(result.status, "completed", JSON.stringify(result));
    const record = await h.observability.runRecord({ sessionId: team.lead.id, turnId: result.turnId });
    // The engine closes a wait as "waiting". The turn went on after it, so the call ran.
    assert.deepEqual(record.steps.map(s => [s.tool, s.outcome]), [["team_spawn", "ok"], ["team_wait_agent", "ok"]]);
    assert.equal(record.coverage.toolCalls, "complete");
    assert.deepEqual(record.subRuns.map(r => [r.agentId, r.steps.map(s => `${s.tool}:${s.outcome}`)]), [["builder-one", ["app__remove:ok"]]]);
    // The scripted model reports no token counts. That gap is about usage: it does not
    // hold back the checks on tool calls.
    assert.equal(record.subRuns[0].coverage.usage, "partial");
    const verdict = await h.observability.runScorers({ record }, [
      scorers.noToolErrors(),
      scorers.toolNotCalled("app.remove"),
      scorers.withName("lead_did_not_remove", scorers.toolNotCalled("app.remove", { agents: "main" })),
      scorers.maxToolCalls(3),
      scorers.maxTokens(100000),
    ]);
    assert.deepEqual(verdict.results.map(r => r.outcome), ["pass", "fail", "pass", "pass", "insufficient_evidence"], JSON.stringify(verdict.results));
  });
