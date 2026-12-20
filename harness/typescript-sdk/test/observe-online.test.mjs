import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportObserveTurn, observeGuardrails } from '../dist/observe.js';

test('online evidence includes tool identities without invented test_set IDs', async (t) => {
  const sent = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const record = {
    sessionId: 'session',
    turnId: 'turn',
    status: 'ok',
    guardrails: observeGuardrails([
      {
        type: 'turn_started',
        data: {
          guardrails: [
            ['refund', '1'],
            ['consent', '2'],
          ],
        },
      },
      ...['allow', 'blocked', 'blocked'].map((outcome) => ({
        type: 'safety_evaluation',
        data: {
          check: 'refund',
          version: '1',
          outcome,
          tool: 'energy.open',
          phase: 'toolCall',
          arguments: 'never export',
        },
      })),
    ]),
    coverage: { toolCalls: 'complete' },
    usage: { agent: { input: 2, output: 4 } },
    steps: [{ tool: 'energy__open', qualifiedTool: 'energy.open', outcome: 'ok' }],
  };
  await exportObserveTurn(record, {
    endpoint: 'http://localhost/v1/traces',
    token: 'fixture',
    service: 'support',
    correlation: { project: 'site', agent: 'billing' },
    tag: 'disputes',
    complete: true,
  });
  const spans = JSON.parse(sent.mock.calls[0].arguments[1].body).resourceSpans[0].scopeSpans[0].spans;
  const attrs = spans.map((s) => Object.fromEntries(s.attributes.map((a) => [a.key, a.value.stringValue])));
  for (const a of attrs) {
    assert.equal(a['openworker.project.id'], 'site');
    assert.equal(a['openworker.agent.id'], 'billing');
    assert.equal(a['observe.tag'], 'disputes');
    assert.ok(!('openworker.test_set.id' in a));
  }
  const evidence = JSON.parse(attrs[0]['observe.guardrails']);
  assert.deepEqual(evidence.configured, [
    ['refund', '1'],
    ['consent', '2'],
  ]);
  assert.deepEqual(
    evidence.decisions.map((d) => d.outcome),
    ['allow', 'blocked', 'blocked'],
  );
  assert.doesNotMatch(JSON.stringify(spans), /never export/);
  assert.equal(observeGuardrails([]), undefined);
  assert.equal(attrs[1]['observe.guardrails'], undefined);
  assert.equal(attrs[1]['gen_ai.tool.name'], 'energy__open');
  assert.equal(attrs[1]['openworker.tool.qualified_name'], 'energy.open');
});
