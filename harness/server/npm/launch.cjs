#!/usr/bin/env node
// Native packages are resolved locally. No postinstall downloader or PATH fallback.
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { dirname, join } = require('node:path');
const { readFileSync } = require('node:fs');
const name = `@openworkerai/server-${process.platform}-${process.arch}`;
const sdk = require('./package.json');
let manifest;
try {
  manifest = require.resolve(name + '/package.json');
} catch {
  console.error(
    `No matching native package. Install ${name}@${sdk.version} with optional dependencies enabled.`,
  );
  process.exit(1);
}
const native = require(manifest);
const file = join(
  dirname(manifest),
  process.platform === 'win32' ? 'openworker-server.exe' : 'openworker-server',
);
function checksum(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}
if (
  native.name !== name ||
  native.version !== sdk.version ||
  native.recordedOnly !== true ||
  !native.sha256 ||
  checksum(file) !== native.sha256
) {
  console.error('Mismatched or damaged server binary. Reinstall the matching package.');
  process.exit(1);
}
const child = spawn(file, process.argv.slice(2), {
  stdio: 'inherit',
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.once('error', (e) => {
  console.error(e.message);
  process.exitCode = 1;
});
child.once('exit', (code, signal) => {
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
});
