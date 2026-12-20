import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, batch, span, until } from './workflow.mjs';
const project = await mkdtemp(join(tmpdir(), 'monitoring-'));
const app = 'support-bot',
  policy = 'repo-online-shop.booking';
const write = (file, obj) => writeFile(join(project, file), JSON.stringify(obj));
try {
  await mkdir(join(project, 'quality/evaluators'), { recursive: true });
  await mkdir(join(project, 'quality/online-evaluations'));
  await write('project.json', { format: 'openworker/v1', id: 'shop', agents: ['support'] });
  await write('quality/evaluators/booking.json', {
    id: 'booking',
    name: 'Availability',
    checks: [{ type: 'Text contains', name: 'Confirmed', text: 'issued' }],
  });
  await write('quality/online-evaluations/booking.json', {
    id: 'booking',
    name: 'Booking confirmation',
    service: app,
    agent: 'support',
    owner: 'QA',
    description: 'Confirm receipt',
    scope: 'session',
    tag: 'qa',
    scheduleMinutes: 60,
    sampling: { percentage: 100 },
    evaluator: 'booking',
    enabled: true,
    reviewOnFailure: true,
  });
  const off = await fixture('dev', project);
  try {
    assert.equal((await off.api('api/v1/overview')).monitoring, false);
    await off.api('api/v1/monitor/activity', { app }, 404);
  } finally {
    await off.close();
  }
  const split = /openworker-server(\.exe)?$/.test(process.env.OBSERVE_BIN || '');
  const f = split ? await fixture('prod',project) : await fixture('dev', project, ['--monitor']);
  try {
    const mon = (op, body = {}, code = 200) => f.api('api/v1/monitor/' + op, { app, ...body }, code);
    const ctx = await f.api('api/v1/overview');
    assert(ctx.monitoring && ctx.prod === split);
    const record = (i, variant, tag, answer) =>
      span(
        i,
        i,
        {
          'gen_ai.prompt': 'Book',
          'gen_ai.completion': answer,
          'openworker.project.id': 'shop',
          'openworker.agent.id': 'support',
          'openworker.variation.id': variant,
          'observe.tag': tag,
          'observe.complete': true,
        },
        'sid' + i,
      );
    await f.api(
      'v1/traces',
      batch([
        record(1, 'a', 'qa', 'no'),
        record(2, 'b', 'qa', 'issued'),
        record(3, 'c', 'other', 'no'),
        span(
          4,
          1,
          {
            'observe.guardrail.name': 'Consent',
            'observe.guardrail.action': 'block',
            'observe.guardrail.tool': 'cancel',
            'openworker.project.id': 'shop',
            'openworker.agent.id': 'support',
            'observe.tag': 'qa',
          },
          'sid1',
        ),
      ]),
    );
    const first = await mon('activity');
    assert.equal(first.policies[0].total, 0);
    assert.equal(first.guards[0].tool, 'cancel');
    await f.api('api/scan', { app, id: policy });
    const stats = await until(
      () => mon('activity'),
      (r) => r.policies[0].reviews === 1 && r.policies[0].passed === 1,
    );
    assert.equal(stats.policies[0].total, 2);
    const saved = await mon('save', { policy, rev: 1, days: 1, notes: 'Test note' });
    assert.equal(saved.groups.length, 2);
    await mon('report', { app: 'foreign', id: saved.id }, 400);
    await mon('compare', { policy, rev: 1, days: 400 }, 400);
    await f.stop();
    await f.start();
    assert.deepEqual(await mon('report', { id: saved.id }), saved);
    assert.equal((await mon('activity')).reports.length, 1);
    assert.equal(f.calls.length, 0);
    console.log(
      'PASS opt-in, deferred first scan, identity, tag exclusion, review, variation groups and durable monitoring report',
    );
  } finally {
    await f.close();
  }
} finally {
  await rm(project, { recursive: true, force: true });
}
