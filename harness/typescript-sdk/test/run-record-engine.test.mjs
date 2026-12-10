// observability.runRecord(): the engine builds the record, the SDK reads it in pieces and renames fields.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Observability} from '../dist/observability.js';
import {runRecordDigest,runRecordFromWire} from '../dist/run-record.js';
import {runScorers,scorers} from '../dist/scorers.js';

const q={sessionId:'s-1',turnId:'t-1'};
const tokens=(calls,input=null,output=null)=>({calls,input,output,cache_read:null,reasoning:null});
const parts=value=>({messages:value,tool_calls:value,tool_content:value,approvals:value,usage:value,limit:value,sub_agents:value});
// A record as the engine sends it: snake_case names, content left as the tool wrote it.
const wire=(extra={})=>({
  schema_version:1,digest:'d'.repeat(64),session_id:'s-1',turn_id:'t-1',agent_id:null,status:'completed',
  limit:{reached:false,reason:null},failure:null,input:'Sort the files',
  replies:[{id:'reply:7',entry_id:7,text:'Done.'}],final_output:'Done.',
  steps:[
    {id:'tool:call-0',call_id:'call-0',tool:'files__list_files',qualified_tool:'files.list_files',arguments:{path:'.',max_depth:2},
      result:{structuredContent:{file_names:['cat.txt']},isError:false},outcome:'ok',executed:true,span_id:'00000000000000c8',duration_ms:12,entry_id:2},
    {id:'tool:call-1',call_id:'call-1',tool:'files__delete_directory',qualified_tool:'files.delete_directory',outcome:'denied',executed:false,span_id:null,duration_ms:null,entry_id:5},
  ],
  sub_runs:[],
  approvals:[{id:'approval:1',step_id:'tool:call-1',interaction_id:'i_1',call_id:'call-1',tool:'files__delete_directory',origin:'reviewer',verdict:'deny',reason:'Not asked for.'}],
  usage:{agent:tokens(3,180,60),reviewer:tokens(2,400,20),other:tokens(0)},wall_ms:2346,
  config:{agent:'organizer',model:'fixture',bundle_digest:'b',tool_schema_digest:'t'},
  coverage:parts('complete'),coverage_reasons:parts([]),...extra,
});
/** A fake engine: serves `text` in pieces of `size` bytes and remembers every request. */
function engine(record,size=1<<20){
  const bytes=Buffer.from(JSON.stringify(record)),calls=[];
  const request=async(method,args)=>{
    calls.push({method,...args});
    let end=Math.min(args.offset+size,bytes.length);
    // Never cut inside a character, like the engine.
    while(end<bytes.length&&(bytes[end]&0xc0)===0x80) end--;
    return {version:1,digest:record.digest,bytes:bytes.length,offset:args.offset,next_offset:end<bytes.length?end:null,chunk:bytes.subarray(args.offset,end).toString('utf8')};
  };
  return {request,calls};
}

test('runRecord renames the engine\'s fields and leaves content alone',async()=>{
  const {request,calls}=engine(wire());
  const record=await new Observability(request).runRecord(q);
  assert.deepEqual(calls,[{method:'observability/run-record',session_id:'s-1',turn_id:'t-1',offset:0,digest:null}]);
  assert.deepEqual([record.schemaVersion,record.sessionId,record.turnId,record.agentId,record.status,record.finalOutput,record.wallMs],[1,'s-1','t-1',null,'completed','Done.',2346]);
  assert.deepEqual(record.limit,{reached:false,reason:null});
  assert.deepEqual(record.replies,[{id:'reply:7',eventId:7,text:'Done.'}]);
  const [first,second]=record.steps;
  assert.deepEqual([first.id,first.callId,first.tool,first.qualifiedTool,first.outcome,first.executed,first.spanId,first.durationMs,first.eventId],
    ['tool:call-0','call-0','files__list_files','files.list_files','ok',true,'00000000000000c8',12,2]);
  // Keys inside arguments and results belong to the tool, not to the SDK.
  assert.deepEqual(first.arguments,{path:'.',max_depth:2});
  assert.deepEqual(first.result,{structuredContent:{file_names:['cat.txt']},isError:false});
  assert.equal('arguments' in second,false);
  assert.equal('result' in second,false);
  assert.deepEqual(record.approvals,[{interactionId:'i_1',callId:'call-1',tool:'files__delete_directory',origin:'reviewer',verdict:'deny',reason:'Not asked for.',id:'approval:1',stepId:'tool:call-1'}]);
  assert.deepEqual(record.usage.reviewer,{calls:2,input:400,output:20,cacheRead:null,reasoning:null});
  assert.deepEqual(record.config,{agent:'organizer',model:'fixture',bundleDigest:'b',toolSchemaDigest:'t'});
  assert.deepEqual(Object.keys(record.coverage),['messages','toolCalls','toolContent','approvals','usage','limit','subAgents']);
  assert.deepEqual(record.coverageReasons.toolCalls,[]);
});

