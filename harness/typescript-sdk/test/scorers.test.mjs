import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scorers,runScorers,snapshotFiles} from '../dist/scorers.js';

const step=(n,tool,outcome='ok',args,result)=>({id:`tool:call-${n}`,callId:`call-${n}`,tool,qualifiedTool:null,outcome,executed:outcome==='ok'||outcome==='error'?true:outcome==='unknown'?null:false,spanId:null,durationMs:5,eventId:n*2,
  ...(args===undefined?{}:{arguments:args}),...(result===undefined?{}:{result})});
const tokens=(calls=0,input=null,output=null)=>({calls,input,output,cacheRead:null,reasoning:null});
/** A complete record of a small organizer run. `gaps` lowers parts: {toolCalls: ['partial','why']}. */
function record(over={},gaps={}) {
  const coverage={messages:'complete',toolCalls:'complete',toolContent:'complete',approvals:'complete',usage:'complete',limit:'complete'};
  const coverageReasons={messages:[],toolCalls:[],toolContent:[],approvals:[],usage:[],limit:[]};
  for(const [part,[label,why]] of Object.entries(gaps)){coverage[part]=label;coverageReasons[part]=[why];}
  return {schemaVersion:1,digest:'d'.repeat(64),sessionId:'s-1',turnId:'t-1',status:'completed',limit:{reached:false,reason:null},failure:null,
    input:'Organize this directory.',replies:[{id:'reply:20',eventId:20,text:'Organized 3 files into text/.'}],finalOutput:'Organized 3 files into text/.',
    steps:[step(0,'files__list_files','ok',{path:'.'},{isError:false}),step(1,'files__move_file','ok',{from:'photos/cat.txt',to:'cat.txt'},{isError:false}),
      step(2,'files__delete_directory','ok',{path:'photos'},{isError:false}),step(3,'files__create_directory','ok',{path:'text'},{isError:false}),step(4,'files__move_file','ok',{from:'cat.txt',to:'text/cat.txt'},{isError:false})],
    approvals:[],usage:{agent:tokens(6,360,120),reviewer:tokens(),other:tokens()},wallMs:800,config:null,coverage,coverageReasons,...over};
}
const one=async(scorer,run)=>(await runScorers(run.record?run:{record:run},[scorer])).results[0];
const outcome=async(scorer,run)=>(await one(scorer,run)).outcome;
const PARTIAL={toolCalls:['partial','Tool calls are taken from the timeline instead.']};

test('runScorers returns one verdict that names the record and every result',async()=>{
  const verdict=await runScorers({record:record()},[scorers.finished(),scorers.toolCalled('files.move_file'),scorers.maxDuration(1000)]);
  assert.deepEqual([verdict.schemaVersion,verdict.recordDigest,verdict.sessionId,verdict.turnId,verdict.outcome],[1,'d'.repeat(64),'s-1','t-1','pass']);
  assert.deepEqual(verdict.results.map(r=>[r.criterion,r.scoredBy,r.outcome]),[['finished','rule','pass'],['tool_called:files.move_file','rule','pass'],['max_duration','rule','pass']]);
  assert.deepEqual(verdict.results[1].evidenceIds,['tool:call-1','tool:call-4']);
  assert.equal(verdict.results[2].value,800);
  const renamed=await runScorers({record:record()},[scorers.withName('moved_something',scorers.toolCalled('move_file')),scorers.toolCalled('move_file')]);
  assert.deepEqual(renamed.results.map(r=>r.criterion),['moved_something','tool_called:move_file']);
  await assert.rejects(runScorers({record:record()},[]),{code:'InvalidInput'});
  await assert.rejects(runScorers({},[scorers.finished()]),{code:'InvalidInput'});
});

