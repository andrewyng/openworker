import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixture, span, batch, attributes, until } from './workflow.mjs';

const f = await fixture(process.env.OBSERVE_TEST_MODE);
const { api } = f,
  app = 'outside';
const save = (kind, data) => api('api/save', { app, kind, name: 'External', data });
const read = () => api('api/library?app=outside&run_kind=comparison');
const detail = () => api('api/session?app=outside&sid=original');
try {
  const rubric = await save('rubric', {
    checks: [{ type: 'Text contains', text: 'Resolved', name: 'Resolved' }],
  });
  const policy = {
    rubric,
    tag: 'billing',
    sample: 100,
    scope: 'session',
    interval: 60,
    hours: 24,
    active: true,
    review: true,
  };
  for (const invalid of [0, 1.5, 43201, null])
    await api(
      'api/save',
      { app, kind: 'policy', name: 'Invalid', data: { ...policy, inactivityMinutes: invalid } },
      400,
    );
  await api(
    'api/save',
    { app, kind: 'policy', name: 'Turn', data: { ...policy, scope: 'turn', inactivityMinutes: 1 } },
    400,
  );
  await save('policy', { ...policy, active: false });
  assert.equal((await read()).docs.find((d) => d.kind === 'policy').data.inactivityMinutes, 10);
  const p = await save('policy', { ...policy, inactivityMinutes: 1 });
  const scan = () => api('api/scan', { app, id: p.id });
  const event = (n, id, release, answer) => ({
    ...span(n, n),
    attributes: attributes({
      ...(id && { 'session.id': id }),
      'gen_ai.agent.version': release,
      'observe.tag': 'billing',
      'input.value': 'Question ' + n,
      'output.value': answer,
      'openinference.span.kind': 'LLM',
    }),
  });
  const initial = batch(
    [
      event(1, 'original', 'v1', 'Unanswered'),
      event(2, 'different', 'v2', 'Resolved'),
      event(3, null, 'v1', 'No session'),
    ],
    app,
  );
  await api('v1/traces', initial);
  await scan();
  assert.equal((await read()).online.length, 0);
  const feed = await api('api/sessions?app=outside');
  assert.equal(feed.sdk, false);
  assert.deepEqual(feed.versions, []);
  const test_set = await save('test_set', {
    cases: [{ name: 'X', input: 'hello', reply: 'Resolved', expected: 'Resolved' }],
  });
  await api(
    'api/experiment',
    { app, name: 'unavailable', test_set, rubric, versions: ['v3', 'v4'], execute: true },
    400,
  );
  await f.start();
  await sleep(5000);
  await api('v1/traces', initial);
  await sleep(56000);
  await api('v1/traces', batch([event(4, 'original', 'v2', 'Resolved')], app));
  await scan();
  const result = await until(read, (l) => l.recorded.length === 2);
  assert.deepEqual(
    result.recorded.map((v) => [v.release, v.total, v.passed, v.failed]),
    [
      ['v1', 1, 0, 1],
      ['v2', 1, 1, 0],
    ],
  );
  const first = (await detail()).online[0];
  assert.equal(first.closedBy, 'inactivity');
  assert.equal(first.case.reply, 'Unanswered');
  assert.equal(first.grade.status, 'fail');
  await f.start();
  await api('v1/traces', batch([event(5, 'original', 'v3', 'Resolved')], app));
  await scan();
  await sleep(1500);
  const session = await detail();
  assert.equal(session.steps.length, 3);
  assert.deepEqual(session.online, [first]);
  assert.equal((await read()).reviews.length, 1);
  assert.equal(f.calls.length, 0);
  console.log('Inactivity, retries, restart, late data, release cohorts and execution permissions passed');
} finally {
  await f.close();
}
