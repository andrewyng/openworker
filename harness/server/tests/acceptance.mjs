// Run against an isolated installed package. Supply PREVIOUS_SERVER_BIN for a real catalog upgrade.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, readdir, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const binary = resolve(process.env.SERVER_BIN);
const base = await mkdtemp(join(tmpdir(), 'server-check-')),
  data = join(base, 'state'),
  snapshot = join(base, 'snapshot'),
  restored = join(base, 'restored');
const creds = {
  OW_APP_TOKEN: randomUUID(),
  OW_MODEL_KEY: randomUUID(),
  OW_OBSERVE_TOKEN: randomUUID(),
  OW_OBSERVE_INGEST_TOKEN: randomUUID(),
};
const calls = [];
const provider = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  assert.equal(req.headers.authorization, 'Bearer ' + creds.OW_MODEL_KEY);
  calls.push(JSON.parse(body));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(
    'data: ' +
      JSON.stringify({
        id: 'fixture',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Checked' }, finish_reason: 'stop' }],
      }) +
      '\n\ndata: [DONE]\n\n',
  );
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
const env = {
  ...creds,
  PATH: process.env.PATH,
  HOME: base,
  OW_MODEL_URL: 'http://127.0.0.1:' + provider.address().port + '/v1',
  OW_MODEL: 'test',
};
let child, url, client;
async function boot(bin, path) {
  child = spawn(bin, ['--state-dir', path, '--capture-content'], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [s] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    once(child, 'exit').then(() => ['']),
  ]);
  assert.ok(s.startsWith('Server '), 'Could not start server');
  url = s.split(' ')[1];
  const { Harness } = await import(process.env.INSTALLED_SDK || '../../typescript-sdk/dist/index.js');
  client = await Harness.connect({
    url,
    namespace: 'default',
    credentials: { getToken: async () => creds.OW_APP_TOKEN },
  });
}
async function stop() {
  client?.disconnect();
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
}
async function api(route, body) {
  const r = await fetch(url + '/api/' + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + creds.OW_OBSERVE_TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(r.status, 200, route);
  return r.json();
}
function transfer(from, to, op, ok = true) {
  const x = spawnSync(binary, ['--state-dir', from, op, to], { env, encoding: 'utf8' });
  if (ok) assert.equal(x.status, 0, x.stderr);
  else assert.notEqual(x.status, 0);
}
async function noSecrets(dir) {
  for (const f of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, f.name);
    if (f.isDirectory()) await noSecrets(path);
    else if (f.isFile()) {
      const bytes = await readFile(path);
      for (const secret of [...Object.values(creds), '4111 1111 1111 1111'])
        assert.ok(!bytes.includes(secret), 'Sensitive fixture persisted in ' + f.name);
    }
  }
}
try {
  await boot(process.env.PREVIOUS_SERVER_BIN || binary, data);
  const app = 'support-assistant';
  const original = await (await client.agent(app)).newSession();
  const ref = original.reference();
  const first = await (await original.send('Remember sample 325.')).result();
  assert.equal(first.status, 'completed');
  const save = (kind, data) => api('save', { app, kind, name: 'Test', data });
  const dataset = await save('test_set', {
    cases: [{ name: 'A', input: 'Hello', reply: 'Checked', expected: 'Checked' }],
  });
  const rubric = await save('rubric', { checks: [{ name: 'OK', type: 'Text contains', text: 'Checked' }] });
  await stop();
  await boot(binary, data);
  const old = await client.resume(ref);
  assert.equal((await (await old.send('What sample?')).result()).status, 'completed');
  assert.ok(JSON.stringify(calls.at(-1)).includes('325'));
  const def = {
    action: 'save',
    family: app,
    title: 'Support assistant',
    variation: 'Tagged',
    description: 'test',
    prompt: 'Check this request',
    model: 'test',
    tools: ['list_charges'],
    rules: ['Redact card numbers'],
    skills: [],
  };
  const saved = await api('workspace', def);
  const pin = saved.agents[0].variants.at(-1).pin;
  const chat = await (await client.agent(pin)).newSession({ tag: 'billing' });
  assert.equal((await (await chat.send('Please verify 4111 1111 1111 1111')).result()).status, 'completed');
  assert.ok(JSON.stringify(calls.at(-1)).includes('[CARD]'));
  await api('experiment', {
    app,
    test_set: dataset,
    rubric,
    name: 'Scheduled',
    versions: ['Tagged'],
    expectedPins: [pin],
    execute: true,
    schedule: { at: Date.now() + 3500, minutes: 60, authorized: true },
  });
  await api('workspace', { ...def, base: pin, prompt: 'Changed instructions for next time' });
  transfer(data, snapshot, '--backup-to', false);
  await stop();
  await sleep(3700);
  await boot(binary, data);
  const lib = () => api('library?app=' + app);
  for (let i = 0; i < 180 && !(await lib()).runs[0]?.summary; i++) await sleep(250);
  const result = await lib();
  assert.equal(result.runs[0]?.summary?.passed, 1);
  assert.equal(result.runs[0].config.pins[0], pin);
  assert.ok(!JSON.stringify(calls.at(-1)).includes('Changed instructions'));
  assert.equal(calls.length, 4);
  assert.equal((await api('sessions?app=' + app)).sessions.find((x) => x.id === chat.id).tag, 'billing');
  await stop();
  transfer(data, snapshot, '--backup-to');
  await noSecrets(snapshot);
  transfer(restored, snapshot, '--restore-from');
  transfer(restored, snapshot, '--restore-from', false);
  await boot(binary, restored);
  assert.equal((await lib()).schedules[0].status, 'paused');
  assert.equal((await lib()).runs.length, 1);
  const resumed = await client.resume(ref);
  assert.equal((await (await resumed.send('Check the stored sample.')).result()).status, 'completed');
  assert.ok(JSON.stringify(calls.at(-1)).includes('325'));
  await stop();
  await appendFile(join(snapshot, 'service.sqlite'), 'tampered');
  transfer(join(base, 'corrupt'), snapshot, '--restore-from', false);
  console.log(
    'Passed upgrade, tagged SDK turn, redaction, frozen scheduled replay across restart, offline backup, credential scan, restore, transcript continuity and corruption rejection.',
  );
} finally {
  await stop();
  provider.closeAllConnections();
  provider.close();
  await rm(base, { recursive: true, force: true });
}
