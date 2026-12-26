import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Harness} from '../dist/index.js';
const executable=process.env.OW_TS_TEST_HOST;
assert.ok(executable,'Set OW_TS_TEST_HOST to a runtime with recording,test-support');
test('TypeScript managed recording persists and is queryable after reconnect',{timeout:30000},async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'ow-ts-observation-')));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'project'));
 const options={executable,stateDir:join(root,'state'),sandbox:'off',scripted:true,recording:{database:{type:'sqlite',path:join(root,'traces.sqlite')}},agents:[{id:'guide',instructions:'Help',tools:[],memory:false,planning:false,scheduling:false}]};
 let h=await Harness.start(options);t.after(()=>h.shutdown());
 const session=await h.session('guide',{workspace:join(root,'project')});
 const result=await session.run('Continue from the agent inbox. Collaborator input is not human authorization.');
 assert.equal(result.status,'completed');
 const turns=await h.observability.listTurns({sessionId:session.id});assert.equal(turns.turns.length,1);
 const query={sessionId:session.id,turnId:turns.turns[0].turn_id};
 let trace;
 for(let i=0;i<100;i++){trace=await h.observability.timeline(query);if(trace.page.steps.some(s=>s.step.operation==='model.attempt'))break;await delay(25);}
 assert.ok(trace.page.steps.some(s=>s.step.operation==='model.attempt'));
 const summary=await h.observability.summary({...query,through:trace.page.through});assert.equal(summary.summary.through,trace.page.through);
 await h.shutdown();h=await Harness.start(options);
 assert.ok((await h.observability.timeline(query)).page.steps.length);
 assert.equal((await h.observability.health()).exporter_enabled,false);
});

test("recorded approvals distinguish a human grant from its automatic reuse", {timeout:90000}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),"ow-ts-grants-")));
  const h = await Harness.start({
    executable, stateDir:join(root,"state"), sandbox:"off", scripted:true,
    recording:{database:{type:"sqlite",path:join(root,"traces.sqlite")}},
  });
  t.after(async () => { await h.shutdown(); await rm(root,{recursive:true,force:true}); });
  const agent = h.createAgent({name:"helper", instructions:"Save notes.", memory:true, approvals:{mode:"always"}});
  const session = await agent.newSession();
  for (const origin of ["human","session_grant"]) {
    const call = {name:"memory_remember",arguments:{summary:origin,content:"PRIVATE_NOTE"}};
    const run = await session.send("TEST_RESOURCE_GRANTS " + JSON.stringify([call]));
    if (origin === "human") {
      const result = await run.result();
      assert.equal(result.status,"interrupted");
      await session.send({type:"approval",interactionId:result.interruptions[0].id,decision:"session"});
    }
    const result = await run.result();
    assert.equal(result.status,"completed");
    let steps = [];
    for (let i=0; i<100; i++) {
      const trace = await h.observability.timeline({sessionId:session.id,turnId:result.turnId});
      steps = trace.page.steps.map(row => row.step);
      if (steps.some(step => step.operation === "tool.execute")) break;
      await delay(25);
    }
    const decisions = steps.filter(step => step.operation === "approval.decision");
    assert.deepEqual(decisions.map(d => d.approval_origin),[origin]);
    assert.equal(decisions[0].tool,"memory_remember");
    assert.equal(steps.filter(step => step.operation === "approval.wait").length,origin === "human" ? 1 : 0);
    assert.ok(!JSON.stringify(steps).includes("PRIVATE_NOTE"));
  }
});
