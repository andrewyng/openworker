// Sustained ingestion, idempotence and page boundaries against a fresh instance.
import { fixture } from './workflow.mjs';
import { strict as assert } from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';

const f = await fixture();
try {
  const app = 'support-bot';
  const count = 10000,
    clock = Date.now() - 1000;
  const attrs = {
    'gen_ai.request.model': 'trial',
    'gen_ai.prompt': 'How do I upgrade?',
    'gen_ai.completion': 'See Settings.',
    'observe.tag': 'billing',
    'observe.complete': true,
  };
  const span = (i) => ({
    name: 'chat',
    traceId: i.toString(16).padStart(32, '0'),
    spanId: i.toString(16).padStart(16, '0'),
    startTimeUnixNano: String(clock - i * 5 - 4) + '000000',
    endTimeUnixNano: String(clock - i * 5) + '000000',
    attributes: Object.entries({ ...attrs, 'gen_ai.conversation.id': 'case-' + i }).map(([key, v]) => ({
      key,
      value: typeof v === 'boolean' ? { boolValue: v } : { stringValue: v },
    })),
  });
  const start = performance.now();
  for (let i = 0; i < count; i += 500) {
    const batch = {
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: app } }] },
          scopeSpans: [{ spans: Array.from({ length: 500 }, (_, k) => span(i + k + 1)) }],
        },
      ],
    };
    await f.api('v1/traces', batch);
    if (!i) await f.api('v1/traces', batch);
  }
  const list = performance.now();
  const data = await f.api('api/sessions?app=' + app);
  assert.equal(data.sessions.length, 101);
  assert.equal(data.sessions[0].id, 'case-1');
  const first = performance.now();
  const page = await f.api('api/sessions?offset=9900&app=' + app);
  assert.equal(page.sessions.length, 100);
  assert.equal(page.sessions.at(-1).id, 'case-10000');
  const metrics = await f.api('api/metrics?app=' + app);
  assert.equal(
    metrics.reduce((n, r) => n + r.sessions, 0),
    count,
  );
  console.log('10000 sessions + 500 retries; ms', {
    ingest: Math.round(list - start),
    first: Math.round(first - list),
    lastAndMetrics: Math.round(performance.now() - first),
  });
  const rule = await f.save('rubric', {
    checks: [{ name: 'Did not resolve', type: 'Text contains', text: 'upgrade' }],
  });
  const policy = await f.policy(rule, { sample: 5 });
  let prev = -1,
    done = 0;
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const lib = await f.api('api/library?compact=true&app=' + app);
    const stat = lib.online.find((v) => v.id === policy.id);
    if (stat && prev === stat.total && stat.failed === stat.total && stat.total > 300) {
      done = stat.total;
      break;
    }
    prev = stat?.total || 0;
  }
  assert.ok(done > 300 && done < 700, '5% sample out of expected range: ' + done);
  console.log('Sampled and graded', done);
  const next = await f.api('api/library?compact=true&queue=Open&offset=100&app=' + app);
  assert.equal(next.reviews.length, 100);
  await f.start();
  await f.api('api/scan', { id: policy.id, app });
  await sleep(1800);
  const after = await f.api('api/library?compact=true&queue=Open&offset=100&app=' + app);
  assert.equal(after.counts[0].count, done);
  assert.deepEqual(
    after.reviews.map((r) => r.id),
    next.reviews.map((r) => r.id),
  );
} finally {
  await f.close();
}
