import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const b = await chromium.launch({ channel: process.env.OBSERVE_BROWSER || 'chrome' });
try {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  p.on('pageerror', (e) => {
    console.error(e.message);
    errors.push(e.message);
  });
  p.on('console', (m) => {
    if (m.type() === 'error') console.log(m.text().slice(0, 150));
  });
  p.setDefaultTimeout(3200);
  const click = (a) =>
    p
      .locator('[data-do="' + a + '"]')
      .first()
      .click();
  const text = async (s) => p.getByText(s, { exact: false }).first().waitFor();
  const shot = async (name) => {
    await p.mouse.move(0, 0);
    await p.evaluate(() => document.fonts.ready);
    await p.screenshot({ path: process.env.SHOTS + '/' + name + '.png' });
  };
  const submit = () => p.locator('#activeForm [type=submit]').click();
  await p.goto(process.argv[2]);
  await text('Open playground');
  await shot('overview');
  await click('dev:open:0');
  await click('dev:pii');
  await text('Sensitive data redacted');
  await shot('playground');
  await p.fill('#compose textarea', 'Can you open a billing case?');
  await p.locator('#compose button').click();
  await p.locator('[data-do="dev:trace:1"]').first().waitFor();
  await click('dev:trace:0');
  await text('2 groups');
  await text('Transcript');
  await click('back');
  await click('dev:capture:0');
  await p.fill('[name=expected]', 'Handle card numbers safely');
  await submit();
  await text('Billing regression');
  await click('view:agents');
  await click('dev:open:0');
  await click('dev:duplicate');
  await p.fill('[name=name]', 'Case first');
  await p.fill('[name=description]', 'Test explicit escalation');
  await click('dev:suggest');
  await submit();
  await click('dev:sample');
  await text('B-4271');
  await click('devtab:1');
  await shot('variations');
  await click('dev:compare');
  await text('Reference variation');
  await p.selectOption('[name=after]', 'Case first');
  await p.check('[name=execute]');
  await shot('compare-setup');
  await submit();
  await text('Improved');
  await shot('comparison');
  await click('dev:winner:2');
  await submit();
  await text('Saved configurations');
  await click('view:comparisons');
  await text('Regression test');
  await click('view:runs');
  await click('newrun');
  await submit();
  await text('Recorded answer');
  await click('view:online');
  await click('dev:groups');
  await text('Compare recorded groups');
  await click('close');
  await click('view:review');
  await text('Confirm failure');
  await p.fill('[name=reviewNote]', 'Open a billing case');
  await click('decision:Confirmed');
  await click('promote');
  await submit();
  await text('Billing regression');
  await click('view:overview');
  await click('dev:connect');
  await p.selectOption('[name=framework]', '1');
  await click('dev:verify');
  await shot('connect');
  await click('close');
  await click('theme');
  await click('view:models');
  await click('dev:models');
  await p.fill('[name=name]', 'Custom model');
  await submit();
  await click('view:agents');
  await click('dev:new');
  await p.fill('[name=agentName]', 'Sample agent');
  await p.fill('[name=prompt]', 'Summarize documents');
  await click('view:agents');
  await click('dev:new');
  assert.equal(await p.inputValue('[name=agentName]'), 'Sample agent');
  await click('dev:save');
  await shot('agent-light');
  for (const id of [
    'tools',
    'skills',
    'policies',
    'home',
    'list',
    'inline',
    'guard',
    'datasets',
    'rubrics',
    'runs',
    'comparisons',
    'online',
    'review',
    'overview',
  ]) {
    await click('view:' + id);
    await p.waitForTimeout(60);
    assert.ok(await p.locator('h1').count(), id);
  }
  assert.deepEqual(errors, []);
  console.log('Developer workspace mock passed');
} finally {
  await b.close();
}
