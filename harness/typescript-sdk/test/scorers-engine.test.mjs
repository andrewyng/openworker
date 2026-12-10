// observability.runScorers(): ready-made checks go to the engine as data; file checks and
// custom code run here and go along as results; the engine returns one verdict.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Observability} from '../dist/observability.js';
import {runRecordFromWire} from '../dist/run-record.js';
import {scorers,samePath,runScorers,filesDigest} from '../dist/scorers.js';

const tokens=(calls,input=null,output=null)=>({calls,input,output,cache_read:null,reasoning:null});
const parts=value=>({messages:value,tool_calls:value,tool_content:value,approvals:value,usage:value,limit:value,sub_agents:value});
const record=()=>runRecordFromWire({
  schema_version:1,digest:'d'.repeat(64),session_id:'s-1',turn_id:'t-1',agent_id:null,status:'completed',
  limit:{reached:false,reason:null},failure:null,input:'Sort the files',
  replies:[{id:'reply:7',entry_id:7,text:'Done.'}],final_output:'Done.',
  steps:[{id:'tool:call-0',call_id:'call-0',tool:'files__move_file',qualified_tool:'files.move_file',arguments:{from:'cat.txt',to:'text/cat.txt'},outcome:'ok',executed:true,span_id:null,duration_ms:12,entry_id:2}],
  sub_runs:[],approvals:[],usage:{agent:tokens(3,180,60),reviewer:tokens(0),other:tokens(0)},wall_ms:2346,
  config:null,coverage:parts('complete'),coverage_reasons:parts([]),
});
const listing=(files,dirs=[])=>({files:files.map(path=>({path,size:1,sha256:`hash-of-${path.split('/').at(-1)}`})),dirs,truncated:false,unreadable:[],ignored:[]});
const files={before:listing(['cat.txt']),after:listing(['text/cat.txt'],['text'])};
/** A fake engine: remembers every request and answers with `reply(args)`. */
function engine(reply){
  const calls=[];
  return {calls,observability:new Observability(async(method,args)=>{calls.push({method,...args});return reply(args);})};
}
/** A verdict as the engine sends it, with one passing result per item. */
const verdict=args=>({version:1,verdict:{schema_version:1,record_digest:args.record_digest,...(args.files_digest?{files_digest:args.files_digest}:{}),session_id:args.session_id,turn_id:args.turn_id,created_ms:1700000000000,outcome:'pass',
  results:args.items.map((item,n)=>item.result?{...item.result,...(item.optional?{optional:true}:{})}:{criterion:item.name??`${item.check.type}#${n}`,scored_by:'rule',outcome:'pass',reason:'ok',evidence_ids:['tool:call-0'],value:1,settings:{max_ms:5},...(item.optional?{optional:true}:{})})}});

