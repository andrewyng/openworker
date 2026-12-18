// Inject crash states while the server is stopped. No agent or judge service is needed.
import { createRequire } from 'node:module';
import { fixture, batch, span, until } from './workflow.mjs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
const f = await fixture('dev');
try {
  const app = 'support-bot';
  const test_set = await f.save('test_set', { cases: [{ input: 'hello', expected: 'yes', reply: 'yes' }] });
  const rubric = await f.save('rubric', { checks: [{ name: 'Answer', type: 'Text contains', text: 'yes' }] });
  const judge = await f.save('rubric', { checks: [{ name: 'Quality', type: 'Model judge', text: 'Check' }] });
  const cfg = { app, name: 'Saved', test_set, rubric, versions: [], pins: [], execute: false };
  const submit = { app, name: 'Evaluate', test_set, rubric, versions: [] };
  for (const invalid of [
    { execute: true },
    { expectedPins: [] },
    { versions: ['v3'] },
    { evaluation: { id: 'draft' } },
    { rubric: judge, budget: 0 },
  ]) {
    await f.api('api/experiment', { ...submit, ...invalid }, 400);
  }
  const original = await f.api('api/experiment', submit);
  await until(f.lib, (l) => l.runs[0]?.state === 'completed');
  const result = await f.api('api/run/' + original.id);
  const legacy = { ...cfg, versions: ['old'], pins: ['secret-pin'], execute: true, rubric: judge };
  await f.stop();
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const db = (sql, args = []) =>
    JSON.parse(
      execFileSync(
        python,
        [
          '-c',
          'import sqlite3,json,sys; c=sqlite3.connect(sys.argv[1]); q,v=json.load(sys.stdin); print(json.dumps(c.execute(q,v).fetchall())); c.commit()',
          f.database,
        ],
        { encoding: 'utf8', input: JSON.stringify([sql, args]) },
      ),
    );
  for (const [id, config, status] of [
    ['queued', legacy, 'queued'],
    ['active', legacy, 'running'],
    ['crashed', cfg, 'running'],
    ['unpinned', { ...cfg, rubric: judge }, 'queued'],
    ['cross', { ...cfg, app: 'elsewhere' }, 'queued'],
    ['pending', cfg, 'queued'],
  ]) {
    db('INSERT INTO runs VALUES(?,?,?,1,?,?,NULL)', [id, app, id, status, JSON.stringify(config)]);
  }
  for (const status of ['active', 'paused', 'judge changed']) {
    db('INSERT INTO schedules VALUES(?,?,?,1,60000,?,NULL)', [status, app, JSON.stringify(legacy), status]);
  }
  db("INSERT INTO online VALUES('held',?,'offline',1,'crash','',1,1,1,'running','{}')", [app]);
  await f.start();
  const lib = await until(f.lib, (l) => l.runs.some((r) => r.id === 'pending' && r.state === 'completed'));
  assert.equal(lib.quarantine.length, 7);
  assert.equal(lib.schedules.length, 0);
  assert.equal(lib.runs.find((r) => r.id === 'crashed').state, 'interrupted');
  assert.equal(db("SELECT status FROM online WHERE id='held'")[0][0], 'interrupted');
  assert.deepEqual(await f.api('api/run/' + original.id), result);
  assert.equal((await f.api('api/library?app=elsewhere')).quarantine.length, 0);
  for (const action of ['resume', 'remove']) await f.api('api/schedule', { app, id: 'active', action }, 400);
  await f.api('api/v1/archive', { app: 'elsewhere', id: 'queued', kind: 'run' }, 400);
  if (process.env.OBSERVE_PLAYWRIGHT) {
    const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT);
    const browser = await chromium.launch({ channel: process.env.OBSERVE_BROWSER, headless: true });
    try {
      const p = await browser.newPage();
      p.setDefaultTimeout(6000);
      await p.goto(f.url());
      await p.click('[data-do="view:runs"]');
      await p.getByText('7 legacy items held for review').click();
      await p.locator('[data-do^="ow:archive:"]').first().click();
      await p.click('#activeForm [type=submit]');
      await p.getByText('6 legacy items held for review').waitFor();
    } finally {
      await browser.close();
    }
  }
  for (const r of (await f.lib()).quarantine) await f.api('api/v1/archive', { app, id: r.id, kind: r.kind });
  await f.start();
  assert.equal((await f.lib()).quarantine.length, 0);
  assert.deepEqual(JSON.parse(db("SELECT request FROM runs WHERE id='queued'")[0][0]), legacy);
  assert.equal(f.calls.length, 0);
  // One judge reservation per day, even on a new policy revision or repeated delivery.
  const traces = batch(
    [1, 2].map((i) =>
      span(
        i,
        i,
        { 'gen_ai.prompt': 'hello', 'gen_ai.completion': 'yes', 'observe.complete': true },
        'case-' + i,
      ),
    ),
  );
  await f.api('v1/traces', traces);
  const policy = await f.policy(judge);
  const scored = await until(f.lib, (l) =>
    l.online.some((r) => r.id === policy.id && r.total === 1 && r.passed + r.failed + r.unknown === 1),
  );
  const doc = scored.docs.find((d) => d.id === policy.id);
  await f.api('api/save', { app, ...policy, name: 'Budget', kind: 'policy', data: doc.data });
  await f.api('v1/traces', traces);
  await f.start();
  await sleep(1600);
  assert.equal(f.calls.length, 1);
  assert.equal(db('SELECT sum(units) FROM online WHERE policy=?', [policy.id])[0][0], 1);
  console.log(
    'PASS legacy quarantine, interrupted work, saved answers, project isolation, daily judge budget, retry and restart',
  );
} finally {
  await f.close();
}
