// Read project declarations in Test without manufacturing sessions or grading jobs.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, batch, span } from './workflow.mjs';

const root = await mkdtemp(join(tmpdir(), 'observe-definitions-'));
const write = (name, data) => writeFile(join(root, name + '.json'), JSON.stringify(data));
const app = 'sample-shop';
const declared = {
  id: 'helper',
  name: 'Shop helper',
  description: 'Pick a toy',
  model: 'shop-model',
  tools: ['store.search'],
  instructions: 'Only use <catalog> items.\nCheck stock.',
};
const manifest = {
  format: 'openworker/v1',
  id: app,
  name: 'Sample Shop',
  agents: ['helper'],
  variations: ['brief'],
};
let f, browser;
try {
  await mkdir(join(root, 'agents'));
  await mkdir(join(root, 'variations'));
  await write('project', manifest);
  await write('agents/helper', { ...declared, unrelated: 'never-display-this' });
  await write('agents/unlisted', { ...declared, id: 'unlisted' });
  await write('variations/brief', {
    id: 'brief',
    name: 'Brief answer',
    agent: 'helper',
    hypothesis: 'Less repetition',
    appendInstructions: 'Limit to two lines.',
    addTools: ['store.compare'],
  });
  f = await fixture('dev', root);
  const index = (service = app) => f.api('api/v1/quality/test-index', { app: service });
  const initial = await f.api('api/v1/overview');
  assert.equal(initial.app, app);
  assert.equal(initial.projectName, manifest.name);
  assert.deepEqual(initial.sources, [app]);
  assert.deepEqual(initial.sessions, []);
  const data = await index();
  assert.equal(data.definitions.length, 1);
  assert.equal(data.definitions[0].name, declared.name);
  assert.equal(data.definitions[0].variations[0].id, 'brief');
  assert.deepEqual(data.runs, []);
  assert.deepEqual(data.catalogs, []);
  assert.doesNotMatch(JSON.stringify(data), /never-display-this/);
  assert.deepEqual((await index('unrelated')).definitions, []);
  let page;
  const errors = [];
  if (process.env.OBSERVE_PLAYWRIGHT) {
    const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT);
    browser = await chromium.launch({ channel: process.env.OBSERVE_BROWSER });
    page = await browser.newPage({ viewport: { width: 1066, height: 769 } });
    page.setDefaultTimeout(5000);
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(f.url());
    await page.click('[data-do="view:agents"]');
    await page.waitForSelector('.agentInstructions pre');
    assert.equal(await page.innerText('.agentInstructions pre'), declared.instructions);
    assert.match(await page.innerText('main'), /No sessions yet/);
    await page.click('.agDisclosure');
    await page.getByText('Brief answer', { exact: true }).click();
    await page.getByText('Limit to two lines.', { exact: true }).waitFor();
    assert.match(await page.innerText('main'), /store.compare/);
  }
  const refresh = () => f.api('api/v1/definitions/refresh', {});
  await write('agents/helper', {
    ...declared,
    instructions: 'Check availability first.',
    tools: ['store.check_inventory'],
  });
  if (page) {
    assert.equal(await page.locator('header .status, header [data-do="copyLink"]').count(), 0);
    await page.click('[data-do="reload"]');
    await page.getByText('Check availability first.', { exact: true }).waitFor();
    assert.match(await page.innerText('.agentInfo'), /store.check_inventory/);
  } else await refresh();
  const refreshed = await index();
  assert.equal(refreshed.definitions[0].instructions, 'Check availability first.');
  await writeFile(join(root, 'agents/helper.json'), '{');
  await f.api('api/v1/definitions/refresh', {}, 400);
  assert.deepEqual((await index()).definitions, refreshed.definitions);
  await write('agents/helper', declared);
  await write('project', { ...manifest, id: 'other' });
  await f.api('api/v1/definitions/refresh', {}, 400);
  assert.deepEqual((await index()).definitions, refreshed.definitions);
  await write('project', manifest);
  await mkdir(join(root, 'quality/test-plans'), { recursive: true });
  await mkdir(join(root, 'quality/evaluators'));
  const catalog = { agent: 'helper', evaluators: ['inventory'], plans: [
    { name: 'Find toys', goal: 'Check stock', groups: [['Stock', 'Available items']], cases: [
      { id: 'available', group: 0, title: 'Available', expected: 'Shows a toy', messages: ['Toy?'] }
    ] }
  ] };
  const shared = { id: 'inventory', name: 'Inventory', checks: [{ name: 'Lookup', type: 'Tool called', text: 'store.search' }] };
  await write('quality/test-plans/helper', catalog);
  await write('quality/evaluators/inventory', shared);
  await refresh();
  const [pinned] = (await index()).catalogs;
  assert.deepEqual(pinned.checks, shared.checks);
  assert.deepEqual(pinned.plans, catalog.plans);
  assert.equal(pinned.rubric.rev, 1);
  await refresh();
  assert.deepEqual((await index()).catalogs, [pinned]);
  await write('quality/test-plans/helper', { ...catalog, evaluators: ['../secret'] });
  await f.api('api/v1/definitions/refresh', {}, 400);
  assert.deepEqual((await index()).catalogs, [pinned]);
  await write('quality/test-plans/helper', catalog);
  shared.checks[0].name = 'Updated lookup';
  await write('quality/evaluators/inventory', shared);
  await refresh();
  assert.equal((await index()).catalogs[0].rubric.rev, 2);
  assert.deepEqual((await index('other')).catalogs, []);
  const record = (i, model) =>
    span(
      i,
      1,
      {
        'openworker.project.id': app,
        'openworker.agent.id': 'helper',
        'openworker.variation.id': 'brief',
        'gen_ai.request.model': model,
      },
      'one',
    );
  await f.api('v1/traces', batch([record(1, 'model-a'), record(2, 'model-b'), record(3, 'model-a')], app));
  const overview = await f.api('api/v1/overview');
  assert.equal(overview.sessions.length, 1);
  assert.deepEqual(overview.sessions[0].models.sort(), ['model-a', 'model-b']);
  assert.deepEqual(overview.sources, [app]);
  if (page) {
    await page.click('[data-do="reload"]');
    await page.locator('.agentCard .panelhead').getByText('1 session').waitFor();
    assert.equal(await page.locator('.agentCard').count(), 1);
    assert.doesNotMatch(await page.innerText('.agentInfo'), /Configured model|shop-model/);
    assert.match(await page.innerText('.agentInfo'), /model-a/);
    assert.match(await page.innerText('.agentInfo'), /model-b/);
    await page.click('[data-do="testLayout:tiles"]');
    await page.waitForSelector('.agGrid.tiles');
    assert.deepEqual(errors, []);
  }
  await write('agents/helper', { ...declared, name: 'Renamed helper' });
  await write('project', { ...manifest, agents: ['helper', 'unlisted'] });
  await refresh();
  const updated = await index();
  assert.equal(updated.definitions[0].name, 'Renamed helper');
  assert.equal(updated.definitions.length, 2);
  assert.deepEqual(updated.definitions[1].variations, []);
  assert.equal((await f.api('api/v1/overview')).sessions.length, 1);
  await f.close();
  f = await fixture('prod', root);
  assert.deepEqual((await f.api('api/v1/overview')).sources, []);
  await f.api('api/v1/quality/test-index', { app }, 400);
  await f.api('api/v1/definitions/refresh', {}, 404);
  console.log(
    'PASS project-only Test, declared variations, distinct observed models, reload and Monitor isolation',
  );
} finally {
  await browser?.close();
  await f?.close();
  await rm(root, { recursive: true, force: true });
}
