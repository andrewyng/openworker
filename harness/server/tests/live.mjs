// Opt-in, synthetic live check. Service credentials stay in the caller's environment.
import assert from 'node:assert/strict';
import { Harness } from '../../typescript-sdk/dist/index.js';
const s = await Harness.connect({
  url: process.env.OW_SERVER_URL,
  namespace: 'default',
  credentials: { tokenEnv: 'OW_APP_TOKEN' },
});
try {
  const agent = await s.agent('support-assistant');
  const chat = await agent.newSession();
  const task = await chat.send(
    'Support training exercise. I was charged twice for one invoice. In two sentences, explain what to check without guaranteeing a refund.',
  );
  const reply = await task.result();
  console.log(reply.status, reply.finalOutput?.slice(0, 450), reply.failure);
  assert.equal(reply.status, 'completed');
  const resumed = await s.resume(chat.reference());
  const next = await resumed.send('In five words, what problem did I report?');
  const follow = await next.result();
  console.log(follow.status, follow.finalOutput?.slice(0, 150), follow.failure);
  assert.equal(follow.status, 'completed');
  assert.match(follow.finalOutput, /twice|duplicate|double|two|extra/i);
} finally {
  s.disconnect();
}
