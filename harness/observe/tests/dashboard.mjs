// A week of synthetic traffic in a private Monitor store, without a provider.
import { fixture, batch, span } from './workflow.mjs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ channel: process.env.OBSERVE_BROWSER });
const f = await fixture('prod', null, ['--dashboard']);
try {
  const roster = [
    ['price', '1'],
    ['address', '1'],
    ['inventory', '1'],
  ];
  const spans = [];
  for (let i = 0; i < 140; i++) {
    const now = Date.now() - i * 3600000 - 900000;
    const sid = 'sample-' + i;
    const step = (id, fields) => {
      const x = span(
        id,
        i + 1,
        { 'openworker.agent.id': 'shopping', 'openworker.project.id': 'support-bot', ...fields },
        sid,
      );
      x.startTimeUnixNano = String(now + id) + '000000';
      x.endTimeUnixNano = String(now + id + 900) + '000000';
      return x;
    };
    const rule = roster[i % 3][0],
      blocked = i % 4 === 0;
    const decision = {
      check: rule,
      version: '1',
      phase: 'toolCall',
      outcome: blocked ? 'blocked' : 'allow',
      tool: 'shop.search',
    };
    spans.push(
      step(1, {
        'gen_ai.prompt': 'Find a toy ' + i,
        'gen_ai.completion': 'A toy',
        'gen_ai.usage.input_tokens': 10 + i,
        'gen_ai.usage.output_tokens': 5,
        'observe.guardrails': JSON.stringify({
          configured: roster,
          decisions: blocked ? [decision, decision] : [decision],
        }),
      }),
    );
    spans.push(
      step(2, {
        'gen_ai.tool.name': 'shop.search',
        'openworker.outcome': blocked ? 'blocked' : 'ok',
        'gen_ai.tool.call.arguments': '{"max":10}',
      }),
    );
  }
  await f.api('v1/traces', batch(spans));
  const x = await f.api('api/v1/overview?app=support-bot');
  assert.equal(x.sessions[0].guards, 2);
  assert.equal(x.sessions[0].rulesHit, 1);
  assert.equal(x.sessions[0].guardCount, 3);
  const p = await browser.newPage({ viewport: { width: 1066, height: 769 } });
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  p.setDefaultTimeout(4500);
  const click = (k) =>
    p
      .locator('[data-do="' + k + '"]')
      .first()
      .click();
  const shot = async (key) => {
    if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/' + key + '.png' });
  };
  await p.goto(f.url());
  await click('view:agents');
  await click('ow:agent:0');
  await p.waitForSelector('.agentStats');
  assert.doesNotMatch(await p.innerText('main'), /Evidence coverage/);
  await shot('agent');
  await click('ow:tab:variations');
  await p.getByText('Default', { exact: true }).waitFor();
  await click('ow:group:0');
  await p.waitForSelector('.usagePair');
  assert.equal(await p.innerText('.starts b'), '140');
  assert.equal(await p.locator('tbody tr').count(), 100);
  assert.match(await p.innerText('tbody tr:first-child'), /1\/3 hit/);
  await shot('sessions');
  await p.locator('.starts button').first().click();
  assert.equal(await p.locator('tbody tr').count(), 1);
  await click('mon:interval');
  await p.locator('[data-scope=period]').selectOption('1');
  const dayCount = await p.innerText('.starts b');
  assert.equal(dayCount, '24');
  await p.locator('[data-scope=period]').selectOption('custom');
  await p.locator('[data-scope=fromDate]').fill('2020-01-01');
  await p.locator('[data-scope=toDate]').fill('2020-01-02');
  assert.equal(await p.locator('tbody tr').count(), 0);
  await p.locator('[data-scope=period]').selectOption('1');
  await click('paper:filter');
  await p.locator('[data-scope=guardStatus]').selectOption('triggered');
  assert.equal(await p.innerText('.starts b'), '6');
  await p.locator('tbody tr').first().click();
  await click('tab:messages');
  await p.locator('.toolLine summary').click();
  await p.locator('.talkBody pre').first().waitFor();
  await click('tab:checks');
  assert.match(await p.innerText('main'), /1 of 3 triggered · 2 hits/);
  await click('view:guard');
  await p.waitForSelector('.hitMark');
  assert.equal(await p.locator('.hitLegend span').count(), 3);
  await shot('guard');
  await p.locator('.ruleEntry summary').first().click();
  await p.locator('.ruleEntry [data-do^="mon:hit:"]').first().click();
  await p
    .getByText(/1 of 3 triggered/)
    .first()
    .waitFor();
  await click('view:guard');
  await click('mon:rate:rate');
  await p.locator('.hitMark').first().click();
  await p.locator('dialog tr').first().waitFor();
  assert.deepEqual(errors, []);
  console.log(
    'PASS multi-day monitoring, distinct rules, date filters, pagination, transcript, checks and drill-down',
  );
} finally {
  await browser.close();
  await f.close();
}
