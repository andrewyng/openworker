#!/usr/bin/env node
const {createInterface} = require("node:readline");
const assert = require("node:assert/strict");
const thread = "07876543-b312-4c8b-ac24-fd9b25c1b414";
const send = value => console.log(JSON.stringify(value));
let prompt, autoReview, boardUrl;
async function reviewedCall() {
  const args={title:"Reviewed ticket",criteria:"Inspect receipt"};
  const item={type:"mcpToolCall",server:"openworker",tool:"work_create",id:"c1",arguments:args};
  const notify=(method,data)=>send({method,params:{threadId:thread,turnId:"turn",...data}});
  notify("item/started",{item});
  const review={reviewId:"review-1",targetItemId:"c1",decisionSource:"agent",action:{type:"mcpToolCall",server:"openworker",toolName:"work_create"},review:{status:"approved"}};
  notify("item/autoApprovalReview/completed",review);
  async function call(id,arguments_) {
    const response=await fetch(boardUrl,{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",id,method:"tools/call",params:{name:"work_create",arguments:arguments_}})});
    return (await response.json()).result;
  }
  assert.equal((await call(1,{...args,title:"Other"})).isError,true);
  assert.ok(!(await call(2,args)).isError);
  notify("item/started",{item});notify("item/autoApprovalReview/completed",review);
  assert.equal((await call(3,args)).isError,true);
  notify("item/completed",{item:{type:"agentMessage",phase:"final_answer",text:"Checked receipts"}});
  send({method:"turn/completed",params:{threadId:thread,turn:{id:"turn",status:"completed"}}});
}
async function handle({method,id,params,result}) {
  switch(method) {
    case "initialize": return send({id,result:{}});
    case "initialized": return;
    case "config/read": return send({id,result:{config:{mcp_servers:{other:{enabled:true}}}}});
    case "thread/resume": assert.equal(params.threadId,thread);
    case "thread/start":
      assert.equal(params.config.mcp_servers.other.enabled,false);
      assert.equal(params.sandbox,"read-only");
      autoReview=params.approvalsReviewer==="auto_review";
      boardUrl=params.config.mcp_servers.openworker.url;
      return send({id,result:{thread:{id:thread},model:"fixture-resolved",approvalsReviewer:autoReview?"auto_review":"user"}});
    case "turn/start":
      prompt=params.input[0].text;
      send({id,result:{turn:{id:"turn"}}});
      if (autoReview) return reviewedCall();
      if (prompt==="exit") return process.exit(1);
      return send({method:"mcpServer/elicitation/request",id:"decision",params:{
        mode:"form",serverName:"openworker",threadId:thread,message:"Allow work_create?",requestedSchema:{type:"object",properties:{}}
      }});
    case undefined:
      assert.equal(id,"decision");
      assert.equal(result.action,prompt==="allow in fixture"?"accept":"decline");
      send({method:"item/completed",params:{threadId:thread,item:{type:"reasoning",text:"private fixture text"}}});
      send({method:"item/completed",params:{threadId:thread,item:{type:"agentMessage",phase:"final_answer",text:result.action}}});
      return send({method:"turn/completed",params:{threadId:thread,turn:{id:"turn",status:"completed"}}});
  }
}
createInterface({input:process.stdin}).on("line",line=>handle(JSON.parse(line)).catch(e=>{console.error(e.message);process.exit(1);}));
