import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildRunRecord,RunObserver,runRecordDigest} from '../dist/run-record.js';

const q={sessionId:'s-1',turnId:'t-1'};
const hash=id=>createHash('sha256').update(id).digest('hex');
const measure=(total,unknown=0)=>({total,known:total===null?0:1,unknown,overflow:false});
const usage=(input,output,unknown=0)=>({input:measure(input,unknown),output:measure(output,unknown),cache_read:measure(10),cache_write:measure(null),reasoning:measure(null)});
const toolStep=(callId,tool,outcome='ok')=>({operation:'tool.execute',tool,outcome,span_id:`span-${callId}`,action_hash:hash(callId),duration_us:12000});
const started=(event_id,call_id,name,args)=>({event_id,kind:'tool_started',data:{name,call_id,arguments:args}});
const finished=(event_id,call_id,name,result,executed=true)=>({event_id,kind:'tool_finished',data:{name,call_id,result,executed}});
const reply=(event_id,text)=>({event_id,kind:'assistant_message',data:{messages:[{role:'assistant',content:[{type:'output_text',text}]}]}});
const completed=event_id=>({event_id,kind:'turn_completed',data:{status:'completed'}});
const all={user_input:true,assistant_output:true,tool_arguments:true,tool_results:true,max_bytes:65536};
const complete={messages:'complete',toolCalls:'complete',toolContent:'complete',approvals:'complete',usage:'complete',limit:'complete',subAgents:'complete'};
const noReasons={messages:[],toolCalls:[],toolContent:[],approvals:[],usage:[],limit:[],subAgents:[]};
const refused=()=>Object.assign(new Error('Harness rejected the request'),{code:'Remote'});
/** A live event of the given turn, as `events()` yields it. */
const live=(type,data={},extra={},turnId='t-1',sessionId='s-1')=>({sessionId,event:{session_id:sessionId,turn_id:turnId,type,data},summary:null,...extra});
/** An observer that watched turn t-1 from its start. */
const watching=()=>{const o=new RunObserver();o.observe(live('turn_started'));return o;};

/**
 * A stand-in for harness.observability. Evidence follows the engine's rules
 * (host_evidence.rs): each read scans up to `pageSize` events after the cursor, keeps an
 * event only while the read's byte budget allows, counts the rest as omitted, and returns
 * the last scanned ID as the next cursor.
 */
function source({events=[completed(999)],captured=all,pageSize=500,steps=[],timelinePage=200,models=[],evidenceOff=false,recordingOff=false,inputAvailable=true,broken=false}={}) {
  const calls={evidence:0,timeline:0,summary:0};
  const through=events.at(-1)?.event_id??0;
  return {calls,
    async evidence({afterEventId=0}) {
      calls.evidence++;
      if(broken)throw Object.assign(new Error('Harness connection closed'),{code:'Closed'});
      if(evidenceOff||recordingOff)throw refused();
      const scanned=events.filter(e=>e.event_id>afterEventId).slice(0,pageSize);
      let bytes=0,omitted=0;const kept=[];
      for(const e of scanned){const size=JSON.stringify(e).length;if(bytes+size>captured.max_bytes){omitted++;continue;}bytes+=size;kept.push(e);}
      const after=scanned.at(-1)?.event_id??afterEventId;
      return {version:1,session_id:q.sessionId,turn_id:q.turnId,turn_status:inputAvailable?'completed':null,input:afterEventId===0&&captured.user_input&&inputAvailable?'Organize this directory.':null,
        configuration:{agent:'file-organizer',model:'worker',bundle_digest:'b'.repeat(64),tool_schema_digest:'c'.repeat(64)},
        coverage:{captured_fields:captured,omitted_for_size:omitted,input_available:inputAvailable&&captured.user_input},events:kept,
        next_event_id:after<through?after:null};
    },
    async timeline({after=0,limit}) {
      calls.timeline++;
      if(recordingOff)throw refused();
      assert.equal(limit,200);
      const slice=steps.slice(after,after+timelinePage);
      const end=after+slice.length;
      return {run:{session_id:q.sessionId,turn_id:q.turnId},page:{steps:slice.map((step,i)=>({cursor:after+i+1,step})),through:steps.length,next:end<steps.length?end:null},coverage:{}};
    },
    async summary() {
      calls.summary++;
      if(recordingOff)throw refused();
      return {run:{session_id:q.sessionId,turn_id:q.turnId},summary:{wall_elapsed_us:855000,coverage:{scan_truncated:false,group_truncated:false},models}};
    }};
}

