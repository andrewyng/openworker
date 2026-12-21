// Opt-in hardware qualification. Only the server process receives model credentials.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Harness } from '../../../typescript-sdk/dist/index.js';

export async function serve(exercise, { monitor = false } = {}) {
  const { OW_MODEL_URL, OW_MODEL_KEY_FILE, OW_TEST_MODEL } = process.env;
  if (!OW_MODEL_URL || !OW_TEST_MODEL) throw Error('Set OW_MODEL_URL and OW_TEST_MODEL explicitly');
  const root = await mkdtemp(join(process.env.OW_TEST_ROOT || tmpdir(), 'ow-live-'));
  const token = randomUUID(),
    viewer = randomUUID();
  const bin = resolve(process.env.SERVER_BIN || 'target/release/openworker-server');
  const args = monitor
    ? ['--serve', '--telemetry-port', '0', '--ui-port', '0']
    : ['--only-serve', '--headless'];
  const child = spawn(bin, [...args, '--runtime-port', '0', '--state-dir', join(root, 'state')], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      HOME: root,
      PATH: process.env.PATH,
      OW_MODEL_URL,
      OW_APP_TOKEN: token,
      OW_SERVE_VIEW_TOKEN: viewer,
      ...(OW_MODEL_KEY_FILE && { OW_MODEL_KEY: (await readFile(OW_MODEL_KEY_FILE, 'utf8')).trim() }),
    },
  });
  const clients = [];
  const lines = createInterface({ input: child.stdout });
  const endpoints = {};
  const shutdown = () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
  };
  process.once('exit', shutdown);
  try {
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(Error('Startup timed out')), 30000);
      timer.unref();
      child.once('error', fail);
      child.once('exit', () => fail(Error('Server stopped before startup')));
      lines.on('line', (line) => {
        const match = /^(Server|Monitor|Serve|OTLP) (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
        if (!match) return;
        endpoints[match[1]] = match[2];
        if (endpoints.Server && (!monitor || endpoints.Monitor || endpoints.Serve)) {
          clearTimeout(timer);
          ok();
        }
      });
    });
    const connect = async () => {
      const client = await Harness.connect({
        url: endpoints.Server,
        namespace: 'default',
        credentials: { getToken: async () => token },
      });
      clients.push(client);
      if (!client.capabilities.features?.standalone) throw Error('Expected standalone');
      return client;
    };
    console.log(JSON.stringify({ root, model: OW_TEST_MODEL, monitor, arch: process.arch }));
    return await exercise({
      connect,
      root,
      owner: await connect(),
      model: OW_TEST_MODEL,
      endpoints,
      token,
      viewer,
    });
  } finally {
    for (const client of clients) client.disconnect();
    if (child.exitCode === null && !child.signalCode) {
      const done = once(child, 'exit');
      shutdown();
      await done;
    }
    process.off('exit', shutdown);
    lines.close();
  }
}
