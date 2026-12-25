// The class that starts the computer-use helper for an application whose engine
// runs on a server. First with a stand-in helper (same lines, no screen), so
// every path runs anywhere. Then with the real helper program when it is built.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ComputerHelper, ComputerUseError, HarnessError, ToolImageResult } from '../dist/index.js';

const fake = fileURLToPath(new URL('./fake-computer-helper.mjs', import.meta.url));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(50);
  }
  assert.fail('Timed out waiting for ' + what);
}
async function started(env = {}) {
  const before = { ...process.env };
  Object.assign(process.env, env);
  const helper = await ComputerHelper.start({ path: process.execPath, args: [fake] }).finally(() => {
    for (const key of Object.keys(env)) delete process.env[key];
    Object.assign(process.env, before);
  });
  const reports = [];
  helper.attach({
    reportToolAccess: async (tool, sessionId, access) => {
      reports.push({ tool, sessionId, ...access });
      return true;
    },
  });
  return { helper, reports, tool: helper.tool() };
}
const context = (sessionId) => ({ sessionId, turnId: 't', callId: 'c', signal: new AbortController().signal });
const sent = async (helper, reports, count) => {
  await until(() => reports.length >= count, count + ' reports');
  await wait(100);
  assert.equal(reports.length, count);
};

test('the tool is the helper’s own description, ready for registerAgent', async () => {
  const { helper, tool } = await started();
  assert.equal(tool.description, 'Use the computer.');
  assert.deepEqual(tool.inputSchema, { type: 'object' });
  assert.equal(tool.version, '1');
  assert.equal(typeof tool.execute, 'function');
  assert.equal(typeof tool.lease, 'function');
  await helper.close();
});

test('nothing works before access is given, and the model is told why', async () => {
  const { helper, reports, tool } = await started();
  assert.deepEqual(await helper.session('a').status(), {
    enabled: false, input: false, forSession: false, paused: false, apps: [], offReason: 'not_enabled',
  });
  const refused = await tool.execute({ action: 'observe' }, context('a'));
  assert.equal(refused.error.code, 'computer_access_disabled');
  assert.equal(await tool.lease({ kind: 'imageCheck', sessionId: 'a' }), false);
  // Said once: off. Saying the same again is not a report.
  await sent(helper, reports, 1);
  assert.deepEqual(reports[0], {
    tool: 'computer_use', sessionId: 'a', number: 1, enabled: false, remainingSeconds: 0,
    status: { enabled: false, reason: 'not_enabled' }, consentCoversCalls: false, keepsImages: false,
  });
  await helper.close();
});

test('giving access is reported with what was granted, and a call returns the picture', async () => {
  const { helper, reports, tool } = await started();
  const screen = helper.session('a');
  const status = await screen.enable({ input: false, forSession: true, minutes: 2 });
  assert.equal(status.enabled, true);
  assert.equal(status.input, false);
  assert.equal(status.forSession, true);
  await sent(helper, reports, 1);
  assert.equal(reports[0].enabled, true);
  assert.equal(reports[0].consentCoversCalls, true);
  assert.equal(reports[0].keepsImages, false);
  assert.ok(reports[0].remainingSeconds > 100 && reports[0].remainingSeconds <= 120);
  assert.deepEqual(reports[0].record, { action: 'enable', input: false, duration_seconds: 120, scope: 'session', enabled: true });
  const seen = await tool.execute({ action: 'observe' }, context('a'));
  assert.ok(seen instanceof ToolImageResult);
  assert.deepEqual(seen.data, { action: 'observe' });
  assert.equal(seen.image.mimeType, 'image/png');
  assert.equal(await tool.lease({ kind: 'imageCheck', sessionId: 'a' }), true);
  // Time passing alone is not news: the server counts it down itself.
  await wait(1100);
  await screen.status();
  await sent(helper, reports, 1);
  await helper.close();
});

test('ending access is reported, with how it ended', async () => {
  const { helper, reports, tool } = await started();
  const screen = helper.session('a');
  await screen.enable({ input: true, forSession: true });
  await screen.disable();
  await sent(helper, reports, 2);
  assert.equal(reports[1].number, 2);
  assert.equal(reports[1].enabled, false);
  assert.equal(reports[1].keepsImages, false);
  assert.deepEqual(reports[1].record, { action: 'disable' });
  assert.equal(await tool.lease({ kind: 'imageCheck', sessionId: 'a' }), false);

  // A stop from the server ends it at the helper, and the ending is reported.
  await screen.enable({ input: true, forSession: true });
  await tool.lease({ kind: 'revoked', sessionId: 'a' });
  await sent(helper, reports, 4);
  assert.equal(reports[3].enabled, false);
  assert.deepEqual(reports[3].record, { action: 'ended', reason: 'stopped' });
  assert.equal((await screen.status()).offReason, 'stopped');
  await helper.close();
});

test('access for one turn ends with the turn; access for the session does not', async () => {
  const { helper, reports, tool } = await started();
  const screen = helper.session('a');
  await screen.enable({ input: true });
  await tool.lease({ kind: 'turnFinished', sessionId: 'a', completed: true });
  await sent(helper, reports, 2);
  assert.deepEqual(reports[1].record, { action: 'ended', reason: 'task_finished' });
  await screen.enable({ input: true, forSession: true });
  await tool.lease({ kind: 'turnFinished', sessionId: 'a', completed: true });
  await sent(helper, reports, 3);
  assert.equal(reports[2].enabled, true);
  assert.equal((await screen.status()).enabled, true);
  await helper.close();
});

