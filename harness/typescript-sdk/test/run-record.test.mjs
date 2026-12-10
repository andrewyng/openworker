import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildRunRecord,RunObserver} from '../dist/run-record.js';

const q={sessionId:'s-1',turnId:'t-1'};
const hash=id=>createHash('sha256').update(id).digest('hex');
const measure=(total,unknown=0)=>({total,known:total===null?0:1,unknown,overflow:false});
const usage=(input,output,unknown=0)=>({input:measure(input,unknown),output:measure(output,unknown),cache_read:measure(null),cache_write:measure(null),reasoning:measure(null)});
const toolStep=(callId,tool,outcome='ok')=>({operation:'tool.execute',tool,outcome,span_id:`span-${callId}`,action_hash:hash(callId)});
const started=(event_id,call_id,name,args)=>({event_id,kind:'tool_started',data:{name,call_id,arguments:args}});
const finished=(event_id,call_id,name,result,executed=true)=>({event_id,kind:'tool_finished',data:{name,call_id,result,executed}});
const reply=(event_id,text)=>({event_id,kind:'assistant_message',data:{messages:[{role:'assistant',content:[{type:'output_text',text}]}]}});
const all={user_input:true,assistant_output:true,tool_arguments:true,tool_results:true,max_bytes:65536};
const complete={messages:'complete',toolCalls:'complete',toolContent:'complete',approvals:'complete',usage:'complete',limit:'complete'};
const noReasons={messages:[],toolCalls:[],toolContent:[],approvals:[],usage:[],limit:[]};
/** An observer that watched the turn from its start. */
const watching=()=>{const o=new RunObserver();o.observe({event:{type:'turn_started',data:{}}});return o;};

/** A stand-in for harness.observability that serves prepared pages. */
function source({pages=[],captured=all,omitted=0,steps=[],timelinePage=200,models=[],evidenceOff=false,recordingOff=false}={}) {
  const calls={evidence:0,timeline:0,summary:0};
  return {calls,
    async evidence({afterEventId=0}) {
      calls.evidence++;
      if(evidenceOff||recordingOff)throw new Error('Harness rejected the request');
      const index=afterEventId===0?0:pages.findIndex(p=>p.at(-1).event_id===afterEventId)+1;
      const events=pages[index]??[];
      return {version:1,session_id:q.sessionId,turn_id:q.turnId,turn_status:'completed',input:afterEventId===0&&captured.user_input?'Organize this directory.':null,
        configuration:{agent:'file-organizer',model:'worker',bundle_digest:'b'.repeat(64),tool_schema_digest:'c'.repeat(64)},
        coverage:{captured_fields:captured,omitted_for_size:index===0?omitted:0},events,
        next_event_id:index<pages.length-1?events.at(-1).event_id:null};
    },
    async timeline({after=0,limit}) {
      calls.timeline++;
      if(recordingOff)throw new Error('Harness rejected the request');
      assert.equal(limit,200);
      const slice=steps.slice(after,after+timelinePage);
      const end=after+slice.length;
      return {run:{session_id:q.sessionId,turn_id:q.turnId},page:{steps:slice.map((step,i)=>({cursor:after+i+1,step})),through:steps.length,next:end<steps.length?end:null},coverage:{}};
    },
    async summary() {
      calls.summary++;
      if(recordingOff)throw new Error('Harness rejected the request');
      return {run:{session_id:q.sessionId,turn_id:q.turnId},summary:{wall_elapsed_us:855000,coverage:{scan_truncated:false,group_truncated:false},models}};
    }};
}

test('joins evidence, timeline and summary into one record',async()=>{
  const s=source({
    pages:[[reply(1,''),started(2,'call-0','files__list_files',{path:'.'}),finished(3,'call-0','files__list_files',{isError:false,structuredContent:[{name:'a.txt'}]}),
      started(4,'call-1','files__move_file',{from:'a.txt',to:'docs/a.txt'}),finished(5,'call-1','files__move_file',{isError:true,content:[{type:'text',text:'no such file'}]}),reply(6,'Done.')]],
    steps:[{operation:'model.attempt',tool:null,outcome:'ok',span_id:'m1'},toolStep('call-0','files__list_files'),toolStep('call-1','files__move_file','error')],
    models:[{name:'worker',purpose:'main',calls:3,usage:usage(600,200)}]});
  const record=await buildRunRecord(s,q,{result:{status:'completed',finalOutput:'Done.'},observer:watching()});
  assert.equal(record.schemaVersion,1);
  assert.equal(record.input,'Organize this directory.');
  assert.equal(record.finalOutput,'Done.');
  assert.deepEqual(record.steps.map(x=>[x.id,x.tool,x.outcome,x.spanId]),[['tool:call-0','files__list_files','ok','span-call-0'],['tool:call-1','files__move_file','error','span-call-1']]);
  assert.deepEqual(record.steps[0].arguments,{path:'.'});
  assert.deepEqual(record.usage.agent,{calls:3,input:600,output:200});
  assert.equal(record.wallMs,855);
  assert.equal(record.config.agent,'file-organizer');
  assert.deepEqual(record.limit,{reached:false,reason:null});
  assert.deepEqual(record.coverage,complete);
  assert.deepEqual(record.coverageReasons,noReasons);
});

