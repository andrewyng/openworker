// A tool registered with a server returns an image. No server and no engine:
// the service is a stand-in that hands out one tool call and keeps the answer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerAgent } from '../src/registration.mjs';

const marker = Symbol.for('openworker.toolImageResult');
const picture = { mimeType: 'image/png', base64: 'iVBORw0KGgo=' };

async function run(output, features = {}) {
  const posted = [];
  let handed = false;
  let finished;
  const done = new Promise((resolve) => (finished = resolve));
  const service = {
    capabilities: { features: { applicationCallbacks: true, toolImages: true, ...features } },
    agent: async () => ({}),
    async json(method, path, body) {
      posted.push({ path, body });
      if (path === '/v1/registrations') return { pin: 'look@1', key: 'k' };
      if (path === '/v1/callbacks/result') finished();
      if (path === '/v1/callbacks/poll' && !handed) {
        handed = true;
        return {
          id: 'call-1',
          expires: Date.now() + 10_000,
          request: { kind: 'tool', tool: 'look', arguments: {}, sessionId: 's', turnId: 't', callId: 'c' },
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {};
    },
  };
  const registered = await registerAgent(service, {
    name: 'look',
    model: 'm',
    instructions: 'Look.',
    tools: {
      look: { description: 'Look at the screen.', inputSchema: { type: 'object' }, execute: async () => output },
    },
  });
  await done;
  await registered.close();
  return posted.find((p) => p.path === '/v1/callbacks/result').body.result;
}

test('an image result travels beside the output, not inside it', async () => {
  const result = await run({ [marker]: true, data: { seen: 'a window' }, image: picture });
  assert.deepEqual(result.output, { seen: 'a window' });
  assert.deepEqual(result.images, [{ mime_type: 'image/png', base64: 'iVBORw0KGgo=' }]);
  assert.equal(result.ok, true);
  assert.ok(!JSON.stringify(result.output).includes(picture.base64));
});

test('ordinary data shaped like an image result is passed on unchanged', async () => {
  const data = { data: { seen: 'a window' }, image: picture };
  const result = await run(data);
  assert.deepEqual(result.output, data);
  assert.equal(result.images, undefined);
});

test('a server without image support gets a failed call, never a dropped image', async () => {
  const result = await run({ [marker]: true, data: {}, image: picture }, { toolImages: false });
  assert.deepEqual(result, { ok: false });
});
