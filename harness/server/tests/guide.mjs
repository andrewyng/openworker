// Open the built-in guide or the self-contained local file.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ channel: process.env.OBSERVE_BROWSER || 'chrome' });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const url = process.env.OW_SERVER_URL
    ? process.env.OW_SERVER_URL + '/guide'
    : new URL('../docs/index.html', import.meta.url).href;
  await page.goto(url);
  assert.match(await page.title(), /OpenWorker/);
  assert.equal(await page.locator('nav a').count(), 8);
  assert.ok(
    await page.locator('nav a').evaluateAll((links) => links.every((a) => document.querySelector(a.hash))),
  );
  assert.ok((await page.locator('body').innerText()).includes('Agent harness SDK'));
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/guide-' + width + '.png' });
    await page.locator('details').evaluateAll((items) => items.forEach((t) => (t.open = true)));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.locator('details').evaluateAll((items) => items.forEach((t) => (t.open = false)));
  }
  await page.locator('nav a[href="#run"]').click();
  assert.equal(new URL(page.url()).hash, '#run');
  await page.locator('button').first().click();
  await page.waitForFunction(() => /Copied|Selected/.test(document.querySelector('button').textContent));
  assert.deepEqual(errors, []);
  console.log('Guide passed desktop and mobile width, navigation and copy checks.');
} finally {
  await browser.close();
}
