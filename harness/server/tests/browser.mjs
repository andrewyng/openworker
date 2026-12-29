// Synthetic live-check sessions only. Credentials must never appear in screenshots.
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ channel: process.env.OBSERVE_BROWSER || 'chrome' });
try {
  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const folder = process.env.SHOTS;
  await mkdir(folder, { recursive: true });
  const url = process.env.OW_SERVER_URL;
  const headers = { authorization: 'Bearer ' + process.env.OW_OBSERVE_TOKEN };
  const feed = await (await fetch(url + '/api/sessions?app=support-assistant', { headers })).json();
  assert.equal(feed.sessions.length, 2);
  assert.deepEqual(feed.sessions.map((s) => s.turns).sort(), [1, 2]);
  const i = feed.sessions.findIndex((s) => s.turns === 2);
  const session = await (
    await fetch(url + '/api/session?app=support-assistant&sid=' + feed.sessions[i].id, { headers })
  ).json();
  assert.equal(session.steps.length, 2);
  assert.ok(session.case.tokens > 0);
  assert.match(session.case.reply, /double|twice|duplicate|two|extra/i);
  await p.goto(url + '/#' + process.env.OW_OBSERVE_TOKEN);
  p.setDefaultTimeout(4500);
  await p.locator('aside [data-do="view:list"]').click();
  await p.locator('[data-do="session:1"]').waitFor();
  await p.evaluate(() => document.fonts.ready);
  assert.ok(!p.url().includes('#'));
  await p.screenshot({ path: folder + '/live-sessions.png' });
  await p.locator('[data-do="session:' + i + '"]').click();
  await p.locator('[data-do="tab:messages"]').click();
  await p.getByText('In five words', { exact: false }).first().waitFor();
  await p.mouse.move(0, 0);
  await p.screenshot({ path: folder + '/live-transcript.png' });
  console.log(
    'Two client sessions and three turn spans, no duplicates. Two-turn transcript tokens',
    session.case.tokens,
  );
} finally {
  await browser.close();
}
