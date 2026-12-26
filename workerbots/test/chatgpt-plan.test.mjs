import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {createHash,randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {mkdir,readdir,stat,writeFile,readFile} from "node:fs/promises";
import {join} from "node:path";
import {SignJWT,generateKeyPair,exportJWK} from "jose";
import {cli,sandbox,skipWithoutHost,until,privateBoard} from "./helpers.mjs";

test("one ChatGPT sign-in powers a native Lead, a native Implementer and a completed Board ticket", {skip:skipWithoutHost,timeout:160000}, async t=>{
  const f=await sandbox(t);
  const git=(...args)=>execFileSync("git",["-C",f.work,...args]);
  const {publicKey,privateKey}=await generateKeyPair("RS256",{extractable:true});
  const jwk={...await exportJWK(publicKey),kid:"fixture",alg:"RS256"};
  const contract=JSON.parse(await readFile(new URL("../../harness/runtime/src/contracts/compaction.json",import.meta.url),"utf8"));
  const summary=contract.cases.find(entry=>entry.op==="quality" && entry.expected).text;
  let compactions=0, midStep=false;
  let login, failure, exchanges=0, submitted, workerStep=0, leadStep=0, reviews=0, reviewedCommit=false,asked=false,answered=false;
  const call=(name,args)=>({type:"function_call",namespace:"openworker",name,call_id:randomUUID(),arguments:JSON.stringify(args)});
  const say=text=>({type:"message",role:"assistant",content:[{type:"output_text",text}]});
  const server=createServer(async(req,res)=>{
    try {
      const parts=[];for await(const part of req)parts.push(part);
      const body=Buffer.concat(parts).toString();
      if(req.url==="/.well-known/jwks.json")return res.end(JSON.stringify({keys:[jwk]}));
      if(req.url==="/api/accounts/oauth/token"){
        exchanges++;
        const form=new URLSearchParams(body);
        assert.equal(form.get("code"),"fixture-code");
        assert.equal(form.get("client_id"),"oaiapp_fixture");
        assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"),login.get("code_challenge"));
        const id=await new SignJWT({nonce:login.get("nonce")}).setProtectedHeader({alg:"RS256",kid:"fixture"}).setIssuer("https://auth.openai.com").setAudience("oaiapp_fixture").setSubject("fixture-account").setExpirationTime("1h").sign(privateKey);
        return res.end(JSON.stringify({token_type:"Bearer",id_token:id,access_token:"fixture-plan-only",refresh_token:"fixture-refresh",scope:"chatgpt.tokens.use.direct",expires_in:3600}));
      }
      assert.equal(req.headers.authorization,"Bearer fixture-plan-only");
      if(req.url==="/v1/models")return res.end(JSON.stringify({models:[{slug:"fixture-model",visibility:"list"}]}));
      assert.equal(req.url,"/v1/responses");
      const payload=JSON.parse(body);
      assert.equal(payload.model,"fixture-model");
      assert.equal(payload.store,false);
      assert.equal(payload.stream,true);
      assert.equal(payload.max_output_tokens,undefined);
      if(payload.text?.format?.name==="action_verdict"){
        reviews++;
        const input=JSON.stringify(payload.input);
        assert.match(input,/review_evidence/);
        assert.match(input,/operator_request/);
        assert.match(input,/Integrate the welcome file after checking the results/);
        assert.match(input,/collaborator/);
        assert.doesNotMatch(input,/direct_user/);
        if(input.includes("commit -qm Welcome")){
          assert.match(input,/stagedPathsBeforeCommand.*hello.txt/);
          assert.match(input,/unstagedTrackedPathsBeforeCommand/);
          assert.match(input,/clean, committed revision/);
          reviewedCommit=true;
        }
        res.writeHead(200,{"content-type":"text/event-stream"});
        return res.end("data: "+JSON.stringify({type:"response.completed",response:{status:"completed",
          output:[say(JSON.stringify({verdict:"allow",reason:"The action implements the requested fixture ticket."}))],usage:{input_tokens:20,output_tokens:5}}})+"\n\n");
      }
      if(JSON.stringify(payload.input).includes("Teammate clarification, collaborator input only.")){
        assert.match(body,/Checked that hello.txt contains Hello/);
        assert.equal(payload.tools?.length??0,0);
        return res.writeHead(200,{"content-type":"text/event-stream"}).end("data: "+JSON.stringify({type:"response.completed",response:{status:"completed",
          output:[say("The file contained Hello.")],usage:{input_tokens:20,output_tokens:5}}})+"\n\n");
      }
      if (!payload.tools?.length) {
        compactions++;
        if (workerStep===10) midStep=true;
        return res.writeHead(200,{"content-type":"text/event-stream"}).end("data: "+JSON.stringify({type:"response.completed",
          response:{status:"completed",output:[say(summary)],usage:{input_tokens:300,output_tokens:80}}})+"\n\n");
      }
      assert.equal(payload.tools[0]?.type,"namespace");
      const names=payload.tools[0].tools.map(tool=>tool.name);
      const output=payload.input.filter(i=>i.type==="function_call_output").at(-1);
      const raw=output && JSON.parse(output.output);
      const prior=raw?.structuredContent ?? (raw?.content?.[0]?.text ? JSON.parse(raw.content[0].text) : raw);
      const workerSkill = payload.input.filter(entry => typeof entry.content === "string" && entry.content.includes("Checks specific to this fixture worker"));
      assert.equal(workerSkill.length, names.includes("work__assign") ? 0 : 1);
      let reply;
      if(names.includes("work__assign")){
        if(leadStep===0){
          assert.match(JSON.stringify(payload.input),/Test the combined result with real components/);
          assert.match(JSON.stringify(payload.input),/stop polling logs/);
          reply=call("workspace__prepare",{});
        }
        else if(leadStep===1){
          assert.ok(prior.shellCwd && prior.path && prior.path!==prior.shellCwd);
          reply=call("work__create",{title:"Add a welcome file",criteria:"hello.txt contains Hello",role:"implementer",strategy:"single",parentId:"work-1"});
        }
        else if(leadStep===2)reply=call("work__plan_milestones",{id:prior.item.id,revision:prior.item.revision,
          milestones:["Plan","Write","Test"].map(title=>({title,criteria:"Complete "+title,compactAfter:true}))});
        else if(leadStep===3)reply=call("work__assign",{id:prior.item.id,revision:prior.item.revision,worker:"implementer-1"});
        else if(submitted && payload.input.some(i=>i.role==="user" && JSON.stringify(i).includes("work-2 is ready for review"))){
          assert.match(JSON.stringify(payload.input),/continue the user's existing request through completion/);
          if(!asked){asked=true;reply=call("team__ask_peer",{ticket:"work-2",question:"What did the check show?"});}
          else if(!answered){
            assert.equal(prior?.answer,"The file contained Hello.",JSON.stringify(prior));
            answered=true;
            reply=call("work__get",{id:"work-2"});
          }
          else if (prior?.item?.status === "done") reply=say("Integrated and accepted.");
          else if (prior?.item?.integrated) reply=call("work__review",{id:"work-2", revision:prior.item.revision, outcome:"accept", note:"Verified the submitted welcome file."});
          else if (prior?.item?.status === "review") reply=call("workspace__integrate",{id:"work-2",revision:prior.item.revision});
          else reply=call("work__get",{id:"work-2"});
        }else reply=say("Assigned.");
        leadStep++;
      }else {
        if(workerStep===0){
          assert.match(JSON.stringify(payload.input),/Verify your own work against each acceptance criterion/);
          assert.match(JSON.stringify(payload.input),/Keep local Git commits separate/);
        }
        if (workerStep===3 || workerStep===7) {
          assert.match(JSON.stringify(payload.input),/Continue the same assignment work-2/);
          assert.match(JSON.stringify(payload.input),/<compacted-history>/);
        }
        const finish = milestone => call("work__complete_milestone",{id:"work-2",revision:prior.item.revision,milestone,evidence:"Checked "+milestone});
        const steps=[
          ()=>call("work__get",{id:"work-2"}),
          ()=>finish("M1"),
          ()=>say("Planned."),
          ()=>call("coding__write_file",{path:"hello.txt",content:"Hello\n"}),
          ()=>call("work__get",{id:"work-2"}),
          ()=>finish("M2"),
          ()=>say("Written."),
          ()=>call("work__get",{id:"work-2"}),
          ()=>call("work__update_milestone",{id:"work-2",revision:prior.item.revision,milestone:"M3",progress:"Verify hello.txt against the original requirement."}),
          ()=>call("work__get",{id:"work-2"}),
          ()=>finish("M3"),
          ()=>call("work__request_input",{id:"work-2",revision:prior.item.revision,kind:"question",prompt:"Which greeting should I keep?"}),
          ()=>say("Waiting for a reply on the ticket."),
          ()=>{assert.match(JSON.stringify(payload.input),/Keep the Hello greeting/);return call("work__get",{id:"work-2"});},
          ()=>call("coding__run_shell",{command:"git add -- hello.txt"}),
          ()=>call("coding__run_shell",{command:"git -c user.name=Fixture -c user.email=fixture@localhost commit -qm Welcome -- hello.txt && git show HEAD:hello.txt"}),
          ()=>call("workspace__submit",{}),
          ()=>{submitted=prior.submission.commit;return call("work__report",{id:"work-2",expected_ticket_revision:prior.item.revision,outcome:"ready_for_review",summary:"Added hello.txt.",commit:submitted,details:"Checked that hello.txt contains Hello."});},
          ()=>say("Completed the assignment."),
        ];
        reply=(steps[workerStep++] ?? steps.at(-1))();
      }
      res.writeHead(200,{"content-type":"text/event-stream"});
      const forceAuto = !names.includes("work__assign") && workerStep===10;
      res.end("data: "+JSON.stringify({type:"response.completed",response:{status:"completed",output:[reply],usage:{input_tokens:forceAuto ? 150000 : 20,output_tokens:5}}})+"\n\n");
    }catch(error){failure=error;res.writeHead(500).end();}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close();});
  const env={...f.env,OPENWORKER_CLI_SCRIPTED:"",ANTHROPIC_API_KEY:"",PLAN_TEST_ORIGIN:"http://127.0.0.1:"+server.address().port,
    NODE_OPTIONS:"--import="+new URL("./fixtures/chatgpt-plan.mjs",import.meta.url)};
  let loginText="";
  const signin=cli(["providers","chatgpt"],{cwd:f.work,env,onStderr:s=>{loginText=s;}});
  t.after(()=>signin.child.kill());
  const link=await until(()=>loginText.match(/https:\/\/auth.openai.com\/\S+/)?.[0]);
  login=new URL(link).searchParams;
  const callback=new URL(login.get("redirect_uri"));
  callback.search=new URLSearchParams({code:"fixture-code",state:login.get("state"),client_id:"oaiapp_fixture"}).toString();
  await fetch(callback);
  const result=await signin;assert.equal(result.code,0,result.stderr);
  assert.equal((await stat(join(f.home,"chatgpt-plan.json"))).mode & 0o077,0);
  let log="";
  const team=cli(["team","--approval-mode","auto-approve"],{cwd:f.work,env,onStdout:s=>{log=s;}});
  t.after(()=>team.child.kill());
  team.child.stdin.write("/board-links\n");
  const board=await until(async()=>{
    if(team.child.exitCode!==null)throw Error("Team stopped during startup: "+(await team).stderr.slice(-500));
    return privateBoard(log);
  },40000);
  const snapshot=async()=>(await fetch(new URL("snapshot.json",board.url))).json();
  const check=fn=>until(async()=>{if(failure)throw failure;return fn(await snapshot());},50000);
  assert.deepEqual(await readdir(f.work),[]);
  const dir = join(f.work, ".agents", "skills", "welcome-check");
  await mkdir(dir, {recursive:true});
  await writeFile(join(dir,"SKILL.md"),"Checks specific to this fixture worker");
  const skills=await fetch(new URL("api/worker-access",board.url),{method:"POST",
    headers:{origin:new URL(board.url).origin,"Content-Type":"application/json","X-OpenWorker-Write":board.key},
    body:JSON.stringify({action:"role-skills",role:"implementer"})});
  const {assigned}=await skills.json();
  assert.deepEqual(assigned,["bundled:artifact-design"]);
  const setSkills = key => fetch(new URL("api/worker-access",board.url), {method:"POST",
    headers:{origin:new URL(board.url).origin,"Content-Type":"application/json","X-OpenWorker-Write":key},
    body:JSON.stringify({action:"set-role-skills",role:"implementer",skills:["project:welcome-check"],previous:assigned})});
  assert.equal((await setSkills("viewer")).status,403);
  assert.equal((await setSkills(board.key)).status,200);
  const workerModel=await fetch(new URL("api/worker-access",board.url),{method:"POST",
    headers:{origin:new URL(board.url).origin,"Content-Type":"application/json","X-OpenWorker-Write":board.key},
    body:JSON.stringify({action:"model",name:"implementer-1",revision:0,model:"chatgpt/fixture-model",
      limits:{contextWindow:24000,compactAtPercent:50}})});
  assert.equal(workerModel.status,200);
  const profile=(await snapshot()).workBoard.published;
  const procedure=async(path,args)=>fetch(new URL("api/procedures"+path,board.url),{method:"POST",
    headers:{origin:new URL(board.url).origin,"Content-Type":"application/json","X-OpenWorker-Write":board.key},body:JSON.stringify(args)});
  assert.equal((await procedure("",{profile:{...profile,compactPolicy:"selected"},revision:0,makeDefault:false})).status,200);
  assert.equal((await procedure("/publish",{mode:0,revision:1})).status,200);
  const parent=await fetch(new URL("api/cards",board.url),{method:"POST",
    headers:{origin:new URL(board.url).origin,"Content-Type":"application/json","X-OpenWorker-Write":board.key},
    body:JSON.stringify({requestId:randomUUID(),route:"lead",title:"Have implementer-1 add and test a welcome file.",
      criteria:"Integrate the welcome file after checking the results.",autoCompleteOnSubtasksDone:true})});
  assert.equal(parent.status,201);
  const waiting=await check(state=>state.tasks.some(t=>t.status==="waiting") &&
    state.workBoard.items.find(i=>i.id==="work-2" && i.humanRequest));
  assert.equal(waiting.humanRequest.kind,"question");
  const answer=await fetch(new URL("api/cards/work-2/respond",board.url),{method:"POST",
    headers:{origin:new URL(board.url).origin,"Content-Type":"application/json","X-OpenWorker-Write":board.key},
    body:JSON.stringify({action:"answer",revision:waiting.revision,note:"Keep the Hello greeting"})});
  assert.equal(answer.status,200);
  const item=await check(s=>{
    const task=s.tasks.find(t=>t.status==="failed");
    if(task)throw Error(task.result);
    if(s.approvals?.length)throw Error("Unexpected pending approval "+s.approvals[0].tool);
    if(s.sessionTrace.turns.at(-1)?.status==="failed")throw Error(s.sessionTrace.turns.at(-1).result);
    return s.workBoard.items.find(i=>i.id==="work-2" && i.status==="done");
  }).catch(async e=>{const s=await snapshot();throw Error(e.message+"; "+JSON.stringify({leadStep,workerStep,items:s.workBoard.items.map(i=>[i.id,i.status]),events:s.sessionTrace.turns.at(-1)?.events?.map(e=>[e.label,e.detail])}));});
  assert.ok((await snapshot()).workBoard.leadActivity.some(c=>c.action==="Prepared Git workspace"));
  const state = await snapshot();
  assert.equal(item.parentId,"work-1");
  assert.equal(item.strategy,"single");
  assert.equal(item.taskId,waiting.taskId);
  assert.equal(item.humanHistory[0].note,"Keep the Hello greeting");
  assert.equal(item.implementationOwner,"implementer-1");
  const workerContext=state.workBoard.telemetry.contexts.find(c=>c.agent==="implementer-1");
  assert.equal(workerContext.tools,undefined,"View mode omits the registered tool inventory");
  assert.ok(workerContext.compactions>=3,"Inspect counts milestone and automatic compactions");
  const operator=await (await fetch(new URL("snapshot.json",board.url),{headers:{"X-OpenWorker-Write":board.key}})).json();
  const workerTools=operator.workBoard.telemetry.contexts.find(c=>c.agent==="implementer-1").tools;
  assert.ok(workerTools.some(name=>name.includes("submit")), "worker tools include submission");
  assert.ok(!workerTools.some(name=>name.endsWith("__assign")), "worker tools exclude Lead assignment");
  assert.ok(midStep,"automatic compaction during M3");
  assert.ok(compactions>=3);
  assert.deepEqual(item.milestones.map(m=>m.compacted),["compacted","compacted",undefined]);
  assert.equal(state.tasks.filter(task=>task.worker==="implementer-1").length,1);
  assert.equal(state.workBoard.items[0].status,"done");
  assert.equal(state.workBoard.items[0].autoCompleted,true);
  assert.ok(state.workBoard.telemetry.contexts.find(c=>c.agent==="implementer-1")?.skills.some(s=>s.name==="welcome-check" && s.source==="project"));
  assert.ok(state.tasks.some(t=>t.trace?.some(e=>e.label==="Loaded project skill · welcome-check")));
  assert.equal(item.assignee,"implementer-1");
  assert.ok(answered);
  assert.match(item.discussion.at(-1).text,/collaborator input.*The file contained Hello/);
  assert.equal(item.execution.runtime,"openworker");
  assert.equal(item.integrated.submission,submitted);
  assert.equal(git("show",item.integrated.commit+":hello.txt").toString(),"Hello\n");
  assert.equal(git("show",submitted+":hello.txt").toString(),"Hello\n");
  assert.equal(exchanges,1);
  assert.ok(reviews>0,"the native worker requested AI review of its tool calls");
  assert.ok(reviewedCommit,"the reviewer received Git evidence for the actual commit");
  team.child.stdin.end("/exit\n");
  assert.equal((await team).code,0);
});
