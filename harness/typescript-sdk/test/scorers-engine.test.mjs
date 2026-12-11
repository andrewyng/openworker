// observability.runScorers(): ready-made checks go to the engine as data, the checks on the
// record and the file checks alike; the folder snapshots go with them; custom code runs here
// and goes along as results; the engine returns one verdict.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Observability} from '../dist/observability.js';
import {hostJson} from '../dist/transport.js';
import {runRecordFromWire} from '../dist/run-record.js';
import {createHash} from 'node:crypto';
import {scorers,samePath,filesDigest} from '../dist/scorers.js';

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
/** A verdict as the engine sends it, with one passing result per item. The engine fingerprints the snapshots it was sent. */
const verdict=args=>({version:1,verdict:{schema_version:1,record_digest:args.record_digest,...(args.files?{files_digest:filesDigest(args.files)}:args.files_upload?{files_digest:'f'.repeat(64)}:{}),session_id:args.session_id,turn_id:args.turn_id,created_ms:1700000000000,outcome:'pass',
  results:args.items.map((item,n)=>item.result?{...item.result,...(item.optional?{optional:true}:{})}:{criterion:item.name??`${(item.check??item.file_check).type}#${n}`,scored_by:'rule',outcome:'pass',reason:'ok',evidence_ids:['tool:call-0'],value:1,settings:{max_ms:5},...(item.optional?{optional:true}:{})})}});

test('every ready-made check has a data form, the same in every SDK',()=>{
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
      {type:'tool_called',tool:'move_file',arguments:{to:{$pattern:'^text/',$ignore_case:true},from:{$same_path:'cat.txt'},tags:['a',{$pattern:'b'}]},count:'ran',agents:'main'}],
    [scorers.toolNotCalled('files.delete_directory',{arguments:{path:samePath('docs',{ignoreCase:true})}}),{type:'tool_not_called',tool:'files.delete_directory',arguments:{path:{$same_path:'docs',$ignore_case:true}}}],
    [scorers.toolOrder(['a','b']),{type:'tool_order',tools:['a','b'],mode:'in_order'}],
    [scorers.toolOrder(['a','b'],{mode:'exact'}),{type:'tool_order',tools:['a','b'],mode:'exact'}],
    [scorers.maxToolCalls(5),{type:'max_tool_calls',max:5}],
    [scorers.maxToolCalls(1,{tool:'move_file',agents:'main'}),{type:'max_tool_calls',max:1,tool:'move_file',agents:'main'}],
    [scorers.noToolErrors(),{type:'no_tool_errors'}],
    [scorers.noToolErrors({tool:'list_files'}),{type:'no_tool_errors',tool:'list_files'}],
    [scorers.noRefusedCalls(),{type:'no_refused_calls'}],
    [scorers.noRefusedCalls({tool:'move_file',agents:'main'}),{type:'no_refused_calls',tool:'move_file',agents:'main'}],
    [scorers.noDenials(),{type:'no_denials'}],
    [scorers.finished(),{type:'finished'}],
    [scorers.maxTokens(500),{type:'max_tokens',max:500,of:'all'}],
    [scorers.maxTokens(500,{of:'agent'}),{type:'max_tokens',max:500,of:'agent'}],
    [scorers.maxDuration(1000),{type:'max_duration',max_ms:1000}],
    // The six file checks. A text is one exact path; a RegExp is a pattern in the engine's syntax.
    [scorers.noFilesLost(),{type:'no_files_lost'}],
    [scorers.fileExists('text\\cat.txt'),{type:'file_exists',path:'text\\cat.txt'}],
    [scorers.fileExists('Text/CAT.txt',{ignoreCase:true}),{type:'file_exists',path:'Text/CAT.txt',ignore_case:true}],
    [scorers.fileExists(/\.TXT$/im),{type:'file_exists',pattern:'(?m)\\.TXT$',ignore_case:true}],
    [scorers.fileAbsent('invoice.txt'),{type:'file_absent',path:'invoice.txt'}],
    [scorers.fileAbsent(/^text\//),{type:'file_absent',pattern:'^text/'}],
    [scorers.dirExists('text'),{type:'dir_exists',path:'text'}],
    [scorers.dirExists(/^te/i),{type:'dir_exists',pattern:'^te',ignore_case:true}],
    [scorers.dirAbsent('photos',{ignoreCase:true}),{type:'dir_absent',path:'photos',ignore_case:true}],
    [scorers.filesUnchanged(),{type:'files_unchanged'}],
    [scorers.filesUnchanged('report.md'),{type:'files_unchanged',path:'report.md'}],
    [scorers.filesUnchanged(/\.png$/),{type:'files_unchanged',pattern:'\\.png$'}],
  ];
  for(const [scorer,spec] of cases)assert.deepEqual(scorer.spec,spec,scorer.criterion);
  // The data form survives a new name and "optional".
  assert.deepEqual(scorers.optional(scorers.withName('mine',scorers.finished())).spec,{type:'finished'});
  // A ready-made check is data and nothing else: there is no rule here that could differ from the engine's.
  for(const [scorer] of cases)assert.deepEqual(Object.keys(scorer).sort(),['criterion','spec'],scorer.criterion);
  // Only custom code has no data form: it runs here.
  const mine=scorers.custom('mine',()=>true);
  assert.deepEqual([mine.spec,typeof mine.score],[undefined,'function']);
});

