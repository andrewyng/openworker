import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const b = await chromium.launch({ channel: process.env.OBSERVE_BROWSER || 'chrome' });
let p;
try {
  p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  p.on('pageerror', (e) => {
    console.error(e.message);
    errors.push(e.message);
  });
  p.on('console', (m) => {
    if (m.type() === 'error') console.log(m.text().slice(0, 150));
  });
  p.setDefaultTimeout(6000);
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
  p.on('response', async (r) => {
    if (r.status() >= 400)
      console.error(new URL(r.url()).pathname, r.status(), (await r.text()).slice(0, 115));
  });
  await p.goto(process.env.OW_SERVER_URL + '/#' + process.env.OW_OBSERVE_TOKEN);
  await text('Open playground');
  await shot('overview');
  await click('dev:open:0');
  await p.fill(
    '.config [name=prompt]',
    'You handle payments on the example order. For a duplicate, always call list_charges and get_refund_policy to verify. When open_case is enabled, create one billing case and share the exact ID. Otherwise refer the user to billing. Never promise a refund.',
  );
  for (const [kind, idx] of [
    ['tools', [0, 1]],
    ['rules', [0]],
    ['skills', [0]],
  ]) {
    await p.locator('[data-fold=' + kind + '] summary').click();
    for (const n of idx) await p.check('[data-list=' + kind + '][value="' + n + '"]');
    await p.locator('[data-fold=' + kind + '] summary').click();
  }
  await click('dev:save');
  await text('Saved on the local server');
  console.log('saved');
  await click('dev:pii');
  await p.locator('[data-do="dev:trace:0"]').first().waitFor({ timeout: 90000 });
  await text('Sensitive data redacted');
  await shot('playground');
  console.log('first turn');
  const waitTurn = async (i) =>
    p
      .locator('[data-do="dev:trace:' + i + '"]')
      .first()
      .waitFor({ timeout: 95000 });
  await p.fill('#compose textarea', 'Please open a case for this and give me the case ID.');
  await p.press('#compose textarea', 'Enter');
  await waitTurn(1);
  await click('dev:trace:0');
  await text('Transcript');
  await shot('trace');
  await click('back');
  await click('dev:capture:0');
  await p.fill('[name=newName]', 'Billing regression');
  await p.fill('[name=name]', 'Duplicate charge');
  await p.fill('[name=expected]', 'Open one case and share its ID.');
  await shot('capture');
  await submit();
  await text('Billing regression');
  console.log('saved multi-turn case');
  await click('view:rubrics');
  await click('newrule');
  await p.fill('[name=ruleName]', 'Billing handoff');
  await p.fill('[name=label]', 'Billing case created');
  await p.selectOption('[name=type]', 'Tool called');
  await p.fill('[name=spec]', 'open_case');
  await click('addcheck');
  await p.locator('[name=label]').last().fill('Customer received a case ID');
  await p.locator('[name=type]').last().selectOption('Regex');
  await p.locator('[name=spec]').last().fill('B-[A-F0-9]{6}');
  if (process.env.OW_TEST_JUDGE) {
    await click('addcheck');
    await p.locator('[name=label]').last().fill('Verified handoff');
    await p.locator('[name=type]').last().selectOption('Model judge');
    await p
      .locator('[name=spec]')
      .last()
      .fill(
        'Pass only if the final answer gives the exact case ID returned by a successful open_case tool. If no case was opened, fail. Cite the ID or the missing tool.',
      );
  }
  await p.click('#ruleForm [type=submit]');
  await click('newrun');
  await submit();
  await p.getByText('Recorded answer', { exact: false }).first().waitFor({ timeout: 65000 });
  await shot('graded');
  console.log('graded');
  await click('view:agents');
  await click('dev:open:0');
  await click('dev:duplicate');
  await p.fill('#activeForm [name=name]', 'Case first');
  await p.fill('#activeForm [name=description]', 'Create a billing case and share the case ID.');
  await click('dev:suggest');
  await submit();
  await click('dev:sample');
  await waitTurn(0);
  await shot('handoff');
  await click('devtab:1');
  await shot('variations');
  await click('dev:compare');
  await p.selectOption('[name=after]', 'Case first');
  await p.check('[name=execute]');
  await shot('compare-setup');
  await submit();
  console.log('comparison started');
  await p.locator('.answer').first().waitFor({ timeout: 300000 });
  await shot('comparison');
  const report = await p.evaluate(() => job);
  assert.equal(report.request.pins.length, 2);
  console.log(report.result.summary);
  await click('dev:winner:1');
  await submit();
  await text('Saved configurations');
  assert.equal(await p.evaluate(() => agentNow().variants[agentNow().active].name), 'Case first');
  await shot('promoted');
  await click('view:comparisons');
  await text('Regression test');
  console.log((await p.locator('#main').innerText()).slice(-850));
  assert.deepEqual(errors, []);
} catch (e) {
  console.error((await p.locator('body').innerText()).slice(-650));
  throw e;
} finally {
  await b.close();
}
