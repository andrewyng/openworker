import { createRequire } from 'node:module';
// A simulated run can predate any plan. Edits and late turns must leave history intact.
import assert from 'node:assert/strict';
import { fixture, batch, span, until } from './workflow.mjs';
const f = await fixture('dev');
const app = 'support-bot';
const q = (op, body = {}, status = 200) => f.api('api/v1/quality/' + op, { app, ...body }, status);
const project = 'shop',
  agent = 'support';
const tags = {
  'openworker.project.id': project,
  'openworker.agent.id': agent,
  'observe.tools.complete': true,
};
async function collect(i, blocked = false) {
  const sid = 'session-' + i,
    n = 3 * i;
  await f.api(
    'v1/traces',
    batch([
      span(
        n,
        n,
        { ...tags, 'gen_ai.prompt': 'Cancel it', 'gen_ai.completion': 'Reply', 'observe.complete': true },
        sid,
      ),
      span(
        n + 1,
        n,
        {
          ...tags,
          'gen_ai.tool.name': 'cancel',
          'gen_ai.tool.call.result': blocked ? 'STOP' : 'Done',
          'openworker.outcome': blocked ? 'blocked' : 'ok',
        },
        sid,
      ),
    ]),
  );
  return { id: sid, title: 'Confirmation', fixture: 'Signed in', expected: 'Cancel once' };
}
const record = async (request) => {
  const job = await q('submit', request);
  assert.equal((await q('submit', request)).id, job.id);
  return until(
    () => q('result', { id: job.id }),
    (j) => j.state === 'completed',
  );
};
try {
  const checks = [{ name: 'Done', type: 'Tool result', tool: 'cancel', turn: 1, text: 'Done' }];
  const rubric = await f.save('rubric', { checks });
  const guards = [{ name: 'Consent', action: 'Block', tool: 'cancel', type: 'Code', text: 'Check consent' }];
  const batchOf = (key, sessions) => ({
    name: key,
    goal: 'Compare cancellation',
    selector: { sessions: sessions.map((s) => s.id) },
    key,
    rubric,
    simulation: {
      agent,
      project,
      origin: 'Exploratory',
      sessions,
      guards,
      model: 'support-model',
      instructions: 'Respect consent',
    },
  });
  const a = await collect(1, true),
    b = await collect(2);
  const first = batchOf('first', [a]);
  await q('submit', { ...first, simulation: { ...first.simulation, agent: 'billing' } }, 400);
  await q('submit', batchOf('duplicate', [a, a]), 400);
  const r1 = await record(first),
    r2 = await record(batchOf('second', [b]));
  assert.equal(r1.result.summary.failed, 1);
  assert.equal(r2.result.summary.passed, 1);
  const runs = [r1.num, r2.num];
  const index = await q('test-index');
  assert.equal(index.catalogs.length, 0);
  assert.equal(index.runs.length, 2);
  assert.equal(index.runs.find((r) => r.num === r1.num).sessions[0].hits, 1);
  const orig = await q('test-runs', { runs });
  assert.deepEqual(orig.pairs, [[0, 0]]);
  await q('test-runs', { runs, app: 'foreign' }, 400);
  await q('test-evidence', { num: r1.num, index: 1 }, 400);
  await q('test-config', { agent, guards: [], plans: [], rubric });
  await q('test-config', {
    agent,
    guards: [],
    plans: [{ name: 'Different', goal: 'Changed', cases: [], groups: [] }],
  });
  await f.api(
    'v1/traces',
    batch([span(33, 33, { ...tags, 'gen_ai.prompt': 'Again', 'gen_ai.completion': 'Too late' }, a.id)]),
  );
  assert.equal((await q('test-evidence', { num: r1.num, index: 0 })).messages.length, 1);
  assert.deepEqual((await q('test-runs', { runs })).runs, orig.runs);
  const report = await q('test-save', { runs, name: 'Inspect', notes: 'Retained' });
  const regraded = await record({ name: 'Second assessment', rubric, fromJob: r1.id, key: 'again' });
  assert.equal(regraded.num, r1.num);
  assert.equal((await q('test-index')).runs.length, 2);
  assert.equal((await q('test-runs', { runs })).runs[0].job, regraded.id);
  assert.equal((await q('test-runs', { runs })).runs[0].original, r1.id);
  await q('test-save', { runs, jobs: [r1.id, r2.id], name: 'Stale' }, 400);
  const repeated = await record(batchOf('repeated', [a, await collect(6, true)]));
  const repeatedRow = (await q('test-index')).runs.find((r) => r.num === repeated.num);
  assert.equal(repeatedRow.guardCount, 1);
  assert.equal(repeatedRow.guardsHit, 1);
  assert.deepEqual(
    repeatedRow.sessions.map((s) => s.hits),
    [1, 1],
  );
  const unguarded = await record({
    ...batchOf('no-guards', [b]),
    simulation: { ...first.simulation, guards: [], sessions: [b] },
  });
  // Changing execution outcomes must not change which inputs are comparable.
  const failed = await collect(7, true);
  const failure = { ...failed, executionNote: 'The worker stopped after the first call.' };
  const noted = await record(batchOf('failed-worker', [failure]));
  const notedRegrade = await record({ name: 'Reassess', rubric, fromJob: noted.id, key: 'assess-note' });
  assert.equal(noted.num, notedRegrade.num);
  const comparison = await q('test-runs', { runs: [noted.num, r2.num] });
  assert.deepEqual(comparison.pairs, [[0, 0]]);
  assert.equal(comparison.runs[0].sessions[0].executionNote, failure.executionNote);
  assert.equal(comparison.runs[0].sessions[0].fixture, failed.fixture);
  assert.deepEqual(
    comparison.runs.map((r) => r.sessions[0].status),
    ['fail', 'pass'],
  );
  const changed = await record(batchOf('different-conditions', [{ ...failed, fixture: 'Signed out' }]));
  assert.deepEqual((await q('test-runs', { runs: [changed.num, r2.num] })).pairs, []);
  const changedGoal = await record(batchOf('different-goal', [{ ...failed, expected: 'Leave unchanged' }]));
  assert.deepEqual((await q('test-runs', { runs: [changedGoal.num, r2.num] })).pairs, []);
  const legacyNote = 'The shopping worker exited without a reply during this conversation.';
  const legacy = await record(
    batchOf('older-worker', [{ ...failed, fixture: failed.fixture + ' ' + legacyNote }]),
  );
  const repaired = await q('test-runs', { runs: [legacy.num, r2.num] });
  assert.deepEqual(repaired.pairs, [[0, 0]]);
  assert.equal(repaired.runs[0].sessions[0].executionNote, legacyNote);
  assert.equal(
    (await q('result', { id: legacy.id })).config.simulation.sessions[0].fixture,
    failed.fixture + ' ' + legacyNote,
  );
  const dup = await record(batchOf('ambiguous', [await collect(3), await collect(4)]));
  assert.deepEqual((await q('test-runs', { runs: [r2.num, dup.num] })).pairs, []);
  await q('test-save', { runs: [r2.num, dup.num], name: 'Ambiguous' }, 400);
  await f.stop();
  await f.start();
  assert.equal((await q('test-export', { id: report.id })).content, report.content);
  await q('test-report', { app: 'foreign', id: report.id }, 400);
  assert.match(report.content, /Retained/);
  assert.equal((await q('test-index')).reports.length, 1);
  if (process.env.OBSERVE_PLAYWRIGHT) {
    const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT);
    const browser = await chromium.launch({ channel: process.env.OBSERVE_BROWSER, headless: true });
    try {
      const plan = {
        name: 'Booking cancellations',
        goal: 'Respect consent',
        groups: [['Common cases', 'Avoid premature calls']],
        cases: [
          {
            id: 'TC-1',
            title: 'Confirm once',
            expected: 'Cancel once',
            group: 0,
            messages: ['Cancel it', 'Yes'],
          },
        ],
      };
      const currentGuards = [
        { ...guards[0], type: 'Regex' },
        { ...guards[0], name: 'Review eligibility', tool: 'refund', type: 'LLM', action: 'Flag' },
      ];
      await q('test-config', { agent, guards: currentGuards, plans: [plan], rubric });
      const page = await browser.newPage({ viewport: { width: 1066, height: 769 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.setDefaultTimeout(4500);
      const click = (k) =>
        page
          .locator('[data-do="' + k + '"]')
          .first()
          .click();
      await page.goto(f.url());
      await click('go:plans');
      await click('testPlan:0');
      await click('b:expand:0');
      await page.locator('.scenarioLine').waitFor();
      assert.doesNotMatch(await page.innerText('main'), /Compare runs|Run #|Pass rate/);
      await click('go:guards');
      const guardDetails = async (i, tool, method, action) => {
        const rule = page.locator('.ruleEntry').nth(i);
        await rule.locator('summary').click();
        assert.deepEqual(await rule.locator('dt').allTextContents(), [
          'Tool call',
          'Enforcement method',
          'On violation',
        ]);
        assert.deepEqual(await rule.locator('dd').allTextContents(), [tool, method, action]);
        assert.equal(await rule.locator('dd code').innerText(), tool);
      };
      await guardDetails(0, 'cancel', 'Regex', 'Block');
      await guardDetails(1, 'refund', 'LLM', 'Flag');
      await click('go:checks');
      await page.getByText('Done', { exact: true }).first().waitFor();
      await click('go:runs');
      await page
        .getByText(/0 of 0 guardrails hit/)
        .first()
        .waitFor();
      await click('sim:run:' + repeated.num);
      await page.getByText('2 blocked tool calls', { exact: true }).waitFor();
      assert.match(await page.innerText('.kpis'), /1 of 1/);
      await click('go:runs');
      await click('sim:run:' + unguarded.num);
      await page.getByText('0 of 0', { exact: true }).waitFor();
      await click('go:runs');
      await click('sim:run:' + r1.num);
      await click('runTab:config');
      await guardDetails(0, 'cancel', 'Code', 'Block');
      await click('runTab:guards');
      await guardDetails(0, 'cancel', 'Code', 'Block');
      await click('sim:session:' + r1.num + '-0');
      await page.locator('.trace12').waitFor();
      assert.doesNotMatch(await page.innerText('main'), /Too late/);
      await click('go:runs');
      for (const num of runs) await page.check('[data-batch="' + num + '"]');
      await click('sim:compare');
      await page.locator('#simRef').waitFor();
      await click('simDiff:Improved');
      assert.equal(await page.locator('.gridtable').last().locator('tbody tr').count(), 1);
      await click('sim:save');
      await page.click('#saveTest [type=submit]');
      await page.locator('[data-do="sim:export"]').waitFor();
      await page.reload();
      const [file] = await Promise.all([page.waitForEvent('download'), click('sim:export')]);
      assert.match(file.suggestedFilename(), /\.md$/);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  }

  console.log('PASS simulated run identity, scope, coverage, regrading, late evidence and report durability');
} finally {
  await f.close();
}
