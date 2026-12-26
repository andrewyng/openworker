// Many people at once on one server, each with their own screen.
// Every session has its own picture. A person's picture reaches the model only
// in that person's own run, only while that person's access is on, and one
// person turning access off changes nothing for the others.
// One real server, a model on loopback, one application that plays every helper.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Harness } from '../../typescript-sdk/dist/index.js';
import { registerAgent } from '../client/serve.mjs';

const exe = process.platform === 'win32' ? '.exe' : '';
const bin =
  process.env.SERVER_BIN || fileURLToPath(new URL('../../target/debug/openworker-server' + exe, import.meta.url));
const people = Number(process.env.LEASES_PEOPLE || 8);
const root = await mkdtemp(join(tmpdir(), 'ow-leases-many-'));
const token = randomUUID();
const header = Buffer.from('89504e470d0a1a0a', 'hex');
const symbol = Symbol.for('openworker.toolImageResult');

// One entry per person: a marker in what they ask, and a picture nobody else has.
const users = Array.from({ length: people }, (_, i) => ({
  marker: 'person-' + i + '-' + randomUUID(),
  base64: Buffer.concat([header, Buffer.from('screen of person ' + i + ' ' + randomUUID())]).toString('base64'),
  requests: [], // one entry per model request that followed a tool call: which pictures it carried
}));
const bySession = new Map();

let calls = 0;
const strays = [];
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  const user = users.find((u) => body.includes(u.marker));
  const carried = users.filter((u) => body.includes(u.base64)).map((u) => users.indexOf(u));
  const image = body.includes('"image_url"');
  const first = input.messages.at(-1).role === 'user' && !image;
  if (!user) strays.push('a request without a known person');
  else if (!first) user.requests.push({ carried, image });
  const name = input.tools?.[0]?.function.name;
  const delta = first
    ? { tool_calls: [{ index: 0, id: 'c' + ++calls, type: 'function', function: { name, arguments: '{}' } }] }
    : { content: 'Done' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(
    'data: ' +
      JSON.stringify({ id: 'r', choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] }) +
      '\n\n',
  );
  res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 12 } }) + '\n\n');
  res.end('data: [DONE]\n\n');
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');

const child = spawn(bin, ['--only-serve', '--headless', '--runtime-port', '0', '--state-dir', join(root, 'state')], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'inherit'],
  env: {
    HOME: root,
    USERPROFILE: root,
    SystemRoot: process.env.SystemRoot,
    OW_APP_TOKEN: token,
    OW_MODEL_URL: 'http://127.0.0.1:' + model.address().port + '/v1',
  },
});
let runtime;
for await (const line of createInterface({ input: child.stdout })) {
  const [role, address] = line.split(' ');
  if (role === 'Server') {
    runtime = new URL(address).origin;
    break;
  }
}
assert.ok(runtime, 'Server stopped before startup');
const service = await Harness.connect({ url: runtime, namespace: 'default', credentials: { getToken: async () => token } });

const events = [];
const refuse = new Set(); // session ids whose helper says no at the last moment
const reg = await registerAgent(service, {
  name: 'screen',
  model: 'sample-model',
  instructions: 'Look at the screen.',
  tools: {
    look: {
      description: 'Look at the screen.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_, ctx) => {
        const user = bySession.get(ctx.sessionId);
        assert.ok(user, 'a tool call for a session nobody has');
        return { [symbol]: true, data: { seen: 'a window' }, image: { mimeType: 'image/png', base64: user.base64 } };
      },
      lease: (event) => {
        events.push(event);
        return !refuse.has(event.sessionId);
      },
    },
  },
});
const on = (number) => ({ number, enabled: true, remainingSeconds: 600, status: { on: true } });
const off = (number) => ({ number, enabled: false });