test('runScorers sends ready-made checks as data, the snapshots and local results along, and returns the engine\'s verdict',async()=>{
  const {observability,calls}=engine(verdict);
  const run={record:record(),files};
  const result=await observability.runScorers(run,[
    scorers.finished(),
    scorers.withName('kept_docs',scorers.toolNotCalled('files.delete_directory',{arguments:{path:samePath('docs')}})),
    scorers.optional(scorers.maxDuration(5)),
    scorers.noFilesLost(),
    scorers.fileExists('text\\cat.txt'),
    scorers.optional(scorers.custom('one_call',({record})=>({outcome:'pass',reason:'One call.',evidenceIds:['tool:call-0'],value:1}))),
    scorers.custom('moved_into_text',({record})=>record.steps.some(s=>String(s.arguments?.to).startsWith('text/')),{needs:['toolCalls','toolContent']}),
  ]);
  assert.equal(calls.length,1);
  const [sent]=calls;
  assert.deepEqual([sent.method,sent.session_id,sent.turn_id,sent.record_digest],['observability/score','s-1','t-1','d'.repeat(64)]);
  // Small snapshots travel inside the call. The fingerprint is the engine's to work out, so none is sent.
  assert.deepEqual([sent.files,'files_digest' in sent,'files_upload' in sent],[files,false,false]);
  assert.deepEqual(sent.items.slice(0,5),[
    {check:{type:'finished'}},
    {check:{type:'tool_not_called',tool:'files.delete_directory',arguments:{path:{$same_path:'docs'}}},name:'kept_docs'},
    {check:{type:'max_duration',max_ms:5},optional:true},
    {file_check:{type:'no_files_lost'}},
    {file_check:{type:'file_exists',path:'text\\cat.txt'}},
  ]);
  assert.deepEqual(sent.items.slice(5).map(i=>[i.result.criterion,i.result.scored_by,i.result.outcome,i.optional??false]),[
    ['one_call','rule','pass',true],['moved_into_text','rule','pass',false],
  ]);
  assert.deepEqual([sent.items[5].result.evidence_ids,sent.items[5].result.value],[['tool:call-0'],1]);
  assert.deepEqual([sent.items[6].result.needs,sent.items[6].result.evidence_ids],[['tool_calls','tool_content'],[]]);
  // The verdict comes back in this SDK's field names.
  assert.deepEqual([result.schemaVersion,result.recordDigest,result.filesDigest,result.sessionId,result.turnId,result.createdMs,result.outcome],[1,'d'.repeat(64),filesDigest(files),'s-1','t-1',1700000000000,'pass']);
  assert.deepEqual(result.results[2],{criterion:'max_duration#2',scoredBy:'rule',outcome:'pass',reason:'ok',evidenceIds:['tool:call-0'],value:1,optional:true,settings:{max_ms:5}});
  assert.deepEqual(result.results.map(r=>r.criterion),['finished#0','kept_docs','max_duration#2','no_files_lost#3','file_exists#4','one_call','moved_into_text']);
  // Without snapshots none are sent. The file check still goes to the engine, which says it cannot decide.
  const bare=await observability.runScorers({record:record()},[scorers.finished(),scorers.withName('kept',scorers.optional(scorers.noFilesLost()))]);
  assert.deepEqual(['files' in calls[1],'files_upload' in calls[1],calls[1].items[1],bare.filesDigest],[false,false,{file_check:{type:'no_files_lost'},name:'kept',optional:true},null]);
});

