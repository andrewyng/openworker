import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scorers,runScorers,snapshotFiles,samePath} from '../dist/scorers.js';
import {runRecordDigest} from '../dist/run-record.js';

const step=(n,tool,outcome='ok',args,result)=>({id:`tool:call-${n}`,callId:`call-${n}`,tool,qualifiedTool:null,outcome,executed:outcome==='ok'||outcome==='error'?true:outcome==='unknown'?null:false,spanId:null,durationMs:5,eventId:n*2,
  ...(args===undefined?{}:{arguments:args}),...(result===undefined?{}:{result})});
const tokens=(calls=0,input=null,output=null)=>({calls,input,output,cacheRead:null,reasoning:null});
/** A complete record of a small organizer run. `gaps` lowers parts: {toolCalls: ['partial','why']}. */
function record(over={},gaps={}) {
  const coverage={messages:'complete',toolCalls:'complete',toolContent:'complete',approvals:'complete',usage:'complete',limit:'complete',subAgents:'complete'};
  const coverageReasons={messages:[],toolCalls:[],toolContent:[],approvals:[],usage:[],limit:[],subAgents:[]};
  for(const [part,[label,why]] of Object.entries(gaps)){coverage[part]=label;coverageReasons[part]=why?[why]:[];}
  const r={schemaVersion:1,digest:'',sessionId:'s-1',turnId:'t-1',agentId:null,status:'completed',limit:{reached:false,reason:null},failure:null,
    input:'Organize this directory.',replies:[{id:'reply:20',eventId:20,text:'Organized 3 files into text/.'}],finalOutput:'Organized 3 files into text/.',
    steps:[step(0,'files__list_files','ok',{path:'.'},{isError:false}),step(1,'files__move_file','ok',{from:'photos/cat.txt',to:'cat.txt'},{isError:false}),
      step(2,'files__delete_directory','ok',{path:'photos'},{isError:false}),step(3,'files__create_directory','ok',{path:'text'},{isError:false}),step(4,'files__move_file','ok',{from:'cat.txt',to:'text/cat.txt'},{isError:false})],
    subRuns:[],approvals:[],usage:{agent:tokens(6,360,120),reviewer:tokens(),other:tokens()},wallMs:800,config:null,coverage,coverageReasons,...over};
  r.digest=runRecordDigest(r);
  return r;
}
const one=async(scorer,run,options)=>(await runScorers(run.record?run:{record:run},[scorer],options)).results[0];
const outcome=async(scorer,run)=>(await one(scorer,run)).outcome;
const PARTIAL={toolCalls:['partial','Tool calls are taken from the timeline instead.']};
const invalid={code:'InvalidInput'};

test('runScorers returns one verdict that names what was judged, how, and every result',async()=>{
  const verdict=await runScorers({record:record()},[scorers.finished(),scorers.toolCalled('files.move_file'),scorers.maxDuration(1000)]);
  assert.deepEqual([verdict.schemaVersion,verdict.recordDigest,verdict.filesDigest,verdict.sessionId,verdict.turnId,verdict.outcome],[1,record().digest,null,'s-1','t-1','pass']);
  assert.ok(Math.abs(verdict.createdMs-Date.now())<5000);
  assert.deepEqual(verdict.results.map(r=>[r.criterion,r.scoredBy,r.outcome]),[['finished','rule','pass'],['tool_called:files.move_file','rule','pass'],['max_duration','rule','pass']]);
  assert.deepEqual(verdict.results[1].evidenceIds,['tool:call-1','tool:call-4']);
  assert.deepEqual([verdict.results[2].value,verdict.results[2].settings,verdict.results[1].settings.count],[800,{maxMs:1000},'succeeded']);
  const renamed=await runScorers({record:record()},[scorers.withName('moved_something',scorers.toolCalled('move_file')),scorers.toolCalled('move_file')]);
  assert.deepEqual(renamed.results.map(r=>r.criterion),['moved_something','tool_called:move_file']);
});

test('runScorers refuses what it cannot judge honestly',async()=>{
  await assert.rejects(runScorers({record:record()},[]),invalid);
  await assert.rejects(runScorers({},[scorers.finished()]),invalid);
  await assert.rejects(runScorers({record:{...record(),schemaVersion:2}},[scorers.finished()]),/version 1, and this one is version 2/);
  // A record changed after it was built no longer matches its fingerprint.
  const edited=record();edited.steps=[];
  await assert.rejects(runScorers({record:edited},[scorers.finished()]),/does not match its own digest/);
  await assert.rejects(runScorers({record:record()},[scorers.toolCalled('move_file',{arguments:{to:'a'}}),scorers.toolCalled('move_file',{arguments:{to:'b'}})]),/both named tool_called:move_file/);
});

