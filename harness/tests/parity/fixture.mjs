import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Harness } from '../../typescript-sdk/dist/index.js';

export function tool(name, args) {
  return {
    tool_calls: [
      { index: 0, id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ],
  };
}
export function response(item, value) {
  const binding = Object.fromEntries(
    ['bundle_digest', 'schema_digest', 'policy_digest', 'resource_policy_digest'].map((k) => [k, item[k]]),
  );
  return { kind: 'response', interaction_id: item.id, response: value, binding };
}
export async function fixture(next, exercise) {
  const root = await mkdtemp(join(tmpdir(), 'ow-session-'));
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const piece of req) raw += piece;
    const delta = await next(JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const choices = [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }];
    res.end('data: ' + JSON.stringify({ id: randomUUID(), choices }) + '\n\ndata: [DONE]\n\n');
  });
  const token = randomUUID();
  let child;
  const sessions = [];
  try {
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const baseUrl = 'http://127.0.0.1:' + model.address().port + '/v1';
    const bin = join(root, 'openworker-server');
    await copyFile(resolve('target/debug/openworker-server'), bin);
    child = spawn(
      bin,
      ['--only-serve', '--runtime-port', '0', '--ui-port', '0', '--state-dir', join(root, 'state')],
      {
        cwd: root,
        env: { HOME: root, OW_APP_TOKEN: token, OW_SERVE_VIEW_TOKEN: randomUUID(), OW_MODEL_URL: baseUrl },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    let url;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('Server ')) {
        url = new URL(line.split(' ')[1]).origin;
        break;
      }
    }
    assert.ok(url);
    const connect = async () => {
      const service = await Harness.connect({
        url,
        namespace: 'default',
        credentials: { getToken: async () => token },
      });
      sessions.push(service);
      return service;
    };
    await exercise({ root, baseUrl, connect, owner: await connect() });
  } finally {
    for (const s of sessions) s.disconnect();
    if (child?.exitCode === null && !child.signalCode) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    model.closeAllConnections();
    model.close();
    await rm(root, { recursive: true, force: true });
  }
}
