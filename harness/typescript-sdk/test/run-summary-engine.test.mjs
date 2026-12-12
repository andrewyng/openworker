import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Harness} from '../dist/index.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>(e?.code==='InvalidInput'||e?.code==='Remote'||e?.code==='Protocol')&&pattern.test(e.message);
const stream=(res,text,usage)=>{
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end(`data: ${JSON.stringify({id:'fixture',choices:[{index:0,delta:{content:text},finish_reason:'stop'}]})}\n\n`+
    `data: ${JSON.stringify({id:'fixture',choices:[],usage})}\n\ndata: [DONE]\n\n`);
};

/** A local model server that always replies, reporting 100 tokens in and 5 out. Recording is off. */
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'evals-runs-'));
  const server=createServer(async(req,res)=>{
    for await(const _ of req);
    stream(res,'Your order ships today.',{prompt_tokens:100,completion_tokens:5,total_tokens:105});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const open={h:undefined};
  t.after(async()=>{
    await open.h?.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  const start=async()=>{
    const h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off'});
    open.h=h;
    await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
    const agents={};
    for(const name of ['worker','writer'])
      agents[name]=h.createAgent({name,instructions:'Answer.',defaultModel:{provider:'Fixture',name:'m'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
    const send=async(agent='worker',text='Where is my order?',workspace)=>{
      const session=await agents[agent].newSession(workspace?{workspace,scratch:false}:{scratch:true});
      const result=await (await session.send(text)).result();
      return {sessionId:session.reference().session_id,turnId:result.turnId};
    };
    return {h,send};
  };
  return {start};
}

test('past turns are listed and added up, with trials apart, and their times survive a restart',{skip,timeout:180000},async t=>{
  const {start}=await fixture(t);
  let {h,send}=await start();
  const before=Date.now()-1;
  const first=await send('worker');
  const second=await send('writer');
  const dataset=await h.observability.parseDataset('{"id":"a","input":"Where is my order?","checks":[{"type":"finished"}]}');
  const report=await h.observability.runEvals(dataset,trial=>send('worker',trial.case.input,trial.dir),{experiment:'skip'});
  assert.equal(report.totals.trialsPassed,1);
  const after=Date.now()+1;

  // Newest first; the runner's trial is left out unless asked for.
  const real=await h.observability.listRuns();
  assert.deepEqual(real.runs.map(r=>r.turn_id),[second.turnId,first.turnId]);
  assert.deepEqual(real.runs.map(r=>[r.agent,r.status,r.kind]),[['writer','completed','real'],['worker','completed','real']]);
  for(const run of real.runs){
    assert.ok(run.started_ms>=before&&run.ended_ms<=after,`${run.started_ms}..${run.ended_ms} within ${before}..${after}`);
    assert.equal(run.duration_ms,run.ended_ms-run.started_ms);
  }
  const all=await h.observability.listRuns({includeTrials:true});
  assert.deepEqual(all.runs.map(r=>r.kind),['trial','real','real']);
  // Filters and pages.
  assert.deepEqual((await h.observability.listRuns({agent:'writer'})).runs.map(r=>r.turn_id),[second.turnId]);
  assert.deepEqual((await h.observability.listRuns({status:'failed'})).runs,[]);
  assert.deepEqual((await h.observability.listRuns({since:new Date(after)})).runs,[]);
  assert.deepEqual((await h.observability.listRuns({until:before})).runs,[]);
  const page=await h.observability.listRuns({limit:1});
  assert.equal(page.runs[0].turn_id,second.turnId);
  assert.ok(page.next_before!==null);
  const next=await h.observability.listRuns({limit:1,before:page.next_before});
  assert.equal(next.runs[0].turn_id,first.turnId);

  // Added up: two real runs, 100 + 100 tokens in, both completed.
  const summary=await h.observability.runSummary({since:before,until:after});
  assert.equal(summary.complete,true);
  assert.equal(summary.turns_read,3);
  const s=summary.summary;
  assert.equal(s.all.runs,2);
  assert.equal(s.trials,1);
  assert.deepEqual(s.all.by_status,{completed:2});
  assert.equal(s.all.not_completed,0);
  assert.equal(s.all.model_calls,2);
  assert.equal(s.all.tokens.input,200);
  assert.equal(s.all.tokens.output,10);
  assert.equal(s.all.duration.measured,2);
  assert.deepEqual(Object.keys(s.agents).sort(),['worker','writer']);
  assert.equal(Object.values(s.models).reduce((n,m)=>n+m.runs,0),2);
  const withTrials=(await h.observability.runSummary({includeTrials:true})).summary;
  assert.equal(withTrials.all.runs,3);
  assert.equal(withTrials.agents.worker.runs,2);

  // Wrong requests are refused in words.
  await assert.rejects(h.observability.runSummary({since:after,until:before}),refused(/before `until_ms`/));
  await assert.rejects(h.observability.listRuns({status:'done'}),refused(/Unknown status `done`/));
  await assert.rejects(h.observability.listRuns({limit:0}),refused(/`limit` is 1 to 500/));
  await assert.rejects(h.observability.listRuns({since:-5}),refused(/milliseconds since 1970/));

  // After a restart, the times are still there and the trial is still known as one.
  await h.shutdown();
  ({h,send}=await start());
  const again=await h.observability.listRuns({includeTrials:true,since:before});
  assert.deepEqual(again.runs.map(r=>r.kind),['trial','real','real']);
  assert.deepEqual(again.runs.slice(1).map(r=>r.started_ms),all.runs.slice(1).map(r=>r.started_ms));
});