test('joins evidence, timeline and summary into one record',async()=>{
  const s=source({
    events:[reply(1,''),started(2,'call-0','files__list_files',{path:'.'}),finished(3,'call-0','files__list_files',{isError:false,structuredContent:[{name:'a.txt'}]}),
      reply(4,'Moving it.'),started(5,'call-1','files__move_file',{from:'a.txt',to:'docs/a.txt'}),finished(6,'call-1','files__move_file',{isError:true,content:[{type:'text',text:'no such file'}]}),reply(7,'Done.'),completed(8)],
    steps:[{operation:'model.attempt',tool:null,outcome:'ok',span_id:'m1'},toolStep('call-0','files__list_files'),toolStep('call-1','files__move_file','error')],
    models:[{name:'worker',purpose:'main',calls:3,usage:usage(600,200)}]});
  const observer=watching();
  observer.observe(live('tool_started',{},{summary:{type:'tool_started',tool:'files__list_files',qualifiedName:'files.list_files',callId:'call-0'}}));
  observer.observe(live('interaction_resolved',{},{approvalDecision:{interactionId:'i-1',callId:'call-0',tool:'files__list_files',origin:'reviewer',verdict:'allow'}}));
  const record=await buildRunRecord(s,q,{result:{status:'completed',finalOutput:'Done.'},observer});
  assert.equal(record.schemaVersion,1);
  assert.equal(record.input,'Organize this directory.');
  assert.equal(record.finalOutput,'Done.');
  assert.equal(record.status,'completed');
  assert.equal(record.failure,null);
  assert.deepEqual(record.replies,[{id:'reply:4',eventId:4,text:'Moving it.'},{id:'reply:7',eventId:7,text:'Done.'}]);
  assert.deepEqual(record.steps.map(x=>[x.id,x.tool,x.qualifiedTool,x.outcome,x.spanId,x.durationMs,x.eventId]),
    [['tool:call-0','files__list_files','files.list_files','ok','span-call-0',12,2],['tool:call-1','files__move_file',null,'error','span-call-1',12,5]]);
  assert.deepEqual(record.steps[0].arguments,{path:'.'});
  assert.deepEqual(record.approvals,[{interactionId:'i-1',callId:'call-0',tool:'files__list_files',origin:'reviewer',verdict:'allow',id:'approval:1',stepId:'tool:call-0'}]);
  assert.deepEqual(record.usage.agent,{calls:3,input:600,output:200,cacheRead:10,reasoning:null});
  assert.equal(record.wallMs,855);
  assert.equal(record.config.agent,'file-organizer');
  assert.deepEqual(record.limit,{reached:false,reason:null});
  assert.deepEqual(record.coverage,complete);
  assert.deepEqual(record.coverageReasons,noReasons);
  assert.deepEqual([record.agentId,record.subRuns],[null,[]]);
  assert.match(record.digest,/^[0-9a-f]{64}$/);
  assert.equal(runRecordDigest(record),record.digest);
  assert.equal(runRecordDigest(JSON.parse(JSON.stringify(record))),record.digest);
  assert.notEqual(runRecordDigest({...record,steps:[]}),record.digest);
  assert.equal((await buildRunRecord(s,q,{result:{status:'completed',finalOutput:'Done.'},observer})).digest,record.digest);
  assert.notEqual((await buildRunRecord(s,q,{result:{status:'completed',finalOutput:'Done.'}})).digest,record.digest);
});