test('follows every page of evidence and of the timeline',async()=>{
  const pages=[0,1,2].map(p=>[0,1].flatMap(i=>{const n=p*2+i;return [started(n*2+1,`call-${n}`,'files__move_file',{n}),finished(n*2+2,`call-${n}`,'files__move_file',{isError:false})];}));
  const steps=Array.from({length:6},(_,n)=>toolStep(`call-${n}`,'files__move_file'));
  const s=source({pages,steps,timelinePage:4});
  const record=await buildRunRecord(s,q);
  assert.equal(s.calls.evidence,3);
  assert.equal(s.calls.timeline,2);
  assert.deepEqual(record.steps.map(x=>x.callId),['call-0','call-1','call-2','call-3','call-4','call-5']);
  assert.ok(record.steps.every(x=>x.spanId===`span-${x.callId}`));
});

test('a denied call is a step with no arguments, and the record says so',async()=>{
  const denied={denied:true,executed:false,message:'Action denied.',reason:'outside the requested folder'};
  const s=source({pages:[[finished(3,'call-0','files__list_files',denied,false)]]});
  const observer=watching();
  const decision={interactionId:'i-1',callId:'call-0',tool:'files__list_files',origin:'reviewer',verdict:'deny'};
  observer.observe({approvalDecision:decision,event:{type:'interaction_resolved',data:{}}});
  observer.observe({approvalDecision:decision,event:{type:'interaction_resolved',data:{}}});
  const record=await buildRunRecord(s,q,{observer});
  assert.deepEqual(record.steps,[{id:'tool:call-0',callId:'call-0',tool:'files__list_files',outcome:'denied',executed:false,spanId:null,result:denied}]);
  assert.deepEqual(record.approvals,[decision]);
  assert.equal(record.coverage.approvals,'complete');
  assert.equal(record.coverage.toolCalls,'complete');
  assert.equal(record.coverage.toolContent,'partial');
  assert.match(record.coverageReasons.toolContent[0],/^1 call\(s\) that did not run have no recorded arguments/);
});

test('an observer attached after the turn began gives partial approvals',async()=>{
  const late=new RunObserver();
  late.observe({approvalDecision:{interactionId:'i-9',callId:'call-9',tool:'files__move_file',origin:'reviewer',verdict:'allow'},event:{type:'interaction_resolved',data:{}}});
  const record=await buildRunRecord(source(),q,{observer:late});
  assert.equal(record.approvals.length,1);
  assert.equal(record.coverage.approvals,'partial');
  assert.match(record.coverageReasons.approvals[0],/did not see the start/);
});

test('completed is not finished: the limit flag comes from the result or the live stream',async()=>{
  const blocked={code:'turn_limit_exceeded',executed:false,isError:true,message:'No action executed.'};
  const s=source({pages:[[reply(1,'partial'),finished(2,'call-0','files__delete_directory',blocked,false)]]});
  const cut=await buildRunRecord(s,q,{result:{status:'completed',finalOutput:null,limitReached:{reason:'model_call_limit',limits:{},modelCalls:45,chargedOutputTokens:1327}}});
  assert.equal(cut.status,'completed');
  assert.deepEqual(cut.limit,{reached:true,reason:'model_call_limit'});
  assert.deepEqual([cut.steps[0].outcome,cut.steps[0].executed],['not_run',false]);
  const observer=watching();
  observer.observe({event:{type:'turn_completed',data:{limited:true,status:'completed',stop_reason:'model_call_limit'}}});
  assert.deepEqual((await buildRunRecord(s,q,{observer})).limit,{reached:true,reason:'model_call_limit'});
  const stored=await buildRunRecord(s,q);
  assert.equal(stored.limit,null);
  assert.equal(stored.coverage.limit,'unavailable');
  assert.equal(stored.coverage.approvals,'unavailable');
  assert.match(stored.coverageReasons.limit[0],/does not say whether a limit stopped the run/);
  assert.match(stored.coverageReasons.approvals[0],/only in the live run/);
});

