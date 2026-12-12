import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { privateBoard, sandbox, cli, until, skipWithoutHost } from "./helpers.mjs";

test(
  "a native worker mutes Lead channel posts, receives one catch-up, then accepts an ordinary steer",
  { skip: skipWithoutHost, timeout: 120000 },
  async (t) => {
    const fixture = await sandbox(t);
    const git = (...args) => execFileSync("git", ["-C", fixture.work, ...args]);
    git("init", "-q");
    git("-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-qm", "seed");
    await writeFile(join(fixture.work, "TEAM_OPERATING_GUIDE.md"), "GUIDE_FIXTURE: read the team channel.");
    const gate = () => {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };
    const muted = gate(),
      unmuted = gate();
    let workerStep = 0,
      leadStep = 0,
      reportRevision,
      failure;
    const model = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        if (body.text?.format?.name === "action_verdict") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          return res.end("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text",
              text: JSON.stringify({ verdict: "allow", reason: "The tool call belongs to the channel delivery fixture." }) }] }],
          } }) + "\n\n");
        }
        const isLead = body.tools.some((tool) => tool.name === "team__spawn");
        const input = body.input;
        const last = input.filter((i) => i.type === "function_call_output").at(-1);
        const raw = last && JSON.parse(last.output);
        const prior = raw?.structuredContent ?? (raw?.content?.[0]?.text ? JSON.parse(raw.content[0].text) : raw);
        assert.equal(prior?.error, undefined, prior?.error);
        const call = (name, args) => ({
          type: "function_call",
          name,
          call_id: randomUUID(),
          arguments: JSON.stringify(args),
        });
        const say = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
        let reply;
        if (isLead) {
          assert.match(JSON.stringify(body), /GUIDE_FIXTURE/);
          // Release the Lead turn after dispatch so a single-slot scheduler can run the worker.
          const requestText=JSON.stringify(input);
          if ((leadStep===4 && !requestText.includes("Post muted notice")) ||
              (leadStep===5 && !requestText.includes("Post visible notice"))) reply=say("Ready.");
          else reply =
            [
              () => call("workspace__prepare", {}),
              () => call("team__spawn", { name: "dev", preset: "researcher" }),
              () =>
                call("work__create", { title: "Inspect the seed", criteria: "Report evidence", mute_channels: true }),
              () => call("work__assign", { id: "work-1", revision: 1, worker: "dev" }),
              () => call("work__post_channel",{channel:"handoffs",text:"MUTED_PAYLOAD"}),
              () => call("work__post_channel",{channel:"handoffs",text:"VISIBLE_PAYLOAD"}),
            ][leadStep++]?.() ?? say("Ready.");
        } else {
          switch (workerStep++) {
            case 0:
              reply = call("work__mute_channel", {});
              break;
            case 1:
              assert.equal(prior.muted, true);
              await muted.promise;
              reply = call("work__get", { id: "work-1" });
              break;
            case 2:
              assert.equal(prior.channelUpdates, undefined);
              assert(!JSON.stringify(input).includes("MUTED_PAYLOAD"));
              reply = call("work__unmute_channel", {});
              break;
            case 3:
              assert.deepEqual(prior.channelUpdates, [{ channel: "handoffs", unread: 1 }]);
              await unmuted.promise;
              reply = call("work__get", { id: "work-1" });
              break;
            case 4:
            case 5:
            case 6: {
              reportRevision ??= prior?.item?.revision;
              const delivered = input.some(i => i.role === "user" && JSON.stringify(i.content).includes("VISIBLE_PAYLOAD"));
              assert(!JSON.stringify(input).includes("MUTED_PAYLOAD"));
              // The channel POST returns when persisted. The SDK may accept its steer at a later model step.
              if (!delivered && workerStep < 7) {
                reply = call("mailroom__inbox", {});
                break;
              }
              assert(input.some(i => i.role==="user" && JSON.stringify(i.content).includes("DIRECT_STEER_PAYLOAD")));
              assert.ok(delivered, "the worker must receive the unmuted channel post as a user steer");
              reply = call("work__report", {
                id: "work-1", revision: reportRevision, outcome: "review",
                evidence: "Observed quiet and live delivery.",
              });
              workerStep = 7;
              break;
            }
            default:
              reply = say("Complete.");
          }
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          "data: " +
            JSON.stringify({
              type: "response.completed",
              response: { status: "completed", output: [reply], usage: { input_tokens: 20, output_tokens: 2 } },
            }) +
            "\n\n",
        );
      } catch (e) {
        failure = e;
        res.writeHead(500).end();
      }
    });
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    let output = "",
      errors = "";
    const lead = cli(["mode=team", "--approval-mode", "bypass-approvals", "-m", "openai/fixture"], {
      cwd: fixture.work,
      env: {
        ...fixture.env,
        OPENWORKER_CLI_SCRIPTED: "",
        ANTHROPIC_API_KEY: "",
        OPENAI_API_KEY: "fixture-key-only",
        OPENAI_BASE_URL: "http://127.0.0.1:" + model.address().port + "/v1",
      },
      onStdout: (value) => (output = value),
      onStderr: (value) => (errors = value),
    });
    t.after(() => {
      muted.release();
      unmuted.release();
      lead.child.kill();
      model.closeAllConnections();
      model.close();
    });
    const check = (fn) =>
      until(async () => {
        if (failure) throw failure;
        assert.equal(lead.child.exitCode, null, errors);
        return fn();
      }, 60000);
    lead.child.stdin.write("/board\nStart work.\n");
    const url = new URL(await check(() => privateBoard(output)?.url));
    const snapshot = async () => (await (await fetch(new URL("snapshot.json", url))).json()).workBoard;
    const requestPost=async text=>{
      const response=await fetch(new URL("api/agents/lead/messages",url),{method:"POST",
        headers:{Origin:url.origin,"Content-Type":"application/json","X-OpenWorker-Write":url.hash.slice(7)},
        body:JSON.stringify({requestId:randomUUID(),task:null,text})});
      assert.equal(response.status,201);
    };
    await check(() => workerStep === 2);
    assert.deepEqual((await snapshot()).telemetry.attempts[0].muted, ["*"]);
    await requestPost("Post muted notice");
    await check(async ()=>(await snapshot()).channels.some(p=>p.text==="MUTED_PAYLOAD"));
    const denied=await fetch(new URL("api/channels/handoffs/posts",url),{method:"POST",headers:{Origin:url.origin,"Content-Type":"application/json","X-OpenWorker-Write":url.hash.slice(7)},body:JSON.stringify({requestId:randomUUID(),text:"operator post"})});
    assert.equal(denied.status,404);
    assert.equal((await snapshot()).channels.length, 1);
    const direct = await fetch(new URL("api/agents/worker:dev/messages", url), {
      method:"POST",headers:{ Origin:url.origin,"Content-Type":"application/json","X-OpenWorker-Write":url.hash.slice(7) },
      body:JSON.stringify({requestId:randomUUID(), task:(await snapshot()).items[0].taskId, text:"DIRECT_STEER_PAYLOAD"}),
    });
    assert.equal(direct.status,201);
    muted.release();
    await check(() => workerStep === 4);
    assert.deepEqual((await snapshot()).telemetry.attempts[0].muted, []);
    await requestPost("Post visible notice");
    await check(async ()=>(await snapshot()).channels.some(p=>p.text==="VISIBLE_PAYLOAD"));
    // The next tool step provides a steering point for the pending native update.
    unmuted.release();
    await check(async () => (await snapshot()).items[0]?.status === "review");
    lead.child.stdin.end("/exit\n");
    assert.equal((await lead).code, 0);
  },
);
