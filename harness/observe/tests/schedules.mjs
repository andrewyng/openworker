import { fixture, until } from './workflow.mjs';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
const f = await fixture(process.env.OBSERVE_TEST_MODE);
try {
  const { api } = f;
  const app = 'external';
  const save = (kind, data, ref = {}) => api('api/save', { app, kind, name: 'Example', data, ...ref });
  const test_set = await save('test_set', {
    cases: [{ name: 'A', input: 'hi', reply: 'yes', expected: 'yes' }],
  });
  const rubric = await save('rubric', { checks: [{ name: 'Check', type: 'Text contains', text: 'yes' }] });
  const cfg = { app, versions: [], name: 'Pinned answer', test_set, rubric };
  const schedule = { at: Date.now() + 3800, minutes: 60, authorized: true };
  const library = () => api('api/library?app=' + app);
  const manage = (id, action) => api('api/schedule', { app, id, action });
  for (const bad of [{ at: 1 }, { authorized: false }, { minutes: -1 }, { minutes: 10 }]) {
    await api('api/experiment', { ...cfg, schedule: { ...schedule, ...bad } }, 400);
  }
  await api('api/experiment', { ...cfg, schedule, versions: ['v3'], execute: true }, 400);
  const { id } = await api('api/experiment', { ...cfg, schedule });
  await api('api/schedule', { app: 'another', id, action: 'remove' }, 400);
  await manage(id, 'pause');
  const once = await api('api/experiment', { ...cfg, schedule: { ...schedule, minutes: 0 } });
  await save('test_set', { cases: [{ name: 'changed', input: 'hi', reply: 'no', expected: 'yes' }] }, test_set);
  await f.start();
  await sleep(4000);
  const first = await until(library, (l) => l.runs[0]?.summary?.total === 1);
  assert.equal(first.runs.length, 1);
  assert.equal(first.runs[0].config.scheduleId, once.id);
  assert.equal(first.runs[0].summary.passed, 1);
  await manage(id, 'resume');
  const after = await until(library, (l) => l.runs.length === 2 && l.runs[0].summary);
  assert.equal(after.runs[0].config.test_set.rev, 1);
  assert.equal(after.schedules.find((s) => s.id === id).next, schedule.at + 3600000);
  await f.start();
  await sleep(1800);
  assert.equal((await library()).runs.length, 2);
  await manage(id, 'remove');
  await manage(once.id, 'remove');
  const result = await library();
  assert.equal(result.runs.length, 2);
  assert.deepEqual(result.schedules, []);
  console.log(
    'Schedules passed: scope, explicit consent, one-shot across restart, frozen test_set, pause, catch-up, no duplicates, removal retains history.',
  );
} finally {
  await f.close();
}
