// No network outside loopback. The SDK talks to a single executable in a clean directory.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, cp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { Harness } from '../../typescript-sdk/dist/index.js';
import { registerAgent } from '../client/serve.mjs';

const root = await mkdtemp(join(tmpdir(), 'ow-serve-'));
const bin = join(root, 'openworker-server');
await cp(
  process.env.SERVER_BIN || fileURLToPath(new URL('../../target/debug/openworker-server', import.meta.url)),
  bin,
);
const token = randomUUID(),
  viewer = randomUUID();
let calls = 0,
  executions = 0;
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  const tool = input.messages.at(-1).role === 'user';
  const name = input.tools?.[0]?.function.name;
  const delta =
    tool && name
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'c' + ++calls,
              type: 'function',
              function: {
                name,
                arguments: JSON.stringify({
                  amount: input.messages.at(-1).content.includes('5001') ? 5001 : 15,
                }),
              },
            },
          ],
        }
      : {
          content: JSON.stringify(input.messages.at(-1)).includes('APP-15')
            ? 'Receipt APP-15'
            : 'Ask Customer Care',
        };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'response',
        choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
      }) +
      '\n\n',
  );
  res.write(
    'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 12 } }) + '\n\n',
  );
  res.end('data: [DONE]\n\n');
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');
let child, url, service;
const op = randomUUID(),
  ingest = randomUUID();
