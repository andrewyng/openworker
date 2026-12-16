import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Harness,scorers} from '../dist/index.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>e?.code==='InvalidInput'&&pattern.test(e.message);
const stream=(res,text)=>{
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.end(`data: ${JSON.stringify({id:'fixture',choices:[{index:0,delta:{content:text},finish_reason:'stop'}]})}\n\n`+
    `data: ${JSON.stringify({id:'fixture',choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})}\n\ndata: [DONE]\n\n`);
};

async function fixture(t,extra={}){
  const root=await mkdtemp(join(tmpdir(),'evals-back-'));
  const server=createServer(async(req,res)=>{for await(const _ of req);stream(res,'Your order ships today.');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let h;
  t.after(async()=>{
    await h?.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
    evals:{evidence:{userInput:true,assistantOutput:true,maxBytes:4096}},...extra});
  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'m'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  const send=async(text,workspace)=>{
    const session=await agent.newSession(workspace?{workspace,scratch:false}:{scratch:true});
    const result=await (await session.send(text)).result();
    return {sessionId:session.reference().session_id,turnId:result.turnId};
  };
  return {h,send,root};
}

test('a past turn becomes a dataset case, past turns are scored again, and a session is deleted',{skip,timeout:180000},async t=>{
  const {h,send,root}=await fixture(t);
  const first=await send('Where is my order?');
  const second=await send('Can I get a refund?');
  const file=join(root,'cases.jsonl');

  // Saved as a case: the request, the checks, and where it came from.
  const id=await h.observability.saveCase(first,file,{checks:[scorers.finished(),scorers.withName('ships',scorers.replyContains('ships'))],tags:['from-live']});
  assert.match(id,/^turn-[0-9a-f]{12}$/);
  const named=await h.observability.saveCase(second,file,{id:'refund'});
  assert.equal(named,'refund');
  const dataset=await h.observability.parseDataset(await readFile(file,'utf8'));
  assert.deepEqual(dataset.cases.map(c=>[c.id,c.input]),[[id,'Where is my order?'],['refund','Can I get a refund?']]);
  assert.deepEqual(dataset.cases[0].source,first);
  assert.deepEqual(dataset.cases[0].tags,['from-live']);
  assert.deepEqual(dataset.cases[0].checks.map(c=>c.criterion),['finished','ships']);
  assert.deepEqual(dataset.cases[1].checks.map(c=>c.criterion),['finished']);
  // The saved case runs like any other.
  const report=await h.observability.runEvals(dataset,trial=>send(trial.case.input,trial.dir),{experiment:'skip'});
  assert.equal(report.totals.trialsPassed,2);
  // An ID the file has, a check written as code, a file that is not a dataset, a turn that is not there.
  await assert.rejects(h.observability.saveCase(first,file,{id:'refund'}),refused(/already has a case `refund`/));
  await assert.rejects(h.observability.saveCase(first,file,{checks:[scorers.custom('mine',()=>true)]}),refused(/written as code/));
  const broken=join(root,'broken.jsonl');
  await writeFile(broken,'not json\n');
  await assert.rejects(h.observability.saveCase(first,broken),refused(/line 1 is not a case/));
  assert.equal(await readFile(broken,'utf8'),'not json\n');
  await assert.rejects(h.observability.saveCase({sessionId:first.sessionId,turnId:'nope'},file),refused(/no turn `nope`/));

  // Score past turns again, with a new check: the two above; the runner's trials are left out.
  const scored=await h.observability.scoreTurns({limit:10,includeTrials:false},[scorers.replyContains('ships')]);
  assert.equal(scored.length,2);
  assert.ok(scored.every(s=>s.verdict?.outcome==='pass'),JSON.stringify(scored));
  const listed=await h.observability.scoreTurns([first,{sessionId:first.sessionId,turnId:'gone'}],[scorers.finished()]);
  assert.equal(listed[0].verdict.outcome,'pass');
  assert.ok(listed[1].error);
  await assert.rejects(h.observability.scoreTurns([first],[scorers.noFilesLost()]),refused(/folder listings/));

  // Deleting a session takes its journal: it is no longer listed or readable.
  const gone=await h.observability.deleteSession(second.sessionId);
  assert.ok(gone.entries>0);
  const left=await h.observability.listRuns();
  assert.deepEqual(left.runs.map(r=>r.turn_id),[first.turnId]);
  await assert.rejects(h.observability.runRecord(second));
  await assert.rejects(h.observability.deleteSession(second.sessionId),refused(/no session/));
  assert.equal((await h.observability.health()).journal.retention.deleted,1);
});

test('sessionRetentionDays is checked and shown in health',{skip,timeout:120000},async t=>{
  await assert.rejects(fixture(t,{sessionRetentionDays:0}));
  const {h}=await fixture(t,{sessionRetentionDays:30});
  const journal=(await h.observability.health()).journal;
  assert.equal(journal.session_retention_days,30);
  assert.ok(journal.retention.rounds>=0);
});
