#!/usr/bin/env node
const { createInterface } = require("node:readline");
const { appendFileSync } = require("node:fs");
const send = value => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...value})+"\n");
const sessionId="fixture-session";
const update = update => send({method:"session/update",params:{sessionId,update}});
let endpoint, promptId;
createInterface({input:process.stdin}).on("line",async line=>{
  const m=JSON.parse(line);
  const result=value=>send({id:m.id,result:value});
  switch(m.method) {
    case "initialize": return result({protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{http:true}}});
    case "session/new":
    case "session/load":
      endpoint=m.params.mcpServers[0].url;
      if(m.method==="session/load") update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"OLD REPLAY"}});
      return result(m.method==="session/new"?{sessionId}:{});
    case "session/set_config_option": {
      if(m.params.configId!=="mode" || m.params.value!=="auto") throw Error("Unexpected mode selection");
      const currentValue = endpoint.endsWith("/unavailable") ? "default" : "auto";
      return result({configOptions:[{id:"mode",name:"Mode",category:"mode",type:"select",currentValue,
        options:[{value:"default",name:"Manual"},{value:"auto",name:"Auto"}]}]});
    }
    case "session/prompt": {
      promptId=m.id;
      const text=m.params.prompt[0].text;
      if(text==="exit") return process.exit(31);
      if(text==="cancel"){
        update({sessionUpdate:"tool_call",toolCallId:"pending",title:"work_get",kind:"read",status:"in_progress"});
        return;
      }
      if(text==="sustained") {
        for(let i=0;i<4;i++){
          await new Promise(resolve=>setTimeout(resolve,15000));
          update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"."}});
        }
      }
      update({sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"PRIVATE"}});
      update({sessionUpdate:"tool_call",toolCallId:"one",title:"work_get",kind:"read",status:"in_progress"});
      return send({id:80,method:"session/request_permission",params:{sessionId,
        toolCall:{toolCallId:"one",title:"work_get"},options:[
          {optionId:"always",kind:"allow_always",name:"Always"},
          {optionId:"once",kind:"allow_once",name:"Once"},
          {optionId:"deny",kind:"reject_once",name:"Deny"}]}});
    }
    case "session/cancel":
      appendFileSync("cancel-received","cancel\n");return send({id:promptId,result:{stopReason:"cancelled"}});
    default:
      if(m.id!==80 || !m.result) return;
      const allowed=m.result.outcome.optionId==="once";
      if(allowed) {
        const r=await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"work_get",arguments:{}}})});
        if(!r.ok) return process.exit(32);
      }
      for(let i=0;i<2;i++) update({sessionUpdate:"tool_call_update",toolCallId:"one",status:allowed?"completed":"failed"});
      update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:allowed?"Confirmed":"Denied"}});
      send({id:promptId,result:{stopReason:"end_turn"}});
  }
});
