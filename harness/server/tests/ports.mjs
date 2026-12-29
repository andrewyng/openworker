// No provider, model calls or fixed ports. Test every startup contract with and without an operator UI.
import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const binary =
  process.env.SERVER_BIN || fileURLToPath(new URL('../../target/debug/openworker-server', import.meta.url));
const [viewer, app, ingest] = [randomUUID(), randomUUID(), randomUUID()];
const root = await mkdtemp(join(tmpdir(), 'ow-listeners-'));
const env = { HOME: root, OW_OBSERVE_TOKEN: viewer, OW_APP_TOKEN: app, OW_OBSERVE_INGEST_TOKEN: ingest };
const get = (url, token) =>
  fetch(url, { headers: { Authorization: 'Bearer ' + token, 'x-openworker-namespace': 'default' } });
const post = (url, token) =>
  fetch(url + '/v1/traces', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: '{"resourceSpans":[]}',
  });
async function exercise(mode, headless) {
  const runtime = mode === '--serve' || mode === '--only-serve';
  const telemetry = mode !== '--only-serve';
  const args = [
    ...(mode ? [mode] : []),
    '--state-dir',
    join(root, mode || 'test'),
    ...(headless ? ['--headless'] : ['--ui-port', '0']),
    ...(runtime ? ['--runtime-port', '0'] : []),
    ...(telemetry ? ['--telemetry-port', '0'] : []),
  ];
  const proc = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const timeout = setTimeout(() => proc.kill(), 15000);
  try {
    const lines = createInterface({ input: proc.stdout });
    let ui, api, otlp;
    for await (const line of lines) {
      const [role, url] = line.split(' ');
      if (role === 'Serve' || role === 'Observe') ui = new URL(url).origin;
      if (role === 'Server') api = new URL(url).origin;
      if (role === 'OTLP') otlp = new URL(url).origin;
      if ((!runtime || api) && (!telemetry || otlp)) break;
    }
    assert.equal(!!ui, !headless);
    assert.equal(!!api, runtime);
    assert.equal(!!otlp, telemetry);
    const active = [ui, api, otlp].filter(Boolean);
    assert.equal(new Set(active).size, active.length);
    for (const listener of active) {
      const status = async (path, token) => (await get(listener + path, token)).status;
      assert.equal(await status('/', viewer), listener === ui ? 200 : 404);
      assert.equal(await status('/api/serve?hours=24', viewer), listener === ui && runtime ? 200 : 404);
      assert.equal(await status('/api/v1/overview', viewer), listener === ui && telemetry ? 200 : 404);
      assert.equal(await status('/v1/capabilities', app), listener === api ? 200 : 404);
      assert.equal((await post(listener, ingest)).status, listener === otlp ? 200 : 404);
      if (listener === ui)
        for (const key of [ingest, app])
          assert.equal(await status(runtime ? '/api/serve?hours=24' : '/api/v1/overview', key), 401);
      if (listener === otlp)
        for (const key of [viewer, app]) assert.equal((await post(listener, key)).status, 401);
      if (listener === api)
        for (const key of [viewer, ingest]) assert.equal(await status('/v1/capabilities', key), 401);
    }
    console.log('PASS', mode || 'Test', headless ? 'headless' : 'dashboard');
  } finally {
    clearTimeout(timeout);
    if (proc.exitCode === null && !proc.signalCode) {
      const done = once(proc, 'exit');
      proc.kill();
      await done;
    }
  }
}
try {
  for (const mode of ['', '--monitor', '--serve', '--only-serve'])
    for (const headless of [false, true]) await exercise(mode, headless);
  for (const args of [
    ['--serve', '--monitor'],
    ['--only-serve', '--telemetry-port', '0'],
    ['--monitor', '--runtime-port', '0'],
    ['--headless', '--ui-port', '0'],
    ['--serve', '--only-serve'],
  ]) {
    const result = spawnSync(binary, args, { env, timeout: 3000 });
    assert.equal(result.status, 1, JSON.stringify(args));
  }
  console.log('PASS incompatible flags');
} finally {
  await rm(root, { recursive: true, force: true });
}