test('an engine record is frozen, keeps the engine\'s digest, and can be scored',async()=>{
  const record=await new Observability(engine(wire()).request).runRecord(q);
  assert.equal(record.digest,'d'.repeat(64));
  assert.equal(runRecordDigest(record),record.digest);
  assert.ok(Object.isFrozen(record)&&Object.isFrozen(record.steps)&&Object.isFrozen(record.steps[0].arguments));
  assert.throws(()=>{record.steps[1].outcome='ok';},TypeError);
  const verdict=await runScorers({record},[scorers.toolCalled('files.list_files'),scorers.noDenials()]);
  assert.deepEqual(verdict.results.map(r=>r.outcome),['pass','fail']);
  assert.equal(verdict.recordDigest,record.digest);
  // A copy is not the engine's record any more: it must not pass as one.
  await assert.rejects(runScorers({record:structuredClone(record)},[scorers.finished()]),/digest/);
});

test('a large record is read in pieces, by the engine\'s byte offsets',async()=>{
  const big=wire({input:'ééé 文件 '.repeat(40),final_output:'x'.repeat(500)});
  const {request,calls}=engine(big,97);
  const record=await new Observability(request).runRecord(q);
  assert.equal(record.input,big.input);
  assert.equal(record.finalOutput,big.final_output);
  assert.ok(calls.length>10);
  // Every later read carries the digest of the first and starts where the last one ended.
  assert.equal(calls[0].digest,null);
  assert.ok(calls.slice(1).every(c=>c.digest===big.digest));
  assert.ok(calls.every((c,n)=>n===0||c.offset>calls[n-1].offset));
});

test('sub-agent records are converted too',async()=>{
  const child=wire({session_id:'s-2',turn_id:'t-9',agent_id:'cleaner',digest:'c'.repeat(64)});
  const record=await new Observability(engine(wire({sub_runs:[child]})).request).runRecord(q);
  assert.deepEqual([record.subRuns[0].sessionId,record.subRuns[0].agentId,record.subRuns[0].steps[0].qualifiedTool],['s-2','cleaner','files.list_files']);
  assert.equal(runRecordDigest(record.subRuns[0]),'c'.repeat(64));
});

test('a record that changed while it was read is read again; other failures are not retried',async()=>{
  const {HarnessError}=await import('../dist/types.js');
  // The engine answers `changed` when the digest of a later read no longer matches.
  const changed={version:1,changed:true,digest:'e'.repeat(64)};
  let changes=2,reads=0;
  const {request,calls}=engine(wire(),300);
  const flaky=async(method,args)=>{reads++; if(args.offset>0&&changes-->0) return changed; return request(method,args);};
  assert.equal((await new Observability(flaky).runRecord(q)).status,'completed');
  // Each restart begins at offset 0 with no digest.
  assert.equal(calls.filter(c=>c.offset===0&&c.digest===null).length,3);
  let always=0;
  await assert.rejects(new Observability(async()=>{always++; return changed;}).runRecord(q),/kept changing/);
  assert.equal(always,3);
  let once=0;
  await assert.rejects(new Observability(async()=>{once++; throw new HarnessError('Remote','Recording is disabled');}).runRecord(q),/Recording is disabled/);
  assert.equal(once,1);
});

test('bad input and malformed answers are refused',async()=>{
  const invalid=e=>e.code==='InvalidInput';
  await assert.rejects(new Observability(engine(wire()).request).runRecord({sessionId:'../x',turnId:'t-1'}),invalid);
  const answer=value=>new Observability(async()=>value).runRecord(q);
  await assert.rejects(answer({digest:'x'}),/malformed/);
  await assert.rejects(answer({digest:'x',chunk:'{not json',next_offset:null}),/not valid JSON/);
  await assert.rejects(answer({digest:'other',chunk:JSON.stringify(wire()),next_offset:null}),/does not match the digest/);
  await assert.rejects(answer({digest:'x',chunk:'{}',next_offset:0}),/malformed/);
  assert.throws(()=>runRecordFromWire({...wire(),schema_version:2}),/cannot read/);
});