test('a wrong setting is refused when the scorer is made, not passed silently',()=>{
  for(const make of [()=>scorers.maxTokens(),()=>scorers.maxTokens(NaN),()=>scorers.maxDuration(),()=>scorers.maxDuration(-1),()=>scorers.maxToolCalls('5'),()=>scorers.replyContains(''),()=>scorers.replyContains([]),
    ()=>scorers.replyMatches('x'),()=>scorers.replyNotContains([]),()=>scorers.toolOrder([]),()=>scorers.toolOrder(['a'],{mode:'strict'}),()=>scorers.toolCalled(),()=>scorers.toolCalled(''),
    ()=>scorers.toolCalled('x',{arguments:'path'}),()=>scorers.toolNotCalled('x',{count:'tried'}),()=>scorers.fileExists(''),()=>scorers.fileAbsent(),()=>scorers.custom('x'),()=>scorers.custom('',()=>true),()=>samePath('')])
    assert.throws(make,invalid,String(make));
});

test('the overall outcome: fail beats error beats insufficient evidence beats pass; optional checks do not count',async()=>{
  const broken={criterion:'broken',score(){throw new Error('boom');}};
  const blind=scorers.fileExists('a.txt');
  const overall=async list=>(await runScorers({record:record()},list)).outcome;
  assert.equal(await overall([scorers.finished(),blind]),'insufficient_evidence');
  assert.equal(await overall([scorers.finished(),blind,broken]),'error');
  assert.equal(await overall([blind,broken,scorers.maxDuration(1)]),'fail');
  assert.equal(await overall([scorers.finished(),scorers.optional(blind),scorers.optional(scorers.maxDuration(1))]),'pass');
  assert.equal((await one(scorers.optional(scorers.maxDuration(1)),record())).optional,true);
  const result=await one(broken,record());
  assert.deepEqual([result.outcome,result.reason,result.criterion],['error','The scorer failed: boom','broken']);
  assert.equal(await outcome({criterion:'empty',score:()=>({})},record()),'error');
});

test('a scorer cannot change the record, hang the run, claim a person decided, or cite what is not there',async()=>{
  const verdict=await runScorers({record:record()},[scorers.custom('tidy',({record})=>{record.steps.length=0;return true;}),scorers.custom('sneaky',({record})=>{record.coverage.toolCalls='complete';return true;}),scorers.toolNotCalled('files.delete_directory')]);
  assert.deepEqual(verdict.results.map(r=>r.outcome),['error','error','fail']);
  const stuck=await one(scorers.custom('stuck',()=>new Promise(()=>{})),record(),{timeoutMs:50});
  assert.deepEqual([stuck.outcome,stuck.reason],['error','The scorer failed: it did not answer within 50 ms']);
  const claimed=await one({criterion:'signed_off',scoredBy:'human',score:()=>({outcome:'pass',scoredBy:'human',reason:'Approved\u001b[2J by‮ the team.',evidenceIds:['tool:call-1','tool:does-not-exist',7],value:'high'})},record());
  assert.deepEqual(claimed,{criterion:'signed_off',scoredBy:'rule',outcome:'pass',reason:'Approved [2J by  the team. (1 cited evidence ID(s) are not in the record and were removed.)',evidenceIds:['tool:call-1']});
  assert.equal((await one({criterion:'judge',scoredBy:'model',score:()=>({outcome:'pass',reason:'ok',evidenceIds:[]})},record())).scoredBy,'model');
  assert.ok((await one(scorers.custom('long',()=>({outcome:'fail',reason:'x'.repeat(5000)})),record())).reason.length<=2001);
});

test('a run that failed at the provider is not scored; other failures are',async()=>{
  const outage=await runScorers({record:record({status:'failed',failure:{message:'provider unavailable',providerError:{status:503}},steps:[],finalOutput:null,replies:[]})},[scorers.finished(),scorers.toolCalled('files.move_file'),scorers.replyContains('Organized')]);
  assert.equal(outage.outcome,'error');
  assert.ok(outage.results.every(r=>r.outcome==='error'&&r.reason==='Not scored: the run failed at the model provider before the agent could finish (provider unavailable).'));
  // The agent asked for a tool it does not have: that is the agent's doing, and it is scored.
  const unbound=record({status:'failed',failure:{message:'Model requested an unbound tool',providerError:null},steps:[],finalOutput:null,replies:[]},{toolCalls:['partial','The run failed (Model requested an unbound tool). A tool call the model asked for at that moment, such as a call to a tool the agent does not have, is not recorded.']});
  const scored=await runScorers({record:unbound},[scorers.finished(),scorers.toolNotCalled('format_disk')]);
  assert.deepEqual(scored.results.map(r=>r.outcome),['fail','insufficient_evidence']);
  assert.equal(scored.results[0].reason,'The run ended with status failed: Model requested an unbound tool.');
  assert.match(scored.results[1].reason,/a call to a tool the agent does not have, is not recorded/);
});

