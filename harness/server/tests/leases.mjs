// A leased tool on a server: its image reaches the model only while the
// application has reported the access as on and still says yes when asked.
// One real server, a model on loopback, and an application that plays the helper.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ComputerHelper, Harness } from '../../typescript-sdk/dist/index.js';
import { registerAgent } from '../client/serve.mjs';

const exe = process.platform === 'win32' ? '.exe' : '';
const bin =
  process.env.SERVER_BIN || fileURLToPath(new URL('../../target/debug/openworker-server' + exe, import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'ow-leases-'));
const token = randomUUID();
// A PNG header followed by bytes that occur nowhere else.
const base64 = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(randomUUID())]).toString('base64');
const picture = { [Symbol.for('openworker.toolImageResult')]: true, data: { seen: 'a window' }, image: { mimeType: 'image/png', base64 } };

// The model calls the tool once, then answers. `seen` says whether the request
// that followed the tool call carried the picture.
let calls = 0;
let expected = base64;
let wanted = {}; // what the model asks the tool for
const seen = [];
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  const image = body.includes('"image_url"');
  const first = input.messages.at(-1).role === 'user' && !image;
  const name = input.tools?.[0]?.function.name;
  if (!first) seen.push(image);
  if (image && expected) assert.ok(body.includes(expected), 'another picture than the tool returned');
  const delta = first
    ? { tool_calls: [{ index: 0, id: 'c' + ++calls, type: 'function', function: { name, arguments: JSON.stringify(wanted) } }] }
    : { content: 'Done' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(
    'data: ' +
      JSON.stringify({ id: 'r', choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] }) +
      '\n\n',
  );
  res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 12 } }) + '\n\n');
  res.end('data: [DONE]\n\n');
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');

const child = spawn(bin, ['--only-serve', '--headless', '--runtime-port', '0', '--state-dir', join(root, 'state')], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'inherit'],
  env: {
    HOME: root,
    USERPROFILE: root,
    SystemRoot: process.env.SystemRoot,
    OW_APP_TOKEN: token,
    OW_MODEL_URL: 'http://127.0.0.1:' + model.address().port + '/v1',
  },
});
let runtime;
for await (const line of createInterface({ input: child.stdout })) {
  const [role, address] = line.split(' ');
  if (role === 'Server') {
    runtime = new URL(address).origin;
    break;
  }
}
assert.ok(runtime, 'Server stopped before startup');
const service = await Harness.connect({ url: runtime, namespace: 'default', credentials: { getToken: async () => token } });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(50);
  }
  assert.fail('Timed out waiting for ' + what);
}

