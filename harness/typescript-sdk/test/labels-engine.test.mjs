import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Harness,scorers} from '../dist/index.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>pattern.test(e?.message??'');
const stream=res=>{
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end(`data: ${JSON.stringify({id:'fixture',choices:[{index:0,delta:{content:'Done.'},finish_reason:'stop'}]})}\n\n`+
    `data: ${JSON.stringify({id:'fixture',choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})}\n\ndata: [DONE]\n\n`);
};
const KEYS=['feature','channel','action','complaint'];

async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'evals-labels-'));
  const server=createServer(async(req,res)=>{for await(const _ of req);stream(res);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const handles=[];
  t.after(async()=>{
    for(const h of handles) await h.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  const open=async(agentLabels={labelKeys:KEYS,labels:{channel:'web'}})=>{
    const h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
      evals:{evidence:{userInput:true,assistantOutput:true,maxBytes:4096}}});
    handles.push(h);
    await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
    const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'m'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'},...agentLabels});
    return {h,agent};
  };
  return {open};
}
const say=async(session,text,labels)=>({sessionId:session.id,turnId:(await (await session.send(text,labels?{labels}:{})).result()).turnId});

test('labels from the agent, the session and the send mark each turn, and pick turns for lists, sums and rules',{skip,timeout:180000},async t=>{
  const {open}=await fixture(t);
  let {h,agent}=await open();
  await h.evaluate('worker',[
    {name:'billing',when:{labels:{feature:'billing'}},turn:[scorers.finished()]},
    {name:'refunds',when:{toolCalled:'orders.refund'},turn:[scorers.finished()]},
  ]);
  const billing=await agent.newSession({scratch:true,labels:{feature:'billing'}});
  const first=await say(billing,'Refund my order',{action:'refund-button'});
  // The narrower level wins: the send over the session over the agent.
  const second=await say(billing,'Where is it?',{feature:'orders'});
  await billing.setLabels({feature:'shipping'});
  const third=await say(billing,'When does it ship?');
  const plain=await say(await agent.newSession({scratch:true}),'Hello');
  assert.deepEqual(await h.observability.turnLabels(first),{channel:'web',feature:'billing',action:'refund-button'});
  assert.deepEqual(await h.observability.turnLabels(second),{channel:'web',feature:'orders'});
  assert.deepEqual(await h.observability.turnLabels(third),{channel:'web',feature:'shipping'});
  assert.deepEqual(await h.observability.turnLabels(plain),{channel:'web'});
  // Afterwards: a past turn gains a label; the others are kept.
  assert.deepEqual(await h.observability.labelTurn(second,{complaint:'yes'}),{channel:'web',feature:'orders',complaint:'yes'});

  // Lists, sums and scoring again pick by label.
  const listed=await h.observability.listRuns({labels:{feature:'billing'}});
  assert.deepEqual(listed.runs.map(r=>r.turn_id),[first.turnId]);
  assert.equal(listed.runs[0].labels.action,'refund-button');
  assert.equal((await h.observability.listRuns({labels:{channel:'web'}})).runs.length,4);
  const sum=await h.observability.runSummary({labels:{feature:'shipping'}});
  assert.equal(sum.summary.all.runs,1);
  const again=await h.observability.scoreTurns({labels:{complaint:'yes'}},[scorers.finished()]);
  assert.deepEqual(again.map(s=>[s.turnId,s.verdict.outcome]),[[second.turnId,'pass']]);

  // Rules: only the billing turn is scored; no turn called the refund tool.
  const counts=async name=>(await h.observability.health()).evals.rules.find(r=>r.rule===name).counts;
  for(let n=0;n<100&&(await counts('refunds')).not_matched<4;n++) await new Promise(r=>setTimeout(r,100));
  const b=await counts('billing');
  assert.deepEqual([b.ended,b.not_matched,b.scored,b.passed],[4,3,1,1]);
  assert.deepEqual([(await counts('refunds')).not_matched,(await counts('refunds')).scored],[4,0]);

  // Labels are kept in the journal: still there after a restart.
  await h.shutdown();
  ({h,agent}=await open());
  await agent.ready();
  assert.deepEqual(await h.observability.turnLabels(first),{channel:'web',feature:'billing',action:'refund-button'});
});

test('labels written wrongly are refused before a turn runs',{skip,timeout:180000},async t=>{
  const {open}=await fixture(t);
  const {h,agent}=await open();
  const session=await agent.newSession({scratch:true});
  await assert.rejects(say(session,'Hi',{featur:'billing'}),refused(/`featur` is not declared on the agent; its names are: action, channel, complaint, feature/));
  await assert.rejects(say(session,'Hi',{feature:'dana@example.com'}),refused(/email address/));
  await assert.rejects(say(session,'Hi',{feature:'a'.repeat(101)}),refused(/1 to 100/));
  // A refused send ran no turn.
  assert.equal((await h.observability.listRuns({sessionId:session.id})).runs.length,0);
  await assert.rejects(agent.newSession({scratch:true,labels:{tier:'gold'}}),refused(/`tier` is not declared/));
  await assert.rejects(session.setLabels({feature:3}),refused(/text value/));
  await assert.rejects(h.evaluate('worker',[{name:'x',when:{labels:{tier:'gold'}},turn:[scorers.finished()]}]),refused(/`tier` is not declared on the agent/));
  await assert.rejects(h.evaluate('worker',[{name:'x',when:{},turn:[scorers.finished()]}]),refused(/`when` gives labels or a tool/));
  const turn=await say(session,'Hi');
  // run() takes labels like send().
  const ran=await session.run('Hi again',{labels:{action:'run'}});
  assert.deepEqual(await h.observability.turnLabels({sessionId:session.id,turnId:ran.turnId}),{channel:'web',action:'run'});
  await assert.rejects(h.observability.labelTurn({sessionId:session.id,turnId:'nope'},{feature:'x'}),refused(/no turn `nope`/));
  await assert.rejects(h.observability.labelTurn(turn,{feature:'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'}),refused(/secret/));
  // A bad name on the agent is refused when the agent is used.
  const bad=h.createAgent({name:'other',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'m'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'},labelKeys:['Feature']});
  await assert.rejects(bad.newSession({scratch:true}),refused(/cannot name a label/));
  // An agent that declared nothing: labels say to declare names first.
  const none=h.createAgent({name:'third',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'m'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  await assert.rejects(none.newSession({scratch:true,labels:{feature:'x'}}),refused(/labelKeys/));
});