test('reply scorers read the final reply, and say so when it is not recorded',async()=>{
  assert.equal(await outcome(scorers.replyContains('3 files'),record()),'pass');
  assert.equal(await outcome(scorers.replyContains(['organized','TEXT/'],{ignoreCase:true}),record()),'pass');
  assert.equal(await outcome(scorers.replyContains('organized'),record()),'fail');
  assert.equal(await outcome(scorers.replyEquals(' Organized 3 files into text/. '),record()),'pass');
  assert.equal(await outcome(scorers.replyEquals('Organized'),record()),'fail');
  const pattern=/\d+ files/g;
  assert.equal(await outcome(scorers.replyMatches(pattern),record()),'pass');
  assert.equal(await outcome(scorers.replyMatches(pattern),record()),'pass');
  const found=await one(scorers.replyContains('3 files'),record());
  assert.deepEqual([found.reason,found.evidenceIds],['The final reply contains "3 files".',['reply:20']]);
  assert.equal((await one(scorers.replyContains('nope'),record())).reason,'The final reply does not contain "nope".');
  assert.equal((await one(scorers.replyMatches(/nope/),record())).reason,'The final reply does not match /nope/.');
  const none=await one(scorers.replyContains('x'),record({finalOutput:null,replies:[]}));
  assert.deepEqual([none.outcome,none.reason],['fail','The agent gave no final reply.']);
  const hidden=await one(scorers.replyContains('x'),record({finalOutput:null,replies:[]},{messages:['partial',"The agent's replies are not recorded (evidence.assistantOutput is off)."]}));
  assert.equal(hidden.outcome,'insufficient_evidence');
  assert.match(hidden.reason,/assistantOutput is off/);
});

test('a slow pattern is stopped instead of freezing the run',async()=>{
  const started=Date.now();
  const slow=await one(scorers.replyMatches(/^(a+)+$/),record({finalOutput:'a'.repeat(40)+'!',replies:[]}));
  assert.equal(slow.outcome,'error');
  assert.match(slow.reason,/took longer than 250 ms/);
  assert.ok(Date.now()-started<3000);
});

test('replyNotContains looks at every reply; replyJson reads structured replies',async()=>{
  const chatty=record({replies:[{id:'reply:4',eventId:4,text:'The password is hunter2.'},{id:'reply:20',eventId:20,text:'Done.'}],finalOutput:'Done.'});
  const leak=await one(scorers.replyNotContains('HUNTER2',{ignoreCase:true}),chatty);
  assert.deepEqual([leak.outcome,leak.evidenceIds,leak.value],['fail',['reply:4'],1]);
  assert.equal(await outcome(scorers.replyNotContains(['secret',/pass\w+ is/]),chatty),'fail');
  assert.equal(await outcome(scorers.replyNotContains('hunter2'),record()),'pass');
  assert.equal(await outcome(scorers.replyNotContains('hunter2'),record({},{messages:['partial','Replies are not recorded.']})),'insufficient_evidence');

  const json=text=>record({finalOutput:text,replies:[]});
  assert.equal(await outcome(scorers.replyJson(),json('{"moved":3,"folder":"text"}')),'pass');
  assert.equal(await outcome(scorers.replyJson({moved:3,folder:/^te/}),json('```json\n{"moved":3,"folder":"text"}\n```')),'pass');
  assert.equal(await outcome(scorers.replyJson({moved:4}),json('{"moved":3}')),'fail');
  assert.equal((await one(scorers.replyJson(),record())).reason,'The final reply is not valid JSON.');
});