test('follows every page of evidence and of the timeline',async()=>{
  const events=Array.from({length:6},(_,n)=>[started(n*2+1,`call-${n}`,'files__move_file',{n}),finished(n*2+2,`call-${n}`,'files__move_file',{isError:false})]).flat().concat(completed(13));
  const steps=Array.from({length:6},(_,n)=>toolStep(`call-${n}`,'files__move_file'));
  const s=source({events,pageSize:4,steps,timelinePage:4});
  const record=await buildRunRecord(s,q);
  assert.equal(s.calls.evidence,4);
  assert.equal(s.calls.timeline,2);
  assert.deepEqual(record.steps.map(x=>x.callId),['call-0','call-1','call-2','call-3','call-4','call-5']);
  assert.ok(record.steps.every(x=>x.spanId===`span-${x.callId}`));
  assert.equal(record.coverage.toolCalls,'complete');
});

test('results dropped by the size budget are read again; only one too large on its own is lost',async()=>{
  const big=n=>({isError:false,content:[{type:'text',text:'x'.repeat(n)}]});
  const captured={...all,max_bytes:1000};
  const events=[reply(1,''),started(2,'call-0','files__read_file',{path:'a'}),finished(3,'call-0','files__read_file',big(600)),
    started(4,'call-1','files__read_file',{path:'b'}),finished(5,'call-1','files__read_file',big(600)),
    started(6,'call-2','files__read_file',{path:'c'}),finished(7,'call-2','files__read_file',big(600)),reply(8,'Read all three.'),completed(9)];
  const s=source({events,captured});
  const record=await buildRunRecord(s,q,{result:{status:'completed',finalOutput:'Read all three.'},observer:watching()});
  assert.ok(s.calls.evidence>1);
  assert.ok(record.steps.every(x=>'result' in x&&'arguments' in x));
  assert.equal(record.finalOutput,'Read all three.');
  assert.deepEqual(record.coverage,complete);

  const giant=[...events];giant[4]=finished(5,'call-1','files__read_file',big(5000));
  const lost=await buildRunRecord(source({events:giant,captured}),q,{result:{status:'completed',finalOutput:'Read all three.'}});
  assert.deepEqual(lost.steps.map(x=>'result' in x),[true,false,true]);
  assert.deepEqual([lost.coverage.toolContent,lost.coverage.toolCalls,lost.coverage.messages],['partial','partial','complete']);
  assert.deepEqual(lost.coverageReasons.toolContent,['1 call(s) have no recorded result. Each is larger than the size limit on its own (evidence.maxBytes = 1000), or was withheld by the engine.']);

  const stored=await buildRunRecord(s,q);
  assert.equal(stored.coverage.messages,'partial');
  assert.match(stored.coverageReasons.messages[0],/A reply larger than the limit on its own cannot be read/);
});

test('a denied call is a step with no arguments, and the record says so',async()=>{
  const denied={denied:true,executed:false,message:'Action denied.',reason:'outside the requested folder'};
  const s=source({events:[finished(3,'call-0','files__list_files',denied,false),completed(4)]});
  const observer=watching();
  const decision={interactionId:'i-1',callId:'call-0',tool:'files__list_files',origin:'reviewer',verdict:'deny'};
  observer.observe(live('interaction_resolved',{},{approvalDecision:decision}));
  observer.observe(live('interaction_resolved',{},{approvalDecision:decision}));
  const record=await buildRunRecord(s,q,{observer});
  assert.deepEqual(record.steps,[{id:'tool:call-0',callId:'call-0',tool:'files__list_files',qualifiedTool:null,outcome:'denied',executed:false,spanId:null,durationMs:null,eventId:3,result:denied}]);
  assert.deepEqual(record.approvals,[{...decision,id:'approval:1',stepId:'tool:call-0'}]);
  assert.equal(record.coverage.approvals,'complete');
  assert.equal(record.coverage.toolCalls,'complete');
  assert.equal(record.coverage.toolContent,'partial');
  assert.match(record.coverageReasons.toolContent[0],/^1 call\(s\) that did not run have no recorded arguments/);
});

