import assert from 'node:assert/strict';
import { Harness } from '../../typescript-sdk/dist/index.js';
const url = process.env.OW_SERVER_URL;
async function api(body, token = process.env.OW_OBSERVE_TOKEN, code = 200) {
  const res = await fetch(url + '/api/workspace', {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const value = await res.text();
  assert.equal(res.status, code, value.slice(0, 100));
  if (code === 200) return JSON.parse(value);
}
await api(undefined, process.env.OW_APP_TOKEN, 403);
const s = await Harness.connect({ url, namespace: 'default', credentials: { tokenEnv: 'OW_APP_TOKEN' } });
const config = {
  action: 'save',
  title: 'Billing desk',
  family: 'billing-desk',
  model: 'qwen3-coder-next',
  prompt:
    'Use list_charges first, then get_refund_policy, then open_case. Reply briefly with the exact case ID from the tool. Never guarantee a refund.',
  variation: 'Initial',
  description: 'Verify and open a case',
  tools: ['list_charges', 'get_refund_policy', 'open_case'],
  rules: ['Redact card numbers'],
  skills: ['Tone guide'],
};
try {
  const data = await api(config);
  const group = data.agents.find((a) => a.id === config.family);
  assert.equal(group.variants.length, 1);
  await api(config, undefined, 400);
  await api({ ...config, tools: ['bad'], variation: 'Unsafe' }, undefined, 400);
  const a = await s.agent(config.family);
  const chat = await a.newSession();
  const run = await chat.send(
    'Check my duplicate payment for EX-41. My test card is 4111 1111 1111 1111. Please open a billing case and give me its ID.',
  );
  const result = await run.result();
  console.log(result.status, result.finalOutput, result.effects);
  assert.equal(result.status, 'completed');
  assert.match(result.finalOutput, /B-[0-9A-F]{6}/);
  assert.ok(result.effects.some((e) => e.action === 'redacted'));
  assert.ok(result.effects.some((e) => e.tool === 'open_case'));
  const next = await api({
    ...config,
    variation: 'Compare',
    tools: [],
    prompt: 'Only ask for the invoice ID.',
  });
  const pin = next.agents.find((v) => v.id === config.family).variants[1].pin;
  await api({ action: 'default', family: config.family, pin, expected: chat.reference().agent });
  assert.equal((await a.newSession()).reference().agent, pin);
  assert.equal((await s.resume(chat.reference())).reference().agent, chat.reference().agent);
  console.log('Promotion and original pin passed');
} finally {
  s.disconnect();
}