test('access the person ended at the machine is noticed and reported without being asked', async () => {
  const { helper, reports } = await started({ FAKE_STOP_AFTER_MS: '300' });
  await helper.session('a').enable({ input: true, forSession: true });
  await until(() => reports.length >= 2, 'the report of the stop');
  assert.equal(reports[1].enabled, false);
  assert.deepEqual(reports[1].record, { action: 'ended', reason: 'emergency_stop' });
  await helper.close();
});

test('one session holds the screen; another is refused as busy', async () => {
  const { helper } = await started();
  await helper.session('a').enable({ input: false, forSession: true });
  await assert.rejects(
    () => helper.session('b').enable({ input: false }),
    (error) => error instanceof ComputerUseError && error.reason === 'busy',
  );
  await helper.close();
});

test('a helper that stops takes every access with it, and the next request starts a new one', async () => {
  const { helper, reports, tool } = await started();
  const screen = helper.session('a');
  await screen.enable({ input: true, forSession: true });
  // The helper dies in the middle of a call: the call fails, it is not retried.
  await assert.rejects(() => tool.execute({ action: 'crash' }, context('a')), /helper stopped/);
  await until(() => reports.some((r) => r.enabled === false), 'the report that access is gone');
  const off = reports.find((r) => r.enabled === false);
  assert.equal(off.remainingSeconds, 0);
  assert.ok(off.number > reports[0].number);
  // A new helper has no access: the person has to give it again.
  assert.equal((await screen.status()).enabled, false);
  assert.equal(await tool.lease({ kind: 'imageCheck', sessionId: 'a' }), false);
  await helper.close();
});

test('a report that could not be delivered is said again', async () => {
  const helper = await ComputerHelper.start({ path: process.execPath, args: [fake] });
  let fail = true;
  const reports = [];
  helper.attach({
    reportToolAccess: async (tool, sessionId, access) => {
      if (fail) throw Error('offline');
      reports.push(access);
      return true;
    },
  });
  const screen = helper.session('a');
  await screen.enable({ input: false, forSession: true });
  await wait(100);
  fail = false;
  await screen.status();
  await until(() => reports.length === 1, 'the repeated report');
  assert.equal(reports[0].enabled, true);
  assert.equal(reports[0].number, 2);
  await helper.close();
});

test('after close nothing is started again', async () => {
  const { helper } = await started();
  await helper.close();
  await assert.rejects(() => helper.session('a').status(), (error) => error instanceof HarnessError && error.code === 'Closed');
});

test('a program that is not the matching helper is refused at start', async () => {
  await assert.rejects(
    () => ComputerHelper.start({ path: fileURLToPath(new URL('./no-such-helper', import.meta.url)) }),
    (error) => error instanceof HarnessError && error.code === 'Setup',
  );
  process.env.FAKE_PROTOCOL = '2';
  try {
    await assert.rejects(
      () => ComputerHelper.start({ path: process.execPath, args: [fake] }),
      (error) => error instanceof HarnessError && error.code === 'Setup' && /does not match/.test(error.message),
    );
  } finally {
    delete process.env.FAKE_PROTOCOL;
  }
  const before = process.env.OPENWORKER_COMPUTER_HELPER;
  delete process.env.OPENWORKER_COMPUTER_HELPER;
  await assert.rejects(() => ComputerHelper.start(), (error) => error instanceof HarnessError && error.code === 'Setup');
  if (before !== undefined) process.env.OPENWORKER_COMPUTER_HELPER = before;
});

// The real program. Built with: cargo build -p openworker-computer-tools
const exe = process.platform === 'win32' ? '.exe' : '';
const real =
  process.env.OPENWORKER_COMPUTER_HELPER ||
  fileURLToPath(new URL('../../target/debug/openworker-computer-helper' + exe, import.meta.url));

test('the real helper program answers through the same class', { skip: !existsSync(real) && 'helper not built' }, async () => {
  const helper = await ComputerHelper.start({ path: real });
  const reports = [];
  helper.attach({ reportToolAccess: async (tool, sessionId, access) => (reports.push(access), true) });
  const tool = helper.tool();
  assert.equal(tool.inputSchema.type, 'object');
  assert.ok(tool.description.length > 20);
  const screen = helper.session('a');
  assert.equal((await screen.status()).offReason, 'not_enabled');
  const refused = await tool.execute({ action: 'observe' }, context('a'));
  assert.equal(refused.error.code, 'computer_access_disabled');
  assert.equal(await tool.lease({ kind: 'imageCheck', sessionId: 'a' }), false);
  await screen.pause();
  await screen.resume();
  await assert.rejects(() => screen.enable({ input: true, minutes: 0 }), /1 minute/);
  if (process.platform !== 'win32') {
    await assert.rejects(
      () => screen.enable({ input: false }),
      (error) => error instanceof ComputerUseError && error.reason === 'unsupported_platform',
    );
  }
  await until(() => reports.length >= 1, 'the first report');
  assert.equal(reports[0].enabled, false);
  await helper.close();
});