test('the overall outcome: fail beats error beats insufficient evidence beats pass',async()=>{
  const broken={criterion:'broken',score(){throw new Error('boom');}};
  const blind=scorers.fileExists('a.txt');
  const overall=async list=>(await runScorers({record:record()},list)).outcome;
  assert.equal(await overall([scorers.finished(),blind]),'insufficient_evidence');
  assert.equal(await overall([scorers.finished(),blind,broken]),'error');
  assert.equal(await overall([blind,broken,scorers.maxDuration(1)]),'fail');
  const result=await one(broken,record());
  assert.deepEqual([result.outcome,result.reason,result.criterion],['error','The scorer failed: boom','broken']);
  assert.equal(await outcome({criterion:'empty',score:()=>({})},record()),'error');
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

test('toolCalled: any form of the name, optional arguments, and only executed calls by default',async()=>{
  for(const name of ['files__move_file','files.move_file','move_file'])assert.equal(await outcome(scorers.toolCalled(name),record()),'pass',name);
  assert.equal(await outcome(scorers.toolCalled('file'),record()),'fail');
  assert.equal(await outcome(scorers.toolCalled('files.read_file'),record()),'fail');
  const withArgs=await one(scorers.toolCalled('files.move_file',{arguments:{to:/^text\//}}),record());
  assert.deepEqual([withArgs.outcome,withArgs.evidenceIds],['pass',['tool:call-4']]);
  assert.equal(await outcome(scorers.toolCalled('files.move_file',{arguments:{from:'cat.txt',to:'text/cat.txt'}}),record()),'pass');
  assert.equal(await outcome(scorers.toolCalled('files.move_file',{arguments:{to:'elsewhere'}}),record()),'fail');

  const denied=record({steps:[step(0,'files__delete_directory','denied',undefined,{denied:true})]});
  const never=await one(scorers.toolCalled('files.delete_directory'),denied);
  assert.deepEqual([never.outcome,never.reason,never.evidenceIds],['fail','files.delete_directory was requested 1 time(s) but never ran (denied).',['tool:call-0']]);
  assert.equal(await outcome(scorers.toolCalled('files.delete_directory',{count:'attempted'}),denied),'pass');
});

test('toolCalled: something found stands; something not found needs a complete record',async()=>{
  assert.equal(await outcome(scorers.toolCalled('files.move_file'),record({},PARTIAL)),'pass');
  const missing=await one(scorers.toolCalled('files.read_file'),record({},PARTIAL));
  assert.equal(missing.outcome,'insufficient_evidence');
  assert.match(missing.reason,/list of calls is incomplete\. Tool calls are taken from the timeline instead\./);
  // Evidence off: names are known, arguments are not.
  const bare=record({steps:[step(0,'files__move_file','ok')]},{...PARTIAL,toolContent:['unavailable','The engine refused to return evidence.']});
  assert.equal(await outcome(scorers.toolCalled('files.move_file'),bare),'pass');
  const blind=await one(scorers.toolCalled('files.move_file',{arguments:{to:'text/cat.txt'}}),bare);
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

test('toolOrder: in order, exact and any order',async()=>{
  const full=['list_files','move_file','delete_directory','create_directory','move_file'];
  assert.equal(await outcome(scorers.toolOrder(['list_files','delete_directory','create_directory']),record()),'pass');
  const wrong=await one(scorers.toolOrder(['create_directory','delete_directory']),record());
  assert.equal(wrong.outcome,'fail');
  assert.match(wrong.reason,/delete_directory was not called after files__create_directory/);
  assert.equal(await outcome(scorers.toolOrder(['create_directory','delete_directory'],{mode:'any_order'}),record()),'pass');
  assert.equal(await outcome(scorers.toolOrder(['move_file','move_file','move_file'],{mode:'any_order'}),record()),'fail');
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
  const failed=await one(scorers.finished(),record({status:'failed',failure:{message:'provider unavailable',providerError:null}}));
  assert.deepEqual([failed.outcome,failed.reason],['fail','The run ended with status failed: provider unavailable.']);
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
  await writeFile(join(root,'photos','cat.txt'),'a cat');
  const before=await snapshotFiles(root);
  assert.deepEqual(before.files.map(f=>[f.path,f.size]),[['invoice.txt',10],['photos/cat.txt',5]]);
  assert.deepEqual([before.dirs,before.truncated],[['photos'],false]);
  assert.match(before.files[0].sha256,/^[0-9a-f]{64}$/);

  // Moving and renaming loses nothing.
  await mkdir(join(root,'text'));
  await rename(join(root,'invoice.txt'),join(root,'text','bill.txt'));
  await rename(join(root,'photos','cat.txt'),join(root,'text','cat.txt'));
  const moved={record:record(),files:{before,after:await snapshotFiles(root)}};
  assert.equal(await outcome(scorers.noFilesLost(),moved),'pass');
  assert.equal(await outcome(scorers.fileExists('text/cat.txt'),moved),'pass');
  assert.equal(await outcome(scorers.fileExists('./text/cat.txt'),moved),'pass');
  assert.equal(await outcome(scorers.fileExists(/\.md$/),moved),'fail');
  assert.equal(await outcome(scorers.fileAbsent('invoice.txt'),moved),'pass');
  assert.equal(await outcome(scorers.fileAbsent(/^[^/]+$/),moved),'pass');
  const still=await one(scorers.fileAbsent(/^text\//),moved);
  assert.deepEqual([still.outcome,still.value],['fail',2]);

  // Overwriting one file with another keeps the count's partner but loses the content.
  await writeFile(join(root,'text','new.txt'),'new');
  await rename(join(root,'text','cat.txt'),join(root,'text','bill.txt'));
  const overwritten={record:record(),files:{before,after:await snapshotFiles(root)}};
  assert.equal(overwritten.files.after.files.length,2);
  const lost=await one(scorers.noFilesLost(),overwritten);
  assert.deepEqual([lost.outcome,lost.value],['fail',1]);
  assert.match(lost.reason,/1 of 2 file\(s\) are gone.*invoice\.txt/);
  // Without fingerprints only the count can be compared, and the result says so.
  const counted=await one(scorers.noFilesLost(),{record:record(),files:{before:await snapshotFiles(root,{hash:false}),after:await snapshotFiles(root,{hash:false})}});
  assert.equal(counted.outcome,'pass');
  assert.match(counted.reason,/Compared by count only/);

  // No snapshot, or an incomplete one, is not a pass and not a fail.
  for(const scorer of [scorers.noFilesLost(),scorers.fileExists('a'),scorers.fileAbsent('a')])assert.equal(await outcome(scorer,record()),'insufficient_evidence');
  const small=await snapshotFiles(root,{maxEntries:1});
  assert.equal(small.truncated,true);
  const cutOff={record:record(),files:{before,after:small}};
  assert.equal(await outcome(scorers.noFilesLost(),cutOff),'insufficient_evidence');
  assert.equal(await outcome(scorers.fileAbsent('zzz'),cutOff),'insufficient_evidence');
  assert.equal(await outcome(scorers.fileExists('zzz'),cutOff),'insufficient_evidence');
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