test('text that is not valid Unicode is sent as the replacement character, in every message',async()=>{
  // Half of a character pair: what cutting a text in the middle of an emoji leaves, or an odd file name on Windows.
  // Written as it is, the host cannot read the message and drops the connection.
  const half='\ud83d';
  assert.equal(hostJson({text:`Lost 🙂 and ${half}`,[`key${half}`]:[`${half}a`,'\udc00']}),'{"text":"Lost 🙂 and \\ufffd","key\\ufffd":["\\ufffda","\\ufffd"]}');
  // Text that only looks like such an escape is left alone, and so is everything else.
  for(const plain of ['\\ud83d','\\\\ud83d','é 🙂 \u0000 "quoted"',{a:[1,null,true]}])assert.equal(hostJson(plain),JSON.stringify(plain));
  assert.deepEqual(JSON.parse(hostJson(`\\${half}`)),'\\\ufffd');
  // Large snapshots are cut into pieces from that same text, so an odd file name survives there too.
  const many={files:Array.from({length:3000},(_,i)=>({path:`reçu-${i}${i===7?half:''}.txt`,size:10,sha256:null})),dirs:[],truncated:false,unreadable:[],ignored:[]};
  const {observability,calls}=engine(args=>'chunk' in args?{version:1,received:args.index+1}:verdict(args));
  await observability.runScorers({record:record(),files:{before:many,after:many}},[scorers.noFilesLost()]);
  const sent=JSON.parse(calls.slice(0,-1).map(p=>p.chunk).join(''));
  assert.equal(sent.before.files[7].path,'reçu-7\ufffd.txt');
});

