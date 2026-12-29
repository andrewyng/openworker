// Cases of several messages: each message is sent once the agent has answered the one before,
// in one session, and the trial is scored as one conversation. A local fixture model answers
// "Reply N", N being how many user messages it was sent, so the replies show the history went
// along; a message with "BREAK" in it gets an error answer, which fails that turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Harness,scorers} from '../dist/index.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>pattern.test(e?.message??'');

test('a case of several messages is run and scored as one conversation',{skip,timeout:240000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'evals-talk-'));
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req) body+=chunk;
    const users=JSON.parse(body).messages.filter(m=>m.role==='user');
    const last=JSON.stringify(users.at(-1)?.content??'');
    if (last.includes('BREAK')) { res.writeHead(400,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:{message:'refused by the fixture'}})); return; }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({id:'f',choices:[{index:0,delta:{content:`Reply ${users.length}`},finish_reason:'stop'}]})}\n\n`+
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
  const agent=h.createAgent({name:'talker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'quick'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  const file=join(root,'cases.jsonl');
  await writeFile(file,[
    {id:'talk',messages:['Find the invoice.','Now move it.','Thanks.'],checks:[{type:'finished'},{type:'reply_matches',pattern:'Reply 3'}]},
    {id:'stops',messages:['Find it.','BREAK here.','Never sent.'],checks:[{type:'finished'}]},
    {id:'single',input:'Just once.',checks:[{type:'finished'},{type:'reply_matches',pattern:'Reply 1'}]},
    {id:'no-start',messages:['One.','Two.'],checks:[{type:'finished'}]},
  ].map(c=>JSON.stringify(c)).join('\n')+'\n');
  const dataset=await h.observability.loadDataset(file);
  assert.deepEqual(dataset.cases[0].messages,['Find the invoice.','Now move it.','Thanks.']);
  assert.equal(dataset.cases[0].input,'Find the invoice.');
  assert.equal(dataset.cases[2].messages,undefined);
  // A check of the app's own sees the whole conversation: every reply, in order.
  const replies=scorers.custom('every_reply',run=>run.record.replies.map(r=>r.text).join('|')===['Reply 1','Reply 2','Reply 3'].slice(0,run.record.replies.length).join('|'));
  const report=await h.observability.runEvals(dataset,async trial=>{
    const session=await agent.newSession({workspace:trial.dir,scratch:false});
    const ran=await trial.converse(session);
    if (trial.case.id==='no-start') return {sessionId:ran.sessionId,turnId:ran.turnId};
    return ran;
  },{experiment:'talks',scorers:[replies],resultsFile:join(root,'results.jsonl')});
  const by=id=>report.cases.find(c=>c.id===id).trials[0];

  const talk=by('talk');
  assert.equal(talk.outcome,'pass',JSON.stringify(talk));
  assert.ok(talk.fromTurnId&&talk.fromTurnId!==talk.turnId);
  const record=await h.observability.runRecord({sessionId:talk.sessionId,turnId:talk.turnId,fromTurnId:talk.fromTurnId});
  assert.equal(record.digest,talk.recordDigest);
  assert.equal(record.fromTurnId,talk.fromTurnId);
  assert.deepEqual(record.replies.map(r=>r.text),['Reply 1','Reply 2','Reply 3']);
  assert.equal(record.finalOutput,'Reply 3');
  // The last turn alone is another record.
  const last=await h.observability.runRecord({sessionId:talk.sessionId,turnId:talk.turnId});
  assert.notEqual(last.digest,record.digest);
  assert.equal(last.fromTurnId,undefined);
  assert.deepEqual(last.replies.map(r=>r.text),['Reply 3']);

  // A failed turn ends the conversation: the third message was never sent. It failed at the
  // model provider, so the trial is an error (not the agent's fault), not a fail.
  const stops=by('stops');
  assert.equal(stops.outcome,'error',JSON.stringify(stops));
  const stopped=await h.observability.runRecord({sessionId:stops.sessionId,turnId:stops.turnId,fromTurnId:stops.fromTurnId});
  assert.deepEqual(stopped.replies.map(r=>r.text),['Reply 1']);
  assert.ok(!JSON.stringify(stopped).includes('Never sent.'));

  const single=by('single');
  assert.equal(single.outcome,'pass',JSON.stringify(single));
  assert.equal(single.fromTurnId,undefined);

  const noStart=by('no-start');
  assert.equal(noStart.outcome,'error');
  assert.match(noStart.error,/scored from its first turn/);
  // The results file keeps the first turn, so a resumed run reads the same stretch.
  assert.ok((await readFile(join(root,'results.jsonl'),'utf8')).includes(`"from_turn_id":"${talk.fromTurnId}"`));

  // A stretch that is not one is refused, in words.
  await assert.rejects(h.observability.runRecord({sessionId:talk.sessionId,turnId:talk.fromTurnId,fromTurnId:talk.turnId}),refused(/comes after/));
  await assert.rejects(h.observability.runRecord({sessionId:talk.sessionId,turnId:talk.turnId,fromTurnId:'t_missing'}),refused(/There is no turn/));
  // A record read as a conversation is scored as one. reply_matches reads its final reply.
  const verdict=await h.observability.runScorers({record},[scorers.finished(),scorers.replyMatches(/Reply 3/)]);
  assert.equal(verdict.outcome,'pass');
  assert.equal(verdict.recordDigest,record.digest);
});