const processes = [];
let collector;
const headers = (t) => ({ headers: { authorization: 'Bearer ' + t } });
async function read(path, t = viewer, base = url) {
  const response = await fetch(base + path, headers(t));
  assert.equal(response.status, 200, path);
  return response.json();
}
async function observe(mode, port = '0') {
  const proc = spawn(bin, ['--mode', mode, '--capture-content', '--port', port], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { HOME: root, OW_OBSERVE_TOKEN: op, OW_OBSERVE_INGEST_TOKEN: ingest },
  });
  processes.push(proc);
  const lines = createInterface({ input: proc.stdout });
  const [line] = await Promise.race([
    once(lines, 'line'),
    once(proc, 'exit').then(() => {
      throw Error('Observe startup failed');
    }),
  ]);
  const origin = new URL(line.split(' ').at(-1)).origin;
  assert.equal((await read('/api/v1/overview', op, origin)).prod, mode === 'monitor');
  assert.equal((await fetch(origin)).status, mode === 'monitor' ? 404 : 200);
  assert.equal((await fetch(origin + '/v1/capabilities', headers(op))).status, 404);
  return origin;
}
async function browserTest() {
  const { chromium } = createRequire(import.meta.url)(process.env.OBSERVE_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: process.env.OBSERVE_BROWSER || 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    const errors = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', (error) => {
      errors.push(error.message);
      console.error(error.message);
    });
    const click = async (action) =>
      page
        .locator('[data-do="' + action + '"]')
        .first()
        .click();
    const shot = async (name) => {
      assert.equal(new URL(page.url()).hash.length, 0);
      if (process.env.SHOTS) {
        await mkdir(process.env.SHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.SHOTS, name + '.png'), fullPage: true });
      }
    };
    await page.goto(url + '/#' + viewer);
    await click('expand:support');
    await page.locator('details.entry').first().waitFor({ state: 'attached' });
    await page.locator('.resources details > summary').first().click();
    await page.locator('details.entry > summary').first().click();
    await shot('agents');
    await click('drill:support:guard');
    await page.locator('.sessionRow').first().click();
    await page.locator('.callmain').waitFor();
    await shot('trace');
    await click('mode:time');
    await click('inspect:meta');
    await page.locator('.waterfall').waitFor();
    await click('tab:messages');
    assert.match(await page.locator('#main').innerText(), /Receipt APP-15/);
    await click('tab:eval');
    assert.match(await page.locator('#main').innerText(), /Receipt present/);
    await click('tab:guard');
    assert.match(await page.locator('#main').innerText(), /blocked/);
    await click('back');
    await page.locator('#search').fill('Refund');
    await page.locator('.sessionRow').waitFor();
    await shot('sessions');
    assert.deepEqual(errors, []);
    console.log('PASS browser, agent details, schema, filters, trace and session tabs');
  } finally {
    await browser.close();
  }
}
async function start(capture = true) {
  child = spawn(
    bin,
    ['--mode', 'serve', '--state-dir', join(root, 'state'), ...(capture ? ['--capture-content'] : [])],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        HOME: root,
        OW_SERVE_OTLP_URL: collector + '/v1/traces',
        OW_OBSERVE_INGEST_TOKEN: ingest,
        OW_APP_TOKEN: token,
        OW_SERVE_VIEW_TOKEN: viewer,
        OW_MODEL_URL: 'http://127.0.0.1:' + model.address().port + '/v1',
      },
    },
  );
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, 'line'),
    once(child, 'exit').then(() => {
      throw Error('Failed to start');
    }),
  ]);
  url = new URL(line.split(' ')[1]).origin;
  service = await Harness.connect({
    url,
    namespace: 'default',
    credentials: { getToken: async () => token },
  });
}
async function stop() {
  service?.disconnect();
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
}
const agent = {
  name: 'support',
  title: 'Support',
  variation: 'Policy first',
  instructions: 'Check payment and report the receipt.',
  model: 'sample-model',
  tools: {
    refund: {
      description: 'Issue an approved refund',
      inputSchema: {
        type: 'object',
        properties: { amount: { type: 'integer' } },
        required: ['amount'],
        additionalProperties: false,
      },
      guard: {
        name: 'Refund limit',
        description: 'Block payments above $5,000',
        check: ({ amount }) => ({ allow: amount <= 5000, reason: 'Ask Customer Care' }),
      },
      execute: ({ amount }) => {
        executions++;
        return { receipt: 'APP-' + amount };
      },
    },
  },
  checks: {
    'Receipt present': ({ reply }) => ({ pass: reply.includes('APP-15'), reason: 'Inspect the reference.' }),
  },
};
try {
  collector = await observe('test');
  await observe('monitor');
  console.log('PASS isolated Test and Monitor');
  await start();
  assert.equal((await fetch(url + '/api/serve?hours=24', headers(token))).status, 401);
  assert.equal(
    (
      await fetch(url + '/v1/capabilities', {
        headers: { authorization: 'Bearer ' + viewer, 'x-openworker-namespace': 'default' },
      })
    ).status,
    401,
  );
  assert.deepEqual((await read('/api/serve?hours=24')).agents, []);
  const reg = await registerAgent(service, agent);
  await assert.rejects(() => registerAgent(service, agent));
  const chat = await reg.agent.newSession({ tag: 'billing' });
  const exited = once(processes[0], 'exit');
  processes[0].kill();
  await exited;
  const one = await chat.send('Refund 15', { idempotencyKey: 'first' });
  const result = await one.result();
  console.log(result.status, result.finalOutput, result.failure, executions);
  assert.equal(result.finalOutput, 'Receipt APP-15');
  assert.equal(executions, 1);
  assert.equal((await chat.send('Refund 15', { idempotencyKey: 'first' })).id, one.id);
  assert.equal(executions, 1);
  assert.equal(await observe('test', new URL(collector).port), collector);
  const denied = await (await chat.send('Refund 5001')).result();
  console.log(denied.status, denied.finalOutput, denied.failure);
  assert.equal(denied.finalOutput, 'Ask Customer Care');
  assert.equal(executions, 1);
  const view = await read('/api/serve?hours=24');
  assert.equal(view.sessions[0].hits, 1);
  assert.equal(view.sessions[0].failures, 1);
  assert.equal(view.agents[0].variants[0].online, true);
  const path = '/api/session?sid=' + chat.id;
  const detail = await read(path);
  assert.equal(detail.evidence.length, 2);
  assert.equal(detail.steps.filter((x) => x.tool).length, 1);
  assert.equal(detail.steps.filter((x) => x.enforcement === 'blocked').length, 1);
  assert.deepEqual(
    detail.scores.map((x) => x.status),
    ['pass', 'fail'],
  );
  console.log(
    'Captured steps',
    detail.steps.map((x) => x.operation),
  );
  assert.equal(detail.steps.filter((x) => x.operation === 'model.attempt').length, 4);
  let exported;
  for (let i = 0; i < 40; i++) {
    exported = await read('/api/sessions', op, collector);
    if (exported.sessions[0]?.turns === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(exported.sessions[0]?.turns, 2);
  assert.equal(exported.sessions[0].scores, 2);
  const trace = await read('/api/session?app=support&sid=' + chat.id, op, collector);
  assert.ok(
    trace.steps.some(
      (x) => x.attributes?.['observe.guardrail.tool'] === 'refund' && x.enforcement === 'blocked',
    ),
  );
  console.log(
    'PASS actual two-turn OTLP export with inline scores and guardrail to Test',
    view.sessions[0].turns,
  );
  if (process.env.OBSERVE_PLAYWRIGHT) await browserTest();
  const reference = chat.reference();
  await reg.close();
  assert.equal((await read('/api/serve?hours=24')).agents[0].variants[0].online, false);
  await assert.rejects(() => chat.send('Disconnected'));
  console.log('PASS callback, guard, idempotency, disconnect');
  await stop();
  await start(false);
  assert.equal((await read(path)).evidence.length, 0);
  assert.doesNotMatch(JSON.stringify(await read(path)), /APP-15|Refund 15/);
  const same = await registerAgent(service, agent);
  assert.equal(same.agent.id, reg.agent.id);
  const resumed = await service.resume(reference);
  assert.equal((await resumed.send('Refund 15', { idempotencyKey: 'first' })).id, one.id);
  await same.close();
  const changed = await registerAgent(service, { ...agent, instructions: 'A revised policy' });
  assert.notEqual(changed.agent.id, same.agent.id);
  await assert.rejects(() => resumed.send('Do not repin'));
  assert.equal((await read(path)).meta.pin, same.agent.id);
  await changed.close();
  const gated = await registerAgent(service, {
    ...agent,
    tools: {},
    checks: {},
    variation: 'Manual',
    requireApproval: true,
  });
  const gatedChat = await gated.agent.newSession();
  const pending = await gatedChat.send('Check flight status');
  const approval = (await pending.result()).interruptions[0];
  const decision = {
    kind: 'response',
    interaction_id: approval.id,
    response: 'once',
    binding: Object.fromEntries(
      ['bundle_digest', 'schema_digest', 'policy_digest', 'resource_policy_digest'].map((k) => [
        k,
        approval[k],
      ]),
    ),
  };
  const key = { idempotencyKey: randomUUID() };
  const receipt = await gatedChat.control(pending.id, decision, key);
  assert.deepEqual(await gatedChat.control(pending.id, decision, key), receipt);
  assert.equal((await pending.result()).status, 'completed');
  await gated.close();
  console.log('PASS interrupted turn, bound approval and idempotent receipt');
  let entered,
    count = 0;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const lost = await registerAgent(service, {
    ...agent,
    name: 'booking',
    title: 'Booking',
    tools: {
      refund: {
        ...agent.tools.refund,
        execute: async (_, ctx) => {
          count++;
          entered();
          await once(ctx.signal, 'abort');
          return { receipt: 'uncertain' };
        },
      },
    },
  });
  const other = await registerAgent(service, {
    ...agent,
    name: 'booking',
    title: 'Booking',
    variation: 'Different',
  });
  const nextChat = await lost.agent.newSession();
  const request = await nextChat.send('Refund 15');
  await Promise.race([
    started,
    new Promise((_, reject) => setTimeout(() => reject(Error('Tool not invoked')), 60000).unref()),
  ]);
  await lost.close();
  const newOwner = await registerAgent(service, { ...agent, name: 'booking', title: 'Booking' });
  const uncertain = await request.result();
  assert.equal(uncertain.status, 'failed');
  assert.equal(count, 1);
  assert.equal(executions, 1);
  assert.equal((await read('/api/session?sid=' + nextChat.id)).evidence.length, 0);
  await newOwner.close();
  await other.close();
  console.log('PASS simultaneous variations, in-flight disconnect and no callback redelivery');
  console.log('PASS private restart, reconnect, pinning and revision changes');
} finally {
  for (const proc of processes) if (proc.exitCode === null && !proc.signalCode) proc.kill();
  await stop();
  model.closeAllConnections();
  model.close();
  await rm(root, { recursive: true, force: true });
}
