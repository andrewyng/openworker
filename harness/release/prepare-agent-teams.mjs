#!/usr/bin/env node
// Pack the CLI against the published SDK without rebuilding the native runtime.
import { execFileSync } from 'node:child_process';
import { access, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const here = dirname(script);
const repo = resolve(here, '../..');
const source = join(repo, 'workerbots');

export async function stageAgentTeams(directory, { standalone = false } = {}) {
  const manifest = JSON.parse(await readFile(join(here, 'manifest.json'), 'utf8'));
  const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  if (pkg.version !== manifest.version) throw Error('Agent Teams CLI release version mismatch');
  // Full SDK builds still use the shared source manifest and compatibility wrapper.
  let sdkVersion = manifest.version;
  if (standalone) {
    const pins = JSON.parse(await readFile(join(source, 'packaging/cli-release.json'), 'utf8'));
    const exactBeta = /^\d+\.\d+\.\d+-beta\.\d+$/;
    if (!exactBeta.test(pins.version) || !exactBeta.test(pins.sdkVersion))
      throw Error('Standalone CLI and SDK versions must be exact beta versions');
    const sdk = JSON.parse(await readFile(join(source, 'node_modules/@openworkerai/harness-sdk/package.json'), 'utf8'));
    if (sdk.name !== '@openworkerai/harness-sdk' || sdk.version !== pins.sdkVersion)
      throw Error(`Build the standalone CLI with @openworkerai/harness-sdk@${pins.sdkVersion} before packing`);
    pkg.version = pins.version;
    sdkVersion = pins.sdkVersion;
  }
  for (const file of new Set([...Object.values(pkg.bin), 'dist/native-acp-agent.bundle.mjs'])) {
    await access(join(source, file)).catch(() => {
      throw Error(`Missing ${file}. Run npm --prefix workerbots run build first.`);
    });
  }

  delete pkg.private;
  delete pkg.scripts;
  delete pkg.devDependencies;
  pkg.dependencies['@openworkerai/harness-sdk'] = sdkVersion;
  pkg.optionalDependencies = Object.fromEntries(
    manifest.targets.filter(target => target.platform === 'linux').map(({ arch }) => [
      `@openworkerai/harness-openshell-runtime-linux-${arch}`, sdkVersion,
    ]),
  );

  await mkdir(directory);
  for (const file of pkg.files) {
    await cp(join(source, file), join(directory, file), { recursive: true });
  }
  await cp(join(repo, 'LICENSE'), join(directory, 'LICENSE'));
  await writeFile(join(directory, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const standalone = process.argv[3] === '--standalone';
  if (process.argv.length !== (standalone ? 4 : 3)) {
    throw Error('Usage: node harness/release/prepare-agent-teams.mjs NEW_OUTPUT_DIRECTORY [--standalone]');
  }
  const out = resolve(process.argv[2]);
  await mkdir(out);
  const staging = join(out, 'package');
  await stageAgentTeams(staging, { standalone });
  const windows = process.platform === 'win32';
  execFileSync(windows ? 'npm.cmd' : 'npm', [
    'pack', '--offline', '--ignore-scripts', '--cache', join(out, '.npm-cache'),
    '--pack-destination', out,
  ], { cwd: staging, stdio: 'inherit', shell: windows });
}
