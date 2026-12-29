// Run from harness/ after building the server and TypeScript SDK. No inference.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  mkdtemp,
  mkdir,
  cp,
  readFile,
  writeFile,
  appendFile,
  rm,
  symlink,
  readdir,
} from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { loadProject } from '../../typescript-sdk/dist/index.js';
const base = await mkdtemp(join(tmpdir(), 'ow-workspaces-')),
  checkout = join(base, 'checkout'),
  dir = join(checkout, 'openworker'),
  data = join(base, 'data'),
  state = join(base, 'state'),
  bin = resolve('target/debug/openworker-server');
const save = (file, v) => writeFile(file, JSON.stringify(v)),
  read = async (file) => JSON.parse(await readFile(file, 'utf8'));
const slot = 'beacon-support--support-assistant',
  workspace = join(base, 'workspace.json'),
  m = join(dir, 'project.json');
let server, url, operator, appToken;
async function start(cwd = base, flags = ['--workspace', workspace]) {
  server = spawn(bin, ['--state-dir', state, '--capture-content', '--allow-dir', data, ...flags], {
    cwd,
    env: { HOME: base, PATH: process.env.PATH, OW_MODEL: 'test-model' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  operator = null;
  for await (const line of createInterface({ input: server.stdout })) {
    if (line.startsWith('Server ')) url = line.split(' ')[1];
    if (line.startsWith('App bearer')) appToken = line.split(' ')[2];
    if (line.startsWith('Observe ')) {
      operator = line.split('#')[1];
      break;
    }
  }
  assert.ok(operator);
}
async function stop() {
  if (server && server.exitCode === null && !server.signalCode) {
    const closed = once(server, 'exit');
    server.kill();
    await closed;
  }
}
async function api(path, body, fail = false, token = operator) {
  const res = await fetch(url + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  });
  const value = await res.json().catch(() => ({}));
  if (fail) {
    assert.ok(res.status >= 400, path + ' expected rejection');
    return value.error;
  }
  assert.equal(res.status, 200, value.error || path);
  return value;
}
const list = async () => (await api('workspace')).agents.find((a) => a.id === slot).variants;
const variant = async (name) => (await list()).find((v) => v.name === name);
async function create(name, modify = false, extra = '') {
  const v = await variant('Case first');
  await api('variations', {
    action: 'create',
    pin: v.pin,
    modify,
    config: {
      title: 'Support assistant',
      variation: name,
      description: 'Try the billing policy',
      prompt: v.prompt + extra,
      model: v.model,
      tools: v.tools,
      rules: [],
      skills: [],
    },
  });
  return variant(name);
}
try {
  await cp('tests/project', dir, { recursive: true });
  await mkdir(data);
  await start(checkout, []);
  assert.equal((await api('projects')).items[0].id, 'beacon-support');
  await api('projects', undefined, true, appToken);
  await api('sources', { action: 'preview' }, true, appToken);
  const orig = await variant('Case first');
  const duplicate = await create('Same behavior');
  assert.equal(duplicate.duplicate, orig.pin);
  await api('variations', { pin: duplicate.pin, action: 'merge', target: orig.pin });
  assert.ok(!(await variant('Same behavior')));
  const same = await create('Keep this');
  await api('variations', { action: 'keep', pin: same.pin });
  assert.ok(!(await variant('Keep this')).duplicate);
  const mod = await create('Edited', true, ' Review the policy.');
  const edited = join(dir, 'variations', 'case-first.json');
  const cfg = await read(edited);
  await save(edited, { ...cfg, appendInstructions: 'Check the policy before escalating.' });
  const plan = await api('projects', { action: 'plan', path: dir });
  assert.ok(plan.changes.some((x) => x.diff));
  await save(edited, { ...cfg, appendInstructions: 'Review refund policy first.' });
  await api('projects', { action: 'apply', path: dir, plan: plan.plan }, true);
  assert.equal((await variant('Case first')).pin, orig.pin);
  const newer = await api('projects', { action: 'plan', path: dir });
  await api('projects', { action: 'apply', path: dir, plan: newer.plan });
  assert.equal((await variant('Edited')).conflict, (await variant('Case first')).pin);
  await api('variations', { action: 'accept', pin: mod.pin, target: orig.pin }, true);
  await api('variations', { action: 'keep', pin: mod.pin });
  const draft = await create('Exported', false, ' Verify both payments.');
  const spec = { pin: draft.pin, action: 'preview', id: 'exported', cleanup: true };
  await api('variations', { ...spec, id: '../escape' }, true);
  const preview = await api('variations', spec);
  assert.ok(!(await read(m)).variations.includes('exported'));
  const raw = await readFile(m, 'utf8');
  await appendFile(m, ' ');
  await api('variations', { ...spec, action: 'export', plan: preview.plan }, true);
  await writeFile(m, raw);
  await api('variations', { ...spec, action: 'export', plan: preview.plan });
  assert.equal((await variant('Exported')).managed, true);
  const project = await loadProject(dir, {
    models: { 'support-model': { name: 'test-model', provider: 'Local' } },
    tools: orig.tools.map((t) => 'billing.' + t),
  });
  assert.equal(project.agent('support-assistant', 'exported').instructions, draft.prompt);
  const other = await create('Local alternative', true, ' Inspect the case ID.');
  const update = { action: 'preview', id: 'case-first', pin: other.pin, cleanup: true };
  const edit = await api('variations', update);
  await api('variations', { ...update, action: 'export', plan: edit.plan });
  assert.equal((await variant('Case first')).prompt, other.prompt);
  const manifest = await read(m);
  await save(m, { ...manifest, variations: ['case-first'] });
  const deletion = await api('projects', { action: 'plan', path: dir });
  assert.ok(deletion.changes.some((x) => x.kind === 'archive'));
  await api('projects', { action: 'apply', path: dir, plan: deletion.plan });
  assert.ok(!(await variant('Exported')));
  await save(m, manifest);
  const restore = await api('projects', { action: 'plan', path: dir });
  await api('projects', { action: 'apply', path: dir, plan: restore.plan });
  assert.ok(await variant('Exported'));
  console.log(
    'Discovery, authorization, duplicate, conflict, export, stale source, archive and restore passed',
  );
  await stop();
  const second = join(data, 'copy');
  await cp(dir, second, { recursive: true });
  await save(workspace, { projects: [{ path: 'checkout/openworker' }, { path: 'data/copy' }] });
  await start();
  const relink = await api('projects', { action: 'plan', path: second });
  assert.ok(relink.relink);
  await api('projects', { action: 'apply', path: second, plan: relink.plan }, true);
  await api('projects', { action: 'apply', path: second, plan: relink.plan, relink: true });
  assert.ok((await variant('Keep this')).pin === same.pin);
  await save(workspace, { projects: [{ path: 'data/copy' }] });
  console.log('Restart and explicit relink passed');
  const source = join(data, 'test.jsonl');
  const entry = {
    id: 'q1',
    input: 'My email is someone@example.com',
    output: 'Checking now',
    tools: [{ name: 'inspect', input: { token: 'sensitive' }, output: 'done' }],
  };
  await save(source, entry);
  const spec2 = { family: slot, kind: 'jsonl', path: source, redact: true, watch: !!process.env.TEST_WATCH };
  const ingest = (action, v = {}, fail = false) => api('sources', { ...spec2, action, ...v }, fail);
  await ingest('preview', { path: join(dir, 'untrusted.jsonl') }, true);
  await symlink(source, join(data, 'link.jsonl'));
  await ingest('preview', { path: state }, true);
  const peek = await ingest('inspect');
  assert.ok(!JSON.stringify(peek).includes('someone@example.com'));
  assert.ok(!JSON.stringify(peek).includes('sensitive'));
  assert.equal(peek.items[0].steps.length, 2);
  assert.equal((await api('projects')).sources.length, 0);
  await appendFile(source, '\nBAD\n');
  await ingest('commit', { stamp: peek.stamp }, true);
  const fresh = await ingest('preview');
  assert.equal(fresh.invalid, 1);
  const saved = await ingest('commit', { stamp: fresh.stamp });
  assert.equal((await ingest('preview')).duplicates, 1);
  const sessions = async () => api('sessions?app=' + saved.app);
  assert.equal((await sessions()).sessions.length, 1);
  assert.equal((await sessions()).versions.length, 0);
  const one = await api('session?app=' + saved.app + '&sid=' + (await sessions()).sessions[0].id);
  assert.equal(one.case.tools.length, 1);
  assert.equal((await ingest('convert')).items.length, 1);
  if (process.env.TEST_WATCH) {
    await appendFile(source, JSON.stringify({ ...entry, id: 'q2' }));
    for (let i = 0; i < 40 && (await sessions()).sessions.length < 2; i++) await delay(1000);
    assert.equal((await sessions()).sessions.length, 2);
    console.log('Watch picked up an appended record');
  }
  if (process.env.TEST_RECORDING) {
    const file = join(data, 'agent.sqlite');
    await cp(process.env.TEST_RECORDING, file);
    const originalFiles=await readdir(data);
    const originalBytes=await readFile(file);
    const payload = { kind: 'openworker', path: file, watch: false };
    const preview = await ingest('preview', payload);
    assert.equal(preview.found, 1);
    assert.ok(preview.sample.steps.some((s) => s.tool));
    await ingest('commit', { ...payload, stamp: preview.stamp });
    assert.equal((await ingest('preview', payload)).duplicates, 1);
    assert.deepEqual(await readdir(data),originalFiles);
    assert.deepEqual(await readFile(file),originalBytes);
    console.log('One real SDK recording imported with tool spans and no sidecar writes');
  }
  await stop();
  await start();
  assert.ok((await sessions()).sessions.length);
  console.log(
    'Preview without writes, redaction, bad records, idempotent import, conversion, scoped evidence, restart passed',
  );
} finally {
  await stop();
  await rm(base, { recursive: true, force: true });
}