test('an observer keeps turns and sessions apart',async()=>{
  const observer=new RunObserver();
  const decision=(id,callId)=>({interactionId:id,callId,tool:'files__move_file',origin:'reviewer',verdict:'allow'});
  // Turn 1, then the stream of turn 2, which begins with a late event of turn 1.
  observer.observe(live('turn_started',{},{},'t-0'));
  observer.observe(live('interaction_resolved',{},{approvalDecision:decision('i-old','call-old')},'t-0'));
  observer.observe(live('turn_completed',{limited:true,stop_reason:'model_call_limit'},{},'t-0'));
  observer.observe(live('turn_completed',{limited:true,stop_reason:'model_call_limit'},{},'t-0'));
  observer.observe(live('turn_started'));
  observer.observe(live('interaction_resolved',{},{approvalDecision:decision('i-1','call-1')}));
  // A sub-agent in its own session runs inside turn 2 and hits its own limit.
  observer.observe(live('turn_started',{},{},'t-child','s-child'));
  observer.observe(live('interaction_resolved',{},{approvalDecision:decision('i-child','call-child')},'t-child','s-child'));
  observer.observe(live('turn_completed',{limited:true,stop_reason:'model_call_limit'},{},'t-child','s-child'));
  observer.observe(live('turn_completed',{}));
  assert.equal(observer.turnId('s-1'),'t-1');
  assert.equal(observer.turnId('s-child'),'t-child');
  const record=await buildRunRecord(source(),q,{observer});
  assert.deepEqual(record.approvals.map(a=>a.interactionId),['i-1']);
  assert.deepEqual(record.limit,{reached:false,reason:null});
  const earlier=await buildRunRecord(source(),{sessionId:'s-1',turnId:'t-0'},{observer});
  assert.deepEqual(earlier.approvals.map(a=>a.interactionId),['i-old']);
  assert.deepEqual(earlier.limit,{reached:true,reason:'model_call_limit'});
});

test('an observer that came late or saw nothing lowers approvals and says why',async()=>{
  const late=new RunObserver();
  late.observe(live('interaction_resolved',{},{approvalDecision:{interactionId:'i-9',callId:'call-9',tool:'files__move_file',origin:'reviewer',verdict:'allow'}}));
  const record=await buildRunRecord(source(),q,{observer:late});
  assert.equal(record.approvals.length,1);
  assert.equal(record.coverage.approvals,'partial');
  assert.match(record.coverageReasons.approvals[0],/did not see the start/);
  const other=await buildRunRecord(source(),{sessionId:'s-1',turnId:'t-other'},{observer:late});
  assert.equal(other.coverage.approvals,'unavailable');
  assert.deepEqual(other.coverageReasons.approvals,['The observer saw no events of this turn.']);
});

test('completed is not finished: the limit flag comes from the result or the live stream',async()=>{
  const blocked={code:'turn_limit_exceeded',executed:false,isError:true,message:'No action executed.'};
  const s=source({events:[reply(1,'partial'),finished(2,'call-0','files__delete_directory',blocked,false),completed(3)]});
  const cut=await buildRunRecord(s,q,{result:{status:'completed',finalOutput:null,limitReached:{reason:'model_call_limit',limits:{},modelCalls:45,chargedOutputTokens:1327}}});
  assert.equal(cut.status,'completed');
  assert.deepEqual(cut.limit,{reached:true,reason:'model_call_limit'});
  assert.deepEqual([cut.steps[0].outcome,cut.steps[0].executed],['not_run',false]);
  const observer=watching();
  observer.observe(live('turn_completed',{limited:true,status:'completed',stop_reason:'model_call_limit'}));
  assert.deepEqual((await buildRunRecord(s,q,{observer})).limit,{reached:true,reason:'model_call_limit'});
  const stored=await buildRunRecord(s,q);
  assert.equal(stored.limit,null);
  assert.equal(stored.coverage.limit,'unavailable');
  assert.equal(stored.coverage.approvals,'unavailable');
  assert.match(stored.coverageReasons.limit[0],/does not say whether a limit stopped the run/);
  assert.match(stored.coverageReasons.approvals[0],/only in the live run/);
});

