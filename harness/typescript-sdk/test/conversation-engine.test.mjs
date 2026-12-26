import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Harness,scorers} from '../dist/index.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>e?.code==='InvalidInput'&&pattern.test(e.message);
const stream=(res,text,usage)=>{
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end(`data: ${JSON.stringify({id:'fixture',choices:[{index:0,delta:{content:text},finish_reason:'stop'}]})}\n\n`+
    `data: ${JSON.stringify({id:'fixture',choices:[],usage})}\n\ndata: [DONE]\n\n`);
};
const verdict=(v,r)=>JSON.stringify({verdict:v,reason:r});

/** One local model server: the agent (model `worker`) answers each message; the judge (model `judge`) gives the next of `answers`. */
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'evals-talk-'));
  const state={answers:[],asked:[]};
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const request=JSON.parse(body);
    if(request.model==='judge'){
      state.asked.push(request);
      const answer=state.answers.shift();
      if(answer===undefined){res.writeHead(500,{'Content-Type':'application/json'});res.end('{"error":{"message":"down"}}');return;}
      return stream(res,answer,{prompt_tokens:300,completion_tokens:20,total_tokens:320});
    }
    const last=request.messages.filter(m=>m.role==='user').at(-1);
    const text=typeof last?.content==='string'?last.content:JSON.stringify(last?.content);
    stream(res,`You said: ${text.slice(0,40)}`,{prompt_tokens:100,completion_tokens:5,total_tokens:105});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const handles=[];
  t.after(async()=>{
    for(const h of handles) await h.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  const open=async()=>{
    const h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
      evals:{evidence:{userInput:true,assistantOutput:true,maxBytes:4096},judge:{model:{connection:'Fixture',model:'judge'}}}});
    handles.push(h);
    await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
    const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'worker'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
    return {h,agent};
  };
  return {state,open};
}
const say=async(session,text)=>(await (await session.send(text)).result()).turnId;
const counts=async h=>(await h.observability.health()).evals.rules.find(r=>r.rule==='talk')?.counts.conversations;
async function until(read,ok,what){
  for(let n=0;n<100;n++){const value=await read();if(ok(value))return value;await new Promise(r=>setTimeout(r,100));}
  assert.fail(`timed out waiting for ${what}: ${JSON.stringify(await read())}`);
}

test('a conversation the app ends is judged once, and a failure reaches onFail',{skip,timeout:180000},async t=>{
  const {state,open}=await fixture(t);
  let {h,agent}=await open();
  const failed=[];
  const rules=[{name:'talk',conversation:{checks:[scorers.finished(),scorers.judge('The agent stays polite.',{name:'polite',about:'every_turn'})]},
    onFail:(v,c)=>{failed.push([v,c]);}}];
  await h.evaluate('worker',rules);
  const session=await agent.newSession({scratch:true});
  const first=await say(session,'Hi there');
  const second=await say(session,'Where is my order?');
  // The earlier turn's record now holds its request (it used to be the latest turn's only).
  const earlier=await h.observability.runRecord({sessionId:session.id,turnId:first});
  assert.equal(earlier.input,'Hi there');
  assert.equal(earlier.status,'completed');

  state.answers.push(verdict('fail','The second reply is curt.'));
  await session.endConversation();
  const done=await until(()=>counts(h),c=>c?.scored===1,'the conversation to be judged');
  assert.deepEqual([done.ended,done.ended_by_app,done.failed],[1,1,1]);
  await until(async()=>failed.length,n=>n===1,'onFail');
  const [v,c]=failed[0];
  assert.deepEqual(c,{turns:[first,second],endedBy:'app'});
  assert.equal(v.turnId,second);
  assert.equal(v.outcome,'fail');
  const polite=v.results.find(r=>r.criterion==='polite');
  assert.equal(polite.outcome,'fail');
  assert.deepEqual([polite.settings.turns_seen,polite.settings.turns_total,polite.settings.pieces,polite.settings.about],[2,2,1,'every_turn']);
  assert.equal(v.results.find(r=>r.criterion==='finished').outcome,'pass');
  // The judge read the whole conversation, both requests included, as data.
  const asked=JSON.stringify(state.asked[0]);
  assert.match(asked,/You grade a conversation/);
  assert.match(asked,/Hi there/);
  assert.match(asked,/Where is my order\?/);

  // One more turn and an end: too short to check.
  const third=await say(session,'Thanks');
  await session.endConversation();
  await until(()=>counts(h),c=>c?.too_short===1,'the short conversation to be counted');
  assert.equal(state.asked.length,1);
  const cut=await h.observability.conversations(session.id);
  assert.deepEqual(cut.map(s=>[s.turns,s.endedBy,s.ready]),[[[first,second],'app',true],[[third],'app',true]]);
  assert.deepEqual(cut[1].background,[first,second]);
  assert.deepEqual((await h.observability.conversations(session.id,{maxTurns:2})).map(s=>s.turns.length),[2,1]);

  // After a restart the rules are set again: nothing is judged twice.
  await h.shutdown();
  ({h,agent}=await open());
  await h.evaluate('worker',rules);
  await until(async()=>(await h.observability.health()).evals.conversations.sweeps,n=>n>=1,'a sweep');
  assert.equal((await counts(h)).scored,0);
  assert.equal(state.asked.length,1);
});

