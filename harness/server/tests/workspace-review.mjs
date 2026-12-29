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
  await p.goto(process.env.OW_SERVER_URL + '/#' + process.env.OW_OBSERVE_TOKEN);
  await text('Open playground');
  const app = 'support-assistant';
  const snapshot = await p.evaluate(async (app) => {
    const { sessions } = await request('sessions', { app });
    const history = await request('library', { app, run_kind: 'comparison' });
    const report = await request('run/' + history.runs[0].id);
    return { sessions, report };
  }, app);
  assert.equal(snapshot.sessions.length, 2, 'Trials must not produce online sessions');
  assert.deepEqual(snapshot.sessions.map((s) => s.turns).sort(), [1, 2]);
  const report = snapshot.report;
  assert.equal(report.result.summary.improved, 1);
  const right = report.result.rows[0].right;
  assert.equal(right.checks.length, 3);
  assert.ok(right.checks.every((check) => check.status === 'pass'));
  const bill = right.tools.find((x) => x.tool === 'open_case' && x.output.case_id);
  assert.ok(bill && right.reply.includes(bill.output.case_id));
  console.log(
    'Frozen pins',
    report.request.pins,
    'case result',
    bill.output.case_id,
    right.checks.at(-1).reason,
  );
  const test = await p.evaluate(async (cfg) => {
    const attempt = async (overrides) => {
      try {
        await post('experiment', { ...cfg, ...overrides });
        return 'unexpected success';
      } catch (e) {
        return e.message;
      }
    };
    const { pins, ...input } = cfg;
    return [
      await attempt({ pins }),
      await attempt({ pins: undefined, execute: false }),
      await attempt({ pins: undefined, expectedPins: ['changed', 'changed'] }),
      await attempt({ pins: undefined, app: 'otlp-external', versions: ['missing', 'unavailable'] }),
    ];
  }, report.request);
  assert.ok(test.every((s) => s !== 'unexpected success'));
  console.log(test);
  await click('view:online');
  if (!(await p.locator('[data-do^="scan:"]').count())) {
    await click('newpolicy');
    await p.fill('#activeForm [name=name]', 'Duplicate payment handoff');
    await p.fill('[name=sample]', '100');
    await p.fill('[name=inactivityMinutes]', '1');
    await p.fill('[name=budget]', '2');
    await submit();
    await text('Duplicate payment handoff');
  }
  await shot('online');
  await p.locator('[data-do^="scan:"]').first().click();
  await click('view:review');
  for (let i = 0; i < 100 && !(await p.locator('[name=reviewNote]').count()); i++) {
    await p.waitForTimeout(1500);
    await click('view:review');
  }
  await text('Confirm failure');
  await shot('review');
  console.log('Review queue populated');
  assert.deepEqual(errors, []);
} catch (e) {
  console.error((await p.locator('body').innerText()).slice(-650));
  throw e;
} finally {
  await b.close();
}
