// Same disposable loopback fixture as browser.mjs. There is no executor in this mode.
import { fixture, batch, span } from './workflow.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ channel: process.env.OBSERVE_BROWSER, headless: true });
const f = await fixture('dev');
try {
  const app = 'support-bot';
  const p = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  const errors = [];
  p.setDefaultTimeout(4500);
  p.on('pageerror', (e) => errors.push(e.message));
  const click = (k) =>
    p
      .locator('[data-do="' + k + '"]')
      .first()
      .click();
  const wait = (s) => p.locator(s).first().waitFor();
  const submit = () => p.click('#activeForm [type=submit]');
  await p.goto(f.url());
  await wait('[data-do="ow:connect"]');
  assert.doesNotMatch(await p.innerText('body'), /Playground|Add agent|Online Evals|Review queue/);
  await click('ow:connect');
  await p.click('dialog [data-do="ow:prompt"]');
  await wait('.prompt-sheet pre');
  await click('close');
  const record = (n, tag) =>
    span(
      n,
      n,
      {
        'gen_ai.prompt': 'Question ' + n,
        'gen_ai.completion': 'Answer ' + n,
        'openworker.agent.id': 'support',
        'openworker.variation.id': 'example',
        'observe.tag': tag,
        'observe.complete': true,
      },
      's' + n,
    );
  const trace = batch([record(1, 'dev'), record(2, 'trial-first'), record(3, 'trial-second')]);
  await f.api('api/v1/import', { app: 'wrong', trace }, 400);
  await f.api('api/v1/import', { app, trace });
  await f.save('rubric', {
    checks: [{ name: 'Resolution', type: 'Text contains', text: 'case #' }],
  });
  assert.equal((await f.lib()).reviews.length, 0);
  await click('reload');
  await wait('.agent-bar');
  assert.match(await p.innerText('main'), /Question 1/);
  assert.match(await p.innerText('main'), /Question [23]/);
  await click('ow:variations:0');
  await wait('.sheet tbody tr');
  await click('ow:tab:sessions');
  await p.getByText('Question 1').first().click();
  await wait('.detmeta');
  await click('ow:grade:one');
  await submit();
  await p.getByText('Evidence coverage', { exact: true }).waitFor();
  await submit();
  await wait('#casePrompt');
  await p.getByText('Answer 1', { exact: true }).waitFor();
  const id = new URL(p.url()).searchParams.get('recorded');
  assert.ok(id);
  await f.api(
    'v1/traces',
    batch([span(9, 9, { 'gen_ai.completion': 'Late answer', 'observe.tag': 'dev' }, 's1')]),
  );
  const evidence = await f.api('api/v1/evidence', { app, id, index: 0 });
  assert.equal(evidence.answers[0].reply, 'Answer 1');
  await f.api('api/v1/evidence', { app: 'other', id, index: 0 }, 400);
  await click('ow:criteria');
  await wait('dialog pre');
  await click('close');
  await click('ow:regrade');
  await submit();
  await p.getByText('Evidence coverage', { exact: true }).waitFor();
  await submit();
  await p.waitForURL((u) => u.searchParams.has('recorded') && u.searchParams.get('recorded') !== id);
  await p.getByText('Answer 1', { exact: true }).waitFor();
  await p.goto(new URL('/?app=support-bot&view=online&trial=1', f.url()).href);
  await wait('.agent-bar');
  assert.equal(
    await p.locator('[data-do="ow:menu"],[data-do="view:online"],[data-do="view:review"]').count(),
    0,
  );
  await click('view:list');
  await wait('.sheet');
  assert.match(await p.innerText('main'), /Question [23]/);
  assert.equal(await p.locator('.top .search,[data-do="view:comparisons"]').count(), 0);
  // The late reply above makes session 1 the most recently active.
  const firstRow = () => p.locator('.sheet tbody tr').first().innerText();
  assert.match(await firstRow(), /Question 1/);
  await click('ow:sortActivity');
  await wait('th[aria-sort=ascending]');
  assert.match(await firstRow(), /Question 2/);
  await p.reload();
  await wait('th[aria-sort=ascending]');
  assert.match(await firstRow(), /Question 2/);
  await click('ow:sortActivity');
  await wait('th[aria-sort=descending]');
  assert.match(await firstRow(), /Question 1/);
  await f.api('v1/traces', batch(Array.from({ length: 102 }, (_, i) => record(i + 10, 'page-test'))));
  await click('reload');
  await wait('[data-do="next"]');
  assert.match(await firstRow(), /Question 111/);
  await click('next');
  await wait('[data-do="prev"]');
  await click('ow:sortActivity');
  await wait('th[aria-sort=ascending]');
  assert.match(await firstRow(), /Question 2/);
  assert.equal(await p.locator('[data-do="prev"]').count(), 0);
  await p.fill('#inlineFind', 'page-test');
  assert.match(await firstRow(), /Question 10\b/);
  await click('ow:sortActivity');
  assert.match(await firstRow(), /Question 111/);
  await p.fill('#inlineFind', 'No such session');
  await wait('.sheet .empty:not([hidden])');
  await p.fill('#inlineFind', 'Question 1');
  await wait('.sheet tbody tr');
  await click('view:settings');
  await click('view:runs');
  await wait('.runInfo');
  assert.equal(await p.locator('[data-do="ow:activity:schedules"]').count(), 0);
  await click('ow:testPlan');
  await wait('dialog [data-do="ow:readiness"]');
  await click('close');
  await click('view:settings');
  await click('view:reports');
  await p.getByRole('heading', { name: 'Reports', exact: true }).waitFor();
  assert.equal(await p.innerText('h1'), 'Reports');
  assert.deepEqual(errors, []);
  assert.equal(f.calls.length, 0);
  console.log(
    'PASS perspectives, onboarding, import, trace, grading, frozen responses, isolation, mode pinning, history and no executor calls',
  );
} finally {
  await f.close();
  await browser.close();
}
const prod = await fixture('prod');
try {
  assert.equal((await fetch(prod.url())).status, /openworker-server(\.exe)?$/.test(process.env.OBSERVE_BIN || '') ? 200 : 404);
  await prod.api('api/v1/import', {}, 404);
  assert.equal((await prod.api('api/v1/overview')).prod, true);
} finally {
  await prod.close();
}
