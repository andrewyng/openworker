// The part of scoring that runs in this SDK: checks are made here as data, custom code runs
// here, folders are listed here, and everything is handed to the engine. The rules of the
// ready-made checks, on the record and on the folder listings, are in the engine and tested
// in Rust (openworker-observability: scorers_tests.rs, file_scorers.rs).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scorers,scoreItems,snapshotFiles,samePath} from '../dist/scorers.js';
import * as sdk from '../dist/index.js';

const step=(n,tool,outcome='ok',args)=>({id:`tool:call-${n}`,callId:`call-${n}`,tool,qualifiedTool:null,outcome,executed:true,spanId:null,durationMs:5,eventId:n*2,...(args===undefined?{}:{arguments:args})});
const tokens=(calls=0,input=null,output=null)=>({calls,input,output,cacheRead:null,reasoning:null});
/** A record of a small organizer run, as `observability.runRecord()` returns one. */
function record(over={}) {
  const parts=value=>({messages:value,toolCalls:value,toolContent:value,approvals:value,usage:value,limit:value,subAgents:value});
  return {schemaVersion:1,digest:'d'.repeat(64),sessionId:'s-1',turnId:'t-1',agentId:null,status:'completed',limit:{reached:false,reason:null},failure:null,
    input:'Organize this directory.',replies:[{id:'reply:20',eventId:20,text:'Organized 3 files into text/.'}],finalOutput:'Organized 3 files into text/.',
    steps:[step(0,'files__list_files','ok',{path:'.'}),step(1,'files__move_file','ok',{from:'photos/cat.txt',to:'cat.txt'}),step(2,'files__move_file','ok',{from:'cat.txt',to:'text/cat.txt'})],
    subRuns:[],approvals:[],usage:{agent:tokens(4,240,80),reviewer:tokens(),other:tokens()},wallMs:800,config:null,coverage:parts('complete'),coverageReasons:parts([]),...over};
}
/** The result of one check that runs here, as it is handed to the engine. */
const one=async(scorer,run,options)=>(await scoreItems(run.record?run:{record:run},[scorer],options))[0].result;
const outcome=async(scorer,run)=>(await one(scorer,run)).outcome;
const invalid={code:'InvalidInput'};

test('the SDK has no rules of its own: no record builder, no local scoring, no file-check rules',()=>{
  for(const gone of ['runScorers','buildRunRecord','RunObserver','runRecordDigest'])assert.equal(sdk[gone],undefined,gone);
  // A ready-made check is data and nothing else, on the record or on the folder.
  for(const scorer of [scorers.finished(),scorers.toolNotCalled('files.delete_directory'),scorers.replyContains('x'),scorers.maxTokens(5),
    scorers.noFilesLost(),scorers.fileExists('a'),scorers.fileAbsent(/a/),scorers.dirExists('a'),scorers.dirAbsent('a'),scorers.filesUnchanged()])
    assert.deepEqual(Object.keys(scorer).sort(),['criterion','spec'],scorer.criterion);
  assert.deepEqual(scorers.finished(),{criterion:'finished',spec:{type:'finished'}});
  assert.deepEqual(scorers.noFilesLost(),{criterion:'no_files_lost',spec:{type:'no_files_lost'}});
});

test('a wrong setting is refused when the check is made, not passed silently',()=>{
  for(const make of [()=>scorers.maxTokens(),()=>scorers.maxTokens(NaN),()=>scorers.maxTokens(5,{of:'me'}),()=>scorers.maxDuration(),()=>scorers.maxDuration(-1),()=>scorers.maxToolCalls('5'),
    ()=>scorers.maxToolCalls(1,{tool:''}),()=>scorers.maxToolCalls(1,{agents:'some'}),()=>scorers.noToolErrors({agents:'some'}),()=>scorers.replyContains(''),()=>scorers.replyContains([]),
    ()=>scorers.replyEquals(7),()=>scorers.replyMatches(''),()=>scorers.replyMatches(7),()=>scorers.replyNotContains([]),()=>scorers.replyNotContains(['a','']),()=>scorers.replyJson('x'),
    ()=>scorers.toolOrder([]),()=>scorers.toolOrder(['a','']),()=>scorers.toolOrder(['a'],{mode:'strict'}),()=>scorers.toolCalled(),()=>scorers.toolCalled(''),
    ()=>scorers.toolCalled('x',{arguments:'path'}),()=>scorers.toolNotCalled('x',{count:'tried'}),()=>scorers.toolNotCalled('x',{agents:'some'}),
    ()=>scorers.fileExists(''),()=>scorers.fileAbsent(),()=>scorers.dirExists(7),()=>scorers.dirAbsent(null),()=>scorers.filesUnchanged(''),()=>scorers.filesUnchanged(undefined,{ignoreCase:true}),()=>scorers.custom('x'),()=>scorers.custom('',()=>true),()=>scorers.custom('x',()=>true,{needs:['tool_calls']}),()=>scorers.withName('',scorers.finished()),()=>samePath('')])
    assert.throws(make,invalid,String(make));
  // A function cannot be sent to the engine, so a ready-made check does not take one.
  assert.throws(()=>scorers.toolCalled('x',{arguments:{path:value=>value==='a'}}),e=>e.code==='InvalidInput'&&/scorers\.custom/.test(e.message));
  assert.throws(()=>scorers.replyJson({items:[{n:value=>value>1}]}),invalid);
});

