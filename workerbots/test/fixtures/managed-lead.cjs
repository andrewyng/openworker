#!/usr/bin/env node
// A local CLI fixture that makes genuine Board MCP requests.
const assert = require("node:assert/strict");
const args = process.argv.slice(2);
const session = "12345678-1234-4123-8123-123456789abc";
const emit = event => process.stdout.write(JSON.stringify(event) + "\n");

async function main() {
  assert.equal(args[args.indexOf("--tools") + 1], "");
  const url = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.openworker.url;
  let mcpSession;
  async function rpc(method, params, id) {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json",
      ...(mcpSession ? { "mcp-session-id": mcpSession } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id }) });
    mcpSession ??= response.headers.get("mcp-session-id");
    return (await response.json()).result;
  }
  const missing=args.at(-1).includes("vendor-session-missing");
  if(missing && args.includes("--resume")){
    console.error("No conversation found with session ID");
    process.exitCode=1;return;
  }
  emit({type:"system",subtype:"init",session_id:session});
  await rpc("initialize", {}, 1);
  const {tools} = await rpc("tools/list", {}, 2);
  assert.ok(tools.some(t => t.name === "work_assign"));
  assert.ok(!tools.some(t => t.name === "workspace_submit"));
  const call = async (name, args, id) => JSON.parse((await rpc("tools/call", {name,arguments:args}, id)).content[0].text);
  if(missing){
    const list=await call("work_list",{},3);
    assert.equal(list.items.length,1);
    assert.ok(args.join(" ").includes("Recent conversation history"));
    emit({type:"result",subtype:"success",result:"Restored from Board with one existing ticket."});
    return;
  }
  if (args.at(-1).includes("interrupt-after-review")) {
    if (args.at(-1).includes("previous Lead turn was interrupted")) {
      const list = await call("work_list",{},3);
      assert.equal(list.items.filter(card=>card.verifies==="work-1").length,1);
      emit({type:"result",subtype:"success",result:"Recovered existing review work-2."});
      return;
    }
    await call("work_create",{title:"Fix contrast",criteria:"Readable label"},3);
    await call("work_verify",{source:"work-1",title:"Review contrast",criteria:"Measure it"},4);
    // Leave the vendor turn running after the Board mutation, until the harness is interrupted.
    await new Promise(resolve=>setTimeout(resolve,10000));
    return;
  }
  if (!args.includes("--resume")) {
    const fields = {title:"Fix contrast",criteria:"Readable Play button"};
    assert.equal((await call("work_create",fields,3)).item.id,"work-1");
    assert.equal((await call("work_create",fields,3)).item.id,"work-1");
    emit({type:"result",subtype:"success",result:"Created work-1.",usage:{input_tokens:7,output_tokens:2}});
  } else {
    assert.equal(args[args.indexOf("--resume")+1],session);
    const {item} = await call("work_get",{id:"work-1"},3);
    assert.match((await call("work_cancel",{id:item.id,revision:item.revision},4)).error,/authorize/);
    emit({type:"result",subtype:"success",result:"Cancellation denied."});
  }
}
main().catch(error => { console.error(error.message); process.exitCode=1; });
