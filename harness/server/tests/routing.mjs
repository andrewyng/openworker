import { Harness, selectVariation } from '../../typescript-sdk/dist/index.js';
import assert from 'node:assert/strict';
const connect = (tokenEnv) =>
  Harness.connect({ url: process.env.OW_SERVER_URL, namespace: 'default', credentials: { tokenEnv } });
const admin = await connect('OW_OBSERVE_TOKEN'),
  service = await connect('OW_APP_TOKEN');
try {
  const cfg = {
    family: 'sdk-routing',
    title: 'SDK routing',
    variation: 'Short',
    prompt: 'Reply with just the word short.',
    model: 'qwen3-coder-next',
  };
  await assert.rejects(service.saveVariation(cfg));
  const first = await admin.saveVariation(cfg, 'first');
  assert.equal((await admin.saveVariation(cfg, 'first')).id, first.id);
  const other = await admin.saveVariation(
    { ...cfg, variation: 'Long', prompt: 'Reply with two sentences about customer service.' },
    'second',
  );
  const { variations } = await service.variations(cfg.family);
  assert.deepEqual(
    variations.map((v) => v.pin),
    [first.id, other.id],
  );
  for (const key of ['admission-0', 'admission-2']) {
    const choices = variations.map((v) => ({ weight: 50, value: v.pin }));
    const agent = await service.agent(selectVariation(key, choices));
    const chat = await agent.newSession({ idempotencyKey: key });
    const ref = chat.reference();
    const run = await chat.send('Say hello');
    assert.equal((await run.result()).status, 'completed');
    assert.equal((await agent.newSession({ idempotencyKey: key })).id, chat.id);
    const changed = choices.map((v, i) => ({ ...v, weight: v.value === ref.agent ? 0 : 100 }));
    assert.notEqual(selectVariation(key, changed), ref.agent);
    assert.equal((await service.resume(ref)).reference().agent, ref.agent);
    console.log(key, ref.agent);
  }
} finally {
  admin.disconnect();
  service.disconnect();
}
