import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, cp, writeFile, readFile, appendFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { loadProject } from '../../typescript-sdk/dist/index.js';
const base = await mkdtemp(join(tmpdir(), 'ow-project-')),
  dir = join(base, 'project');
const bin = resolve(process.env.SERVER_BIN || 'target/debug/openworker-server');
const cmd = (args, fail = false, extra = {}) => {
  const res = spawnSync(bin, ['project', ...args], {
    env: { ...env, ...extra },
    encoding: 'utf8',
    timeout: 15000,
  });
  if (fail) {
    assert.notEqual(res.status, 0);
    return JSON.parse(res.stderr).error.message;
  }
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
};
const env = { PATH: process.env.PATH, HOME: base, OW_MODEL: 'qwen3-coder-next' };
let server;
try {
  await cp('tests/project', dir, { recursive: true });
  const bindings = join(base, 'bindings.json'),
    keys = join(base, 'keys'),
    root = join(base, 'activated'),
    secret = join(keys, 'signing.pk8'),
    pk = join(keys, 'verify.pub');
  const mapping = {
    models: { 'support-model': { provider: 'Local', name: env.OW_MODEL } },
    tools: ['billing.list_charges', 'billing.get_refund_policy', 'billing.open_case'],
    revision: 'billing-v1',
  };
  await writeFile(bindings, JSON.stringify(mapping));
  cmd(['keygen', keys]);
  const artifact = join(base, 'A.owp');
  cmd(['pack', dir, bindings, secret, artifact]);
  assert.equal(cmd(['verify', artifact, bindings, pk]).verified, true);
  const a = cmd(['activate', artifact, bindings, pk, root]);
  const read = async () => (await loadProject(root, mapping)).agent('support-assistant', 'case-first').name;
  const first = await read();
  await mkdir(join(root, 'releases', '.interrupted'));
  const changed = join(dir, 'agents/support-assistant.json');
  const update = async (file, changes) =>
    writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), ...changes }));
  await update(changed, { instructions: 'Handle a new policy.' });
  const b = join(base, 'B.owp');
  cmd(['pack', dir, bindings, secret, b]);
  await update(bindings, { revision: 'new-contract' });
  assert.match(cmd(['activate', b, bindings, pk, root], true), /mismatch/);
  await writeFile(bindings, JSON.stringify(mapping));
  assert.equal(await read(), first);
  const second = cmd(['activate', b, bindings, pk, root]);
  assert.notEqual(first, await read());
  assert.equal(second.previous, a.active);
  assert.equal(cmd(['rollback', bindings, pk, root]).active, a.active);
  assert.equal(await read(), first);
  await appendFile(b, 'tampered');
  assert.match(cmd(['activate', b, bindings, pk, root], true), /Signature/);
  assert.equal(await read(), first);
  console.log(
    'Signed package, binding check, interrupted staging, activation, rollback and tamper rejection passed',
  );
  const app = 'local.beacon-support--support-assistant';
  const quality = join(dir, 'quality');
  for (const name of ['evaluations', 'datasets', 'evaluators'])
    await mkdir(join(quality, name), { recursive: true });
  const save = (file, content) => writeFile(join(quality, file), JSON.stringify(content));
  await save('index.json', { format: 'openworker.quality/v1', evaluations: ['charge'] });
  await save('datasets/sample.json', {
    id: 'sample',
    name: 'Sample',
    cases: 'sample.jsonl',
    origin: 'synthetic',
  });
  await save('datasets/sample.jsonl', {
    id: 'test',
    name: 'Duplicate',
    input: 'Double charge',
    expected: 'Verified',
  });
  await save('evaluators/policy.json', {
    id: 'policy',
    name: 'Policy',
    checks: [{ type: 'Text contains', text: 'verified', name: 'Verified' }],
  });
  const ev = {
    id: 'charge',
    name: 'Check payment',
    purpose: 'Investigate duplicate charges',
    why: 'Avoid duplicate payments',
    owner: 'Billing',
    agent: 'support-assistant',
    variation: 'original',
    dataset: 'sample',
    evaluator: 'policy',
    minimumPassRate: 95,
    schedule: null,
    reason: 'Before rollout',
  };
  await save('evaluations/charge.json', ev);
  assert.equal(cmd(['validate', dir]).evaluations, 1);
  server = spawn(bin, ['--state-dir', join(base, 'state')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  for await (const line of createInterface({ input: server.stdout })) {
    if (line.startsWith('Server ')) env.OW_SERVER_URL = line.split(' ')[1];
    if (line.startsWith('App bearer')) env.OW_APP_TOKEN = line.split(' ')[2];
    if (line.startsWith('Observe ')) {
      env.OW_OBSERVE_TOKEN = line.split('#')[1];
      break;
    }
  }
  const list = () => cmd(['list', app]);
  const plan = () => cmd(['plan', dir]);
  const apply = (p) => cmd(['apply', dir, p.plan]);
  cmd(['plan', dir], true, { OW_OBSERVE_TOKEN: env.OW_APP_TOKEN });
  const pending = plan();
  assert.equal(list().evaluations.length, 0);
  await save('evaluations/charge.json', { ...ev, purpose: 'Check updated policy' });
  assert.match(cmd(['apply', dir, pending.plan], true), /Stale plan/);
  assert.equal(list().evaluations.length, 0);
  apply(plan());
  apply(plan());
  assert.ok(plan().changes.every((v) => !v.changed));
  assert.equal(list().evaluations[0].rev, 1);
  assert.deepEqual(list().history, []);
  assert.deepEqual(list().schedules, []);
  const schedule = { authorized: false, minutes: 1440, at: Date.now() + 86400000 };
  const propose = () =>
    fetch(env.OW_SERVER_URL + '/api/experiment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.OW_OBSERVE_TOKEN },
      body: JSON.stringify({ app, evaluation: { id: 'charge', rev: 1 }, schedule, execute: true }),
    });
  assert.equal((await propose()).status, 400);
  assert.deepEqual(list().schedules, []);
  schedule.authorized = true;
  assert.equal((await propose()).status, 200);
  assert.equal(list().schedules[0].config.evaluation.rev, 1);
  await save('evaluations/charge.json', ev);
  const diff = plan();
  assert.deepEqual(
    diff.changes.map((x) => x.changed),
    [false, false, true],
  );
  assert.deepEqual(diff.changes.at(-1).fields, ['purpose']);
  apply(diff);
  assert.equal(list().schedules[0].config.evaluation.rev, 1);
  assert.equal(list().history.length, 0);
  assert.equal(list().evaluations[0].rev, 2);
  assert.match(cmd(['run', app, 'charge', '1', '--execute'], true), /changed/);
  assert.match(cmd(['run', app, 'charge', '2'], true), /execute/);
  await save('evaluations/charge.json', { ...ev, dataset: '../escape' });
  cmd(['validate', dir], true);
  await save('index.json', { format: 'openworker.quality/v1', evaluations: [] });
  apply(plan());
  assert.equal(list().evaluations.length, 1);
  console.log(
    'Plan, operator authorization, stale writes, repeat apply, source revisions, path rejection and omission passed',
  );
} finally {
  if (server && server.exitCode === null) {
    const closed = once(server, 'exit');
    server.kill();
    await closed;
  }
  await rm(base, { recursive: true, force: true });
}