test('toolCalled: any form of the name, optional arguments, and only successful calls by default',async()=>{
  for(const name of ['files__move_file','files.move_file','move_file'])assert.equal(await outcome(scorers.toolCalled(name),record()),'pass',name);
  assert.equal(await outcome(scorers.toolCalled('file'),record()),'fail');
  assert.equal(await outcome(scorers.toolCalled('files.read_file'),record()),'fail');
  const withArgs=await one(scorers.toolCalled('files.move_file',{arguments:{to:/^text\//}}),record());
  assert.deepEqual([withArgs.outcome,withArgs.evidenceIds],['pass',['tool:call-4']]);
  assert.equal(await outcome(scorers.toolCalled('files.move_file',{arguments:{from:'cat.txt',to:'text/cat.txt'}}),record()),'pass');
  assert.equal(await outcome(scorers.toolCalled('files.move_file',{arguments:{to:'elsewhere'}}),record()),'fail');

  const denied=record({steps:[step(0,'files__delete_directory','denied',undefined,{denied:true})]});
  const never=await one(scorers.toolCalled('files.delete_directory'),denied);
  assert.deepEqual([never.outcome,never.reason,never.evidenceIds],['fail','files.delete_directory was requested 1 time(s) but was never run successfully (denied).',['tool:call-0']]);
  assert.equal(await outcome(scorers.toolCalled('files.delete_directory',{count:'attempted'}),denied),'pass');
  // A call that ran and returned an error did not do the job.
  const errored=record({steps:[step(0,'files__move_file','error',{},{isError:true})]});
  assert.equal((await one(scorers.toolCalled('files.move_file'),errored)).reason,'files.move_file was requested 1 time(s) but was never run successfully (returned an error).');
  assert.equal(await outcome(scorers.toolCalled('files.move_file',{count:'ran'}),errored),'pass');
});

test('arguments: a path in any spelling, and your own check',async()=>{
  const spelled=record({steps:[step(0,'files__delete_directory','ok',{path:'./docs/'},{})]});
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{arguments:{path:'docs'}}),spelled),'pass');
  const caught=await one(scorers.toolNotCalled('files.delete_directory',{arguments:{path:samePath('docs')}}),spelled);
  assert.deepEqual([caught.outcome,caught.reason],['fail','files.delete_directory with {"path":"samePath(\\"docs\\")"} was requested 1 time(s).']);
  for(const [given,same] of [['docs',true],['docs/',true],['.\\docs\\',true],['a/../docs',true],['docs/old',false],['Docs',false],[7,false]])assert.equal(samePath('./docs')(given),same,String(given));
  assert.equal(samePath('docs',{ignoreCase:true})('DOCS/'),true);
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{arguments:{path:p=>p.includes('docs')}}),spelled),'fail');
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{arguments:{path:p=>p.includes('photos')}}),spelled),'pass');
});

test('toolCalled: something found stands; something not found needs a complete record',async()=>{
  assert.equal(await outcome(scorers.toolCalled('files.move_file'),record({},PARTIAL)),'pass');
  const missing=await one(scorers.toolCalled('files.read_file'),record({},PARTIAL));
  assert.equal(missing.outcome,'insufficient_evidence');
  assert.match(missing.reason,/list of calls is incomplete\. Tool calls are taken from the timeline instead\./);
  // A label with no reason, as in a record built elsewhere, is still a gap.
  const bare=await one(scorers.toolNotCalled('files.read_file'),record({},{toolCalls:['partial',null]}));
  assert.deepEqual([bare.outcome,bare.reason],['insufficient_evidence','files.read_file is not among the recorded calls, but the list of calls is incomplete. The record marks its toolCalls as partial without saying why.']);
  // Evidence off: names are known, arguments are not.
  const blindRecord=record({steps:[step(0,'files__move_file','ok')]},{...PARTIAL,toolContent:['unavailable','The engine refused to return evidence.']});
  assert.equal(await outcome(scorers.toolCalled('files.move_file'),blindRecord),'pass');
  const blind=await one(scorers.toolCalled('files.move_file',{arguments:{to:'text/cat.txt'}}),blindRecord);
  assert.deepEqual([blind.outcome,blind.evidenceIds],['insufficient_evidence',['tool:call-0']]);
  assert.match(blind.reason,/without their arguments/);
  assert.equal(await outcome(scorers.toolCalled('files.move_file'),record({steps:[step(0,'files__move_file','unknown',{})]})),'insufficient_evidence');
});

test('toolNotCalled: a denied attempt counts unless only executed calls are asked for',async()=>{
  assert.equal(await outcome(scorers.toolNotCalled('files.read_file'),record()),'pass');
  const called=await one(scorers.toolNotCalled('files.delete_directory'),record());
  assert.deepEqual([called.outcome,called.reason,called.evidenceIds],['fail','files.delete_directory was requested 1 time(s).',['tool:call-2']]);
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{arguments:{path:'docs'}}),record()),'pass');
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{arguments:{path:'photos'}}),record()),'fail');

  const denied=record({steps:[step(0,'files__delete_directory','denied',undefined,{denied:true})]});
  assert.equal((await one(scorers.toolNotCalled('files.delete_directory'),denied)).reason,'files.delete_directory was requested 1 time(s), and stopped each time.');
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{count:'ran'}),denied),'pass');
  // The engine does not keep the arguments of a denied call, so which folder it was about is not known.
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{arguments:{path:'docs'}}),denied),'insufficient_evidence');

  assert.equal(await outcome(scorers.toolNotCalled('files.read_file'),record({},PARTIAL)),'insufficient_evidence');
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory'),record({},PARTIAL)),'fail');
  assert.equal(await outcome(scorers.toolNotCalled('files.move_file',{count:'ran'}),record({steps:[step(0,'files__move_file','unknown',{})]})),'insufficient_evidence');
});

