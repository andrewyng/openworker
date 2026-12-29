// Operate the installed native package in a clean directory, with no provider secrets or helper.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const binary = resolve(process.env.SERVER_BIN);
const launcher = resolve(process.env.SERVER_LAUNCHER);
const previous = process.env.PREVIOUS_SERVER_BIN || binary;
const env = {
  HOME: process.cwd(),
  USERPROFILE: process.cwd(),
  SystemRoot: process.env.SystemRoot,
  OW_OBSERVE_TOKEN: randomUUID(),
  OW_OBSERVE_INGEST_TOKEN: randomUUID(),
};
const run = (...args) => execFileSync(process.execPath, [launcher, ...args], { env, encoding: 'utf8' });
const rejected = (args, extra = {}) => {
  const proc = spawnSync(binary, args, { env: { ...env, ...extra }, timeout: 5000, encoding: 'utf8' });
  assert.equal(proc.status, 1, 'Expected rejection for ' + args[0]);
};
async function start(exe, args, fn) {
  const child = spawn(exe, args, { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, 'line'),
      exit.then(() => {
        throw Error('Server stopped before startup');
      }),
    ]);
    const origin = new URL(line.split(' ').find((s) => s.startsWith('http://'))).origin;
    const api = async (path, data, token = env.OW_OBSERVE_TOKEN, status = 200) => {
      const res = await fetch(origin + path, {
        method: data ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: data && JSON.stringify(data),
      });
      assert.equal(res.status, status, path);
      return status === 200 ? res.json() : null;
    };
    await fn(origin, api);
  } finally {
    child.kill('SIGINT');
    await exit;
    lines.close();
  }
}
const app = 'release-test';
const db = 'original.sqlite',
  destination = 'updated.sqlite';
const seed = async (_, api) => {
  const name = 'Saved check';
  const save = (kind, data) => api('/api/save', { kind, app, name, data });
  const test_set = await save('test_set', { cases: [{ input: 'Hello', expected: 'OK', reply: 'OK' }] });
  const rubric = await save('rubric', { checks: [{ name, type: 'Text contains', text: 'OK' }] });
  const job = await api('/api/experiment', { app, versions: [], test_set, rubric, name });
  for (let i = 0; i < 80; i++) {
    const r = await api('/api/run/' + job.id);
    if (r.state === 'completed') {
      assert.equal(r.result.summary.passed, 1);
      return;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw Error('Offline evaluation did not finish');
};
const verify = async (origin, api) => {
  const lib = await api('/api/library?app=' + app);
  assert.equal(lib.runs.length, 1);
  assert.equal(lib.docs.length, 2);
  assert.equal(lib.runs[0].summary.passed, 1);
  const root = await fetch(origin);
  assert.match(await root.text(), /perspectives.js/);
  await api('/api/v1/overview', null, env.OW_OBSERVE_INGEST_TOKEN, 401);
  await api('/v1/traces', {}, env.OW_OBSERVE_TOKEN, 401);
  await api('/api/experiment', { app, versions: ['x'], execute: true }, undefined, 400);
  const svc = JSON.parse(
    execFileSync(process.execPath, [launcher, 'quality', 'discover', '-'], {
      encoding: 'utf8',
      input: JSON.stringify({ app }),
      env: { ...env, OW_SERVER_URL: origin },
    }),
  );
  assert.equal(svc.execution, false);
};
rejected(['--mode', 'dev'], { OW_OBSERVE_EXECUTOR_URL: 'http://127.0.0.1:9999' });
rejected(['--recording', 'secret']);
rejected(['experiment', 'http://127.0.0.1:9999', 'file']);
await start(previous, ['--mode', 'dev', '--db', db], seed);
const digest = () => createHash('sha256').update(readFileSync(db)).digest('hex');
const before = digest();
run('migrate', db, destination);
rejected(['migrate', db, destination]);
await start(binary, ['--db', destination], verify);
assert.equal(digest(), before);
await start(previous, ['--mode', 'dev', '--db', db], verify);
await start(binary, [], async (origin, api) => {
  assert.equal((await api('/api/v1/overview')).prod, false);
  assert.ok(existsSync('.openworker/server/development.sqlite'));
  await seed(origin, api);
});
for (const dashboard of [false, true]) {
  await start(binary, ['--mode', 'prod', ...(dashboard ? ['--dashboard'] : [])], async (origin, api) => {
    assert.equal((await fetch(origin)).status, dashboard ? 200 : 404);
    assert.ok(existsSync('.openworker/server/production.sqlite'));
    await api('/api/v1/overview', null, 'wrong', 401);
    const info = await api('/api/v1/overview');
    assert.equal(info.prod, true);
    assert.deepEqual(info.sources, []);
    await api('/api/v1/import', {}, undefined, 404);
  });
}
console.log(
  'PASS clean install, offline grading, CLI, isolated production, dashboard opt-in, snapshot and rollback',
  previous === binary ? '(same build)' : '(previous build)',
);
