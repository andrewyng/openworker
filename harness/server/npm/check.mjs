// Check the exact private npm artifacts in a project with a new, offline cache.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, basename } from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const source = resolve(process.argv[2]);
const root = mkdtempSync(join(tmpdir(), 'ow-install-'));
try {
  const archives = readFileSync(join(source, 'SHA256SUMS'), 'utf8')
    .trim()
    .split('\n')
    .map((row) => {
      const [sha, file] = row.split('  ');
      assert.equal(basename(file), file);
      const path = join(source, file);
      assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), sha);
      return path;
    });
  assert.equal(archives.length, 2);
  writeFileSync(join(root, 'package.json'), '{"private":true}');
  const args = [
    'install',
    '--ignore-scripts',
    '--offline',
    '--no-audit',
    '--no-fund',
    '--cache',
    join(root, 'empty-cache'),
    ...archives,
  ];
  const win = process.platform === 'win32';
  const npm = win ? process.execPath : 'npm';
  if (win) args.unshift(resolve(process.execPath, '..', 'node_modules/npm/bin/npm-cli.js'));
  execFileSync(npm, args, { cwd: root, stdio: 'inherit' });
  const pkg = join(root, 'node_modules', '@openworkerai');
  const start = join(pkg, 'server', 'launch.cjs');
  const native = join(pkg, 'server-' + process.platform + '-' + process.arch);
  const binary = join(native, 'openworker-server' + (win ? '.exe' : ''));
  assert.match(
    execFileSync(process.execPath, [start, '--version'], { cwd: root, encoding: 'utf8' }),
    /^openworker-server /,
  );
  assert.deepEqual(readdirSync(native).sort(), ['LICENSE', basename(binary), 'package.json'].sort());
  assert.equal(
    JSON.parse(execFileSync(process.execPath, [start, '--capabilities'], { cwd: root })).execution,
    false,
  );
  execFileSync(process.execPath, [fileURLToPath(new URL('../tests/standalone.mjs', import.meta.url))], {
    cwd: root,
    env: {
      SERVER_BIN: binary,
      SERVER_LAUNCHER: start,
      PREVIOUS_SERVER_BIN: process.env.PREVIOUS_SERVER_BIN,
      SystemRoot: process.env.SystemRoot,
      TEMP: root,
      TMP: root,
      TMPDIR: root,
      HOME: root,
    },
    stdio: 'inherit',
  });
  appendFileSync(binary, 'modified');
  const bad = spawnSync(process.execPath, [start, '--version'], { cwd: root, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /damaged/);
  console.log('Package verification passed for', process.platform, process.arch);
} finally {
  rmSync(root, { recursive: true, force: true });
}
