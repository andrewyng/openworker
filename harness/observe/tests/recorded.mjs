import { fixture, batch, span, until } from './workflow.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
const f = await fixture(process.env.OBSERVE_TEST_MODE),
  app = 'support-bot';
const q = (op, body, status = 200) => f.api('api/v1/quality/' + op, { app, ...body }, status);
const cli = (op, body) =>
  JSON.parse(
    execFileSync(
      resolve(process.env.OBSERVE_BIN || '../target/debug/openworker-observe'),
      ['quality', op, '-'],
      {
        env: { OW_SERVER_URL: new URL(f.url()).origin, OW_OBSERVE_TOKEN: new URL(f.url()).hash.slice(1) },
        input: JSON.stringify({ app, ...body }),
      },
    ),
  );
const save = async (kind, id, data, rev = 0) => {
  const v = { kind, id, rev, data, name: id };
  const p = await q('plan', v);
  await q('apply', { ...v, name: 'changed', plan: p.plan }, 400);
  const ref = await q('apply', { ...v, plan: p.plan });
  assert.deepEqual(ref, await q('apply', { ...v, plan: p.plan }));
  return ref;
};
const result = async (id) =>
  until(
    () => q('result', { id }),
    (j) => j.state === 'completed',
  );
try {
  const cases = Array.from({ length: 12 }, (_, i) => ({
    id: 'case-' + i,
    input: 'Charge ' + i,
    expected: 'Secret reference',
    reply: 'Should never be exported',
  }));
  const test_set = await save('test_set', 'billing', { cases });
  const checks = [{ name: 'Resolution', type: 'Text contains', text: 'ticket' }];
  const rubric = await save('rubric', 'handoff', { checks });
  const exported = cli('export', { test_set });
  assert.deepEqual(Object.keys(exported).sort(), ['cases', 'test_set']);
  assert.equal(exported.cases.length, 12);
  assert.deepEqual(exported.cases[0], { id: 'case-0', inputs: ['Charge 0'] });
  let seq = 0;
  const item = (variation, i, output, overrides = {}) =>
    span(
      ++seq,
      seq,
      {
        'openworker.project.id': 'beacon',
        'openworker.agent.id': 'support',
        'openworker.variation.id': variation,
        'openworker.run.id': 'batch',
        'openworker.test_set.id': test_set.id,
        'openworker.test_set.revision': '1',
        'openworker.case.id': 'case-' + i,
        'gen_ai.prompt': cases[i].input,
        'gen_ai.completion': output,
        ...overrides,
      },
      'session-' + seq,
    );
  const steps = cases.flatMap((_, i) => [item('A', i, 'contact billing'), item('B', i, 'ticket #123')]);
  const ingest = (xs) => f.api('v1/traces', batch(xs));
  await ingest(steps);
  await ingest(steps);
  const selector = {
    project: 'beacon',
    agent: 'support',
    test_set,
    sides: ['A', 'B'].map((variation) => ({ run: 'batch', variation })),
  };
  const req = { selector, name: 'Billing', key: 'first', rubric };
  const cov = cli('coverage', req);
  assert.deepEqual(cov.observed, [12, 12]);
  assert.equal(cov.maxJudgeCalls, 0);
  await q('submit', { ...req, execute: true }, 400);
  const [one, two] = await Promise.all([q('submit', req), q('submit', req)]);
  assert.equal(one.id, two.id);
  const saved = await result(one.id);
  assert.equal(saved.result.summary.improved, 12);
  assert(saved.result.rows[0].link.endsWith('&case=0'));
  assert.equal((await f.api('api/library?app=' + app + '&run_kind=comparison')).reports[0].id, one.id);
  // Combining two frozen runs must not send another grade request, even if
  // more data has arrived for one of their sessions.
  const single = async (index, key, rule = rubric) =>
    result(
      (
        await q('submit', {
          ...req,
          key,
          rubric: rule,
          selector: { ...selector, sides: [selector.sides[index]] },
          variationDetails: {
            [selector.sides[index].variation]: {
              description: 'Checks first',
              instructions: 'Private instructions <code>',
            },
          },
        })
      ).id,
    );
  const aRun = await single(0, 'a-alone'),
    bRun = await single(1, 'b-alone');
  const runs = [aRun.id, bRun.id];
  await q('compare', { runs: [aRun.id, aRun.id] }, 400);
  await q('compare', { runs: [aRun.id, one.id] }, 400);
  await q('compare', { runs, app: 'other' }, 400);
  const alternateRule = await save('rubric', 'alternate', { checks });
  await q('compare', { runs: [aRun.id, (await single(1, 'alt', alternateRule)).id] }, 400);
  const comparison = cli('compare', { runs, goal: 'Check a refund.' });
  assert.equal(comparison.result.summary.improved, 12);
  assert.equal(comparison.config.maxJudgeCalls, 0);
  assert.equal(comparison.id, (await q('compare', { runs, goal: 'Check a refund.' })).id);
  const def = (await q('report-template', { comparison: comparison.id })).definition;
  def.sections.splice(0, 0, {
    type: 'text',
    heading: 'Notes',
    content: '**Verified** against saved replies.',
  });
  await q('report-save', { ...def, sections: [{ type: 'performance_summary', passed: 100 }] }, 400);
  await q(
    'report-save',
    { ...def, sections: [...def.sections, { type: 'text', heading: 'A', content: '<b>test</b>' }] },
    400,
  );
  const snap = cli('report-save', def),
    ref1 = { id: snap.id, rev: 1 };
  assert(snap.link.startsWith(new URL(f.url()).origin + '/?'));
  for (const key of ['ticket #123', 'contact billing', 'Secret reference', 'Private instructions'])
    assert(!JSON.stringify(snap).includes(key));
  const revisionTwo = await q('report-save', {
    ...def,
    revisionOf: ref1,
    title: 'Revision two',
    sections: [
      { type: 'configuration_snapshots' },
      { type: 'transcripts' },
      { type: 'test_cases' },
      { type: 'test_results', filter: 'failed' },
    ],
  });
  assert.equal(revisionTwo.rev, 2);
  assert(JSON.stringify(revisionTwo).includes('Private instructions'));
  assert(JSON.stringify(revisionTwo).includes('ticket #123'));
  assert.equal(revisionTwo.sections[3].rows.length, 12);
  await q('report-save', { ...def, revisionOf: ref1 }, 400);
  await q('report', { ...ref1, app: 'elsewhere' }, 400);
  const html = await q('report-export', { ...ref1, format: 'html' });
  assert.match(html.content, /<strong>Verified<\/strong>/);
  assert(!html.content.includes('<script'));
  const frozen = JSON.parse((await q('report-export', { ...ref1, format: 'json' })).content);
  assert.equal(frozen.rev, 1);
  assert.equal(frozen.definition.title, def.title);
  assert.equal(frozen.sections[0].heading, 'Notes');
  const thirds = [...selector.sides, { run: 'batch', variation: 'C' }];
  await ingest(cases.slice(0, 11).map((_, i) => item('C', i, i % 2 ? 'ticket' : 'contact billing')));
  const many = { ...req, key: 'matrix', selector: { ...selector, sides: thirds } };
  const matrix = await result((await q('submit', many)).id);
  assert.deepEqual(
    matrix.result.summary.sides.map((g) => g.passed),
    [0, 11, 5],
  );
  assert.equal(matrix.result.summary.comparable, 11);
  assert.equal(matrix.result.summary.missing, 1);
  assert.equal(matrix.result.observed.length, 3);
  assert.equal(matrix.result.rows.find((r) => r.case === 'case-11').gap, 'missing');
  assert.equal(matrix.result.rows[0].outcome, 'mixed');
  assert.match(matrix.result.rows[0].link, /left=0&right=2$/);
  const linked = cli('wait', matrix);
  assert.ok(linked.variations[2].links.regressed.startsWith(new URL(f.url()).origin + '/?'));
  assert.match(linked.result.rows[0].grades[0].links.failedCheck, /side=0&check=0$/);
  assert(!JSON.stringify(linked).includes(new URL(f.url()).hash.slice(1)));
  await q(
    'submit',
    { ...many, key: 'repeated', selector: { ...selector, sides: [...thirds, thirds[1]] } },
    400,
  );
  await q(
    'coverage',
    {
      ...many,
      selector: {
        ...selector,
        sides: Array.from({ length: 9 }, (_, i) => ({ run: 'batch', variation: 'a' + i })),
      },
    },
    400,
  );
  await q('submit', { ...req, key: 'replay', versions: ['executable'] }, 400);
  await q(
    'submit',
    { ...req, key: 'wrong', selector: { ...selector, sides: [selector.sides[0], selector.sides[0]] } },
    400,
  );
  const other = await q('coverage', { ...req, selector: { ...selector, project: 'elsewhere' } });
  assert.deepEqual(other.observed, [0, 0]);
  await ingest([item('mismatch', 0, 'ticket', { 'gen_ai.prompt': 'another input' })]);
  const mismatch = await q('coverage', {
    ...req,
    selector: { ...selector, sides: [{ run: 'batch', variation: 'mismatch' }] },
  });
  assert.match(mismatch.rows[0].sessions[0].inputGap, /different/);
  await q('submit', { ...req, key: 'mixed', fromJob: one.id }, 400);
  await ingest([span(510, 510, { 'gen_ai.prompt': 'late', 'gen_ai.completion': 'changed' }, 'session-2')]);
  assert.equal((await q('report-export', { ...ref1, format: 'html' })).content, html.content);
  const cutoffPair = await q('compare', { runs, name: 'Compare after late data' });
  const beforeLate = await q('report-preview', {
    ...def,
    comparison: cutoffPair.id,
    sections: [{ type: 'transcripts' }],
  });
  assert.equal(
    beforeLate.sections[0].rows.find((row) => row[0] === 'case-0' && row[1] === 'B · batch')[4],
    'ticket #123',
  );
  assert(!JSON.stringify(beforeLate.sections).includes('changed'));
  const later = await result(
    (await q('submit', { name: 'Late', selector: { sessions: ['session-2'] }, key: 'late', rubric })).id,
  );
  assert.equal(later.result.summary.passed, 0);
  const pinned = await result(
    (await q('submit', { name: 'Frozen', fromJob: one.id, key: 'pinned', rubric })).id,
  );
  assert.equal(pinned.result.summary.improved, 12);
  assert(!JSON.stringify(saved).includes('Secret reference'));
  assert.equal(saved.result.summary.comparable, 12);
  assert.equal(cli('wait', one).id, one.id);
  await q('submit', { ...req, name: 'reused key' }, 400);
  await q('result', { app: 'other', id: one.id }, 400);
  const direct = await q('submit', {
    name: 'Single',
    selector: { sessions: ['session-4'] },
    key: 'solo',
    rubric,
  });
  assert.equal((await result(direct.id)).result.summary.passed, 1);
  await ingest([
    item('A', 2, 'late attempt'),
    item('B', 3, 'wrong test_set', { 'openworker.test_set.revision': '2' }),
  ]);
  const second = await save('rubric', 'handoff', { checks: [{ ...checks[0], text: 'contact' }] }, 1);
  const regraded = await q('submit', { name: 'Frozen', fromJob: one.id, key: 'regrade', rubric: second });
  assert.equal((await result(regraded.id)).result.summary.regressed, 12);
  assert.equal(regraded.cutoff, one.cutoff);
  await f.start(false);
  assert.equal((await q('report-export', { ...ref1, format: 'html' })).content, html.content);
  assert.deepEqual((await result(one.id)).result, saved.result);
  await ingest([item('redacted', 0, 'ticket')]);
  const more = await result(
    (
      await q('submit', {
        ...req,
        key: 'incomplete',
        selector: { ...selector, sides: [selector.sides[0], { variation: 'redacted', run: 'batch' }] },
      })
    ).id,
  );
  const s = more.result.summary;
  assert.deepEqual([s.comparable, s.unknown, s.missing, s.duplicate, s.passRate], [0, 1, 10, 1, null]);
  const latest = await q('coverage', req);
  assert.equal(latest.excluded.length, 1);
  assert.equal(latest.rows.find((r) => r.case === 'case-2').gap, 'duplicate');
  assert.equal(f.calls.length, 0);
  const judge = await save('rubric', 'judge', {
    checks: [{ name: 'quality', type: 'Model judge', text: 'Cite evidence' }],
  });
  const ask = { name: 'Judge', key: 'judge-1', selector: { sessions: ['session-2'] }, rubric: judge };
  await q('submit', ask, 400);
  const id = (await q('submit', { ...ask, budget: 1 })).id;
  await result(id);
  assert.equal(f.calls.length, 1);
  console.log(
    'PASS 12 pairs, 24 recordings, retry, restart, CLI, isolated assets, immutable regrade, duplicate, missing, metadata only, budgeted judge',
  );
} finally {
  await f.close();
}
