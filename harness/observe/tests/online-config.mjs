import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, until, batch, span } from './workflow.mjs';

const project = await mkdtemp(join(tmpdir(), 'observe-project-'));
const write = (file, data) => writeFile(join(project, file), JSON.stringify(data));
const app = 'support-bot',
  id = 'repo-online-site.consent';
const file = 'quality/online-evaluations/consent.json';
const policy = {
  id: 'consent',
  name: 'Disputes',
  description: 'Check consent',
  owner: 'Care',
  service: app,
  agent: 'support',
  evaluator: 'opened',
  scope: 'session',
  sampling: { percentage: 100 },
  reviewOnFailure: true,
  enabled: true,
};
const rule = {
  id: 'opened',
  name: 'Dispute filed',
  checks: [
    { name: 'Called', type: 'Tool called', text: 'energy.create_dispute' },
    { name: 'Ordered', type: 'Tool order', text: 'energy.lookup, energy.create_dispute' },
  ],
};
await mkdir(join(project, 'quality/evaluators'), { recursive: true });
await mkdir(join(project, 'quality/online-evaluations'));
await write('project.json', { format: 'openworker/v1', id: 'site', agents: ['support'] });
await write('quality/evaluators/opened.json', rule);
await write(file, policy);
try {
  for (const mode of ['dev', 'prod']) {
    const f = await fixture(mode, project);
    const prod = mode === 'prod',
      tag = prod ? 'billing' : 'trial-site';
    const emit = async (n, extra = {}, missing = false) => {
      const meta = {
        'openworker.project.id': 'site',
        'openworker.agent.id': 'support',
        'observe.tag': tag,
        ...extra,
      };
      const send = (i, a) => span(n + i, n, { ...meta, ...a }, 'case-' + n);
      await f.api(
        'v1/traces',
        batch([
          send(0, { 'gen_ai.tool.name': 'energy__lookup' }),
          ...(missing ? [] : [send(1, { 'gen_ai.tool.name': 'energy__create_dispute' })]),
          send(2, { 'gen_ai.prompt': 'Open a dispute', 'gen_ai.completion': 'Done', 'observe.tools.complete': true, 'observe.complete': true }),
        ]),
      );
    };
    const current = async () =>
      (await f.lib()).docs.filter((d) => d.kind === 'policy').sort((a, b) => b.rev - a.rev)[0];
    const scan = () => f.api('api/scan', { app, id });
    const toggle = (action, rev = 1) => f.api('api/v1/policy', { app, id, rev, action });
    try {
      assert.equal((await current()).rev, 1);
      if (prod) await f.api('api/save', { app, kind: 'policy', name: 'invalid', data: {} }, 400);
      await toggle('pause');
      await f.start();
      assert.equal((await current()).paused, true);
      await emit(1);
      await emit(5, { 'openworker.project.id': 'different' });
      await emit(9, { 'openworker.agent.id': 'different' });
      await emit(13, { 'observe.tag': prod ? 'trial-site' : 'billing' });
      const conflict = batch([
        span(
          15,
          15,
          {
            'openworker.project.id': 'site',
            'openworker.agent.id': 'support',
            'observe.tag': tag,
            'observe.complete': true,
          },
          'conflicting-project',
        ),
      ]);
      conflict.resourceSpans[0].resource.attributes.push({
        key: 'openworker.project.id',
        value: { stringValue: 'other' },
      });
      await f.api('v1/traces', conflict);
      await emit(17, {}, true);
      assert.equal((await f.lib()).online.length, 0);
      await toggle('resume');
      const first = await until(f.lib, (l) => l.reviews.length && l.online.some((o) => o.passed));
      assert.equal(first.online[0].total, 2);
      assert.equal(first.online[0].failed, 1);
      assert.equal(first.reviews[0].report.file, file);
      await f.start();
      assert.equal((await current()).rev, 1);
      await write(file, { ...policy, sampling: { percentage: 101 } });
      await assert.rejects(f.start(), /Startup failed/);
      await write(file, { ...policy, description: 'Updated' });
      await f.start();
      assert.equal((await current()).rev, 2);
      await emit(21);
      await scan();
      const latest = await until(f.lib, (l) => l.online.some((o) => o.rev === 2 && o.passed));
      assert.equal(latest.online.find((o) => o.rev === 2).total, 1);
      await rm(join(project, file));
      await f.start();
      assert.equal((await current()).data.removed, true);
      assert.equal((await f.lib()).reviews.length, 1);
      await write(file, policy);
      await write('quality/evaluators/opened.json', {
        ...rule,
        checks: [{ name: 'Answer', type: 'Model judge', text: 'Check the reply.' }],
      });
      await assert.rejects(f.start(), /Startup failed/);
      await f.start(true, '1');
      assert.equal((await current()).rev, 4);
      await emit(26);
      await emit(30);
      await scan();
      await until(f.lib, (l) => l.online.some((o) => o.rev === 4 && o.failed === 1));
      assert.equal(f.calls.length, 1);
      assert.equal((await f.lib()).online.find((o) => o.rev === 4).units, 1);
      await write('quality/evaluators/opened.json', rule);
      console.log(mode, 'PASS config lifecycle, eligibility, SDK names, immutable history');
    } finally {
      await f.close();
      await write(file, policy);
    }
  }
} finally {
  await rm(project, { recursive: true, force: true });
}