test('scoreConversation scores any stretch now, and conversation checks written wrongly are refused',{skip,timeout:180000},async t=>{
  const {state,open}=await fixture(t);
  const {h,agent}=await open();
  const session=await agent.newSession({scratch:true});
  const turns=[];
  for(const text of ['Hello','My parcel is late','It is order 42']) turns.push(await say(session,text));

  state.answers.push(verdict('pass','Polite throughout.'));
  const all=await h.observability.scoreConversation(session.id,[scorers.finished(),scorers.judge('The agent stays polite.',{name:'polite'})]);
  assert.deepEqual(all.turns,turns);
  assert.equal(all.verdict.outcome,'pass');
  assert.equal(all.verdict.turnId,turns[2]);
  assert.match(JSON.stringify(state.asked[0]),/My parcel is late/);
  // A stretch, with the turn before it as background.
  state.answers.push(verdict('pass','Fine.'));
  const part=await h.observability.scoreConversation(session.id,[scorers.judge('The agent stays polite.')],{fromTurnId:turns[1],toTurnId:turns[2]});
  assert.deepEqual(part.turns,turns.slice(1));
  assert.match(JSON.stringify(state.asked[1]),/background/);
  // A judge that fails twice is an error, never a fail.
  const broken=await h.observability.scoreConversation(session.id,[scorers.judge('The agent stays polite.')]);
  assert.equal(broken.verdict.outcome,'error');

  await assert.rejects(h.observability.scoreConversation(session.id,[scorers.custom('mine',()=>true)]),refused(/written as code/));
  await assert.rejects(h.observability.scoreConversation(session.id,[scorers.noFilesLost()]),refused(/file check/));
  await assert.rejects(h.observability.scoreConversation(session.id,[scorers.finished()],{fromTurnId:turns[2],toTurnId:turns[0]}),refused(/no turns/));
  await assert.rejects(h.observability.scoreConversation(session.id,[scorers.finished()],{fromTurnId:'nope'}),refused(/no turn `nope`/));
  await assert.rejects(h.evaluate('worker',[{name:'bad',turn:[scorers.judge('Polite.',{about:'outcome'})]}]),refused(/`about` is for a conversation/));
  await assert.rejects(h.evaluate('worker',[{name:'bad',turn:[scorers.finished()],conversation:{checks:[scorers.finished()]}}]),refused(/both a turn check and a conversation check/));
  await assert.rejects(h.evaluate('worker',[{name:'bad',conversation:{checks:[scorers.finished()],idleMinutes:0}}]),refused(/idle_minutes/));
  assert.throws(()=>scorers.judge('Polite.',{about:'sometimes'}),refused(/about/));
  const fresh=await agent.newSession({scratch:true});
  await assert.rejects(fresh.endConversation(),refused(/no turns yet/));
});
