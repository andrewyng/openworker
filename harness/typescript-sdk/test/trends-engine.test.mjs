import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Harness,scorers} from '../dist/index.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>e?.code==='InvalidInput'&&pattern.test(e.message);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const stream=(res,text)=>{
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end(`data: ${JSON.stringify({id:'fixture',choices:[{index:0,delta:{content:text},finish_reason:'stop'}]})}\n\n`+
    `data: ${JSON.stringify({id:'fixture',choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})}\n\ndata: [DONE]\n\n`);
};

async function fixture(t,start=root=>({recording:{database:{type:'sqlite',path:join(root,'r.sqlite')},evaluations:true}})){
  const root=await mkdtemp(join(tmpdir(),'evals-trends-'));
  const server=createServer(async(req,res)=>{for await(const _ of req);stream(res,'Your order ships today.');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let h;
  t.after(async()=>{
    await h?.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',...start(root)});
  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'m'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  const send=async()=>{
    const session=await agent.newSession({scratch:true});
    const result=await (await session.send('Where is my order?')).result();
    return {sessionId:session.reference().session_id,turnId:result.turnId};
  };
  return {h,send,root};
}

test('saved scores give a trend, drops, a file and an onDrop timer',{skip,timeout:180000},async t=>{
  const {h,send,root}=await fixture(t);
  const since=Date.now()-1000;
  await h.evaluate('worker',[{name:'basic',turn:[scorers.finished(),scorers.replyContains('refund')],save:true}]);
  const turns=[];
  for(let i=0;i<3;i++)turns.push(await send());
  // A person's thumbs down on the first turn, saved as a score.
  await h.observability.recordEvaluation(turns[0],{id:'thumbs-1',name:'thumbs',evaluator:{name:'support-app',version:'1',source:'human'},status:'completed',score:{type:'boolean',value:false},createdMs:Date.now()});
  // The live rule saves in the background: wait for its six scores.
  let trend;
  for(const until=Date.now()+30000;;){
    trend=await h.observability.scoreTrend({since,bucket:'day'});
    if(trend.points.reduce((n,p)=>n+p.scored,0)>=7||Date.now()>until)break;
    await sleep(200);
  }
  assert.equal(trend.complete,true);
  const by=Object.fromEntries(trend.points.map(p=>[p.name,p]));
  assert.deepEqual([by.finished.passed,by.finished.failed,by.finished.pass_rate],[3,0,1]);
  // No reply text is kept as evidence here, so the reply check cannot decide.
  assert.deepEqual([by.reply_contains.insufficient,by.reply_contains.pass_rate],[3,null]);
  assert.equal(by.finished.experiment,null);
  assert.equal(by.thumbs.failed,1);
  // Filters.
  const human=await h.observability.scoreTrend({since,source:'human'});
  assert.deepEqual(human.points.map(p=>p.name),['thumbs']);
  const one=await h.observability.scoreTrend({since,name:'finished',liveOnly:true});
  assert.deepEqual(one.points.map(p=>p.name),['finished']);
  assert.deepEqual((await h.observability.scoreTrend({since,experiment:'nope'})).points,[]);

  // Drops: the baseline window is empty, so nothing has dropped yet.
  const drops=await h.observability.scoreDrops({windowHours:1,baselineHours:24,minScored:1});
  assert.deepEqual(drops.drops,[]);
  assert.equal(drops.checks_looked_at,3);
  assert.equal(drops.window_start_ms,drops.now_ms-3600000);

  // A file of saved scores, one per line, the oldest first.
  const file=join(root,'scores.jsonl');
  const written=await h.observability.exportScores(file,{since});
  assert.equal(written,7);
  const lines=(await readFile(file,'utf8')).trim().split('\n').map(l=>JSON.parse(l));
  assert.equal(lines.length,7);
  assert.ok(lines.every((l,i)=>i===0||l.recorded_ms>=lines[i-1].recorded_ms));
  assert.ok(lines.every(l=>l.evaluation.target.session_hash.length===64));
  assert.equal(await h.observability.exportScores(file,{since,source:'human'}),1);
  await assert.rejects(stat(`${file}.part`));

  // onDrop asks at once and on a timer; with no drop it is not called.
  const fell=[];const failed=[];
  const watch=h.observability.onDrop(f=>fell.push(f),{windowHours:1,baselineHours:24,minScored:1,everyMinutes:1/60,onError:e=>failed.push(e)});
  await sleep(2500);
  watch.stop();
  assert.deepEqual([fell,failed],[[],[]]);

  // Wrong requests are refused in words.
  await assert.rejects(h.observability.scoreTrend({since:Date.now()+10000}),refused(/before `until_ms`/));
  await assert.rejects(h.observability.scoreTrend({since:0}),refused(/at most 90 days/));
  await assert.rejects(h.observability.scoreTrend({since,liveOnly:true,experiment:'x'}),refused(/cannot be used together/));
  await assert.rejects(h.observability.scoreDrops({fall:2}),refused(/`fall`/));
  assert.throws(()=>h.observability.onDrop(()=>{},{everyMinutes:0}),refused(/once a second/));
});

test('trends say in words that they need saved scores',{skip,timeout:120000},async t=>{
  const {h}=await fixture(t,()=>({}));
  await assert.rejects(h.observability.scoreTrend({since:Date.now()-1000}),refused(/turn on recording with `evaluations`/));
  await assert.rejects(h.observability.scoreDrops(),refused(/turn on recording/));
});
