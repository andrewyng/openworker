// A leased tool registered with a server: the registration says so, the server's
// questions reach the tool's lease handler, and access reports go to the server.
// No server and no engine: the service is a stand-in that hands out requests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerAgent } from '../src/registration.mjs';

async function connect(lease, requests = [], features = {}) {
  const posted = [];
  const waiting = new Set(requests.map((_, i) => 'call-' + i));
  let finished;
  const done = new Promise((resolve) => (finished = resolve));
  if (!waiting.size) finished();
  const queue = requests.map((request, i) => ({ id: 'call-' + i, expires: Date.now() + 10_000, request }));
  const service = {
    capabilities: { features: { applicationCallbacks: true, toolLeases: true, ...features } },
    agent: async () => ({}),
    async json(method, path, body) {
      posted.push({ path, body });
      if (path === '/v1/registrations') return { pin: 'look@1', key: 'k' };
      if (path === '/v1/callbacks/access') return { accepted: body.access.number > 1 };
      if (path === '/v1/callbacks/result') {
        waiting.delete(body.call);
        if (!waiting.size) finished();
      }
      if (path === '/v1/callbacks/poll' && queue.length) return queue.shift();
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {};
    },
  };
  const tool = { description: 'Look at the screen.', inputSchema: { type: 'object' }, execute: async () => 'seen' };
  const registered = await registerAgent(service, {
    name: 'look',
    model: 'm',
    instructions: 'Look.',
    tools: { look: { ...tool, ...(lease && { lease }) }, plain: tool },
  });
  await done;
  const results = Object.fromEntries(
    posted.filter((p) => p.path === '/v1/callbacks/result').map((p) => [p.body.call, p.body.result]),
  );
  return { registered, posted, results };
}
const ask = (kind, extra = {}) => ({ kind, tool: 'look', sessionId: 's1', ...extra });

test('only a tool with a lease handler is registered as leased', async () => {
  const { registered, posted } = await connect(() => true);
  const tools = posted.find((p) => p.path === '/v1/registrations').body.registration.tools;
  assert.equal(tools.find((t) => t.name === 'look').leased, true);
  assert.equal('leased' in tools.find((t) => t.name === 'plain'), false);
  await registered.close();
});

test('a server without lease support refuses the registration', async () => {
  await assert.rejects(() => connect(() => true, [], { toolLeases: false }), /Update the server/);
});

test('sharing is still on only when the handler says exactly true', async () => {
  for (const [answer, allowed] of [
    [true, true],
    [false, false],
    [undefined, false],
    ['yes', false],
  ]) {
    const events = [];
    const { registered, results } = await connect(
      (event) => {
        events.push(event);
        return answer;
      },
      [ask('lease_check')],
    );
    assert.deepEqual(results['call-0'], { ok: true, allowed });
    assert.deepEqual(events, [{ kind: 'imageCheck', sessionId: 's1' }]);
    await registered.close();
  }
});

test('a handler that throws fails the question, which the server reads as no', async () => {
  const { registered, results } = await connect(() => {
    throw Error('helper gone');
  }, [ask('lease_check')]);
  assert.deepEqual(results['call-0'], { ok: false });
  await registered.close();
});

test('the end of a turn and a stop reach the handler', async () => {
  const events = [];
  const { registered, results } = await connect(
    (event) => void events.push(event),
    [
      ask('lease_notice', { notice: 'turnFinished', completed: true }),
      ask('lease_notice', { notice: 'revoked' }),
    ],
  );
  assert.deepEqual(results, { 'call-0': { ok: true }, 'call-1': { ok: true } });
  assert.deepEqual(
    events.sort((a, b) => a.kind.localeCompare(b.kind)),
    [
      { kind: 'revoked', sessionId: 's1' },
      { kind: 'turnFinished', sessionId: 's1', completed: true },
    ],
  );
  await registered.close();
});

test('a question about a tool with no lease handler is not answered as allowed', async () => {
  const { registered, results } = await connect(undefined, [ask('lease_check')]);
  assert.deepEqual(results['call-0'], { ok: false });
  await registered.close();
});

test('an access report carries only the known fields, and says whether it was taken', async () => {
  const { registered, posted } = await connect(() => true);
  const access = { number: 2, enabled: true, remainingSeconds: 600, status: { on: true }, extra: 'screen text' };
  assert.equal(await registered.reportToolAccess('look', 's1', access), true);
  assert.equal(await registered.reportToolAccess('look', 's1', { number: 1, enabled: false }), false);
  const sent = posted.filter((p) => p.path === '/v1/callbacks/access').map((p) => p.body);
  assert.deepEqual(sent[0], {
    owner: { pin: 'look@1', key: 'k' },
    tool: 'look',
    sessionId: 's1',
    access: {
      number: 2,
      enabled: true,
      remainingSeconds: 600,
      status: { on: true },
      consentCoversCalls: undefined,
      keepsImages: undefined,
      record: undefined,
    },
  });
  assert.equal(sent[1].access.remainingSeconds, 0);
  await assert.rejects(() => registered.reportToolAccess('plain', 's1', access), /Not a leased tool/);
  await registered.close();
});
