// The fixes for what a developer found building a support bot and checking it (spec section 20),
// against the real engine and a fake model on this machine. Nothing is paid for.
//
// The fake model: a message with "order N" makes it call orders.lookup with N, then answer
// "Order N: <what the tool said>."; any other message gets "Your order ships today.".
// orders.lookup fails for order 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {Harness,ToolFailure,scorers} from '../dist/index.js';
import {main as evalCommand,PASSED,FAILED,USAGE} from '../dist/eval-cli.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>e?.code==='InvalidInput'&&pattern.test(e.message);
const EVERYTHING={userInput:true,assistantOutput:true,toolArguments:true,toolResults:true,maxBytes:16384};

/** A fake chat-completions model: see the top of the file. */
async function fakeModel(t){
  const server=createServer(async(req,res)=>{
    let raw='';for await(const c of req)raw+=c;
    const body=JSON.parse(raw);
    const last=body.messages.at(-1);
    const asked=[...body.messages].reverse().find(m=>m.role==='user');
    const text=typeof asked?.content==='string'?asked.content:JSON.stringify(asked?.content??'');
    const order=/order (\d+)/i.exec(text)?.[1];
    // "Take your time" keeps the model busy, so a test can stop the reply.
    if(/take your time/i.test(text))await new Promise(r=>setTimeout(r,4000));
    let delta,finish='stop';
    if(order!==undefined&&last.role!=='tool'){
      delta={tool_calls:[{index:0,id:`call-${order}`,type:'function',function:{name:'orders__lookup',arguments:JSON.stringify({id:order})}}]};finish='tool_calls';
    } else if(order!==undefined){
      delta={content:`Order ${order}: ${String(last.content).slice(0,200)}.`};
    } else delta={content:'Your order ships today.'};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({id:'f',choices:[{index:0,delta,finish_reason:finish}]})}\n\n`+
      `data: ${JSON.stringify({id:'f',choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
  return `http://127.0.0.1:${server.address().port}/v1`;
}

const lookup=description=>({orders:{lookup:{
  description,
  inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false},
  execute:async({id})=>{if(id==='0')throw new ToolFailure('No such order');return {status:'shipped',id};},
}}});

/** A harness with the shop agent, recording with saved scores, and every evidence switch on unless told. */
async function shop(t,root,url,{evidence=EVERYTHING,description='Look up an order.',labelKeys,evaluations=true}={}){
  const h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
    recording:{database:{type:'sqlite',path:join(root,'r.sqlite')},evaluations,...(evidence?{evidence}:{})}});
  t.after(()=>h.shutdown().catch(()=>{}));
  await h.setModelProvider({name:'Fake',api:'chat-completions',baseUrl:url,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  // A refused tool leaves the engine running: shut it down, as an app that stops on the error would.
  await h.registerTools({namespace:'orders',tools:lookup(description).orders}).catch(async e=>{await h.shutdown().catch(()=>{});throw e;});
  const agent=h.createAgent({name:'shop',instructions:'Help with orders.',defaultModel:{provider:'Fake',name:'m'},tools:['orders.lookup'],
    planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'},...(labelKeys?{labelKeys}:{})});
  const send=async(text,session,labels)=>{
    session??=await agent.newSession({scratch:true,...(labels?{labels}:{})});
    const result=await (await session.send(text)).result();
    return {sessionId:session.reference().session_id,turnId:result.turnId,session};
  };
  return {h,agent,send};
}
async function folder(t,prefix){
  const root=await mkdtemp(join(tmpdir(),prefix));
  t.after(()=>rm(root,{recursive:true,force:true}).catch(()=>{}));
  return root;
}
const ships=()=>scorers.withName('ships',scorers.replyContains('ships today'));

test('a second program on a state folder is told which folder and process; a changed tool says what changed',{skip,timeout:180000},async t=>{
  const root=await folder(t,'ow-findings-lock-');
  const url=await fakeModel(t);
  const first=await shop(t,root,url);
  await assert.rejects(Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off'}),e=>{
    assert.equal(e.code,'StateInUse',e.message);
    assert.match(e.message,/in use by another program \(process \d+\)/);
    assert.match(e.message,/another state folder/);
    assert.ok(e.context.stateDir.includes('state'));
    assert.ok(e.context.pid>0);
    return true;
  });
  await first.h.shutdown();
  // The app's code changed the tool's description and the app started again on the same folder.
  await assert.rejects(shop(t,root,url,{description:'Look up an order by its number.'}),e=>{
    assert.equal(e.code,'InvalidInput',e.message);
    for(const said of ['orders.lookup','description','orders.lookup_v2','new state folder','toolFingerprinting'])assert.ok(e.message.includes(said),`${said}: ${e.message}`);
    return true;
  });
  // The tool as it was starts fine.
  const again=await shop(t,root,url);
  // A session the app asked for wrongly is refused in words, not "rejected the request".
  await assert.rejects(again.agent.newSession({scratch:false}),e=>{
    assert.equal(e.code,'InvalidInput',e.message);
    assert.match(e.message,/scratch: false needs a workspace/);
    return true;
  });
  await assert.rejects(again.agent.newSession({scratch:true,workspace:root}),e=>e.code==='InvalidInput'&&/not both/.test(e.message));
  await again.h.shutdown();
});

test('idle waits for live checks; saved scores read back by turn with kind, version and reason; deleting a session deletes them',{skip,timeout:180000},async t=>{
  const root=await folder(t,'ow-findings-scores-');
  const {h,send}=await shop(t,root,await fakeModel(t));
  const polite=scorers.custom('polite',()=>({outcome:'pass',reason:'said please'}),{version:'2025-12'});
  const short=scorers.custom('short',()=>({outcome:'fail',reason:`too long; key sk-${'a1B2c3D4'.repeat(4)}`}));
  await h.evals.watch('shop',[{name:'basic',turn:[ships(),polite,short],save:true}]);
  const good=await send('When does it arrive?');
  const bad=await send('Refund order 7');
  const status=await h.evals.idle({timeoutMs:20000});
  assert.deepEqual(status,{idle:true,waiting:0,running:0,withApp:0});

  const {scores,complete}=await h.observability.scores({sessionId:good.sessionId,turnId:good.turnId});
  assert.equal(complete,true);
  const named=name=>scores.find(s=>s.name===name);
  assert.equal(named('ships').outcome,'pass');
  assert.equal(named('ships').sessionId,good.sessionId);
  assert.equal(named('ships').turnId,good.turnId);
  assert.equal(named('ships').evaluator.kind,'reply_contains');
  assert.equal(named('polite').evaluator.kind,'custom');
  assert.equal(named('polite').evaluator.version,'2025-12');
  assert.equal(named('polite').explanation,'said please');
  assert.equal(named('short').evaluator.version,'unversioned');
  assert.match(named('short').explanation,/^too long/);
  assert.ok(!named('short').explanation.includes('a1B2c3D4a1B2'));

  const failed=await h.observability.scores({name:'ships',outcome:'fail'});
  assert.deepEqual(failed.scores.map(s=>s.turnId),[bad.turnId]);
  await assert.rejects(h.observability.scores({turnId:bad.turnId}),refused(/session_id/));
  await assert.rejects(h.observability.scores({outcome:'failed'}),refused(/outcome/));

  // A file of scores leaves reasons out unless asked.
  const file=join(root,'scores.jsonl');
  await h.observability.exportScores(file,{since:Date.now()-3600000});
  assert.ok(!(await readFile(file,'utf8')).includes('said please'));
  await h.observability.exportScores(file,{since:Date.now()-3600000,includeReasons:true});
  assert.ok((await readFile(file,'utf8')).includes('said please'));

  const deleted=await h.observability.deleteSession(bad.sessionId);
  // No helpers: the session alone.
  assert.deepEqual(deleted.sessions,[bad.sessionId]);
  assert.ok(deleted.entries>0);
  assert.equal(deleted.scores,3);
  assert.ok(deleted.recordedSteps>0);
  assert.equal((await h.observability.scores({sessionId:bad.sessionId})).scores.length,0);
  assert.equal((await h.observability.scores({sessionId:good.sessionId})).scores.length,3);
});

test('past turns are found by tool, failed check and text, with a preview; a tool result is read as the tool gave it',{skip,timeout:180000},async t=>{
  const root=await folder(t,'ow-findings-find-');
  const {h,send}=await shop(t,root,await fakeModel(t));
  await h.evals.watch('shop',[{name:'basic',turn:[ships()],save:true}]);
  const ok=await send('Refund order 42');
  const broken=await send('Refund order 0');
  const plain=await send('When does it arrive?');
  assert.equal((await h.evals.idle({timeoutMs:20000})).idle,true);
  const o=h.observability;
  const ids=async filter=>(await o.listRuns({...filter,limit:50})).runs.map(r=>r.turn_id).sort();
  const sorted=(...turns)=>turns.map(t=>t.turnId).sort();

  assert.deepEqual(await ids({toolCalled:'orders.lookup'}),sorted(ok));
  assert.deepEqual(await ids({toolCalled:'orders__lookup'}),sorted(ok));
  assert.deepEqual(await ids({toolCalled:'orders.lookup',toolOutcome:'ran'}),sorted(ok,broken));
  assert.deepEqual(await ids({failedCheck:'ships'}),sorted(ok,broken));
  assert.deepEqual(await ids({contains:'ARRIVE'}),sorted(plain));
  assert.deepEqual(await ids({contains:'order 0',toolCalled:'orders.lookup',toolOutcome:'ran'}),sorted(broken));
  assert.equal((await o.runSummary({toolCalled:'orders.lookup',toolOutcome:'attempted'})).summary.all.runs,2);
  const page=await o.listRuns({contains:'arrive',preview:true});
  assert.deepEqual(page.runs[0].preview,{input:'When does it arrive?',reply:'Your order ships today.'});
  assert.ok(page.turns_read>=3);
  await assert.rejects(o.listRuns({toolOutcome:'ran'}),refused(/tool_called|tool/));
  await assert.rejects(o.listRuns({contains:''}),refused(/contains/));

  // The tool's own answer, out of the engine's envelope.
  const record=await o.runRecord(ok);
  assert.equal(record.steps[0].output.status,'shipped');
  assert.equal(record.steps[0].output.id,'42');
  assert.ok(record.steps[0].result!==undefined);
});

test('a live rule checks past chats: a report, saved once, a steady sample, the rule\'s when',{skip,timeout:240000},async t=>{
  const root=await folder(t,'ow-findings-past-');
  const {h,send}=await shop(t,root,await fakeModel(t));
  const live={name:'basic',turn:[ships()],save:true};
  await h.evals.watch('shop',[live]);
  const turns=[];
  for(const text of ['When does it arrive?','Refund order 7','Is it shipped?','Refund order 0','Where is it?'])turns.push(await send(text));
  assert.equal((await h.evals.idle({timeoutMs:20000})).idle,true);

  const report=await h.evals.checkPast('shop',live,{save:true});
  assert.equal(report.turns,5);
  assert.deepEqual([report.passed,report.failed],[3,2]);
  assert.deepEqual([report.saved,report.alreadySaved,report.savedDifferently],[0,5,0]);
  assert.deepEqual(report.checks,[{name:'ships',passed:3,failed:2,undecided:0,errored:0}]);
  assert.equal(report.passedAll,false);
  const refund=report.failures.find(f=>f.turnId===turns[1].turnId);
  assert.equal(refund.asked,'Refund order 7');
  assert.match(report.text,/Rule basic: 5 turns checked: 3 passed, 2 failed/);
  assert.match(report.text,/ships: passed 3 of 5/);
  assert.match(report.text,/"Refund order 7"/);

  // A rule written now, over the same chats: saved once, and not again.
  const later={name:'later',turn:[ships(),scorers.custom('has_reply',r=>r.record.finalOutput!==null)]};
  assert.equal((await h.observability.checkPast('shop',later,{save:true})).saved,10);
  const second=await h.observability.checkPast('shop',later,{save:true});
  assert.deepEqual([second.saved,second.alreadySaved],[0,10]);
  // A limit, a steady sample, and the rule's own `when`.
  const two=await h.evals.checkPast('shop',later,{limit:2});
  assert.deepEqual([two.turns,two.complete],[2,false]);
  const a=await h.evals.checkPast('shop',later,{sample:0.5}), b=await h.evals.checkPast('shop',later,{sample:0.5});
  assert.deepEqual(a,b);
  assert.equal(a.turns+a.notSampled,5);
  const tools=await h.evals.checkPast('shop',{name:'tools',turn:[ships()],when:{toolCalled:'orders.lookup'}});
  assert.equal(tools.turns,2);
  for(const [rule,options] of [[{name:'none',turn:[]},{}],[later,{limit:0}],[later,{sample:2}],[{name:'files',turn:[scorers.noFilesLost()]},{}]])
    await assert.rejects(h.evals.checkPast('shop',rule,options),e=>e.code==='InvalidInput');
});

test('a case saved from a conversation keeps the earlier messages, and reference answers are checked',{skip,timeout:240000},async t=>{
  const root=await folder(t,'ow-findings-cases-');
  const {h,agent,send}=await shop(t,root,await fakeModel(t));
  const first=await send('Hello there');
  const second=await send('When does it arrive?',first.session);
  const file=join(root,'cases.jsonl');
  await h.observability.saveCase(second,file,{id:'whole'});
  await h.observability.saveCase(second,file,{id:'alone',onlyThisTurn:true});
  const lines=(await readFile(file,'utf8')).trim().split('\n').map(l=>JSON.parse(l));
  assert.deepEqual(lines[0].messages,['Hello there','When does it arrive?']);
  assert.equal(lines[0].input,undefined);
  assert.equal(lines[1].input,'When does it arrive?');

  // Reference answers: written in the check, or the case's own `expected` and `metadata.facts`.
  const scored=await h.evals.sendAndScore(await agent.newSession({scratch:true}),'Refund order 42',[
    scorers.matchesExpected({mode:'number',expected:'Order 42'}),
    scorers.withName('says_shipped',scorers.matchesExpected({mode:'contains',expected:'SHIPPED',ignoreCase:true})),
    scorers.expectedOverlap({expected:'Order 42: shipped',min:0.3}),
    scorers.expectedFacts(['42','shipped']),
  ]);
  assert.deepEqual(scored.verdict.results.map(r=>[r.criterion,r.outcome]),[
    ['matches_expected','pass'],['says_shipped','pass'],['expected_overlap','pass'],['expected_facts','pass']]);
  assert.equal(scored.verdict.results[3].value,1);
  assert.equal(scored.verdict.results[0].kind,'matches_expected');
  const data=join(root,'reference.jsonl');
  await writeFile(data,[
    {id:'right',input:'Refund order 42',expected:'Order 42 status shipped',metadata:{facts:['42','shipped']},checks:[{type:'matches_expected',mode:'number'},{type:'expected_overlap',min:0.3},{type:'expected_facts'}]},
    {id:'wrong',input:'Refund order 42',expected:'Order 43',metadata:{facts:['43','cancelled']},checks:[{type:'matches_expected',mode:'number'},{type:'expected_facts',min:0.5}]},
  ].map(c=>JSON.stringify(c)).join('\n')+'\n');
  const dataset=await h.evals.load(data);
  const results=join(root,'results.jsonl');
  const run=async trial=>trial.converse(await agent.newSession({workspace:trial.dir,scratch:false}));
  const options={experiment:'reference',saveScores:true,resultsFile:results};
  const report=await h.evals.run(dataset,run,options);
  assert.deepEqual(report.cases.map(c=>c.passedEveryTrial),[true,false],report.text);
  // The report says why, not only what failed.
  assert.match(report.text,/trial 1: fail matches_expected: /);
  const wrong=report.cases[1].trials[0].results;
  assert.equal(wrong[0].outcome,'fail');
  assert.ok(wrong[0].reason.length>0);
  assert.equal(wrong[1].value,0);
  const facts=report.checks.find(c=>c.criterion==='expected_facts');
  assert.deepEqual([facts.values.count,facts.values.min,facts.values.max],[2,0,1]);
  // Started again with the same results file: the trials and their saved scores are recognised.
  const again=await h.evals.run(dataset,run,options);
  assert.equal(again.totals.trialsResumed,2);
  const change=await h.evals.compare(report,again);
  assert.ok(change.checks.length>=1);
  assert.ok(change.checks.every(c=>c.change==='same'));
});

test('an app\'s own eval program: openworker-eval run and check with --setup',{skip,timeout:240000},async t=>{
  const root=await folder(t,'ow-findings-cli-');
  const url=await fakeModel(t);
  {
    const {h,send}=await shop(t,root,url);
    await send('When does it arrive?');
    await send('Refund order 7');
    await h.shutdown();
  }
  const setup=join(root,'setup.mjs');
  const sdk=pathToFileURL(resolve('dist/index.js')).href;
  await writeFile(setup,`import {Harness,ToolFailure,scorers} from ${JSON.stringify(sdk)};
export async function setup(){
  const h=await Harness.start({executable:${JSON.stringify(process.env.OW_TS_TEST_HOST)},stateDir:${JSON.stringify(join(root,'state'))},sandbox:'off',
    recording:{database:{type:'sqlite',path:${JSON.stringify(join(root,'r.sqlite'))}},evaluations:true,evidence:${JSON.stringify(EVERYTHING)}}});
  await h.setModelProvider({name:'Fake',api:'chat-completions',baseUrl:${JSON.stringify(url)},credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  await h.registerTools({namespace:'orders',tools:{lookup:{description:'Look up an order.',inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false},
    execute:async({id})=>{if(id==='0')throw new ToolFailure('No such order');return {status:'shipped',id};}}}});
  h.createAgent({name:'shop',instructions:'Help with orders.',defaultModel:{provider:'Fake',name:'m'},tools:['orders.lookup'],
    planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  const ships=scorers.withName('ships',scorers.replyContains('ships today'));
  return {harness:h,agent:'shop',rules:[{name:'basic',turn:[ships]},{name:'calm',turn:[scorers.custom('calm',()=>true)]}],
    checks:{polite:{needs:[],check:()=>({outcome:'pass'})}}};
}
`);
  const silent=async args=>{const log=console.log,err=console.error,write=process.stdout.write;console.log=()=>{};console.error=()=>{};process.stdout.write=()=>true;
    try{return await evalCommand(args);}finally{console.log=log;console.error=err;process.stdout.write=write;}};
  assert.equal(await silent(['check','--setup',setup,'--rule','basic','--since','1d']),FAILED);
  assert.equal(await silent(['check','--setup',setup,'--rule','calm']),PASSED);
  assert.equal(await silent(['check','--setup',setup,'--rule','nope']),USAGE);
  assert.equal(await silent(['check','--setup',setup,'--rule','basic','--sample','150%']),USAGE);
  assert.equal(await silent(['run','x.jsonl','--setup',setup,'--config','y.json']),USAGE);
  const cases=join(root,'cases.jsonl');
  await writeFile(cases,JSON.stringify({id:'arrive',input:'When does it arrive?',checks:[{type:'reply_contains',text:'ships today'},{type:'polite'}]})+'\n');
  const saved=join(root,'report.json');
  assert.equal(await silent(['run',cases,'--setup',setup,'--save-report',saved]),PASSED);
  // In the engine's field names, so the engine program reads it too.
  assert.equal(JSON.parse(await readFile(saved,'utf8')).totals.trials_passed,1);
  assert.equal(await silent(['run',cases,'--setup',setup,'--baseline',saved]),PASSED);
  // Runs saved by name with --save, then compared by name, by file, or one of each.
  assert.equal(await silent(['run',cases,'--setup',setup,'--save','--experiment','good']),PASSED);
  const worse=join(root,'worse.jsonl');
  await writeFile(worse,JSON.stringify({id:'arrive',input:'When does it arrive?',checks:[{type:'reply_contains',text:'never said'}]})+'\n');
  assert.equal(await silent(['run',worse,'--setup',setup,'--save','--experiment','bad']),FAILED);
  const said=[];
  const told=async args=>{const log=console.log,err=console.error;console.log=(...a)=>said.push(a.join(' '));console.error=(...a)=>said.push(a.join(' '));
    try{return await evalCommand(args);}finally{console.log=log;console.error=err;}};
  assert.equal(await told(['compare','good','bad','--setup',setup]),FAILED);
  assert.match(said.join('\n'),/WORSE arrive/);
  assert.match(said.join('\n'),/1 case\(s\) got worse; 0 may\./);
  assert.equal(await silent(['compare',saved,'bad','--setup',setup]),FAILED);
  assert.equal(await silent(['compare','good','bad','--setup',setup,'--allow-worse','1']),PASSED);
  assert.equal(await silent(['compare','bad','good','--setup',setup]),PASSED);
  said.length=0;
  assert.equal(await told(['compare','good','nope','--setup',setup]),USAGE);
  assert.match(said.join('\n'),/There is no saved run `nope`\. The newest saved runs: .*good/);
  assert.equal(await silent(['compare','good','--setup',setup]),USAGE);
  // Two report files need no setup: the engine program compares them, as this program wrote them.
  const worseReport=join(root,'worse-report.json');
  assert.equal(await silent(['run',worse,'--setup',setup,'--save-report',worseReport]),FAILED);
  const before=process.env.OPENWORKER_EXECUTABLE;
  process.env.OPENWORKER_EXECUTABLE=process.env.OW_TS_TEST_HOST;
  try{
    assert.equal(await silent(['compare',saved,worseReport]),FAILED);
    assert.equal(await silent(['compare',worseReport,saved]),PASSED);
  }finally{if(before===undefined)delete process.env.OPENWORKER_EXECUTABLE;else process.env.OPENWORKER_EXECUTABLE=before;}
});

// Enterprise: privacy switched off, tenants kept apart, limits that hold.

test('privacy: with no message text kept, search is refused, previews are empty, and reply checks are undecided, never failed',{skip,timeout:180000},async t=>{
  const root=await folder(t,'ow-findings-private-');
  const {h,send}=await shop(t,root,await fakeModel(t),{evidence:null});
  const live={name:'basic',turn:[ships(),scorers.finished()],save:true};
  await h.evals.watch('shop',[live]);
  await send('When does it arrive?');
  await send('Refund order 7');
  assert.equal((await h.evals.idle({timeoutMs:20000})).idle,true);
  await assert.rejects(h.observability.listRuns({contains:'arrive'}),refused(/userInput or assistantOutput/));
  const page=await h.observability.listRuns({preview:true});
  assert.equal(page.runs.length,2);
  for(const r of page.runs)assert.deepEqual(r.preview,{input:null,reply:null});
  // Tool names and outcomes are not message text: finding turns by tool still works.
  assert.equal((await h.observability.listRuns({toolCalled:'orders.lookup'})).runs.length,1);
  const report=await h.evals.checkPast('shop',live);
  assert.deepEqual([report.turns,report.failed,report.undecided],[2,0,2]);
  assert.deepEqual(report.checks.map(c=>[c.name,c.passed,c.undecided]),[['ships',0,2],['finished',2,0]]);
  assert.equal(report.passedAll,false);
  for(const f of report.failures)assert.equal(f.asked,undefined);
  // What was saved live says the same: nothing was failed for want of text.
  const saved=await h.observability.scores({name:'ships'});
  assert.deepEqual(saved.scores.map(s=>s.outcome),['skipped','skipped']);
});

test('tenants: one tenant\'s chats are checked, saved and deleted apart from another\'s',{skip,timeout:180000},async t=>{
  const root=await folder(t,'ow-findings-tenants-');
  const {h,send}=await shop(t,root,await fakeModel(t),{labelKeys:['tenant']});
  const live={name:'basic',turn:[ships()],save:true};
  await h.evals.watch('shop',[live]);
  const acme=[await send('When does it arrive?',undefined,{tenant:'acme'}),await send('Refund order 7',undefined,{tenant:'acme'})];
  const globex=await send('When does it arrive?',undefined,{tenant:'globex'});
  assert.equal((await h.evals.idle({timeoutMs:20000})).idle,true);
  const a=await h.evals.checkPast('shop',live,{labels:{tenant:'acme'}});
  assert.deepEqual([a.turns,a.passed,a.failed],[2,1,1]);
  const g=await h.evals.checkPast('shop',{...live,when:{labels:{tenant:'globex'}}});
  assert.deepEqual([g.turns,g.passed],[1,1]);
  // A rule for one tenant is never widened or turned to another by the options.
  await assert.rejects(h.evals.checkPast('shop',{...live,when:{labels:{tenant:'globex'}}},{labels:{tenant:'acme'}}),refused(/label/));
  // Deleting a tenant's chats takes their saved scores with them, and leaves the other tenant's.
  for(const turn of acme)assert.equal((await h.observability.deleteSession(turn.sessionId)).scores,1);
  assert.equal((await h.observability.scores({name:'basic'})).scores.length,0);
  const left=await h.observability.scores({});
  assert.deepEqual(left.scores.map(s=>s.sessionId),[globex.sessionId]);
  assert.equal((await h.evals.checkPast('shop',live,{labels:{tenant:'acme'}})).turns,0);
});

test('limits: pages, reads and samples are bounded, and a mistake is refused before any work',{skip,timeout:180000},async t=>{
  const root=await folder(t,'ow-findings-limits-');
  const {h,send}=await shop(t,root,await fakeModel(t));
  await send('When does it arrive?');
  const live={name:'basic',turn:[ships()]};
  const o=h.observability;
  for(const q of [{limit:0},{limit:501},{limit:1.5}])await assert.rejects(o.scores(q),e=>e.code==='InvalidInput',JSON.stringify(q));
  for(const q of [{limit:0},{limit:501}])await assert.rejects(o.listRuns(q),e=>e.code==='InvalidInput',JSON.stringify(q));
  for(const options of [{limit:1001},{sample:0},{sample:-1},{sample:1.01}])
    await assert.rejects(h.evals.checkPast('shop',live,options),e=>e.code==='InvalidInput',JSON.stringify(options));
  await assert.rejects(h.evals.checkPast('',live),e=>e.code==='InvalidInput');
  await assert.rejects(h.evals.checkPast('shop',{turn:[ships()]}),e=>e.code==='InvalidInput');
  await assert.rejects(h.evals.idle({timeoutMs:-1}),e=>e.code==='InvalidInput');
  await assert.rejects(o.listRuns({sample:{rule:'basic',share:0}}),e=>e.code==='InvalidInput');
  // An agent with no turns is not an error: nothing to check, said so.
  const none=await h.evals.checkPast('nobody',live);
  assert.deepEqual([none.turns,none.passedAll],[0,true]);
  assert.match(none.text,/0 turns/);
});

test('saving looked-back scores with score storage off is refused before any check runs',{skip,timeout:120000},async t=>{
  const root=await folder(t,'ow-findings-nosave-');
  const {h,send}=await shop(t,root,await fakeModel(t),{evaluations:false});
  await send('When does it arrive?');
  let ran=0;
  const counted={name:'counted',turn:[scorers.custom('counted',()=>{ran++;return true;})]};
  await assert.rejects(h.evals.checkPast('shop',counted,{save:true}),refused(/evaluations/));
  assert.equal(ran,0);
  // Without `save` the same look back works.
  assert.equal((await h.evals.checkPast('shop',counted)).passed,1);
  assert.equal(ran,1);
});

test('a reply that was stopped is undecided for finished, not failed, and says why',{skip,timeout:180000},async t=>{
  const root=await folder(t,'ow-findings-stop-');
  const url=await fakeModel(t);
  const {h,agent,send}=await shop(t,root,url);
  const session=await agent.newSession({scratch:true});
  const running=await session.send('Take your time with this one.');
  await new Promise(r=>setTimeout(r,500));
  await session.cancel();
  const stopped=await running.result();
  assert.equal(stopped.status,'cancelled');
  const done=await send('Where is my parcel?');
  const turns=[{sessionId:session.reference().session_id,turnId:stopped.turnId},{sessionId:done.sessionId,turnId:done.turnId}];
  const [a,b]=await h.observability.scoreTurns(turns,[scorers.finished()]);
  const r=a.verdict.results[0];
  assert.equal(r.outcome,'insufficient_evidence',r.reason);
  assert.match(r.reason,/stopped before it finished: the app cancelled it, for example when the user pressed stop/);
  assert.equal(b.verdict.results[0].outcome,'pass');
  // Looking back, the stopped reply is undecided, not a failure.
  const report=await h.evals.checkPast('shop',{name:'done',turn:[scorers.finished()]},{});
  assert.deepEqual([report.turns,report.passed,report.failed,report.undecided],[2,1,0,1],report.text);
  assert.match(report.text,/finished \(undecided\).*stopped before it finished/);
  // Stopped with who did it: the reason names them; the outcome is the same.
  const timed=await agent.newSession({scratch:true});
  const slow=await timed.send('Take your time with this one.');
  await new Promise(r=>setTimeout(r,500));
  await assert.rejects(timed.cancel({by:'someone@example.com'}),refused(/personal data/));
  await timed.cancel({by:'timeout'});
  const late=await slow.result();
  assert.equal(late.status,'cancelled');
  const [c]=await h.observability.scoreTurns([{sessionId:timed.reference().session_id,turnId:late.turnId}],[scorers.finished()]);
  assert.equal(c.verdict.results[0].outcome,'insufficient_evidence');
  assert.equal(c.verdict.results[0].reason,'The reply was stopped before it finished, by timeout.');
  const record=await h.observability.runRecord({sessionId:timed.reference().session_id,turnId:late.turnId});
  assert.equal(record.stoppedBy,'timeout');
});