test('the reply comes from recorded evidence, which is redacted; the live copy is opt-in',async()=>{
  const s=source({events:[reply(1,'The key is sk-[REDACTED]'),completed(2)]});
  const result={status:'completed',finalOutput:'The key is sk-ant-secret'};
  const record=await buildRunRecord(s,q,{result,observer:watching()});
  assert.equal(record.finalOutput,'The key is sk-[REDACTED]');
  assert.ok(!JSON.stringify(record).includes('sk-ant-secret'));
  assert.deepEqual(record.coverage,complete);

  const off=source({captured:{...all,assistant_output:false}});
  const kept=await buildRunRecord(off,q,{result});
  assert.equal(kept.finalOutput,null);
  assert.ok(!JSON.stringify(kept).includes('sk-ant-secret'));
  assert.equal(kept.coverage.messages,'partial');
  assert.match(kept.coverageReasons.messages.join(' '),/evidence\.assistantOutput is off.*left out because it is not redacted/);
  const copied=await buildRunRecord(off,q,{result,useLiveReply:true});
  assert.equal(copied.finalOutput,'The key is sk-ant-secret');
  assert.match(copied.coverageReasons.messages.at(-1),/copied from the run result\. It is not redacted/);
});

test('evidence off: names and outcomes from the timeline, content unavailable',async()=>{
  const s=source({evidenceOff:true,steps:[toolStep('call-0','files__list_files'),{operation:'policy.review',tool:null,outcome:'denied',span_id:'r1',action_hash:hash('call-1')},toolStep('call-2','files__move_file','error'),toolStep('call-3','files__move_file','cancelled')],
    models:[{name:'worker',purpose:'main',calls:2,usage:usage(120,40)},{name:'worker',purpose:'auto_approver',calls:2,usage:usage(80,10)}]});
  const record=await buildRunRecord(s,q);
  assert.deepEqual(record.steps.map(x=>[x.tool,x.outcome,x.callId,x.eventId]),[['files__list_files','ok',null,null],[null,'denied',null,null],['files__move_file','error',null,null],['files__move_file','unknown',null,null]]);
  assert.ok(record.steps.every(x=>!('arguments' in x)&&!('result' in x)));
  assert.equal(record.coverage.toolCalls,'partial');
  assert.equal(record.coverage.toolContent,'unavailable');
  assert.equal(record.coverage.messages,'unavailable');
  assert.equal(record.coverageReasons.toolCalls.length,2);
  assert.match(record.coverageReasons.toolCalls[1],/taken from the timeline/);
  assert.match(record.coverageReasons.toolContent[0],/refused to return evidence/);
  assert.equal(record.input,null);
  assert.equal(record.config,null);
  assert.deepEqual([record.usage.reviewer.calls,record.usage.reviewer.input,record.usage.agent.input],[2,80,120]);
});

test('each kind of gap lowers the right part and names its cause',async()=>{
  const argsOnly=await buildRunRecord(source({captured:{...all,tool_results:false},events:[started(2,'call-0','files__list_files',{path:'.'}),completed(3)],steps:[toolStep('call-0','files__list_files')]}),q);
  assert.equal(argsOnly.steps[0].outcome,'ok');
  assert.deepEqual(argsOnly.coverageReasons.toolCalls,['Tool results are not recorded (evidence.toolResults is off), so a denied call cannot be listed.']);
  assert.deepEqual(argsOnly.coverageReasons.toolContent,['Tool results are not recorded (evidence.toolResults is off).']);
  assert.deepEqual([argsOnly.coverage.toolCalls,argsOnly.coverage.toolContent,argsOnly.coverage.messages],['partial','partial','complete']);

  const noText=await buildRunRecord(source({captured:{...all,user_input:false}}),q);
  assert.equal(noText.coverage.messages,'partial');
  assert.deepEqual(noText.coverageReasons.messages,['The request text is not recorded (evidence.userInput is off).']);

  // The engine withholds a blocked result without counting it: the call has a start and no finish.
  const blocked=await buildRunRecord(source({events:[started(2,'call-0','files__read_file',{path:'a.txt'}),completed(3)]}),q);
  assert.equal(blocked.steps[0].outcome,'unknown');
  assert.deepEqual(blocked.coverageReasons.toolCalls,['1 call(s) have no recorded outcome.']);
  assert.deepEqual(blocked.coverageReasons.toolContent,['1 call(s) have no recorded result. The engine withholds content it blocked.']);

  const unknownUsage=await buildRunRecord(source({models:[{name:'worker',purpose:'main',calls:2,usage:usage(60,20,1)}]}),q);
  assert.equal(unknownUsage.coverage.usage,'partial');
  assert.match(unknownUsage.coverageReasons.usage[0],/lower bound/);
});

