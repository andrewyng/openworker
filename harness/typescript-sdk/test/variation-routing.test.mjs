import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectVariation, agentVariation } from '../dist/index.js';
test('same assignments as Rust on 10,000 stable admission keys', () => {
  const choices = [
    { weight: 50, value: 'A' },
    { weight: 50, value: 'B' },
  ];
  const arr = Array.from({ length: 10000 }, (_, i) => selectVariation('admission-' + i, choices));
  assert.equal(arr.slice(0, 16).join(''), 'BBABBBAAAABBBBBA');
  assert.equal(arr.filter((a) => a === 'A').length, 4992);
  assert.throws(() => selectVariation('', choices));
  assert.throws(() => selectVariation('test', [{ weight: -1 }, { weight: 101 }]));
  const base = { name: 'original', instructions: 'Check the policy', tools: ['app.lookup'] };
  const copy = agentVariation(base, 'alternative', { instructions: 'Also escalate' });
  copy.tools.push('app.open');
  assert.equal(base.tools.length, 1);
});
