// Run after building the server and TypeScript SDK. Uses synthetic input and a loopback model.
import { Harness } from '../../typescript-sdk/dist/index.js';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
const binary =
  process.env.SERVER_BIN || fileURLToPath(new URL('../../target/debug/openworker-server', import.meta.url));
const app = randomUUID(),
  admin = randomUUID(),
  ingest = randomUUID();
const dir = await mkdtemp(join(tmpdir(), 'ow-recovery-'));
const config = join(dir, 'seed.json');
let child, client, url;
const calls = [];
const provider = createServer(async (req, res) => {
  let b = '';
  for await (const chunk of req) b += chunk;
  const v = JSON.parse(b);
  calls.push(v);
  if (v.messages.at(-1).content.includes('HOLD')) return;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (v) => res.write('data: ' + JSON.stringify(v) + '\n\n');
  emit({
    id: 'mock',
    choices: [
      { index: 0, delta: { role: 'assistant', content: 'Checked ' + v.model }, finish_reason: 'stop' },
    ],
  });
  emit({ id: 'mock', choices: [], usage: { prompt_tokens: 24, completion_tokens: 5, total_tokens: 29 } });
  res.end('data: [DONE]\n\n');
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
async function stop() {
  client?.disconnect();
  if (child?.exitCode === null && child.signalCode === null) {
    const done = once(child, 'exit');
    child.kill('SIGKILL');
    await done;
  }
}
async function start(revision, capture = true) {
  await stop();
  await writeFile(
    config,
    JSON.stringify({
      revision,
      model: 'test-' + revision,
      endpoint: 'http://127.0.0.1:' + provider.address().port + '/v1',
      instructions: 'Help ' + revision,
      require_approval: revision === 1,
    }),
  );
  child = spawn(binary, ['--state-dir', dir, '--config', config, ...(capture ? ['--capture-content'] : [])], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      OW_APP_TOKEN: app,
      OW_OBSERVE_TOKEN: admin,
      OW_OBSERVE_INGEST_TOKEN: ingest,
      OW_MODEL_KEY: 'local-fixture',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [line] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    once(child, 'exit').then(() => [null]),
  ]);
  assert.ok(line?.startsWith('Server '), 'Server startup failed');
  url = line.split(' ')[1];
  client = await Harness.connect({ url, namespace: 'default', credentials: { getToken: async () => app } });
  return client.agent('support-assistant');
}
async function until(check) {
  for (let i = 0; i < 900; i++) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw Error('timeout');
}
async function api(path, token = admin) {
  return fetch(url + path, {
    headers: { authorization: 'Bearer ' + token, 'x-openworker-namespace': 'default' },
  });
}
const conflict = (e) => e.status === 409;
function decision(a, response = 'once') {
  return {
    kind: 'response',
    interaction_id: a.id,
    response,
    binding: Object.fromEntries(
      ['bundle_digest', 'schema_digest', 'policy_digest', 'resource_policy_digest'].map((k) => [k, a[k]]),
    ),
  };
}
try {
  const a = await start(1);
  assert.equal((await api('/v1/capabilities', admin)).status, 200);
  assert.equal((await api('/v1/capabilities', ingest)).status, 401);
  for (const token of [app, ingest]) assert.equal((await api('/api/workspace', token)).status, 403);
  for (const token of [app, ingest]) assert.equal((await api('/api/sessions', token)).status, 401);
  const key = { idempotencyKey: randomUUID() };
  const collision = await fetch(url + '/v1/traces', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ingest, 'content-type': 'application/json' },
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'support-assistant' } }] },
          scopeSpans: [],
        },
      ],
    }),
  });
  assert.equal(collision.status, 400);
  // Force failure after session allocation, immediately before the receipt write.
  const sql = (stmt) =>
    execFileSync(
      'python3',
      [
        '-c',
        'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]);print(c.execute(sys.argv[2]).fetchall());c.commit()',
        join(dir, 'service.sqlite'),
        stmt,
      ],
      { encoding: 'utf8' },
    ).trim();
  sql(
    "CREATE TRIGGER fault BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'simulated receipt failure'); END",
  );
  await assert.rejects(a.newSession(key));
  assert.equal(sql('SELECT count(*) FROM sessions'), '[(0,)]');
  sql('DROP TRIGGER fault');
  const original = await a.newSession(key);
  const ref = original.reference();
  const second = await start(1);
  let chat = await second.newSession(key);
  assert.deepEqual(chat.reference(), ref);
  await assert.rejects(second.newSession({ ...key, environmentId: 'local' }), conflict);
  const turnKey = { idempotencyKey: randomUUID() };
  const turn = await chat.send('Check my payment', turnKey);
  const pending = await turn.result();
  assert.equal(pending.status, 'interrupted');
  const approval = pending.interruptions[0];
  let cursor = 0;
  for await (const e of client.events(chat.id)) {
    if (e.type === 'approval_requested') {
      assert.equal(e.data.id, approval.id);
      cursor = e.event_id;
      break;
    }
  }
  assert.ok(cursor > 0);
  assert.equal(calls.length, 0);
  await start(2);
  chat = await client.resume(ref);
  const resumed = await chat.resumeRun(turn.submissionId);
  assert.deepEqual(await resumed.result(), pending);
  assert.equal((await chat.send('Check my payment', turnKey)).id, turn.id);
  await assert.rejects(chat.send('different input', turnKey), conflict);
  const bad = decision(approval);
  bad.binding.policy_digest = 'stale';
  await assert.rejects(chat.control(turn.id, bad), conflict);
  const ack = { idempotencyKey: randomUUID() };
  const accepted = await chat.control(turn.id, decision(approval), ack);
  assert.deepEqual(await chat.control(turn.id, decision(approval), ack), accepted);
  assert.deepEqual(await chat.controlReceipt(ack.idempotencyKey), accepted);
  await assert.rejects(chat.control(turn.id, decision(approval, 'deny'), ack), conflict);
  await assert.rejects(chat.control(turn.id, decision(approval)), conflict);
  const events = [];
  for await (const { event: ev } of resumed.events({ after: cursor })) {
    assert.ok(ev.event_id > cursor);
    cursor = ev.event_id;
    events.push(ev.type);
  }
  assert.equal(events.filter((k) => k === 'interaction_resolved').length, 1);
  assert.equal(events.filter((k) => k === 'turn_completed').length, 1);
  const result = await resumed.result();
  assert.equal(result.finalOutput, 'Checked test-1');
  assert.equal(calls.length, 1);
  const detail = async () => (await api('/api/session?app=support-assistant&sid=' + ref.sessionId)).json();
  const trace = await until(async () => {
    const v = await detail();
    return v.steps?.length && v;
  });
  assert.equal(trace.steps.length, 1);
  assert.equal(trace.case.tokens, 29);
  assert.equal(trace.case.input, 'Check my payment');
  console.log(
    'Auth, create retry, reconnect at approval, immutable pin, once-only completion and trace passed',
  );
  const cancel = await chat.send('Cancel this request');
  await chat.control(cancel.id, { kind: 'cancel' });
  assert.equal((await cancel.result()).status, 'cancelled');
  const deny = await chat.send('Decline this request');
  await chat.control(deny.id, decision((await deny.result()).interruptions[0], 'deny'));
  assert.equal((await deny.result()).status, 'cancelled');
  assert.equal(calls.length, 1);
  const fresh = await (await client.agent('support-assistant')).newSession();
  const interrupted = await fresh.send('HOLD crash');
  await until(() => calls.length === 2);
  const freshRef = fresh.reference();
  await start(2, false);
  const recovered = await client.resume(freshRef);
  assert.equal((await (await recovered.resumeRun(interrupted.submissionId)).result()).status, 'failed');
  assert.equal(calls.length, 2);
  const running = await recovered.send('HOLD cancel');
  await until(() => calls.length === 3);
  await recovered.control(running.id, { kind: 'cancel' });
  assert.equal((await running.result()).status, 'cancelled');
  console.log('Cancel before and during execution, deny and failed in-flight recovery passed');
  const count = Number(process.env.REVISIONS || 3);
  for (let i = 2; i <= count; i++) {
    const handle = await start(i, false);
    const session = await handle.newSession();
    const response = await (await session.send('Private sample ' + i)).result();
    assert.equal(response.finalOutput, 'Checked test-' + i);
    const metadata = await until(async () => {
      const v = await (await api('/api/session?app=support-assistant&sid=' + session.id)).json();
      return v.steps?.length && v;
    });
    assert.ok(!JSON.stringify(metadata).includes('Private sample'));
    await session.close();
    await assert.rejects(session.send('closed'), conflict);
    if (i % 5 === 0) console.log('Tested revisions', i);
  }
  const old = await client.resume(ref);
  const last = await old.send('Follow up');
  await old.control(last.id, decision((await last.result()).interruptions[0]));
  assert.equal((await last.result()).finalOutput, 'Checked test-1');
  assert.ok(JSON.stringify(calls.at(-1).messages).includes('Check my payment'));
  assert.equal((await old.resumeRun(turn.submissionId)).id, turn.id);
  assert.equal(calls.length, count + 3);
  console.log(count, 'revisions, metadata privacy, close and oldest session reactivation passed');
} finally {
  await stop();
  provider.closeAllConnections();
  provider.close();
  await rm(dir, { recursive: true, force: true });
}
