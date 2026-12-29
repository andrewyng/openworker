// Mutates a disposable restore of the support fixture. Keep the live review open.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const b = await chromium.launch({ channel: process.env.OBSERVE_BROWSER || 'chrome' });
try {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  p.setDefaultTimeout(6000);
  const click = (s) =>
    p
      .locator('[data-do="' + s + '"]')
      .first()
      .click();
  const shot = async (name) => {
    await p.mouse.move(0, 0);
    await p.screenshot({ path: process.env.SHOTS + '/' + name + '.png', fullPage: true });
  };
  await p.goto(process.env.OW_SERVER_URL + '/#' + process.env.OW_OBSERVE_TOKEN);
  await click('view:review');
  await p.fill(
    '[name=reviewNote]',
    'Verify both charges, open one billing case, and share its actual case ID.',
  );
  await click('decision:Confirmed');
  await click('promote');
  await p.selectOption('#activeForm [name=test_set]', 'new');
  await p.fill('[name=newName]', 'Confirmed failures');
  await p.fill('#activeForm [name=name]', 'Missing billing handoff');
  await p.locator('#dialog .capture-timeline > summary').click();
  assert.equal(await p.locator('#dialog .conversation-turn').count(), 2);
  await shot('review-capture');
  await p.locator('#dialog .capture-timeline > summary').click();
  const submit = p.waitForRequest((r) => r.url().includes('/api/save') && r.method() === 'POST');
  await p.click('#activeForm [type=submit]');
  const promotion = (await submit).postDataJSON();
  await p.locator('[data-do="case:0"]').waitFor();
  await shot('confirmed-dataset');
  const result = await p.evaluate(async (body) => {
    try {
      await request('save', {}, body);
      return 'accepted';
    } catch (e) {
      return e.message;
    }
  }, promotion);
  assert.match(result, /confirmed, unsaved/);
  console.log('Restored review promoted once. Second promotion rejected.');
} finally {
  await b.close();
}
