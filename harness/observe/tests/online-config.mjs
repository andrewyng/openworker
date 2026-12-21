import { createHash } from 'node:crypto';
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
  tag: 'trial:ordinary',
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
      tag = policy.tag;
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
          send(2, {
            'gen_ai.prompt': 'Open a dispute',
            'gen_ai.completion': 'Done',
            'observe.tools.complete': true,
            'observe.complete': true,
          }),
        ]),
      );
    };
    const current = async () =>
      (await f.lib()).docs.filter((d) => d.kind === 'policy').sort((a, b) => b.rev - a.rev)[0];
    const scan = () => f.api('api/scan', { app, id });
    const toggle = (action, rev = 1) => f.api('api/v1/policy', { app, id, rev, action });
    try {
      assert.equal((await current()).rev, 1);
      await f.api('api/save', { app, kind: 'policy', name: 'invalid', data: {} }, 400);
      if (!prod) {
        await emit(1);
        await emit(9, { 'openworker.agent.id': 'wrong' });
        await emit(17, { 'observe.tag': 'other' }, true);
        await f.api('api/scan', { app, id }, 404);
        await f.api('api/v1/policy', { app, id, action: 'pause', rev: 1 }, 404);
        const req = {
          app,
          name: 'Check monitoring',
          key: 'offline',
          selector: { sessions: ['case-1', 'case-17'], policy: { id, rev: 1 } },
          rubric: (await current()).data.rubric,
        };
        const post = (op, body, status = 200) => f.api('api/v1/quality/' + op, { app, ...body }, status);
        await post('coverage', { ...req, selector: { ...req.selector, sessions: ['case-9'] } }, 400);
        await post('coverage', { ...req, rubric: { id: 'other', rev: 1 } }, 400);
        assert.equal((await post('coverage', req)).cases, 2);
        const run = await post('submit', req);
        const done = await until(
          () => post('result', { id: run.id }),
          (x) => x.state === 'completed',
        );
        assert.equal(done.result.summary.failed, 1);
        assert.equal(done.result.summary.passed, 1);
        await write(file, { ...policy, scope: 'turn' });
        await f.start();
        await post('coverage', req, 400);
        const meta = {
          'openworker.agent.id': 'support',
          'openworker.project.id': 'site',
          'gen_ai.prompt': 'sample',
          'gen_ai.completion': 'answer',
        };
        await f.api('v1/traces', batch([span(31, 31, meta, 'two'), span(32, 32, meta, 'two')]));
        const turns = { ...req, key: 'turns', selector: { sessions: ['two'], policy: { id, rev: 2 } } };
        assert.equal((await post('coverage', turns)).cases, 2);
        const turnRun = await post('submit', turns);
        const turnDone = await until(
          () => post('result', { id: turnRun.id }),
          (x) => x.state === 'completed',
        );
        assert.equal(turnDone.result.rows.length, 2);
        assert.equal((await f.lib()).online.length, 0);
        assert.equal((await f.lib()).reviews.length, 0);
        await write(file, policy);
        console.log('dev PASS session and turn readiness checks, pinned evaluator and no monitoring');
        continue;
      }
      await toggle('pause');
      await f.start();
      assert.equal((await current()).paused, true);
      await emit(1);
      await emit(5, { 'openworker.project.id': 'different' });
      await emit(9, { 'openworker.agent.id': 'different' });
      await emit(13, { 'observe.tag': 'billing' });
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
      await f.start(true, '1');
      await emit(34);
      await scan();
      await new Promise((resolve) => setTimeout(resolve, 1400));
      assert.equal(f.calls.length, 1);
      await write('quality/evaluators/opened.json', rule);
      await write(file, { ...policy, trialTag: 'trial-disabled' });
      await assert.rejects(f.start(), /Startup failed/);
      // No tag filter. Former prefixes must participate like every other tag.
      await write(file, { ...policy, tag: undefined, sampling: { percentage: 10 } });
      await f.start();
      const rev = (await current()).rev;
      const ids = Array.from({ length: 100 }, (_, i) => 'sample-' + i);
      const selected = ids.filter((sid) => {
        const hash = createHash('sha256')
          .update(JSON.stringify([app, id, sid]))
          .digest('hex');
        return parseInt(hash.slice(0, 8), 16) % 100 < 10;
      });
      assert.ok(selected.some((sid) => Number(sid.slice(7)) % 2 === 1));
      const time = Date.now() - 1000;
      await f.api(
        'v1/traces',
        batch(
          ids.map((sid, i) => ({
            ...span(
              100 + i,
              100 + i,
              {
                'openworker.project.id': 'site',
                'openworker.agent.id': 'support',
                'observe.tag': i % 2 ? 'trial-former' : 'ordinary',
                'gen_ai.prompt': 'Open a dispute',
                'gen_ai.completion': 'No',
                'observe.tools.complete': true,
                'observe.complete': true,
              },
              sid,
            ),
            startTimeUnixNano: String(time - 100) + '000000',
            endTimeUnixNano: String(time) + '000000',
          })),
        ),
      );
      await scan();
      const checkSample = async () => {
        const outcome = await until(f.lib, (l) =>
          l.online.some((o) => o.rev === rev && o.failed >= selected.length),
        );
        assert.equal(outcome.online.find((o) => o.rev === rev).total, selected.length);
        assert.deepEqual(
          outcome.reviews
            .map((r) => r.sid)
            .filter((s) => s.startsWith('sample-'))
            .sort(),
          selected.slice().sort(),
        );
      };
      await checkSample();
      await f.start();
      await scan();
      await checkSample();
      console.log('PASS stable 10% sample across 100 sessions and restart', selected.length);
      await write(file, policy);
      console.log(mode, 'PASS config lifecycle, eligibility, SDK names, immutable history');
    } finally {
      await f.close();
      await write(file, policy);
    }
  }
} finally {
  await rm(project, { recursive: true, force: true });
}