test('an earlier turn of a session: status from its own events, and the missing request explained',async()=>{
  const record=await buildRunRecord(source({inputAvailable:false,events:[reply(1,'Done.'),{event_id:2,kind:'turn_completed',data:{status:'completed'}}]}),q);
  assert.equal(record.status,'completed');
  assert.equal(record.input,null);
  assert.equal(record.finalOutput,'Done.');
  assert.deepEqual(record.coverageReasons.messages,["The engine returns the request text only for the session's latest turn, and this is an earlier one."]);
});

test('a turn that has not ended, or is waiting, is marked partial',async()=>{
  const running=await buildRunRecord(source({events:[started(2,'call-0','files__list_files',{}),finished(3,'call-0','files__list_files',{isError:false})]}),q);
  assert.deepEqual([running.coverage.toolCalls,running.coverage.messages],['partial','partial']);
  assert.match(running.coverageReasons.toolCalls[0],/no recorded end/);
  const waiting=await buildRunRecord(source({events:[started(2,'call-0','files__list_files',{}),finished(3,'call-0','files__list_files',{isError:false})]}),q,{result:{status:'interrupted',finalOutput:null}});
  assert.equal(waiting.status,'interrupted');
  assert.match(waiting.coverageReasons.toolCalls[0],/waiting for an answer/);
});

test('crash recovery and failures are carried into the record',async()=>{
  const recovered=await buildRunRecord(source({events:[started(2,'call-0','files__move_file',{}),{event_id:3,kind:'turn_recovered',data:{status:'interrupted',outcome_unknown_count:1,automatic_replay:false}},completed(4)]}),q);
  assert.match(recovered.coverageReasons.toolCalls.join(' '),/After a crash recovery, 1 tool outcome\(s\) are unknown/);
  const failed=await buildRunRecord(source({events:[{event_id:2,kind:'turn_failed',data:{status:'failed'}}]}),q,{result:{status:'failed',finalOutput:null,failure:'provider unavailable',providerError:{status:503}}});
  assert.equal(failed.status,'failed');
  assert.deepEqual(failed.failure,{message:'provider unavailable',providerError:{status:503}});
});

test('omit leaves content out and labels the part',async()=>{
  const s=source({events:[started(2,'call-0','files__list_files',{path:'.'}),finished(3,'call-0','files__list_files',{isError:false}),reply(4,'Done.'),completed(5)]});
  const record=await buildRunRecord(s,q,{omit:['toolContent','messages']});
  assert.deepEqual([record.input,record.finalOutput,record.replies.length],[null,null,0]);
  assert.ok(!('arguments' in record.steps[0])&&!('result' in record.steps[0]));
  assert.deepEqual([record.steps[0].tool,record.steps[0].outcome],['files__list_files','ok']);
  assert.deepEqual([record.coverage.messages,record.coverage.toolContent,record.coverage.toolCalls],['unavailable','unavailable','complete']);
  assert.deepEqual(record.coverageReasons.toolContent,['Left out on request (omit).']);
});

test('recording off: nothing throws, every part is unavailable and says why',async()=>{
  const record=await buildRunRecord(source({recordingOff:true}),q);
  assert.deepEqual(record.steps,[]);
  assert.deepEqual(record.coverage,{messages:'unavailable',toolCalls:'unavailable',toolContent:'unavailable',approvals:'unavailable',usage:'unavailable',limit:'unavailable',subAgents:'partial'});
  for(const part of Object.keys(record.coverage))assert.ok(record.coverageReasons[part].length>0,part);
  assert.equal(record.wallMs,null);
});

