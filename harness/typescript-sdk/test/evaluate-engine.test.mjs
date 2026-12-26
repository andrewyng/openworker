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
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

/** A local model server: the agent (`worker`) replies "Your order ships today."; the judge (`judge`) gives the next of `answers`. */
async function fixture(t,start={}){
  const root=await mkdtemp(join(tmpdir(),'evals-live-'));
  const state={answers:[],asked:0};
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const request=JSON.parse(body);
    if(request.model==='judge'){state.asked++;return stream(res,state.answers.shift()??'{"verdict":"pass","reason":"ok"}',{prompt_tokens:50,completion_tokens:5,total_tokens:55});}
    stream(res,'Your order ships today.',{prompt_tokens:100,completion_tokens:5,total_tokens:105});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let h;
  t.after(async()=>{
    await h?.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
    evals:{evidence:{userInput:true,assistantOutput:true,maxBytes:4096},judge:{model:{connection:'Fixture',model:'judge'}}},...start(root)});
  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'worker'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  const send=async(text='Where is my order?',workspace)=>{
    const session=await agent.newSession(workspace?{workspace,scratch:false}:{scratch:true});
    const result=await (await session.send(text)).result();
    return {sessionId:session.reference().session_id,turnId:result.turnId};
  };
  return {h,state,send,root};
}
/** Health counts of one rule, once `done` holds for the counts of every rule, or after 30 seconds. */
async function countsWhen(h,done){
  const until=Date.now()+30000;
  for(;;){
    const evals=(await h.observability.health()).evals;
    if(done(evals.rules)||Date.now()>until) return Object.fromEntries(evals.rules.map(r=>[r.rule,{...r.counts,active:r.active}]));
    await sleep(100);
  }
}

test('rules on an agent score its live turns, save the scores, and call onFail',{skip,timeout:120000},async t=>{
  const {h,state,send}=await fixture(t,root=>({recording:{database:{type:'sqlite',path:join(root,'r.sqlite')},evaluations:true}}));
  const failed=[];
  state.answers.push('{"verdict":"fail","reason":"It never apologises."}');
  await h.evaluate('worker',[
    {name:'basic',turn:[scorers.finished(),scorers.replyContains('refund')],save:true,onFail:v=>{failed.push(['basic',v.turnId,v.outcome]);}},
    {name:'mine',turn:[scorers.finished(),scorers.custom('replied',run=>run.record.finalOutput!==null)],save:true},
    {name:'judged',turn:[scorers.judge('The reply apologises.',{name:'apologises'})],onFail:v=>{failed.push(['judged',v.results[0].reason]);}},
    {name:'rare',turn:[scorers.finished()],sample:0.000001},
  ]);
  const turn=await send();
  const counts=await countsWhen(h,rules=>rules.filter(r=>r.rule!=='rare').every(r=>r.counts.scored===1)&&failed.length===2);
  assert.deepEqual([counts.basic.ended,counts.basic.scored,counts.basic.failed,counts.basic.saved],[1,1,1,2]);
  assert.deepEqual([counts.mine.scored,counts.mine.passed,counts.mine.sent_to_app,counts.mine.saved],[1,1,1,2]);
  assert.deepEqual([counts.judged.scored,counts.judged.failed,counts.judged.saved],[1,1,0]);
  assert.deepEqual([counts.rare.not_sampled,counts.rare.scored],[1,0]);
  assert.equal(state.asked,1);
  failed.sort((a,b)=>a[0].localeCompare(b[0]));
  assert.deepEqual(failed,[['basic',turn.turnId,'fail'],['judged','It never apologises.']]);
  const saved=(await h.observability.evaluations({...turn,limit:25})).results.map(r=>r.evaluation.result.name).sort();
  assert.deepEqual(saved,['finished','finished','replied','reply_contains']);
  // The judge's cost is counted with the judge.
  assert.equal((await h.observability.health()).judge.calls,1);
});

test('rules that cannot work are refused when they are given',{skip,timeout:120000},async t=>{
  const {h}=await fixture(t,()=>({evals:{evidence:{userInput:true,assistantOutput:true,maxBytes:4096}}}));
  await assert.rejects(h.evaluate('nobody',[{name:'a',turn:[scorers.finished()]}]),refused(/there is no agent/));
  await assert.rejects(h.evaluate('worker',[{name:'files',turn:[scorers.noFilesLost()]}]),refused(/folder listings/));
  await assert.rejects(h.evaluate('worker',[{name:'saving',turn:[scorers.finished()],save:true}]),refused(/evaluation storage/));
  await assert.rejects(h.evaluate('worker',[{name:'judged',turn:[scorers.judge('Polite.')]}]),refused(/needs a model/));
  await assert.rejects(h.evaluate('worker',[{name:'bad name',turn:[scorers.finished()]}]),refused(/cannot name a rule/));
  await assert.rejects(h.evaluate('worker',[{name:'twice',turn:[scorers.finished(),scorers.finished()]}]),refused(/two checks are named/));
  await assert.rejects(h.evaluate('worker',[{name:'s',turn:[scorers.finished()],sample:2}]),refused(/sample/));
  // Nothing was taken.
  assert.deepEqual((await h.observability.health()).evals.rules,[]);
});

test('a judge rule needs message text to read',{skip,timeout:120000},async t=>{
  const {h}=await fixture(t,()=>({evals:{judge:{model:{connection:'Fixture',model:'judge'}}}}));
  await assert.rejects(h.evaluate('worker',[{name:'judged',turn:[scorers.judge('Polite.')]}]),refused(/userInput or assistantOutput/));
});

test('turns of the eval runner are left to the runner, and an empty list stops the rules',{skip,timeout:120000},async t=>{
  const {h,send}=await fixture(t,()=>({}));
  await h.evaluate('worker',[{name:'basic',turn:[scorers.finished()]}]);
  const dataset=await h.observability.parseDataset('{"id":"a","input":"Where is my order?","checks":[{"type":"finished"}]}');
  const report=await h.observability.runEvals(dataset,trial=>send(trial.case.input,trial.dir),{experiment:'skip'});
  assert.equal(report.totals.trialsPassed,1);
  let counts=await countsWhen(h,rules=>rules[0]?.counts.trials===1);
  assert.deepEqual([counts.basic.ended,counts.basic.trials,counts.basic.scored],[1,1,0]);
  await send();
  counts=await countsWhen(h,rules=>rules[0]?.counts.scored===1);
  assert.deepEqual([counts.basic.ended,counts.basic.scored,counts.basic.passed],[2,1,1]);
  await h.evaluate('worker',[]);
  await send();
  await sleep(500);
  counts=await countsWhen(h,()=>true);
  assert.deepEqual([counts.basic.active,counts.basic.ended],[false,2]);
});
