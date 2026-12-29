// Stage private npm tarballs for the current native platform, never publish.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { runtimeArch } from '../../desktop-starters/templates/shared/scripts/runtime-identity.mjs';
import { validateWindowsRuntime } from '../../release/windows-imports.mjs';

const [file, output] = process.argv.slice(2);
if (!file || !output) throw Error('Usage: node pack.mjs BINARY NEW_DIRECTORY');
const root = resolve(output);
const { platform, arch } = process;
const targets = JSON.parse(readFileSync(new URL('../../release/manifest.json', import.meta.url))).targets;
assert(
  targets.some((t) => t.platform === platform && t.arch === arch),
  'Unsupported target',
);
const bytes = readFileSync(file);
assert.equal(runtimeArch(bytes, platform), arch, 'Native architecture mismatch');
if (platform === 'win32') validateWindowsRuntime(bytes);
const sums = [];
const version = execFileSync(resolve(file), ['--version'], { encoding: 'utf8' })
  .trim()
  .match(/^openworker-server ([\w.+-]+)$/)?.[1];
assert(version, 'Expected a native openworker-server');
const name = `@openworkerai/server-${platform}-${arch}`;
const binary = platform === 'win32' ? 'openworker-server.exe' : 'openworker-server';
const capabilities = JSON.parse(execFileSync(resolve(file), ['--capabilities'], { encoding: 'utf8' }));
assert.deepEqual(
  capabilities,
  { api: 'v1', recordedOnly: true, execution: false },
  'Expected a recorded-only server',
);
const common = { version, private: true, license: 'MIT', engines: { node: '>=20' } };
mkdirSync(root, { mode: 0o700 });
function pack(dir, pkg, src, dest) {
  const cwd = join(root, dir);
  mkdirSync(cwd);
  copyFileSync(src, join(cwd, dest));
  chmodSync(join(cwd, dest), 0o755);
  copyFileSync(fileURLToPath(new URL('../../../LICENSE', import.meta.url)), join(cwd, 'LICENSE'));
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ ...common, ...pkg, files: [dest, 'LICENSE'] }, null, 2),
  );
  const npm = join(
    resolve(process.execPath, '..'),
    platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js',
  );
  const args = ['pack', '--offline', '--ignore-scripts', '--silent', '--pack-destination', root];
  const path =
    platform === 'win32'
      ? execFileSync(process.execPath, [npm, ...args], { cwd })
      : execFileSync('npm', args, { cwd });
  const archive = path.toString().trim();
  sums.push(
    createHash('sha256')
      .update(readFileSync(join(root, archive)))
      .digest('hex') +
      '  ' +
      archive,
  );
  console.log(join(root, archive));
}
pack(
  'native',
  {
    name,
    os: [platform],
    cpu: [arch],
    ...(platform === 'linux' ? { libc: ['glibc'] } : {}),
    recordedOnly: true,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  },
  file,
  binary,
);
pack(
  'launcher',
  {
    name: '@openworkerai/server',
    bin: { 'openworker-server': 'launch.cjs' },
    optionalDependencies: { [name]: version },
  },
  fileURLToPath(new URL('./launch.cjs', import.meta.url)),
  'launch.cjs',
);
writeFileSync(join(root, 'SHA256SUMS'), sums.join('\n') + '\n');