test('matchers are data',()=>{
  assert.deepEqual(samePath('docs'),{$same_path:'docs'});
  assert.deepEqual(samePath('Docs',{ignoreCase:true}),{$same_path:'Docs',$ignore_case:true});
  // A pattern can be a RegExp or text in the engine's syntax.
  assert.deepEqual(scorers.replyMatches('^\\d+ files').spec,{type:'reply_matches',pattern:'^\\d+ files'});
  assert.deepEqual(scorers.replyMatches(/^\d+ files/i).spec,{type:'reply_matches',pattern:'^\\d+ files',ignore_case:true});
});

test('a check that runs here cannot change the record or hang the run, and a failure is one result',async()=>{
  const items=await scoreItems({record:record()},[
    scorers.custom('tidy',({record})=>{record.steps.length=0;return true;}),scorers.custom('sneaky',({record})=>{record.coverage.toolCalls='partial';return true;}),
    scorers.custom('throws',()=>{throw new Error('no such table');}),scorers.custom('bad',()=>'yes'),scorers.finished(),
  ]);
  assert.deepEqual(items.map(i=>i.result?.outcome??'for the engine'),['error','error','error','error','for the engine']);
  assert.deepEqual([items[2].result.reason,items[3].result.reason],['The scorer failed: no such table','The scorer failed: a custom check must return true, false, or an object with an outcome']);
  const stuck=await one(scorers.custom('stuck',()=>new Promise(()=>{})),record(),{timeoutMs:50});
  assert.deepEqual(stuck,{criterion:'stuck',scored_by:'rule',outcome:'error',reason:'The scorer failed: it did not answer within 50 ms',evidence_ids:[],kind:'custom'});
  // Only code or a model can be named as the one who decided; what is not text or a number is dropped.
  const claimed=await one({criterion:'signed_off',scoredBy:'human',score:()=>({outcome:'pass',reason:'Approved.',evidenceIds:['tool:call-1',7],value:'high'})},record());
  assert.deepEqual(claimed,{criterion:'signed_off',scored_by:'rule',outcome:'pass',reason:'Approved.',evidence_ids:['tool:call-1'],kind:'custom'});
  assert.equal((await one({criterion:'judge',scoredBy:'model',score:()=>({outcome:'pass'})},record())).scored_by,'model');
  for(const list of [[null],['finished'],[{criterion:'x'}],[{criterion:'x',spec:{type:'finished'},score:()=>true}],[{criterion:'',spec:{type:'finished'}}]])
    await assert.rejects(scoreItems({record:record()},list),invalid,JSON.stringify(list));
  await assert.rejects(scoreItems({record:record()},[scorers.finished()],{timeoutMs:-1}),invalid);
});