test('snapshots too large for one message go ahead in pieces, and the scoring call names them',async()=>{
  const many=moved=>({files:Array.from({length:3000},(_,i)=>({path:`${moved?'triés/':''}reçu-${i}.txt`,size:10,sha256:i.toString(16).padStart(64,'0')})),dirs:moved?['triés']:[],truncated:false,unreadable:[],ignored:[]});
  const large={before:many(false),after:many(true)},text=JSON.stringify(large);
  assert.ok(Buffer.byteLength(text)>512*1024);
  const {observability,calls}=engine(args=>'chunk' in args?{version:1,received:args.index+1}:verdict(args));
  const result=await observability.runScorers({record:record(),files:large},[scorers.noFilesLost(),scorers.custom('sees_them',({files})=>files.after.files.length===3000)]);
  const pieces=calls.slice(0,-1),scored=calls.at(-1);
  assert.ok(pieces.length>=3&&pieces.every(p=>p.method==='observability/score-files'));
  // One upload, numbered from 0, only the last piece marked, none over 256 KiB, and no character cut in two.
  assert.deepEqual([new Set(pieces.map(p=>p.upload)).size,pieces.map(p=>p.index),pieces.map(p=>p.last)],[1,pieces.map((_,n)=>n),pieces.map((_,n)=>n===pieces.length-1)]);
  assert.match(pieces[0].upload,/^[A-Za-z0-9_-]{1,64}$/);
  assert.ok(pieces.every(p=>Buffer.byteLength(p.chunk)<=256*1024&&!p.chunk.includes('\ufffd')));
  assert.equal(pieces.map(p=>p.chunk).join(''),text);
  // The last piece carries the fingerprint of the whole text, so the engine can tell that nothing went missing.
  assert.deepEqual(pieces.map(p=>p.sha256),pieces.map((_,n)=>n===pieces.length-1?createHash('sha256').update(text).digest('hex'):undefined));
  assert.deepEqual([scored.method,scored.files_upload,'files' in scored,scored.items[0]],['observability/score',pieces[0].upload,false,{file_check:{type:'no_files_lost'}}]);
  assert.deepEqual([result.outcome,result.filesDigest,result.results[1].criterion],['pass','f'.repeat(64),'sees_them']);
  // A second scoring of the same snapshots sends them again, under another name: the engine keeps them for one call.
  await observability.runScorers({record:record(),files:large},[scorers.noFilesLost()]);
  assert.notEqual(calls.at(-1).files_upload,scored.files_upload);
  // What the engine refuses about a piece stops the upload and reaches the caller.
  const full=engine(args=>args.index===1?{version:1,invalid:'the two listings are larger than 16 MiB together. List fewer files: lower the limit of entries, or leave folders out'}:{version:1,received:1});
  await assert.rejects(full.observability.runScorers({record:record(),files:large},[scorers.noFilesLost()]),e=>e.code==='InvalidInput'&&/larger than 16 MiB/.test(e.message));
  assert.deepEqual(full.calls.map(c=>c.method),['observability/score-files','observability/score-files']);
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
  await assert.rejects(never.observability.runScorers(run,[{criterion:'x'}]),e=>e.code==='InvalidInput');
  assert.equal(never.calls.length,0);
});

test('a check written as data goes to the engine as it is, a file check too',async()=>{
  const data=scorers.fromData({type:'tool_not_called',tool:'files.delete_directory',arguments:{path:{$same_path:'docs'}}});
  assert.deepEqual(data.spec,{type:'tool_not_called',tool:'files.delete_directory',arguments:{path:{$same_path:'docs'}}});
  const {observability,calls}=engine(verdict);
  const result=await observability.runScorers({record:record(),files},[
    data,scorers.withName('done',scorers.fromData({type:'finished'})),
    scorers.fromData({type:'file_exists',path:'./text/cat.txt'}),scorers.fromData({type:'file_absent',pattern:'^CAT',ignore_case:true}),
    scorers.fromData({type:'dir_exists',path:'TEXT',ignore_case:true}),scorers.fromData({type:'dir_absent',path:'photos'}),
    scorers.fromData({type:'no_files_lost'}),scorers.fromData({type:'files_unchanged',pattern:'\\.png$'}),
  ]);
  assert.deepEqual(calls[0].items,[
    {check:data.spec},{check:{type:'finished'},name:'done'},
    {file_check:{type:'file_exists',path:'./text/cat.txt'}},{file_check:{type:'file_absent',pattern:'^CAT',ignore_case:true}},
    {file_check:{type:'dir_exists',path:'TEXT',ignore_case:true}},{file_check:{type:'dir_absent',path:'photos'}},
    {file_check:{type:'no_files_lost'}},{file_check:{type:'files_unchanged',pattern:'\\.png$'}},
  ]);
  assert.equal(result.results.length,8);
  for(const bad of [null,{},{type:''},{path:'a'}])
    assert.throws(()=>scorers.fromData(bad),e=>e.code==='InvalidInput',JSON.stringify(bad));
  // Whether a check is written correctly is the engine's call: it is passed on as it is, and
  // the engine's refusal reaches the caller (see 'what the engine refuses').
  assert.deepEqual(scorers.fromData({type:'tool_was_nice',tool:'x'}),{criterion:'tool_was_nice',spec:{type:'tool_was_nice',tool:'x'}});
  assert.deepEqual(scorers.fromData({type:'file_exists',path:'a',pattern:'a'}),{criterion:'file_exists',spec:{type:'file_exists',path:'a',pattern:'a'}});
});
