// Exercise the exact installed builder archive without changing the user's skills.
import assert from 'node:assert/strict';
import {mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync,spawnSync} from 'node:child_process';

export async function checkBuilder(consumer,expected) {
 const installed=join(consumer,'node_modules/@openworkerai/openworker-harness-builder');
 const pkg=JSON.parse(await readFile(join(installed,'package.json'),'utf8'));
 assert.equal(pkg.name,expected.name);assert.equal(pkg.version,expected.version);
 assert.equal(pkg.openworkerSdkVersion,expected.openworkerSdkVersion);
 assert.equal(pkg.private,undefined);assert.equal(pkg.dependencies,undefined);
 assert.equal(pkg.optionalDependencies,undefined);
 const userHome=join(consumer,'isolated user home');await mkdir(userHome);
 const preload=join(consumer,'builder-home.mjs');
 await writeFile(preload,`import os from 'node:os';import {syncBuiltinESMExports} from 'node:module';os.homedir=()=>${JSON.stringify(userHome)};syncBuiltinESMExports();`);
 // OpenWorker's user-wide folder is its state dir: point it at an isolated one too,
 // so this check never writes the real %APPDATA%\coworker or ~/.config/coworker.
 const stateDir=join(consumer,'isolated openworker state');
 const env={...process.env,COWORKER_STATE_DIR:stateDir};delete env.OPENWORKER_EXECUTABLE;delete env.OPENWORKER_BASE_DIR;
 const cli=join(installed,'install.mjs');
 const folderOf={codex:'.agents',claude:'.claude',openworker:'.coworker'};
 for(const agent of ['codex','claude','openworker'])for(const global of [false,true]) {
  const project=join(consumer,`fresh ${agent} project`);if(!global)await mkdir(project);
  const args=[...(global?['--import',pathToFileURL(preload).href]:[]),cli,'--agent',agent,...(global?['--global']:['--project',project])];
  const options={cwd:consumer,env,encoding:'utf8',stdio:['ignore','pipe','pipe']};
  assert.match(execFileSync(process.execPath,args,options),/Installed:/);
  const dest=agent==='openworker'&&global?join(stateDir,'skills/openworker-harness-builder')
   :join(global?userHome:project,folderOf[agent],'skills/openworker-harness-builder');
  const metadata=JSON.parse(await readFile(join(dest,'references/installation.json'),'utf8'));
  assert.equal(metadata.sdkVersion,expected.openworkerSdkVersion);
  assert.equal(metadata.version,expected.version);
  assert.match(await readFile(join(dest,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
  // Codex's agents/openai.yaml belongs only in the shared .agents/skills copy.
  assert.equal((await readdir(dest)).includes('agents'),agent==='codex');
  await writeFile(join(dest,'SKILL.md'),'preserve this customization');
  assert.equal(spawnSync(process.execPath,args,options).status,1);
  assert.equal(await readFile(join(dest,'SKILL.md'),'utf8'),'preserve this customization');
  const replaced=execFileSync(process.execPath,[...args,'--replace-existing'],options);
  const backup=replaced.match(/^Backup saved: (.+)$/m)?.[1].trim();assert(backup);
  assert.equal(await readFile(join(backup,'SKILL.md'),'utf8'),'preserve this customization');
  assert.match(await readFile(join(dest,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
 }
 console.log('Exact builder archive: Codex/Claude/OpenWorker project/global installs and protected replacement backups passed');
}