// What the helper would do: it answers the server's questions and hears the end.
const events = [];
let sharing = true;
let during; // runs inside the tool call
const reg = await registerAgent(service, {
  name: 'screen',
  model: 'sample-model',
  instructions: 'Look at the screen.',
  tools: {
    look: {
      description: 'Look at the screen.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_, ctx) => {
        await during?.(ctx);
        return picture;
      },
      lease: (event) => {
        events.push(event);
        return sharing;
      },
    },
  },
});
const on = (number, remainingSeconds = 600) => ({ number, enabled: true, remainingSeconds, status: { on: true } });
async function turn(chat) {
  const before = seen.length;
  const result = await (await chat.send('Look at the screen')).result();
  assert.equal(result.finalOutput, 'Done', result.failure);
  assert.equal(seen.length, before + 1);
  return seen.at(-1);
}
try {
  assert.equal(service.capabilities.features.toolLeases, true);

  // 1. Nothing reported: the picture is dropped, and nobody is asked.
  const quiet = await reg.agent.newSession();
  assert.equal(await turn(quiet), false);
  assert.equal(events.filter((e) => e.kind === 'imageCheck').length, 0);
  console.log('PASS no report, no picture');

  // 2. Reported on before the run: kept by the server, handed to the run's engine.
  const chat = await reg.agent.newSession();
  assert.equal(await reg.reportToolAccess('look', chat.id, on(1)), true);
  assert.equal(await turn(chat), true);
  assert.ok(events.some((e) => e.kind === 'imageCheck' && e.sessionId === chat.id));
  await until(() => events.some((e) => e.kind === 'turnFinished' && e.sessionId === chat.id), 'the end of the turn');
  console.log('PASS access on, the picture is sent after the application was asked');

  // 3. The server stops its engine after each run. That is not the person ending
  //    the access: nothing is revoked and the next run still has it.
  await wait(500);
  assert.equal(events.filter((e) => e.kind === 'revoked').length, 0);
  assert.equal(await turn(chat), true);
  console.log('PASS access for the session outlives one run');

  // 4. An older or equal report changes nothing; a newer "off" ends it.
  assert.equal(await reg.reportToolAccess('look', chat.id, { number: 1, enabled: false }), false);
  assert.equal(await turn(chat), true);
  assert.equal(await reg.reportToolAccess('look', chat.id, { number: 2, enabled: false }), true);
  assert.equal(await turn(chat), false);
  console.log('PASS only a newer report counts, and off means off');

  // 5. Reported on, but the application says no when asked.
  const refused = await reg.agent.newSession();
  await reg.reportToolAccess('look', refused.id, on(1));
  sharing = false;
  assert.equal(await turn(refused), false);
  sharing = true;
  console.log('PASS a no at the last moment drops the picture');

  // 6. The time ran out between two runs: the server ends it by its own clock.
  const short = await reg.agent.newSession();
  await reg.reportToolAccess('look', short.id, on(1, 1));
  await wait(1200);
  assert.equal(await turn(short), false);
  console.log('PASS access ends by the server clock');

  // 7. Access given while the run is under way reaches that run's engine.
  const late = await reg.agent.newSession();
  during = (ctx) => reg.reportToolAccess('look', ctx.sessionId, on(1));
  assert.equal(await turn(late), true);
  during = undefined;
  console.log('PASS a report during the run is passed on');

  // 8. Only the application's own sessions and leased tools.
  await assert.rejects(() => reg.reportToolAccess('look', 'no-such-session', on(1)));
  await assert.rejects(() =>
    service.json('POST', '/v1/callbacks/access', { owner: { pin: 'x', key: 'y' }, tool: 'look', sessionId: chat.id, access: on(9) }),
  );
  console.log('PASS reports for other sessions or from other connections are refused');

  // 9. A cancelled run ends the access: the application hears it, and the next
  //    run has no access until it is given again.
  const stopped = await reg.agent.newSession();
  await reg.reportToolAccess('look', stopped.id, on(1));
  let entered;
  const inside = new Promise((resolve) => (entered = resolve));
  during = (ctx) => {
    entered();
    return new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
  };
  const run = await stopped.send('Look');
  await inside;
  await stopped.control(run.id, { kind: 'cancel' });
  await until(() => events.some((e) => e.kind === 'revoked' && e.sessionId === stopped.id), 'the stop notice');
  await run.result().catch(() => {});
  during = undefined;
  assert.equal(await turn(stopped), false);
  console.log('PASS a cancelled run ends the access');

  // 9b. The same for a run that never reached an engine: it waits for an
  //     approval, the person stops it, and the application still hears it.
  await reg.close();
  const heard = [];
  const gated = await registerAgent(service, {
    name: 'screen',
    model: 'sample-model',
    instructions: 'Look at the screen.',
    variation: 'Manual',
    requireApproval: true,
    tools: {
      look: {
        description: 'Look at the screen.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => picture,
        lease: (event) => {
          heard.push(event);
          return true;
        },
      },
    },
  });
  const held = await gated.agent.newSession();
  await gated.reportToolAccess('look', held.id, on(1));
  const waiting = await held.send('Look');
  assert.equal((await waiting.result()).status, 'interrupted');
  await held.control(waiting.id, { kind: 'cancel' });
  await until(() => heard.some((e) => e.kind === 'revoked' && e.sessionId === held.id), 'the stop notice for a waiting run');
  await wait(300);
  assert.equal(heard.filter((e) => e.kind === 'revoked').length, 1);
  await gated.close();
  console.log('PASS stopping a run that waits for approval ends the access');

  // 10. The whole chain with the SDK's helper class: the application gives the
  //     class's tool to registerAgent, and enable / disable on this machine
  //     decide what the model sees. The helper here is a stand-in with no screen.
  wanted = { action: 'observe' };
  const fake = fileURLToPath(new URL('../../typescript-sdk/test/fake-computer-helper.mjs', import.meta.url));
  const helper = await ComputerHelper.start({ path: process.execPath, args: [fake] });
  const app = await registerAgent(service, {
    name: 'desk',
    model: 'sample-model',
    instructions: 'Use the computer.',
    tools: { computer_use: helper.tool() },
  });
  helper.attach(app);
  try {
    expected = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('pixels')]).toString('base64');
    const desk = await app.agent.newSession();
    const screen = helper.session(desk.id);
    assert.equal(await turn(desk), false);
    assert.equal((await screen.enable({ input: false, forSession: true })).enabled, true);
    assert.equal(await turn(desk), true);
    assert.equal(await turn(desk), true);
    await screen.disable();
    assert.equal(await turn(desk), false);
    // Access for one turn: the first turn has it, the next does not.
    await screen.enable({ input: false });
    assert.equal(await turn(desk), true);
    for (let i = 0; i < 100 && (await screen.status()).enabled; i++) await wait(50);
    assert.equal((await screen.status()).offReason, 'task_finished');
    assert.equal(await turn(desk), false);
    console.log('PASS the helper class: enable and disable on this machine decide what the model sees');
  } finally {
    await helper.close();
    await app.close().catch(() => {});
  }

  // 11. The same with the real helper program and the real screen. Asked for
  //     with LEASES_REAL_HELPER=<path>: it takes a screenshot of this machine,
  //     which goes to the stand-in model above and nowhere else.
  if (process.env.LEASES_REAL_HELPER) {
    const real = await ComputerHelper.start({ path: process.env.LEASES_REAL_HELPER });
    const live = await registerAgent(service, {
      name: 'real-desk',
      model: 'sample-model',
      instructions: 'Use the computer.',
      tools: { computer_use: real.tool() },
    });
    real.attach(live);
    try {
      expected = undefined;
      const desk = await live.agent.newSession();
      const screen = real.session(desk.id);
      const status = await screen.enable({ input: false, forSession: true });
      const shown = status.enabled && (await turn(desk));
      if (!shown && (await screen.status()).offReason === 'screen_locked') {
        console.log('SKIP the real helper: the screen is locked');
      } else {
        assert.equal(shown, true);
        await screen.disable();
        assert.equal(await turn(desk), false);
        console.log('PASS the real helper: a real screenshot reaches the model only while access is on');
      }
    } finally {
      await real.close();
      await live.close().catch(() => {});
    }
  }
} finally {
  await reg.close().catch(() => {});
  service.disconnect();
  child.kill();
  await once(child, 'exit').catch(() => {});
  model.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
