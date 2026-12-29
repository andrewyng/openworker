// Exercise after workspace.mjs with the same saved handoff fixture.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const b = await chromium.launch({ channel: process.env.OBSERVE_BROWSER || 'chrome' });
try {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  p.setDefaultTimeout(6000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  const click = (s) =>
    p
      .locator('[data-do="' + s + '"]')
      .first()
      .click();
  const shot = async (name) => {
    await p.mouse.move(0, 0);
    await p.evaluate(() => document.fonts.ready);
    await p.screenshot({ path: process.env.SHOTS + '/' + name + '.png', fullPage: true });
  };
  await p.goto(process.env.OW_SERVER_URL + '/#' + process.env.OW_OBSERVE_TOKEN);
  await click('view:runs');
  await p.locator('[data-do=scheduleRun]').waitFor();
  const title = 'Scheduled handoff';
  if (process.argv[2] === 'verify') {
    await p.waitForFunction(
      () =>
        lib.schedules.some(
          (s) =>
            s.config.name === 'Scheduled handoff' && s.run && !['queued', 'running'].includes(s.lastState),
        ),
      undefined,
      { timeout: 150000 },
    );
    const run = await p.evaluate(() => lib.schedules.find((s) => s.config.name === 'Scheduled handoff').run);
    await shot('schedule-history');
    await click('run:' + run);
    await p.locator('.answer').first().waitFor();
    const report = await p.evaluate(() => job);
    assert.deepEqual(report.request.versions, ['Case first']);
    assert.equal(report.request.test_set.rev, 1);
    assert.ok(report.request.scheduleId);
    assert.equal(report.result.summary.unknown, 0);
    await shot('scheduled-result');
    console.log('Completed', report.request.pins, report.result.summary);
  } else {
    const weekly = process.argv[2] === 'weekly';
    await click('scheduleRun');
    await p.fill('#activeForm [name=name]', weekly ? 'Weekly regression' : title);
    await p.selectOption('[name=mode]', 'replay');
    await p.selectOption('[name=after]', 'Case first');
    const start = new Date(Date.now() + (weekly ? 7 * 86400000 : 110000));
    await p.fill(
      '[name=at]',
      new Date(start.getTime() - start.getTimezoneOffset() * 60000).toISOString().slice(0, 16),
    );
    await p.selectOption('[name=minutes]', weekly ? '10080' : '0');
    await p.check('[name=execute]');
    await p.check('[name=authorized]');
    await shot(weekly ? 'schedule-weekly' : 'schedule');
    await p.click('#activeForm [type=submit]');
    await p.locator('[data-do^="scheduleToggle:"]').first().waitFor();
    if (weekly) {
      const id = await p.evaluate(() => lib.schedules.find((s) => s.config.name === 'Weekly regression').id);
      await click('scheduleToggle:' + id + ':pause');
      await p.locator('[data-do="scheduleToggle:' + id + ':resume"]').waitFor();
    }
    await shot('schedules');
    console.log(
      'Scheduled',
      await p.evaluate(() => lib.schedules.map((s) => [s.config.name, s.status, s.next])),
    );
  }
  assert.deepEqual(errors, []);
} finally {
  await b.close();
}
