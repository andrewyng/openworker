#!/usr/bin/env node
// Stand-in for the headless Claude executable. Use the real assignment MCP and Git checkout.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");

async function run() {
  const config = JSON.parse(process.argv[process.argv.indexOf("--mcp-config") + 1]);
  const prompt = process.argv.at(-1);
  const id = /(?:Work board assignment|Continue the same assignment) (work-\d+)/.exec(prompt)[1];
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  async function call(name, args) {
    const response = await fetch(config.mcpServers.openworker.url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } }),
    });
    const result = JSON.parse((await response.json()).result.content[0].text);
    assert.ok(!result.error, result.error);
    return result;
  }
  const first = await call("work_get", { id });
  let card = first.item;
  if (card.title==="Advisory preference") {
    console.log(JSON.stringify({type:"system",subtype:"init",session_id:"choice-"+id}));
    const reply=await call("work_request_input",{id,revision:card.revision,kind:"question",
      prompt:"Which day starts the week?",blocking:false,defaultAnswer:"Monday"});
    assert.equal(reply.status,"pending");
    assert.equal(reply.defaultAnswer,"Monday");
    // The operator can leave this unanswered through submission.
  }
  if (card.title==="Human sign-off") {
    const session="review-"+id;
    console.log(JSON.stringify({type:"system",subtype:"init",session_id:session}));
    const count=card.humanHistory?.length ?? 0;
    if (count) {
      assert.equal(process.argv[process.argv.indexOf("--resume")+1],session);
      assert.ok(prompt.includes(count===1 ? "Larger" : "approve"));
    }
    if (count<2) {
      await call("work_request_input",{id,revision:card.revision,kind:"review",prompt:"Mock "+(count+1)});
      console.log(JSON.stringify({type:"result",usage:{input_tokens:10,output_tokens:2}}));
      return;
    }
  }
  if (card.milestones?.length) {
    const session = "fixture-" + id;
    console.log(JSON.stringify({type:"system",subtype:"init",session_id:session}));
    const resume = process.argv.indexOf("--resume");
    const file = id+".txt";
    if (resume < 0) {
      assert.equal(card.milestones[0].completedAt,undefined);
      writeFileSync(file, "draft for "+id+"\n");
      await call("work_complete_milestone",{id,revision:card.revision,milestone:"M1",evidence:"Drafted "+file});
    } else {
      assert.equal(process.argv[resume+1],session);
      assert.ok(prompt.includes("Drafted "+file));
      assert.equal(require("node:fs").readFileSync(file,"utf8"),"draft for "+id+"\n");
      git("add","--",file);
      git("-c","user.name=Fixture","-c","user.email=test@localhost","commit","-qm","Submit "+id);
      const commit=git("rev-parse","HEAD");
      assert.equal(git("show",commit+":"+file),"draft for "+id);
      await call("work_complete_milestone",{id,revision:card.revision,milestone:"M2",
        evidence:"Checked "+file,commits:[commit]});
      await call("workspace_submit",{});
      const latest=(await call("work_get",{id})).item;
      await call("work_report",{id,expected_ticket_revision:latest.revision,outcome:"ready_for_review",
        summary:"Finished "+id,details:"Verified file contents from "+commit});
    }
    console.log(JSON.stringify({type:"result",usage:{input_tokens:10,output_tokens:2}}));
    return;
  }
  if (card.closes) {
    await call("workspace_finish_merge",{});
    console.log(JSON.stringify({type:"result",usage:{input_tokens:10,output_tokens:2}}));
    return;
  }
  if (!card.verifies) {
    if (card.title === "Build with browser guidance") {
      let message=first.userMessages?.[0];
      for (let i=0; i<100 && !message; i++) {
        message=(await call("work_get",{id})).userMessages?.[0];
        if (!message) await new Promise(resolve=>setTimeout(resolve,50));
      }
      assert.equal(message?.text,"Check the mobile lobby");
      assert.equal((await call("work_get",{id})).userMessages,undefined);
    }
    writeFileSync("game.txt", "tap to play\n");
    git("add", "game.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "Add game");
    await call("workspace_submit", {});
    if (card.title === "Interrupted handoff") {
      console.log(JSON.stringify({ type: "result", usage: { input_tokens: 10, output_tokens: 2 } }));
      return;
    }
    card = (await call("work_get", { id })).item;
  } else if (card.checkout !== "fresh") {
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-qm", "Review experiment");
    writeFileSync("review-notes.txt", "Exercised tap\n");
  }
  if (!card.verifies && card.procedure?.reviewer==="Implementer evidence") {
    assert.equal(git("show","HEAD:game.txt"),"tap to play");
    const comment=await call("work_comment",{id,expected_ticket_revision:card.revision,text:"Read game.txt from the submitted commit and confirmed the Play prompt."});
    await call("work_report",{id,expected_ticket_revision:comment.ticket_revision,outcome:"ready_for_review",summary:"Arcade prompt verified."});
  } else await call("work_report", { id, revision: card.revision, outcome: "review", evidence: process.cwd() });
  console.log(JSON.stringify({ type: "result", usage: { input_tokens: 10, output_tokens: 2 } }));
}
run().catch(() => { process.exitCode = 1; });