test('evidence off: names and outcomes from the timeline, content unavailable',async()=>{
  const s=source({evidenceOff:true,steps:[toolStep('call-0','files__list_files'),{operation:'policy.review',tool:null,outcome:'denied',span_id:'r1',action_hash:hash('call-1')},toolStep('call-2','files__move_file','error')],
    models:[{name:'worker',purpose:'main',calls:2,usage:usage(120,40)},{name:'worker',purpose:'auto_approver',calls:2,usage:usage(80,10)}]});
  const record=await buildRunRecord(s,q);
  assert.deepEqual(record.steps.map(x=>[x.tool,x.outcome,x.callId]),[['files__list_files','ok',null],[null,'denied',null],['files__move_file','error',null]]);
  assert.ok(record.steps.every(x=>!('arguments' in x)&&!('result' in x)));
  assert.equal(record.coverage.toolCalls,'partial');
  assert.equal(record.coverage.toolContent,'unavailable');
  assert.equal(record.coverage.messages,'unavailable');
  assert.equal(record.coverageReasons.toolCalls.length,2);
  assert.match(record.coverageReasons.toolCalls[1],/taken from the timeline/);
  assert.match(record.coverageReasons.toolContent[0],/Evidence could not be read/);
  assert.equal(record.input,null);
  assert.equal(record.config,null);
  assert.deepEqual(record.usage.reviewer,{calls:2,input:80,output:10});
  assert.deepEqual(record.usage.agent,{calls:2,input:120,output:40});
  const withResult=await buildRunRecord(s,q,{result:{status:'completed',finalOutput:'Done.'}});
  assert.equal(withResult.coverage.messages,'partial');
  assert.match(withResult.coverageReasons.messages[0],/Only the final reply/);
});

test('each kind of gap lowers the right part and names its cause',async()=>{
  const argsOnly=await buildRunRecord(source({captured:{...all,tool_results:false},pages:[[started(2,'call-0','files__list_files',{path:'.'})]],steps:[toolStep('call-0','files__list_files')]}),q);
  assert.equal(argsOnly.steps[0].outcome,'ok');
  assert.deepEqual(argsOnly.coverageReasons.toolCalls,['Tool results are not recorded (evidence.toolResults is off), so a denied call cannot be listed.']);
  assert.deepEqual(argsOnly.coverageReasons.toolContent,['Tool results are not recorded (evidence.toolResults is off).']);
  assert.deepEqual([argsOnly.coverage.toolCalls,argsOnly.coverage.toolContent,argsOnly.coverage.messages],['partial','partial','complete']);

  const noText=await buildRunRecord(source({captured:{...all,user_input:false}}),q);
  assert.equal(noText.coverage.messages,'partial');
  assert.deepEqual(noText.coverageReasons.messages,['The request text is not recorded (evidence.userInput is off).']);

  const omitted=await buildRunRecord(source({omitted:2,pages:[[started(2,'call-0','files__list_files',{path:'.'}),finished(3,'call-0','files__list_files',{isError:false})]]}),q);
  assert.deepEqual([omitted.coverage.toolCalls,omitted.coverage.toolContent,omitted.coverage.messages],['partial','partial','partial']);
  for(const part of ['messages','toolCalls','toolContent'])assert.match(omitted.coverageReasons[part][0],/^2 recorded item\(s\) were left out/);

  // The engine withholds a blocked result without counting it: the call has a start and no finish.
  const blocked=await buildRunRecord(source({pages:[[started(2,'call-0','files__read_file',{path:'a.txt'})]]}),q);
  assert.equal(blocked.steps[0].outcome,'unknown');
  assert.deepEqual(blocked.coverageReasons.toolCalls,['1 call(s) have no recorded outcome.']);
  assert.match(blocked.coverageReasons.toolContent[0],/^1 call\(s\) have no recorded result/);

  const unknownUsage=await buildRunRecord(source({models:[{name:'worker',purpose:'main',calls:2,usage:usage(60,20,1)}]}),q);
  assert.equal(unknownUsage.coverage.usage,'partial');
  assert.match(unknownUsage.coverageReasons.usage[0],/lower bound/);
});

test('recording off: nothing throws, every part is unavailable and says why',async()=>{
  const record=await buildRunRecord(source({recordingOff:true}),q);
  assert.deepEqual(record.steps,[]);
  assert.deepEqual(record.coverage,{messages:'unavailable',toolCalls:'unavailable',toolContent:'unavailable',approvals:'unavailable',usage:'unavailable',limit:'unavailable'});
  for(const part of Object.keys(record.coverage))assert.ok(record.coverageReasons[part].length>0,part);
  assert.equal(record.wallMs,null);
});

test('a complete part has no reasons and an incomplete part always has one',async()=>{
  const cases=[source(),source({evidenceOff:true}),source({recordingOff:true}),source({omitted:1}),source({captured:{...all,tool_arguments:false,tool_results:false}})];
  for(const s of cases)for(const live of [{},{observer:watching()},{result:{status:'completed',finalOutput:'x'}}]) {
    const record=await buildRunRecord(s,q,live);
    for(const [part,label] of Object.entries(record.coverage))assert.equal(record.coverageReasons[part].length>0,label!=='complete',`${part} ${label}`);
  }
});

test('stops at the page budget and says so',async()=>{
  const pages=Array.from({length:5},(_,n)=>[started(n*2+1,`call-${n}`,'files__move_file',{}),finished(n*2+2,`call-${n}`,'files__move_file',{isError:false})]);
  const record=await buildRunRecord(source({pages}),q,{maxPages:2});
  assert.equal(record.steps.length,2);
  assert.equal(record.coverage.toolCalls,'partial');
  assert.match(record.coverageReasons.toolCalls[0],/stopped after 2 pages/);
});
