import assert from 'node:assert/strict';
import { Harness } from '../../typescript-sdk/dist/index.js';
import { fixture, tool } from './fixture.mjs';

// This is the entire application loop, including approvals. Only setup
// and teardown depend on who owns the worker and runtime.
async function application(session) {
  const run = await session.send('Check the fixture');
  const waiting = await run.result();
  assert.equal(waiting.status, 'interrupted', JSON.stringify(waiting));
  const [item] = waiting.interruptions;
  assert.equal(item.kind, 'approval');
  await session.respond(item, { decision: 'once' });
  const result = await run.result();
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(result.finalOutput, 'Verified.');
  async function replay() {
    const types = [];
    for await (const { event, summary } of run.events()) {
      if (event.type === 'tool_finished') assert.equal(summary?.type, 'tool_finished');
      types.push(event.type);
    }
    return types;
  }
  const types = await replay();
  assert.ok(types.includes('tool_finished'), JSON.stringify(types));
  assert.deepEqual(await replay(), types);
}

if (process.env.OW_PARITY_CLUSTER) {
  const service = await Harness.connect({
    url: process.env.OW_PARITY_CLUSTER,
    namespace: 'test',
    credentials: { tokenEnv: 'OW_PARITY_TOKEN' },
  });
  try {
    const session = await service.resume({
      serviceId: 'sdk-parity',
      namespace: 'test',
      sessionId: 's_parity',
      agent: 'test',
    });
    await application(session);
    console.log('PASS Cluster HTTP + PostgreSQL test worker');
  } finally {
    service.disconnect();
  }
} else {
  await fixture(
    ({ messages }) => (messages.at(-1).role === 'user' ? tool('app__probe', {}) : { content: 'Verified.' }),
    async ({ root, owner, baseUrl, connect }) => {
      let count = 0;
      const tools = {
        probe: {
          description: 'Check a fixture',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          execute: () => ({ count: ++count }),
        },
      };
      const name = 'worker',
        instructions = 'Call probe and confirm.';
      const host = await Harness.start({
        executable: process.cwd() + '/target/debug/openworker-harness',
        stateDir: root + '/managed',
        sandbox: 'off',
      });
      try {
        await host.setModelProvider({ name: 'Local', api: 'chat-completions', baseUrl });
        await host.registerTools({ namespace: 'app', tools });
        const agent = host.createAgent({
          name,
          instructions,
          defaultModel: { provider: 'Local', name: 'fixture' },
          tools: ['app.probe'],
          approvals: { mode: 'always' },
        });
        const session = await agent.newSession();
        await application(await agent.resumeSession(session.reference()));
        assert.equal(count, 1);
        console.log('PASS managed start');
      } finally {
        await host.shutdown();
      }
      const registration = await owner.registerAgent({
        name,
        instructions,
        model: 'fixture',
        tools,
        toolApprovals: true,
      });
      try {
        const session = await registration.agent.newSession();
        const client = await connect();
        const agent = await client.agent(session.reference().agent);
        await application(await agent.resumeSession(session.reference()));
        assert.equal(count, 2);
        client.disconnect();
        assert.equal((await session.snapshot()).session.id, session.id);
        console.log('PASS Standalone connect and independent disconnect');
      } finally {
        await registration.close();
      }
    },
  );
}
