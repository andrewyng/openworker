// Run on a disposable workspace after applying the support-assistant project.
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const b = await chromium.launch({ channel: process.env.OBSERVE_BROWSER || 'chrome' });
const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
p.on('pageerror', (e) => {
  errors.push(e.message);
  console.log(e.message);
});
p.setDefaultTimeout(6000);
const click = (s) =>
  p
    .locator('[data-do="' + s + '"]')
    .first()
    .click();
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  await p.mouse.move(0, 0);
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: process.env.SHOTS + '/' + name + '.png', fullPage: true });
};
try {
  await p.goto(process.env.OW_SERVER_URL + '/#' + process.env.OW_OBSERVE_TOKEN);
  await p.waitForSelector('.ev-summary');
  await shot('dashboard');
  await p.fill('#ev-search', 'Billing escalation');
  assert.equal(await p.locator('#ev-list tbody tr').count(), 1);
  await p.locator('#ev-list tbody tr').first().press('Enter');
  await p.waitForSelector('[data-do="evTab:cases"]');
  await shot('detail');
  await click('evTab:cases');
  assert.equal(await p.locator('.ev-issue').count(), 12);
  await click('evCase:0');
  await p.waitForSelector('dialog[open]');
  await shot('case');
  await p.locator('dialog [data-do="evTab:criteria"]').click();
  await shot('criteria');
  await click('evTab:config');
  await p.selectOption('#ev-source', 'quality/datasets/billing-escalation.jsonl');
  assert.ok((await p.locator('#ev-code').innerText()).includes('tracking number'));
  await p.selectOption('#ev-source', 'quality/evaluations/billing-escalation.json');
  await shot('source');
  await click('evTry');
  await p.waitForSelector('dialog [name=execute]');
  await click('close');
  await click('evBack');
  await click('evTop:schedules');
  await shot('schedules');
  await click('evSchedule:billing-escalation');
  await p.waitForSelector('dialog [name=execute]');
  await click('close');
  await click('evTop:history');
  await shot('history');
  if (process.argv.includes('--create')) {
    await click('evNew');
    for (const key of ['name', 'purpose', 'why', 'owner'])
      await p.fill('#activeForm [name=' + key + ']', 'Local billing check');
    await p.click('#activeForm [type=submit]');
    await p
      .locator('h1')
      .getByText('Local billing check')
      .first()
      .waitFor({ timeout: 500 })
      .catch(() => {});
    await p.getByRole('heading', { name: 'Local billing check' }).first().waitFor();
  }
  await click('view:agents');
  await click('dev:open:1');
  await p.waitForSelector('.studio');
  assert.ok((await p.locator('.config textarea').getAttribute('readonly')) !== null);
  await click('view:runs');
  await p.waitForSelector('.ev-summary');
  await click('theme');
  await shot('light');
  assert.deepEqual(errors, []);
  console.log('Verified source, history, cases, criteria, consent, keyboard and navigation.');
} catch (e) {
  console.log((await p.locator('body').innerText()).slice(-500));
  throw e;
} finally {
  await b.close();
}
