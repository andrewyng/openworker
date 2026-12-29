// `harness.evals`: send a message and score it in one call, score a turn that ran, and the short
// names for the dataset runner. A local fixture model answers "Done.", or an error for "BREAK".
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Harness,Evals} from '../dist/index.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>pattern.test(e?.message??'');

test('harness.evals sends a message and scores it',{skip,timeout:240000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'evals-easy-'));
  let calls=0;
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req) body+=chunk;
    calls++;
    const users=JSON.parse(body).messages.filter(m=>m.role==='user');
    if (JSON.stringify(users.at(-1)?.content??'').includes('BREAK')) { res.writeHead(400,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:{message:'refused by the fixture'}})); return; }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({id:'f',choices:[{index:0,delta:{content:'Done.'},finish_reason:'stop'}]})}\n\n`+
      `data: ${JSON.stringify({id:'f',choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
    evals:{evidence:{userInput:true,assistantOutput:true,maxBytes:4096}}});
  t.after(async()=>{
    await h.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  const agent=h.createAgent({name:'easy',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'quick'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  const work=join(root,'work');
  await mkdir(work);
  await writeFile(join(work,'a.txt'),'one');
  const session=await agent.newSession({workspace:work,scratch:false});
  const {evals}=h;
  assert.ok(evals instanceof Evals);
  const {checks}=evals;

  // A file check without the folder is refused before anything is sent: no model call.
  await assert.rejects(evals.sendAndScore(session,'Sort.',[checks.finished(),checks.filesUnchanged()]),refused(/files_unchanged is a file check: give `dir`/));
  await assert.rejects(evals.sendAndScore(session,'Sort.',[]),refused(/at least one check/));
  await assert.rejects(evals.sendAndScore(session,' ',[checks.finished()]),refused(/a message/));
  await assert.rejects(evals.sendAndScore(null,'Sort.',[checks.finished()]),refused(/a session/));
  assert.equal(calls,0);

  // One call: the folder is listed, the message sent, the turn scored.
  const scored=await evals.sendAndScore(session,'Sort.',[checks.finished(),checks.replyMatches(/Done/),checks.filesUnchanged()],{dir:work});
  assert.equal(scored.verdict.outcome,'pass',JSON.stringify(scored.verdict));
  assert.equal(scored.verdict.results.length,3);
  assert.equal(scored.result.finalOutput,'Done.');
  assert.equal(scored.record.turnId,scored.result.turnId);
  assert.equal(scored.verdict.recordDigest,scored.record.digest);
  assert.equal(calls,1);

  // A turn that fails at the model provider is scored, not thrown: an error, not the agent's fault.
  const broken=await evals.sendAndScore(session,'BREAK now.',[checks.finished()]);
  assert.equal(broken.verdict.outcome,'error');

  // A turn that already ran, with the folder listed before it.
  const before=await evals.snapshot(work);
  await writeFile(join(work,'a.txt'),'changed');
  const {verdict}=await evals.score({sessionId:session.id,turnId:scored.result.turnId},[checks.filesUnchanged()],{before,dir:work});
  assert.equal(verdict.outcome,'fail');
  await assert.rejects(evals.score({sessionId:session.id,turnId:scored.result.turnId},[checks.finished()],{before}),refused(/together/));
  await assert.rejects(evals.score({sessionId:session.id,turnId:scored.result.turnId},[checks.noFilesLost()]),refused(/file check/));
  // Two turns read as one conversation.
  const both=await evals.score({sessionId:session.id,turnId:broken.result.turnId,fromTurnId:scored.result.turnId},[checks.finished()]);
  assert.equal(both.record.fromTurnId,scored.result.turnId);
  assert.equal(both.verdict.outcome,'error');

  // The short names reach the same runner.
  const file=join(root,'cases.jsonl');
  await writeFile(file,JSON.stringify({id:'one',input:'Sort.',checks:[{type:'finished'}]})+'\n'+JSON.stringify({id:'two',messages:['Sort.','Again.'],checks:[{type:'finished'}]})+'\n');
  const dataset=await evals.load(file);
  const run=async trial=>trial.converse(await agent.newSession({workspace:trial.dir,scratch:false}));
  const report=await evals.run(dataset,run,{experiment:'easy'});
  assert.equal(report.totals.trialsPassed,2,JSON.stringify(report.totals));
  const again=await evals.run(dataset,run,{experiment:'easy'});
  const change=await evals.compare(report,again);
  assert.equal(change.worse,0);
});
