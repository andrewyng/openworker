const { createRequire } = await import('node:module'),
  { mkdirSync } = await import('node:fs'),
  assert = (await import('node:assert/strict')).default;
const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT || 'playwright');
const b = await chromium.launch({ channel: 'chrome' }),
  p = await b.newPage({ viewport: { width: 1340, height: 820 } }),
  errors = [];
p.on('pageerror', (e) => {
  console.log(e.message, e.stack?.split('\n').slice(0, 3));
  errors.push(e.message);
});
p.on('response', (r) => {
  if (r.status() >= 400) console.log(r.status(), new URL(r.url()).pathname);
});
p.setDefaultTimeout(4000);
const loc = (k) => p.locator(`[data-do="${k}"]`).first(),
  hit = (k) => loc(k).click(),
  check = (t) => p.getByText(t, { exact: false }).first().waitFor(),
  shot = async (name) => {
    if (!process.env.SHOTS) return;
    mkdirSync(process.env.SHOTS, { recursive: true });
    await p.mouse.move(0, 0);
    await p.evaluate(() => document.fonts.ready);
    await p.screenshot({ path: process.env.SHOTS + '/' + name + '.png' });
  },
  submit = () => p.locator('dialog [type=submit]').click();
const text = (t) => p.getByText(t, { exact: true }).first().click();
try {
  await p.goto(process.env.OW_SERVER_URL + '/#' + process.env.OW_OBSERVE_TOKEN);
  await check('Beacon Support');
  await shot(process.argv.includes('--qwen') || process.argv.includes('--verify') ? 'overview' : 'workspace');
  await hit('hub:projects');
  await hit('hub:project:3');
  await check('Code reviewer');
  assert.equal(await p.getByText('Support assistant').count(), 0);
  await hit('hub:projects');
  await hit('hub:project:1');
  await check('Order assistant');
  await hit('view:runs');
  await check('Billing escalation');
  await shot('evaluations');
  await p.locator('[data-do^="hub:ev:"][data-do$=":billing-escalation"]').first().click();
  await check('Why this matters');
  await shot('billing');
  await hit('evTab:cases');
  await hit('evCase:0');
  await check('Expected behavior');
  await hit('close');
  await hit('view:variations');
  await check('Case first');
  await shot('variations');
  await hit('view:sources');
  await check('Connected and configured');
  await shot('sources');
  if (process.argv.includes('--inspect')) {
    await p.locator('main tr').filter({ hasText: 'sessions.jsonl' }).first().click();
    await p.locator('dialog footer button').first().click();
    await p.check('[value=memory]');
    await submit();
    await check('Preview import');
    await shot('preview');
    await submit();
    await hit('hub:temporary:0');
    await check('Transcript');
    await shot('memory');
    await hit('back');
    await hit('hub:forget');
  }
  if (process.argv.includes('--import')) {
    await p.locator('main tr').filter({ hasText: 'sessions.jsonl' }).first().click();
    await p.locator('dialog footer button').first().click();
    await submit();
    await check('Preview import');
    await submit();
    await check('Import complete');
    await text('View sessions');
    await hit('session:0');
    await check('Transcript');
    await shot('trace');
    await hit('view:sources');
    await p.locator('main tr').filter({ hasText: 'billing.jsonl' }).first().click();
    await p.locator('dialog footer button').first().click();
    await submit();
    await check('Preview import');
    await submit();
    await check('Import complete');
    await text('View test set');
    await check('billing · external');
  }
  if (process.argv.includes('--recording')) {
    await hit('view:sources')
    await hit('hub:add')
    await p.fill('dialog [name=path]',process.env.TEST_RECORDING)
    await submit()
    await check('Preview import')
    await shot('recording-preview')
    await submit()
    await check('Import complete')
    await text('View sessions')
    await hit('session:0')
    await check('Transcript')
    await shot('sdk-recording')
    await hit('tab:messages')
    await shot('sdk-messages')
    await hit('view:sources')
    await hit('hub:add')
    await p.fill('dialog [name=path]',process.env.TEST_RECORDING)
    await p.check('[value=download]')
    await submit()
    await check('Download JSONL')
    const [d]=await Promise.all([p.waitForEvent('download'),submit()])
    const data=JSON.parse(await (await import('node:fs/promises')).readFile(await d.path(),'utf8'))
    assert.equal(data.steps.filter(x=>x.tool).length,3)
  }
  if (process.argv.includes('--draft')) {
    await hit('view:variations');
    await p.locator('tr').filter({ hasText: 'Case first' }).getByText('Edit locally').first().click();
    await p.fill('dialog [name=variation]', process.env.TEST_NAME || 'Policy first');
    await p.fill(
      'dialog [name=prompt]',
      'Use list_charges then get_refund_policy. If the duplicate exceeds $100, open_case once, then return its exact case ID. Never invent an ID.',
    );
    await submit();
    await check(process.env.TEST_NAME || 'Policy first');
    await p
      .locator('tr')
      .filter({ hasText: process.env.TEST_NAME || 'Policy first' })
      .getByText('Export', { exact: true })
      .click();
    await submit();
    await check('Review export');
    await shot('export');
    if (process.argv.includes('--export')) {
      await submit();
      await check('Export verified');
    }
  }
  if (process.argv.includes('--sync')) {
    const fs = await import('node:fs/promises');
    const file = process.env.TEST_VARIATION;
    const cfg = JSON.parse(await fs.readFile(file, 'utf8'));
    await hit('view:variations');
    await p.locator('tr').filter({ hasText: 'Case first' }).getByText('Edit locally').first().click();
    await p.fill('dialog [name=variation]', 'Independent working copy');
    await p.fill('dialog [name=prompt]', 'First verify the payment status.');
    await submit();
    await check('Independent working copy');
    await fs.writeFile(
      file,
      JSON.stringify({ ...cfg, appendInstructions: cfg.appendInstructions + ' Confirm policy.' }),
    );
    await hit('view:overview');
    await hit('hub:sync');
    await hit('hub:plan');
    await check('Review project');
    await shot('changes');
    await submit();
    await check('Project synchronized');
    await hit('hub:sync');
    await p.locator('dialog button').filter({ hasText: 'Independent working copy' }).first().click();
    await check('Resolve conflicting edits');
    await shot('conflict');
    await text('Keep separate');
    await hit('view:variations');
    await p.locator('tr').filter({ hasText: 'Case first' }).getByText('Edit locally').first().click();
    await p.fill('dialog [name=variation]', 'Same effective instructions');
    await submit();
    await p.locator('tr').filter({ hasText: 'Same effective instructions' }).getByText('Review').click();
    await check('Matching configuration');
    await shot('matching');
    await text('Consolidate');
    await hit('view:settings');
    await check('Observe state');
    await shot('project-settings');
  }
  if (process.argv.includes('--verify')) {
    await hit('hub:agents');
    await hit('hub:all');
    await hit('view:list');
    await loc('hub:trace:0').waitFor();
    await shot('all-sessions');
    await p.locator('main tr').filter({ hasText: 'OpenWorker' }).first().click();
    await check('Transcript');
    await shot('qwen-trace');
    assert.ok((await p.locator('.steps .caption').count()) >= 4);
    const boxes = await p
      .locator('.steps .caption')
      .evaluateAll((xs) => xs.map((x) => x.getBoundingClientRect()));
    assert.ok(boxes[1].top > boxes[0].top && boxes[1].width > 30);
    await hit('back');
    await check('Agent');
    await hit('hub:agents');
    await hit('hub:one:2');
    for (const page of [
      'online',
      'review',
      'datasets',
      'rubrics',
      'home',
      'guard',
      'inline',
      'comparisons',
    ]) {
      await hit('view:' + page);
      await p.waitForFunction(
        (name) => document.title.startsWith(name),
        await loc('view:' + page).getAttribute('title'),
      );
    }
    await p.locator('[data-do^="run:"]').first().click();
    await p.locator('.answer').first().waitFor();
    await shot('full-comparison');
  }
  if (process.argv.includes('--qwen')) {
    await hit('view:variations');
    await p.locator('tr').filter({ hasText: 'Policy first' }).first().click();
    await hit('dev:sample');
    await loc('dev:trace:0').waitFor({ timeout: 150000 });
    await shot('qwen-playground');
    await hit('dev:trace:0');
    await check('Transcript');
    await shot('qwen-trace');
    await hit('view:comparisons');
    await hit('dev:compare');
    await p.fill('dialog [name=name]', 'Case first vs Policy first · external sample');
    await p.selectOption(
      'dialog [name=test_set]',
      await p
        .locator('dialog [name=test_set] option')
        .filter({ hasText: 'external' })
        .first()
        .getAttribute('value'),
    );
    await p.selectOption('dialog [name=rubric]', 'repo-billing-escalation:1');
    await p.selectOption('dialog [name=before]', 'Case first');
    await p.selectOption('dialog [name=after]', 'Policy first');
    await p.check('dialog [name=execute]');
    await shot('qwen-setup');
    await submit();
    console.log('Submitted live comparison');
    await p.locator('.answer').first().waitFor({ timeout: 300000 });
    await shot('qwen-compare');
  }
  assert.deepEqual(errors, []);
  console.log('Passed', process.argv.slice(2));
} catch (e) {
  console.log((await p.locator('body').innerText()).slice(-690));
  await shot('error');
  throw e;
} finally {
  await b.close();
}
