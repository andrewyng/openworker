import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { CLI } from './helpers.mjs';
import { boardIdentity, ConnectedBoard } from '../dist/connected-board.js';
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

test('connected checkout restricts a change to one clean tracked file at the reviewed SHA', async (t) => {
  const { checkoutTools } = await import('../dist/connected-checkout.js');
  const { mkdtemp, writeFile, readFile, symlink, link, unlink, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const workspace = await mkdtemp(join(tmpdir(), 'serve-checkout-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(workspace, 'theme.txt'), 'amber\n');
  await writeFile(join(workspace, 'draft.txt'), 'untracked\n');
  if (process.platform === 'win32') return t.skip('POSIX file handle contract');
  await symlink('theme.txt', join(workspace, 'alias'));
  git('add', 'theme.txt', 'alias');
  git('commit', '-qm', 'Seed');
  const ctx = { workspace, signal: new AbortController().signal };
  const verify = checkoutTools(true).tools;
  assert.equal(verify.replace_and_commit, undefined);
  for (const file of ['../theme.txt', '.git', 'draft.txt', 'alias', '-a']) {
    assert.ok((await verify.read.execute({ file }, ctx)).error, file);
  }
  const file = 'theme.txt';
  const { head, content } = await verify.read.execute({ file }, ctx);
  assert.equal(content, 'amber\n');
  const edit = checkoutTools(false).tools.replace_and_commit.execute;
  const args = { file, head, before: 'amber', after: 'gold' };
  assert.ok((await edit({ ...args, head: 'stale' }, ctx)).error);
  await link(join(workspace, file), join(workspace, 'other.txt'));
  assert.ok((await edit(args, ctx)).error);
  assert.ok((await verify.read.execute({ file }, ctx)).error);
  await unlink(join(workspace, 'other.txt'));
  assert.ok((await edit({ ...args, after: 'x'.repeat(32769) }, ctx)).error);
  await writeFile(join(workspace, file), 'green\n');
  assert.ok((await edit(args, ctx)).error);
  assert.ok((await verify.read.execute({ file }, ctx)).error);
  assert.equal(await readFile(join(workspace, file), 'utf8'), 'green\n');
  await writeFile(join(workspace, file), content);
  assert.equal((await edit(args, ctx)).commit, git('rev-parse', 'HEAD'));
  assert.equal(git('show', 'HEAD:' + file), 'gold');
  assert.equal((await verify.read.execute({ file }, ctx)).changedFiles, file);
  assert.equal(git('diff', '--name-only', head, 'HEAD'), file);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
});

test('connected Board roles stay identifiable across runs and legacy registrations keep their pin', () => {
  const key = 'a'.repeat(64);
  const lead = boardIdentity(key, 'Lead');
  const worker = boardIdentity(key, 'implementer-2');
  assert.match(lead.name, /^lead-[a-f0-9]{32}$/);
  assert.equal(worker.title, 'implementer-2');
  assert.deepEqual(boardIdentity(key, worker.title, worker.name + '@1'), worker);
  assert.notEqual(boardIdentity('b'.repeat(64), 'Lead').name, lead.name);
  const long = boardIdentity(key, 'w'.repeat(40));
  assert.equal(long.name.length, 56);
  assert.equal(long.title.length, 40);
  const legacy = 'board-' + key.slice(0, 32);
  assert.deepEqual(boardIdentity(key, 'Lead', legacy + '@1'), { name: legacy, title: legacy });
});
