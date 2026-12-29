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
  const open = async (q) => q.goto(process.env.OW_SERVER_URL + '/#' + process.env.OW_OBSERVE_TOKEN);
  await open(p);
  await text('Open playground');
  if (process.env.OW_MOCK_URL) {
    const mock = await b.newPage({ viewport: { width: 1440, height: 900 } });
    await mock.goto(process.env.OW_MOCK_URL);
    const boxes = async (page, selectors) =>
      page.evaluate(async (selectors) => {
        await document.fonts.ready;
        return Object.fromEntries(
          selectors.map((selector) => {
            const el = document.querySelector(selector),
              b = el.getBoundingClientRect(),
              s = getComputedStyle(el);
            return [
              selector,
              [
                b.x,
                b.y,
                b.width,
                b.height,
                s.fontFamily,
                s.fontSize,
                s.lineHeight,
                s.backgroundColor,
                s.color,
              ],
            ];
          }),
        );
      }, selectors);
    for (const selectors of [
      ['header', 'aside', 'h1', '.welcome', '.pathways'],
      ['.studio', '.rail', '.chatspace', '.inspector', '#compose', '.config textarea'],
    ]) {
      if (selectors[0] === '.studio')
        for (const q of [mock, p]) {
          await q.locator('[data-do="dev:open:0"]').first().click();
          await q.locator('.studio').waitFor();
        }
      const actual = await boxes(p, selectors),
        expected = await boxes(mock, selectors);
      console.log('Checking', selectors.join(', '));
      assert.deepEqual(actual, expected);
    }
    await mock.close();
  }
  await click('view:overview');
  await click('dev:connect');
  await p.selectOption('[name=framework]', '1');
  await click('dev:verify');
  await text('Sessions available');
  await shot('connect');
  await click('close');
  await click('theme');
  await click('view:agents');
  await click('dev:new');
  await p.fill('[name=agentName]', 'Sample agent');
  await p.fill('[name=prompt]', 'Summarize documents');
  await p.waitForTimeout(450);
  await p.reload();
  await text('Open playground');
  await click('view:agents');
  await click('dev:new');
  assert.equal(await p.inputValue('[name=agentName]'), 'Sample agent');
  assert.equal(await p.evaluate(() => workspace.agents.filter((a) => a.draft).length), 1);
  await click('dev:save');
  await text('Saved on the local server');
  await shot('agent-light');
  for (const id of [
    'models',
    'tools',
    'skills',
    'policies',
    'home',
    'list',
    'inline',
    'guard',
    'test_sets',
    'rubrics',
    'runs',
    'comparisons',
    'online',
    'review',
    'overview',
  ]) {
    await click('view:' + id);
    await p.waitForFunction(
      (id) => state.view === id && document.querySelector('h1')?.textContent === titles[id],
      id,
      { timeout: 5000 },
    );
  }
  assert.deepEqual(errors, []);
  console.log('Reload, draft, second agent and all sections passed');
} catch (e) {
  console.error((await p.locator('body').innerText()).slice(-650));
  throw e;
} finally {
  await b.close();
}