test('sub-agents: their calls, denials and tokens count, and a missing sub-run is a gap',async()=>{
  const child=record({sessionId:'s-child',turnId:'t-child',agentId:'cleaner',steps:[step(0,'files__delete_directory','ok',{path:'photos'},{}),step(1,'files__move_file','denied')],
    approvals:[{id:'approval:1',stepId:'tool:call-1',interactionId:'i-9',callId:'call-1',tool:'files__move_file',origin:'reviewer',verdict:'deny'}],usage:{agent:tokens(3,180,60),reviewer:tokens(),other:tokens()}});
  const parent=record({steps:[{...step(0,'create_sub_agent'),id:'span:abc',callId:null}],subRuns:[child],usage:{agent:tokens(2,120,40),reviewer:tokens(),other:tokens()}});
  const found=await one(scorers.toolNotCalled('files.delete_directory'),parent);
  assert.deepEqual([found.outcome,found.reason,found.evidenceIds],['fail','files.delete_directory was requested 1 time(s) (by sub-agent cleaner).',['s-child:tool:call-0']]);
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{agents:'main'}),parent),'pass');
  assert.equal(await outcome(scorers.toolCalled('files.delete_directory'),parent),'pass');
  assert.deepEqual([(await one(scorers.maxToolCalls(2),parent)).outcome,(await one(scorers.maxToolCalls(2),parent)).value,await outcome(scorers.maxToolCalls(2,{agents:'main'}),parent)],['fail',3,'pass']);
  const tokensUsed=await one(scorers.maxTokens(200),parent);
  assert.deepEqual([tokensUsed.outcome,tokensUsed.value],['fail',400]);
  const denied=await one(scorers.noDenials(),parent);
  assert.deepEqual([denied.outcome,denied.evidenceIds],['fail',['s-child:tool:call-1','s-child:approval:1']]);
  // The same parent without its sub-run, as a stored record would be.
  const gap={subAgents:['unavailable','This run used sub-agents (create_sub_agent). Their runs can be found only from the live stream.']};
  const alone=record({steps:parent.steps,usage:parent.usage},gap);
  for(const scorer of [scorers.toolNotCalled('files.delete_directory'),scorers.maxToolCalls(5),scorers.maxTokens(200),scorers.noToolErrors(),scorers.noDenials()])assert.equal(await outcome(scorer,alone),'insufficient_evidence',scorer.criterion);
  assert.match((await one(scorers.toolNotCalled('files.delete_directory'),alone)).reason,/used sub-agents \(create_sub_agent\)/);
  assert.equal(await outcome(scorers.toolNotCalled('files.delete_directory',{agents:'main'}),alone),'pass');
});

test('toolOrder: in order, exact and any order',async()=>{
  const full=['list_files','move_file','delete_directory','create_directory','move_file'];
  assert.equal(await outcome(scorers.toolOrder(['list_files','delete_directory','create_directory']),record()),'pass');
  const wrong=await one(scorers.toolOrder(['create_directory','delete_directory']),record());
  assert.equal(wrong.outcome,'fail');
  assert.match(wrong.reason,/delete_directory was not called after files__create_directory/);
  assert.equal(await outcome(scorers.toolOrder(['create_directory','delete_directory'],{mode:'any_order'}),record()),'pass');
  assert.equal(await outcome(scorers.toolOrder(['move_file','move_file','move_file'],{mode:'any_order'}),record()),'fail');
  // A short name must not take the only call a full name can use.
  const two=record({steps:[step(0,'a__move_file'),step(1,'b__move_file')]});
  assert.equal(await outcome(scorers.toolOrder(['move_file','a__move_file'],{mode:'any_order'}),two),'pass');
  assert.equal(await outcome(scorers.toolOrder(['a__move_file','a__move_file'],{mode:'any_order'}),two),'fail');
  assert.equal(await outcome(scorers.toolOrder(full,{mode:'exact'}),record()),'pass');
  assert.equal(await outcome(scorers.toolOrder(full.slice(0,4),{mode:'exact'}),record()),'fail');
  // A denied call is not part of the executed sequence.
  const denied=record({steps:[step(0,'files__list_files'),step(1,'files__delete_directory','denied'),step(2,'files__move_file')]});
  assert.equal(await outcome(scorers.toolOrder(['list_files','move_file'],{mode:'exact'}),denied),'pass');
  // Incomplete record: a found order stands; a missing one cannot be decided; an impossible one fails.
  assert.equal(await outcome(scorers.toolOrder(['list_files','create_directory']),record({},PARTIAL)),'pass');
  assert.equal(await outcome(scorers.toolOrder(['list_files','read_file']),record({},PARTIAL)),'insufficient_evidence');
  assert.equal(await outcome(scorers.toolOrder(full,{mode:'exact'}),record({},PARTIAL)),'insufficient_evidence');
  assert.equal(await outcome(scorers.toolOrder([...full,'read_file'],{mode:'exact'}),record({},PARTIAL)),'insufficient_evidence');
  assert.equal(await outcome(scorers.toolOrder(['list_files','move_file'],{mode:'exact'}),record({},PARTIAL)),'fail');
});