test('custom: true or false, or a full result; the parts it needs go to the engine',async()=>{
  const moves=scorers.custom('at_least_two_moves',({record})=>record.steps.filter(s=>s.tool==='files__move_file').length>=2);
  assert.deepEqual(await one(moves,record()),{criterion:'at_least_two_moves',scored_by:'rule',outcome:'pass',evidence_ids:[],kind:'custom'});
  assert.equal(await outcome(scorers.custom('never',()=>false),record()),'fail');
  // The engine turns this pass into "not enough evidence" when the record's tool calls are incomplete.
  const careful=await one(scorers.custom('no_overwrites',()=>true,{needs:['toolCalls','subAgents']}),record());
  assert.deepEqual([careful.outcome,careful.needs],['pass',['tool_calls','sub_agents']]);
  const detailed=await one(scorers.custom('efficiency',({files})=>({outcome:'pass',reason:'4 of 5 calls changed something.',value:0.8,evidenceIds:['tool:call-1']})),record());
  assert.deepEqual(detailed,{criterion:'efficiency',scored_by:'rule',outcome:'pass',reason:'4 of 5 calls changed something.',evidence_ids:['tool:call-1'],value:0.8,kind:'custom'});
  assert.equal(await outcome(scorers.custom('async',async()=>({outcome:'insufficient_evidence',reason:'no data'})),record()),'insufficient_evidence');
  // Custom code sees the snapshots too.
  const listing=files=>({files:files.map(path=>({path,size:1,sha256:null})),dirs:[],truncated:false,unreadable:[],ignored:[]});
  const filed=scorers.custom('every_file_in_a_folder',({files})=>files.after.files.every(f=>f.path.includes('/')));
  assert.equal(await outcome(filed,{record:record(),files:{before:listing(['a.txt']),after:listing(['text/a.txt'])}}),'pass');
  assert.equal(await outcome(filed,{record:record(),files:{before:listing(['a.txt']),after:listing(['a.txt'])}}),'fail');
  // A new name and "optional" travel with the result.
  const items=await scoreItems({record:record()},[scorers.optional(scorers.withName('moves',moves))]);
  assert.deepEqual([items[0].result.criterion,items[0].optional],['moves',true]);
});

test('a snapshot lists a folder; the file checks made on two of them go to the engine as data',async t=>{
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
  await mkdir(join(root,'text'));
  await rename(join(root,'invoice.txt'),join(root,'text','bill.txt'));
  await rename(join(root,'photos','cat.txt'),join(root,'text','cat.txt'));
  const after=await snapshotFiles(root);
  // A moved file keeps its fingerprint, which is how the engine recognises it as the same file.
  assert.equal(after.files.find(f=>f.path==='text/bill.txt').sha256,before.files[0].sha256);
  assert.deepEqual(after.dirs,['photos','text']);

  // The checks are not made here: the list that is sent holds them as data, with any name
  // and "optional" beside them. Custom code in the same list has run, and saw the snapshots.
  const items=await scoreItems({record:record(),files:{before,after}},[
    scorers.noFilesLost(),scorers.withName('bill_filed',scorers.fileExists('text\\bill.txt')),scorers.optional(scorers.fileAbsent(/\.tmp$/i)),
    scorers.dirExists('text'),scorers.filesUnchanged('report.md'),scorers.custom('two_folders',({files})=>files.after.dirs.length===2),scorers.finished(),
  ]);
  assert.deepEqual(items.slice(0,5),[
    {file_check:{type:'no_files_lost'}},
    {file_check:{type:'file_exists',path:'text\\bill.txt'},name:'bill_filed'},
    {file_check:{type:'file_absent',pattern:'\\.tmp$',ignore_case:true},optional:true},
    {file_check:{type:'dir_exists',path:'text'}},
    {file_check:{type:'files_unchanged',path:'report.md'}},
  ]);
  assert.deepEqual([items[5].result.criterion,items[5].result.outcome,items[6]],['two_folders','pass',{check:{type:'finished'}}]);
  // Without snapshots the list is the same: the engine answers that a file check cannot decide.
  assert.deepEqual(await scoreItems({record:record()},[scorers.noFilesLost()]),[{file_check:{type:'no_files_lost'}}]);

  // Without fingerprints, a limit on entries, and entries left out by name, by path or by pattern.
  assert.deepEqual((await snapshotFiles(root,{hash:false})).files.map(f=>f.sha256),[null,null,null]);
  const small=await snapshotFiles(root,{maxEntries:1});
  assert.equal(small.truncated,true);
  await mkdir(join(root,'node_modules','pkg'),{recursive:true});
  await writeFile(join(root,'node_modules','pkg','index.js'),'x');
  await writeFile(join(root,'text','notes.tmp'),'x');
  const lean=await snapshotFiles(root,{ignore:['node_modules',/\.tmp$/,'report.md']});
  assert.deepEqual([lean.files.map(f=>f.path),lean.dirs,lean.ignored],[['text/bill.txt','text/cat.txt'],['photos','text'],['node_modules','/\\.tmp$/','report.md']]);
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

test('fromData reads name and optional as a dataset file does',()=>{
  const named=scorers.fromData({type:'finished',name:'done',optional:true});
  assert.equal(named.criterion,'done');
  assert.equal(named.renamed,true);
  assert.equal(named.optional,true);
  assert.deepEqual(named.spec,{type:'finished'});
  assert.throws(()=>scorers.fromData({type:'finished',name:3}),/`name` must be a text/);
  assert.throws(()=>scorers.fromData({type:'finished',optional:'yes'}),/`optional` must be true or false/);
});