test('a wrong call and a broken engine are errors, not an empty record',async()=>{
  await assert.rejects(buildRunRecord(source(),{sessionId:'s-1',turnId:undefined}),{code:'InvalidInput'});
  await assert.rejects(buildRunRecord(source(),{sessionId:'../x',turnId:'t-1'}),{code:'InvalidInput'});
  await assert.rejects(buildRunRecord(source({broken:true}),q),{code:'Closed'});
});

test('a complete part has no reasons and an incomplete part always has one',async()=>{
  const cases=[source(),source({evidenceOff:true}),source({recordingOff:true}),source({events:[]}),source({inputAvailable:false}),source({captured:{...all,tool_arguments:false,tool_results:false}}),source({captured:{...all,assistant_output:false,user_input:false}})];
  for(const s of cases)for(const live of [{},{observer:watching()},{result:{status:'completed',finalOutput:'x'}},{result:{status:'completed',finalOutput:'x'},useLiveReply:true,omit:['toolContent']}]) {
    const record=await buildRunRecord(s,q,live);
    for(const [part,label] of Object.entries(record.coverage))assert.equal(record.coverageReasons[part].length>0,label!=='complete',`${part} ${label}`);
  }
});

test('stops at the read budget and says so',async()=>{
  const events=Array.from({length:5},(_,n)=>[started(n*2+1,`call-${n}`,'files__move_file',{}),finished(n*2+2,`call-${n}`,'files__move_file',{isError:false})]).flat().concat(completed(11));
  const record=await buildRunRecord(source({events,pageSize:2}),q,{maxReads:2});
  assert.equal(record.steps.length,2);
  assert.equal(record.coverage.toolCalls,'partial');
  assert.match(record.coverageReasons.toolCalls[0],/stopped after 2 reads/);
});