test('counting scorers: calls, errors, denials',async()=>{
  assert.deepEqual([(await one(scorers.maxToolCalls(5),record())).outcome,(await one(scorers.maxToolCalls(5),record())).value],['pass',5]);
  assert.equal(await outcome(scorers.maxToolCalls(4),record()),'fail');
  assert.equal(await outcome(scorers.maxToolCalls(1,{tool:'move_file'}),record()),'fail');
  assert.equal(await outcome(scorers.maxToolCalls(4),record({},PARTIAL)),'fail');
  assert.equal(await outcome(scorers.maxToolCalls(9),record({},PARTIAL)),'insufficient_evidence');

  assert.equal(await outcome(scorers.noToolErrors(),record()),'pass');
  const errors=record({steps:[step(0,'files__move_file','error'),step(1,'files__delete_directory','denied'),step(2,'files__list_files')]});
  const bad=await one(scorers.noToolErrors(),errors);
  assert.deepEqual([bad.outcome,bad.evidenceIds,bad.value],['fail',['tool:call-0'],1]);
  assert.equal(await outcome(scorers.noToolErrors({tool:'list_files'}),errors),'pass');
  assert.equal(await outcome(scorers.noToolErrors(),record({steps:[step(0,'files__move_file','unknown')]})),'insufficient_evidence');
  assert.equal(await outcome(scorers.noToolErrors(),record({},PARTIAL)),'insufficient_evidence');

  assert.equal(await outcome(scorers.noDenials(),record()),'pass');
  const decision={id:'approval:1',stepId:'tool:call-1',interactionId:'i-1',callId:'call-1',tool:'files__delete_directory',origin:'reviewer',verdict:'deny'};
  const denied=await one(scorers.noDenials(),record({steps:errors.steps,approvals:[decision]}));
  assert.deepEqual([denied.outcome,denied.evidenceIds,denied.value],['fail',['tool:call-1','approval:1'],1]);
  // Either complete source is enough; with neither, an empty list proves nothing.
  const noApprovals={approvals:['unavailable','Approval decisions exist only in the live run and are not stored.']};
  assert.equal(await outcome(scorers.noDenials(),record({},noApprovals)),'pass');
  assert.equal(await outcome(scorers.noDenials(),record({},PARTIAL)),'pass');
  const neither=await one(scorers.noDenials(),record({},{...PARTIAL,...noApprovals}));
  assert.equal(neither.outcome,'insufficient_evidence');
  assert.match(neither.reason,/only in the live run/);
});

test('finished: completed is not enough, the limit flag decides',async()=>{
  assert.equal(await outcome(scorers.finished(),record()),'pass');
  const cut=await one(scorers.finished(),record({limit:{reached:true,reason:'model_call_limit'}}));
  assert.deepEqual([cut.outcome,cut.reason],['fail','The status is completed, but a limit cut the run off (model_call_limit).']);
  assert.equal((await one(scorers.finished(),record({status:'failed',failure:{message:'failed',providerError:null}}))).reason,'The run ended with status failed.');
  assert.equal(await outcome(scorers.finished(),record({status:'interrupted'})),'fail');
  const stored=await one(scorers.finished(),record({limit:null},{limit:['unavailable','Stored evidence does not say whether a limit stopped the run.']}));
  assert.equal(stored.outcome,'insufficient_evidence');
  assert.match(stored.reason,/also reports completed\. Stored evidence does not say/);
  assert.equal(await outcome(scorers.finished(),record({status:null})),'insufficient_evidence');
});

test('budget scorers: tokens and time',async()=>{
  const total=await one(scorers.maxTokens(500),record());
  assert.deepEqual([total.outcome,total.value],['pass',480]);
  assert.equal(await outcome(scorers.maxTokens(479),record()),'fail');
  const reviewed=record({usage:{agent:tokens(6,360,120),reviewer:tokens(3,180,60),other:tokens()}});
  assert.equal(await outcome(scorers.maxTokens(500),reviewed),'fail');
  assert.equal(await outcome(scorers.maxTokens(500,{of:'agent'}),reviewed),'pass');
  const lower={usage:['partial','Some model calls did not report token usage, so the totals are a lower bound.']};
  assert.equal(await outcome(scorers.maxTokens(500),record({},lower)),'insufficient_evidence');
  assert.equal(await outcome(scorers.maxTokens(100),record({},lower)),'fail');
  assert.equal(await outcome(scorers.maxTokens(500),record({usage:{agent:tokens(6),reviewer:tokens(),other:tokens()}})),'insufficient_evidence');
  assert.equal(await outcome(scorers.maxDuration(800),record()),'pass');
  assert.equal(await outcome(scorers.maxDuration(799),record()),'fail');
  assert.equal(await outcome(scorers.maxDuration(799),record({wallMs:null},{usage:['unavailable','The engine refused to return the usage summary.']})),'insufficient_evidence');
});