// Everyone asks at the same moment. Returns, per person, what the model was sent
// after the tool call of this round.
async function round() {
  const before = users.map((u) => u.requests.length);
  const results = await Promise.all(
    users.map(async (u) => (await (await u.chat.send('Look at the screen, ' + u.marker)).result())),
  );
  results.forEach((r, i) => assert.equal(r.finalOutput, 'Done', 'person ' + i + ': ' + r.failure));
  return users.map((u, i) => {
    assert.equal(u.requests.length, before[i] + 1, 'person ' + i + ' got another number of model requests');
    return u.requests.at(-1);
  });
}
// A picture in the request is this person's own, and it is there exactly when expected.
function check(sent, expected, what) {
  sent.forEach((request, i) => {
    assert.deepEqual(request.carried, expected(i) ? [i] : [], what + ': person ' + i);
    assert.equal(request.image, expected(i), what + ': person ' + i);
  });
}
const started = Date.now();
try {
  for (const u of users) {
    u.chat = await reg.agent.newSession();
    bySession.set(u.chat.id, u);
  }

  // 1. Half the people gave access, half did not. All ask at once.
  await Promise.all(users.map((u, i) => (i % 2 ? undefined : reg.reportToolAccess('look', u.chat.id, on(1)))));
  check(await round(), (i) => i % 2 === 0, 'round 1');
  const asked = new Set(events.filter((e) => e.kind === 'imageCheck').map((e) => e.sessionId));
  users.forEach((u, i) => assert.equal(asked.has(u.chat.id), i % 2 === 0, 'asked about person ' + i));
  console.log('PASS ' + people + ' people at once: each run carried only its own picture, only with access');

  // 2. Everyone flips at the same moment: those who had access turn it off,
  //    the others turn it on. The next round is the mirror image.
  await Promise.all(users.map((u, i) => reg.reportToolAccess('look', u.chat.id, i % 2 ? on(1) : off(2))));
  check(await round(), (i) => i % 2 === 1, 'round 2');
  console.log('PASS everyone changed their mind at once, and every run followed its own person');

  // 3. One helper says no at the last moment. Only that person loses the picture.
  await Promise.all(users.map((u, i) => (i % 2 ? undefined : reg.reportToolAccess('look', u.chat.id, on(3)))));
  refuse.add(users[1].chat.id);
  check(await round(), (i) => i !== 1, 'round 3');
  refuse.delete(users[1].chat.id);
  console.log('PASS one person refusing at the last moment changed nothing for the others');

  // 4. One person stops their run while the others work. Only that person's access ends.
  const victim = users[0];
  const others = users.slice(1);
  const before = others.map((u) => u.requests.length);
  const running = others.map((u) => u.chat.send('Look at the screen, ' + u.marker));
  const stopped = await victim.chat.send('Look at the screen, ' + victim.marker);
  await victim.chat.control(stopped.id, { kind: 'cancel' }).catch(() => {});
  await stopped.result().catch(() => {});
  for (const run of running) assert.equal((await (await run).result()).finalOutput, 'Done');
  others.forEach((u, i) => assert.equal(u.requests.length, before[i] + 1));
  const revoked = events.filter((e) => e.kind === 'revoked').map((e) => e.sessionId);
  assert.ok(
    revoked.every((id) => id === victim.chat.id),
    'somebody else was told their access ended',
  );
  // Whether the stop arrived before the run ended is a matter of timing. If it
  // did, that person has no access now and the others still have theirs.
  const ended = revoked.length > 0;
  check(await round(), (i) => (i === 0 ? !ended : true), 'round 4');
  console.log('PASS one person stopping their run ' + (ended ? 'ended only their own access' : '(it had already finished) changed nothing'));

  // 5. No request reached the model without a known person, and no picture ever
  //    travelled in another person's request, in any round.
  assert.deepEqual(strays, []);
  users.forEach((u, i) => u.requests.forEach((r) => assert.ok(r.carried.every((c) => c === i))));
  console.log('PASS no picture in a request of another person, in ' + users.reduce((n, u) => n + u.requests.length, 0) + ' requests');

  // 6. The server keeps at most 256 access reports per application. Past that,
  //    a report for one more person is refused, the people already in keep
  //    theirs, and a place is free again as soon as somebody's access is off.
  const extra = [];
  let refused;
  for (let i = 0; i < 300 && !refused; i++) {
    const chat = await reg.agent.newSession();
    try {
      await reg.reportToolAccess('look', chat.id, on(1));
      extra.push(chat);
    } catch (error) {
      refused = { chat, error };
    }
  }
  assert.ok(refused, 'no limit was reached in 300 more sessions');
  // A person whose access is off holds no place: the stopped person's entry
  // was cleared to make room, so one more than 256 reports went in.
  assert.equal(extra.length + users.length - (ended ? 1 : 0), 256, 'the limit is not where the design says');
  await reg.reportToolAccess('look', extra[0].id, off(2));
  assert.equal(await reg.reportToolAccess('look', refused.chat.id, on(1)), true);
  check(await round(), (i) => (i === 0 ? !ended : true), 'round 6');
  console.log('PASS the 257th person is refused (' + refused.error.message + '), nobody already in is affected, and a place frees up');
  console.log('Took ' + Math.round((Date.now() - started) / 1000) + ' s');
} finally {
  await reg.close().catch(() => {});
  service.disconnect();
  child.kill();
  await once(child, 'exit').catch(() => {});
  model.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
