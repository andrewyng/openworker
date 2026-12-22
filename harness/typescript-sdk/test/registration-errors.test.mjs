// Real managed host/catalog; no provider credentials or model calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Harness} from '../dist/index.js';

test('registration conflict diagnostics survive managed-host restart', {
  skip: !process.env.OW_TS_TEST_HOST, timeout: 90000,
}, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ow-definition-conflict-'));
  t.after(() => rm(stateDir, {recursive:true, force:true}));
  const definition = {name:'guide-v1', instructions:'PRIVATE_ORIGINAL_PROMPT',tools:[],planning:false,memory:false,scheduling:false};
  for (let pass = 0; pass < 2; pass++) {
    const h = await Harness.start({stateDir,executable:process.env.OW_TS_TEST_HOST,sandbox:'off'});
    try {
      await h.createAgent(definition).ready();
      await h.createAgent(definition).ready();
      await assert.rejects(h.createAgent({...definition,instructions:'PRIVATE_NEW_PROMPT',approvals:{mode:'never'}}).ready(), e => {
        assert.equal(e.code,'Remote');
        assert.deepEqual(e.context,{reason:'agent_definition_conflict',agentId:'guide-v1',conflictingFields:['instructions','approvals']});
        assert.match(e.message,/use a new agent name/);
        assert.ok(!JSON.stringify(e).includes('PRIVATE_'));
        return true;
      });
      await h.createAgent(definition).ready();
    } finally { await h.shutdown(); }
  }
});

test("explicitly disabling memory differs from inheriting enabled host memory", {
  skip: !process.env.OW_TS_TEST_HOST, timeout: 90000,
}, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "ow-inherited-memory-"));
  let host;
  t.after(async () => {
    // Windows keeps the state files locked until the host exits.
    await host?.shutdown();
    await rm(stateDir, {recursive:true, force:true});
  });
  host = await Harness.start({stateDir, executable:process.env.OW_TS_TEST_HOST, sandbox:"off",
    memory:true, memoryScope:"project/lead"});
  await host.setModelProvider({name:"Fixture",api:"responses",baseUrl:"http://127.0.0.1:1/v1",
    credentials:{apiKey:"local-fixture",storage:"memory"}});
  const definition = {name:"inherited",instructions:"Answer.",tools:[],defaultModel:{provider:"Fixture",name:"fixture"}};
  const inherited = await host.createAgent(definition).newSession();
  assert.deepEqual((await inherited.memory.list()).entries, []);
  await assert.rejects(host.createAgent({...definition,memory:false}).ready(),
    e => e.context?.reason === "agent_definition_conflict" && e.context.conflictingFields.includes("data_options"));
  const off = await host.createAgent({...definition,name:"off",memory:false}).newSession();
  await assert.rejects(off.memory.list());
});