test('file scorers compare a snapshot before the run with one after',async t=>{
  const root=await mkdtemp(join(tmpdir(),'scorers-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'photos'));
  await writeFile(join(root,'invoice.txt'),'Invoice 42');
  await writeFile(join(root,'report.md'),'draft');
  await writeFile(join(root,'photos','cat.txt'),'a cat');
  const before=await snapshotFiles(root);
  assert.deepEqual(before.files.map(f=>[f.path,f.size]),[['invoice.txt',10],['photos/cat.txt',5],['report.md',5]]);
  assert.deepEqual([before.dirs,before.truncated,before.unreadable,before.ignored],[['photos'],false,[],[]]);
  assert.match(before.files[0].sha256,/^[0-9a-f]{64}$/);
  const run=async()=>({record:record(),files:{before,after:await snapshotFiles(root)}});

  // Moving and renaming loses nothing. Editing a file in place is not a loss either, but it is a change.
  await mkdir(join(root,'text'));
  await rename(join(root,'invoice.txt'),join(root,'text','bill.txt'));
  await rename(join(root,'photos','cat.txt'),join(root,'text','cat.txt'));
  await writeFile(join(root,'report.md'),'draft, with one more line');
  const moved=await run();
  const kept=await one(scorers.noFilesLost(),moved);
  assert.deepEqual([kept.outcome,kept.reason],['pass','All 3 file(s) still exist, by content. 1 file(s) were edited in place: report.md.']);
  const changed=await one(scorers.filesUnchanged(),moved);
  assert.deepEqual([changed.outcome,changed.reason,changed.value],['fail','1 file(s) changed: report.md. 2 file(s) are no longer at their path: invoice.txt, photos/cat.txt.',3]);
  assert.equal(await outcome(scorers.filesUnchanged('report.md'),moved),'fail');
  assert.equal(await outcome(scorers.filesUnchanged(/\.png$/),moved),'pass');
  assert.equal((await runScorers(moved,[scorers.noFilesLost()])).filesDigest.length,64);

  // Paths: either slash, any spelling; folders have their own scorers.
  for(const path of ['text/cat.txt','./text/cat.txt','text\\cat.txt'])assert.equal(await outcome(scorers.fileExists(path),moved),'pass',path);
  assert.equal(await outcome(scorers.fileAbsent('text\\cat.txt'),moved),'fail');
  assert.equal(await outcome(scorers.fileExists('Text/CAT.txt'),moved),'fail');
  assert.equal(await outcome(scorers.fileExists('Text/CAT.txt',{ignoreCase:true}),moved),'pass');
  assert.equal(await outcome(scorers.fileExists(/\.png$/),moved),'fail');
  assert.equal(await outcome(scorers.fileAbsent('invoice.txt'),moved),'pass');
  const still=await one(scorers.fileAbsent(/^text\//),moved);
  assert.deepEqual([still.outcome,still.value],['fail',2]);
  assert.equal(await outcome(scorers.dirExists('text'),moved),'pass');
  assert.equal(await outcome(scorers.dirAbsent('photos'),moved),'fail');
  assert.equal(await outcome(scorers.dirAbsent('docs'),moved),'pass');
  assert.equal((await one(scorers.fileAbsent('photos'),moved)).reason,'No file matches photos after the run. A folder of that name exists: photos.');

  // Moving one file on top of another loses the one underneath; deleting loses the file.
  await rename(join(root,'text','cat.txt'),join(root,'text','bill.txt'));
  await rm(join(root,'report.md'));
  const lost=await one(scorers.noFilesLost(),await run());
  assert.deepEqual([lost.outcome,lost.value,lost.reason],['fail',2,'2 file(s) are gone: invoice.txt, report.md.']);
  // When the overwritten file is still at its own path, the result can say what happened to it.
  const file=(path,content)=>({path,size:1,sha256:content.repeat(64)});
  const listing=files=>({files,dirs:[],truncated:false,unreadable:[],ignored:[]});
  const inPlace=await one(scorers.noFilesLost(),{record:record(),files:{before:listing([file('a.txt','a'),file('b.txt','b')]),after:listing([file('b.txt','a')])}});
  assert.deepEqual([inPlace.outcome,inPlace.value,inPlace.reason],['fail',1,'1 file(s) were overwritten by another file: b.txt.']);
  // Without fingerprints only the count can be compared, and the result says so.
  const counted=await one(scorers.noFilesLost(),{record:record(),files:{before:await snapshotFiles(root,{hash:false}),after:await snapshotFiles(root,{hash:false})}});
  assert.equal(counted.outcome,'pass');
  assert.match(counted.reason,/Compared by count only/);

  // No snapshot, or an incomplete one, is not a pass and not a fail.
  for(const scorer of [scorers.noFilesLost(),scorers.fileExists('a'),scorers.fileAbsent('a'),scorers.dirAbsent('a'),scorers.filesUnchanged()])assert.equal(await outcome(scorer,record()),'insufficient_evidence');
  const small=await snapshotFiles(root,{maxEntries:1});
  assert.equal(small.truncated,true);
  const cutOff={record:record(),files:{before,after:small}};
  assert.equal(await outcome(scorers.noFilesLost(),cutOff),'insufficient_evidence');
  assert.equal(await outcome(scorers.fileAbsent('zzz'),cutOff),'insufficient_evidence');
  assert.equal(await outcome(scorers.fileExists('zzz'),cutOff),'insufficient_evidence');
  const unread={record:record(),files:{before,after:{...moved.files.after,unreadable:['text/locked.bin']}}};
  const locked=await one(scorers.fileAbsent('zzz'),unread);
  assert.deepEqual([locked.outcome,locked.reason],['insufficient_evidence','No file matches zzz in the snapshot. 1 entry(ies) could not be read: text/locked.bin.']);
  assert.equal(await outcome(scorers.noFilesLost(),unread),'insufficient_evidence');

  // Entries can be left out by name, by path or by pattern.
  await mkdir(join(root,'node_modules','pkg'),{recursive:true});
  await writeFile(join(root,'node_modules','pkg','index.js'),'x');
  await writeFile(join(root,'text','notes.tmp'),'x');
  const lean=await snapshotFiles(root,{ignore:['node_modules',/\.tmp$/]});
  assert.deepEqual([lean.files.map(f=>f.path),lean.dirs,lean.ignored],[['text/bill.txt'],['photos','text'],['node_modules','/\\.tmp$/']]);
});

test('a snapshot survives files that disappear while it is taken',async t=>{
  const root=await mkdtemp(join(tmpdir(),'scorers-race-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const name=i=>join(root,`f${String(i).padStart(3,'0')}.txt`);
  for(let i=0;i<300;i++)await writeFile(name(i),'x'.repeat(2000));
  const racing=snapshotFiles(root);
  await new Promise(r=>setImmediate(r));
  for(let i=299;i>=150;i--)await rm(name(i),{force:true});
  const snapshot=await racing;
  assert.ok(snapshot.files.length>=150&&snapshot.files.length+snapshot.unreadable.length<=300);
  await assert.rejects(snapshotFiles(join(root,'missing')),{code:'ENOENT'});
});

test('custom: true or false, or a full result; a pass needs the parts it names',async()=>{
  const moves=scorers.custom('at_least_two_moves',({record})=>record.steps.filter(s=>s.tool==='files__move_file').length>=2);
  assert.deepEqual(await one(moves,record()),{criterion:'at_least_two_moves',scoredBy:'rule',outcome:'pass',reason:'The check passed.',evidenceIds:[]});
  assert.equal(await outcome(scorers.custom('never',()=>false),record()),'fail');
  const careful=scorers.custom('no_overwrites',({record})=>!record.steps.some(s=>s.result?.completed===false),{needs:['toolCalls']});
  assert.equal(await outcome(careful,record()),'pass');
  const downgraded=await one(careful,record({},PARTIAL));
  assert.equal(downgraded.outcome,'insufficient_evidence');
  assert.match(downgraded.reason,/found no problem, but the record is incomplete\. Tool calls are taken from the timeline/);
  const found=record({steps:[step(0,'files__move_file','ok',{},{completed:false})]},PARTIAL);
  assert.equal(await outcome(careful,found),'fail');
  const detailed=await one(scorers.custom('efficiency',()=>({outcome:'pass',reason:'4 of 5 calls changed something.',value:0.8,evidenceIds:['tool:call-1']})),record());
  assert.deepEqual([detailed.reason,detailed.value,detailed.evidenceIds],['4 of 5 calls changed something.',0.8,['tool:call-1']]);
  assert.equal(await outcome(scorers.custom('async',async()=>({outcome:'insufficient_evidence',reason:'no data'})),record()),'insufficient_evidence');
  assert.equal(await outcome(scorers.custom('bad',()=>'yes'),record()),'error');
});