test('every ready-made check on the record has a data form, the same in every SDK',()=>{
  const cases=[
    [scorers.replyContains('3 files'),{type:'reply_contains',text:['3 files']}],
    [scorers.replyContains(['a','b'],{ignoreCase:true}),{type:'reply_contains',text:['a','b'],ignore_case:true}],
    [scorers.replyEquals('Done.'),{type:'reply_equals',text:'Done.'}],
    [scorers.replyMatches(/\d+ files/),{type:'reply_matches',pattern:'\\d+ files'}],
    [scorers.replyMatches(/^done$/im),{type:'reply_matches',pattern:'(?m)^done$',ignore_case:true}],
    [scorers.replyNotContains('hunter2'),{type:'reply_not_contains',text:['hunter2']}],
    [scorers.replyNotContains(['hunter2',/sk-[a-z]+/i],{ignoreCase:true}),{type:'reply_not_contains',text:['hunter2'],patterns:['(?i)sk-[a-z]+'],ignore_case:true}],
    [scorers.replyNotContains(/sk-[a-z]+/),{type:'reply_not_contains',patterns:['sk-[a-z]+']}],
    [scorers.replyJson(),{type:'reply_json'}],
    [scorers.replyJson({moved:3,folder:/^te/}),{type:'reply_json',expected:{moved:3,folder:{$pattern:'^te'}}}],
    [scorers.toolCalled('files.move_file'),{type:'tool_called',tool:'files.move_file'}],
    [scorers.toolCalled('move_file',{arguments:{to:/^text\//i,from:samePath('cat.txt'),tags:['a',/b/]},count:'ran',agents:'main'}),
      {type:'tool_called',tool:'move_file',arguments:{to:{$pattern:'^text\\/',$ignore_case:true},from:{$same_path:'cat.txt'},tags:['a',{$pattern:'b'}]},count:'ran',agents:'main'}],
    [scorers.toolNotCalled('files.delete_directory',{arguments:{path:samePath('docs',{ignoreCase:true})}}),{type:'tool_not_called',tool:'files.delete_directory',arguments:{path:{$same_path:'docs',$ignore_case:true}}}],
    [scorers.toolOrder(['a','b']),{type:'tool_order',tools:['a','b'],mode:'in_order'}],
    [scorers.toolOrder(['a','b'],{mode:'exact'}),{type:'tool_order',tools:['a','b'],mode:'exact'}],
    [scorers.maxToolCalls(5),{type:'max_tool_calls',max:5}],
    [scorers.maxToolCalls(1,{tool:'move_file',agents:'main'}),{type:'max_tool_calls',max:1,tool:'move_file',agents:'main'}],
    [scorers.noToolErrors(),{type:'no_tool_errors'}],
    [scorers.noToolErrors({tool:'list_files'}),{type:'no_tool_errors',tool:'list_files'}],
    [scorers.noDenials(),{type:'no_denials'}],
    [scorers.finished(),{type:'finished'}],
    [scorers.maxTokens(500),{type:'max_tokens',max:500,of:'all'}],
    [scorers.maxTokens(500,{of:'agent'}),{type:'max_tokens',max:500,of:'agent'}],
    [scorers.maxDuration(1000),{type:'max_duration',max_ms:1000}],
  ];
  for(const [scorer,spec] of cases)assert.deepEqual(scorer.spec,spec,scorer.criterion);
  // The data form survives a new name and "optional".
  assert.deepEqual(scorers.optional(scorers.withName('mine',scorers.finished())).spec,{type:'finished'});
  // A function has no data form, so that check runs here. File checks and custom code too.
  for(const here of [scorers.toolCalled('x',{arguments:{path:value=>value==='a'}}),scorers.replyJson({n:value=>value>1}),scorers.noFilesLost(),scorers.fileExists('a'),scorers.custom('mine',()=>true)])
    assert.equal(here.spec,undefined,here.criterion);
});

test('runScorers sends ready-made checks as data and local results along, and returns the engine\'s verdict',async()=>{
  const {observability,calls}=engine(verdict);
  const run={record:record(),files};
  const result=await observability.runScorers(run,[
    scorers.finished(),
    scorers.withName('kept_docs',scorers.toolNotCalled('files.delete_directory',{arguments:{path:samePath('docs')}})),
    scorers.optional(scorers.maxDuration(5)),
    scorers.noFilesLost(),
    scorers.fileExists('text\\cat.txt'),
    scorers.optional(scorers.custom('one_call',({record})=>({outcome:'pass',reason:'One call.',evidenceIds:['tool:call-0'],value:1}))),
    scorers.toolCalled('move_file',{arguments:{to:value=>value.startsWith('text/')}}),
  ]);
  assert.equal(calls.length,1);
  const [sent]=calls;
  assert.deepEqual([sent.method,sent.session_id,sent.turn_id,sent.record_digest,sent.files_digest],['observability/score','s-1','t-1','d'.repeat(64),filesDigest(files)]);
  assert.deepEqual(sent.items.slice(0,3),[
    {check:{type:'finished'}},
    {check:{type:'tool_not_called',tool:'files.delete_directory',arguments:{path:{$same_path:'docs'}}},name:'kept_docs'},
    {check:{type:'max_duration',max_ms:5},optional:true},
  ]);
  assert.deepEqual(sent.items.slice(3).map(i=>[i.result.criterion,i.result.scored_by,i.result.outcome,i.optional??false]),[
    ['no_files_lost','rule','pass',false],['file_exists','rule','pass',false],['one_call','rule','pass',true],['tool_called:move_file','rule','pass',false],
  ]);
  assert.deepEqual(sent.items[4].result.settings,{path:'text\\cat.txt'});
  assert.deepEqual([sent.items[5].result.evidence_ids,sent.items[5].result.value],[['tool:call-0'],1]);
  assert.deepEqual(sent.items[6].result.evidence_ids,['tool:call-0']);
  // The verdict comes back in this SDK's field names.
  assert.deepEqual([result.schemaVersion,result.recordDigest,result.filesDigest,result.sessionId,result.turnId,result.createdMs,result.outcome],[1,'d'.repeat(64),filesDigest(files),'s-1','t-1',1700000000000,'pass']);
  assert.deepEqual(result.results[2],{criterion:'max_duration#2',scoredBy:'rule',outcome:'pass',reason:'ok',evidenceIds:['tool:call-0'],value:1,optional:true,settings:{max_ms:5}});
  assert.deepEqual(result.results.map(r=>r.criterion),['finished#0','kept_docs','max_duration#2','no_files_lost','file_exists','one_call','tool_called:move_file']);
  // Without snapshots nothing is fingerprinted, and a file check says it cannot decide.
  const bare=await observability.runScorers({record:record()},[scorers.finished(),scorers.noFilesLost()]);
  assert.deepEqual([calls[1].files_digest,calls[1].items[1].result.outcome,bare.filesDigest],[null,'insufficient_evidence',null]);
});

test('the fingerprint of two snapshots is the same in every SDK',()=>{
  const before={files:[{path:'a.txt',size:1,sha256:null}],dirs:[],truncated:false,unreadable:[],ignored:[]};
  const after={ignored:['node_modules'],unreadable:[],truncated:false,dirs:['b'],files:[{sha256:'00',size:1,path:'b/é a.txt'}]};
  // The same value is asserted in the Rust tests of openworker-observability.
  assert.equal(filesDigest({before,after}),'e6db52a121afe35c8d040f3680fb6aab75341ee0c5f119a2c5b361f6c4f38d2c');
  assert.equal(filesDigest({after,before}),filesDigest({before,after}));
});

test('what the engine refuses reaches the caller with its message',async()=>{
  const run={record:record()};
  const wrong=engine(()=>({version:1,invalid:'check 1: the pattern /(?=x)/ cannot be used. Patterns follow the syntax of Rust\'s regex crate: no look-around and no back-references'}));
  await assert.rejects(wrong.observability.runScorers(run,[scorers.replyMatches(/(?=x)/)]),e=>e.code==='InvalidInput'&&/no look-around/.test(e.message));
  const moved=engine(()=>({version:1,changed:true,digest:'e'.repeat(64)}));
  await assert.rejects(moved.observability.runScorers(run,[scorers.finished()]),e=>e.code==='Remote'&&/not the turn's current record/.test(e.message));
  for(const reply of [()=>null,()=>({version:1}),()=>({version:1,verdict:{schema_version:2,results:[]}}),()=>({version:1,verdict:{schema_version:1,record_digest:'d'.repeat(64),outcome:'maybe',results:[]}})])
    await assert.rejects(engine(reply).observability.runScorers(run,[scorers.finished()]),e=>e.code==='Remote'&&/malformed verdict/.test(e.message));
  const other=engine(args=>verdict({...args,record_digest:'f'.repeat(64)}));
  await assert.rejects(other.observability.runScorers(run,[scorers.finished()]),e=>e.code==='Remote'&&/another run record/.test(e.message));
  // Refused before anything is sent.
  const never=engine(()=>{throw new Error('not reached');});
  await assert.rejects(never.observability.runScorers({},[scorers.finished()]),e=>e.code==='InvalidInput');
  await assert.rejects(never.observability.runScorers(run,'finished'),e=>e.code==='InvalidInput');
  await assert.rejects(never.observability.runScorers(run,[scorers.noFilesLost(),scorers.noFilesLost()]),e=>e.code==='InvalidInput'&&/both named no_files_lost/.test(e.message));
  assert.equal(never.calls.length,0);
});

test('a check written as data: record checks go to the engine, file checks run here',async()=>{
  const data=scorers.fromData({type:'tool_not_called',tool:'files.delete_directory',arguments:{path:{$same_path:'docs'}}});
  assert.deepEqual(data.spec,{type:'tool_not_called',tool:'files.delete_directory',arguments:{path:{$same_path:'docs'}}});
  const {observability,calls}=engine(verdict);
  const result=await observability.runScorers({record:record(),files},[
    data,scorers.withName('done',scorers.fromData({type:'finished'})),
    scorers.fromData({type:'file_exists',path:'./text/cat.txt'}),scorers.fromData({type:'file_absent',pattern:'^CAT',ignore_case:true}),
    scorers.fromData({type:'dir_exists',path:'TEXT',ignore_case:true}),scorers.fromData({type:'dir_absent',path:'photos'}),
    scorers.fromData({type:'no_files_lost'}),scorers.fromData({type:'files_unchanged',pattern:'\\.png$'}),
  ]);
  assert.deepEqual(calls[0].items.slice(0,2),[{check:data.spec},{check:{type:'finished'},name:'done'}]);
  assert.deepEqual(calls[0].items.slice(2).map(i=>[i.result.criterion,i.result.outcome]),[['file_exists','pass'],['file_absent','pass'],['dir_exists','pass'],['dir_absent','pass'],['no_files_lost','pass'],['files_unchanged','pass']]);
  assert.deepEqual([calls[0].items[2].result.settings,calls[0].items[3].result.settings,calls[0].items[4].result.settings],[{path:'./text/cat.txt'},{pattern:'(?i)^CAT'},{path:'TEXT',ignore_case:true}]);
  assert.equal(result.results.length,8);
  for(const bad of [null,{},{type:''},{type:'file_exists',path:'a',pattern:'a'},{type:'file_exists',path:'a',extra:1},{type:'file_absent',pattern:'('},{type:'no_files_lost',path:'a'},{type:'dir_exists'},{type:'files_unchanged',ignore_case:'yes'}])
    assert.throws(()=>scorers.fromData(bad),e=>e.code==='InvalidInput',JSON.stringify(bad));
  // Scored without an engine, a record check made from data says where it runs.
  const local=await runScorers({record:record()},[scorers.fromData({type:'finished'})]);
  assert.deepEqual([local.outcome,local.results[0].reason],['error','The scorer failed: this check runs in the engine: score it with harness.observability.runScorers']);
});