test('a sub-agent run becomes a sub-run; its calls are not hidden',async()=>{
  const parent=source({events:[reply(1,'All tidy.'),completed(2)],steps:[toolStep('create-1','create_sub_agent','waiting'),toolStep('create-1','create_sub_agent')],models:[{name:'worker',purpose:'main',calls:2,usage:usage(120,40)}]});
  const child=source({events:[started(1,'c-0','files__delete_directory',{path:'photos'}),finished(2,'c-0','files__delete_directory',{isError:false}),reply(3,'Child done.'),completed(4)],steps:[toolStep('c-0','files__delete_directory')],models:[{name:'worker',purpose:'main',calls:2,usage:usage(180,60)}]});
  const both={evidence:x=>(x.sessionId==='s-child'?child:parent).evidence(x),timeline:x=>(x.sessionId==='s-child'?child:parent).timeline(x),summary:x=>(x.sessionId==='s-child'?child:parent).summary(x)};
  const observer=watching();
  const sub=(type,data={},extra={})=>live(type,data,{agentId:'cleaner',parentSessionId:'s-1',...extra},'t-child','s-child');
  observer.observe(sub('turn_started'));
  observer.observe(sub('interaction_resolved',{},{approvalDecision:{interactionId:'i-c',callId:'c-0',tool:'files__delete_directory',origin:'bypass',verdict:'allow'}}));
  observer.observe(sub('turn_completed',{status:'completed'}));
  observer.observe(live('turn_completed',{status:'completed'}));
  const record=await buildRunRecord(both,q,{result:{status:'completed',finalOutput:'All tidy.'},observer});
  // The parent's own call to create the sub-agent is known from the timeline only, once.
  assert.deepEqual(record.steps.map(x=>[x.id,x.tool,x.outcome,x.callId]),[['span:span-create-1','create_sub_agent','ok',null]]);
  assert.equal(record.coverage.toolContent,'partial');
  assert.match(record.coverageReasons.toolContent[0],/tools the engine runs itself \(create_sub_agent\)/);
  assert.equal(record.subRuns.length,1);
  const run=record.subRuns[0];
  assert.deepEqual([run.sessionId,run.turnId,run.agentId,run.status,run.finalOutput],['s-child','t-child','cleaner','completed','Child done.']);
  assert.deepEqual(run.steps.map(x=>[x.tool,x.outcome]),[['files__delete_directory','ok']]);
  assert.deepEqual([run.approvals.length,run.usage.agent.input,run.subRuns.length],[1,180,0]);
  assert.deepEqual([record.coverage.subAgents,record.coverage.toolCalls],['complete','complete']);
  // A source without children() and no live stream: the sub-agent's run cannot be found, and the record says so.
  const stored=await buildRunRecord(both,q);
  assert.equal(stored.subRuns.length,0);
  assert.equal(stored.coverage.subAgents,'unavailable');
  assert.match(stored.coverageReasons.subAgents[0],/used sub-agents \(create_sub_agent\), but the engine did not return the list of their runs/);
  // The engine stores which runs a turn started, so stored data alone is enough.
  const link={agent_id:'cleaner',child_session_id:'s-child',child_turn_id:'t-child',origin:{parent_call_id:'create-1'},phase:'ready'};
  const listing=children=>({...both,children:async()=>({children,coverage:'captured_spawn_origins_only'})});
  const later=await buildRunRecord(listing([link]),q);
  assert.deepEqual([later.subRuns.length,later.subRuns[0].agentId,later.subRuns[0].steps.map(x=>x.tool),later.coverage.subAgents],[1,'cleaner',['files__delete_directory'],'complete']);
  // Stored and live name the same run: it is built once.
  assert.equal((await buildRunRecord(listing([link]),q,{observer})).subRuns.length,1);
  // A sub-agent with no recorded turn, and an engine that refuses the list, are gaps with a reason.
  const noTurn=await buildRunRecord(listing([{...link,child_turn_id:null}]),q);
  assert.deepEqual([noTurn.subRuns.length,noTurn.coverage.subAgents,noTurn.coverageReasons.subAgents[0]],[0,'partial','Sub-agent cleaner was started, but no turn of it is recorded.']);
  const refusing=await buildRunRecord({...both,children:async()=>{throw refused();}},q);
  assert.equal(refusing.coverage.subAgents,'unavailable');
  // An observer that came late may have missed a sub-agent.
  const late=new RunObserver();late.observe(live('turn_completed',{status:'completed'}));
  assert.equal((await buildRunRecord(both,q,{observer:late})).coverage.subAgents,'partial');
});

test('a failed run carries the engine\'s reason, and its list of calls is not called complete',async()=>{
  const s=source({events:[{event_id:2,kind:'turn_completed',data:{status:'failed'}}]});
  const observer=watching();
  observer.observe(live('turn_completed',{status:'failed',error:'Model requested an unbound tool',provider_error:null}));
  const record=await buildRunRecord(s,q,{result:{status:'failed',finalOutput:null,failure:'failed'},observer});
  assert.deepEqual(record.failure,{message:'Model requested an unbound tool',providerError:null});
  assert.equal(record.coverage.toolCalls,'partial');
  assert.match(record.coverageReasons.toolCalls[0],/^The run failed \(Model requested an unbound tool\)\. A tool call the model asked for at that moment/);
  const stored=await buildRunRecord(s,q);
  assert.deepEqual([stored.status,stored.failure,stored.coverage.toolCalls],['failed',{message:null,providerError:null},'partial']);
  // A provider outage hides no tool call.
  const outage=await buildRunRecord(s,q,{result:{status:'failed',finalOutput:null,failure:'failed',providerError:{status:503}}});
  assert.equal(outage.coverage.toolCalls,'complete');
});

test('evidence off: a call that waited is one step, not two',async()=>{
  const record=await buildRunRecord(source({evidenceOff:true,steps:[toolStep('call-0','create_sub_agent','waiting'),toolStep('call-1','files__list_files'),toolStep('call-0','create_sub_agent')]}),q);
  assert.deepEqual(record.steps.map(x=>[x.tool,x.outcome]),[['create_sub_agent','ok'],['files__list_files','ok']]);
});
