import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { CLI } from './helpers.mjs';
import { ConnectedBoard } from '../dist/connected-board.js';
test('connected Boards require explicit headless mode, provider and bearer', () => {
  for (const args of [
    ['run', '--connect', 'http://127.0.0.1:8090'],
    ['serve', '--connect', 'http://127.0.0.1:8090', '--model', 'serve/test'],
  ]) {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /OW_APP_TOKEN/);
  }
});
test('connected Board rejects a nonlocal URL before credential use', async () => {
  await assert.rejects(new ConnectedBoard('https://example.invalid', 'unused', 'unused').check(), /loopback/);
});
