import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir, readdir, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { prepare } from './prepare.mjs';

test('packed installer works outside the checkout without SDK or native dependencies', {timeout: 60000}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ow-packed-skills-'));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const archives = await prepare(join(root, 'candidate'));
    const [archive] = await readdir(archives);
    const consumer = join(root, 'consumer');
    await mkdir(consumer);
    await writeFile(join(consumer, 'package.json'), JSON.stringify({name:'skill-consumer',private:true}));
    execFileSync(npm, ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
      '--cache', join(root, 'cache'), join(archives, archive)],
      {cwd:consumer,stdio:'pipe',shell:process.platform==='win32'});
    const installed = join(consumer, 'node_modules/@openworkerai/openworker-harness-builder');
    const pkg = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
    assert.equal(pkg.private, undefined);
    assert.equal(pkg.scripts, undefined);
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.optionalDependencies, undefined);
    assert.deepEqual(await readdir(join(consumer, 'node_modules/@openworkerai')), ['openworker-harness-builder']);
    // Exercise npm's symlink on Unix. On Windows use the installed entry point
    // directly so this test does not require cmd.exe quoting for project paths.
    const bin = join(consumer, 'node_modules/.bin/openworker-harness-builder' + (process.platform==='win32'?'.cmd':''));
    const run = (args) => process.platform === 'win32'
      ? execFileSync(process.execPath,[join(installed,'install.mjs'),...args],{cwd:consumer,encoding:'utf8'})
      : execFileSync(bin,args,{cwd:consumer,encoding:'utf8'});
    for (const name of ['openworker','claude','codex','copilot','cursor','gemini','opencode','windsurf','agents','--dir','--detect-agents'])
      assert.ok(run(['--help']).includes(name), `help lists ${name}`);
    assert.match(run(['--help']), /--global/);
    assert.match(run(['--help']), /--replace-existing/);
    if(process.platform==='win32')assert.match(execFileSync(process.execPath,[join(installed.toUpperCase(),'install.mjs'),'--help'],{cwd:consumer,encoding:'utf8'}),/openworker\s+\.coworker\/skills/);
    // Mock only the child's OS home resolver; never write to the developer's
    // actual home or override HOME/USERPROFILE while exercising the real CLI.
    const userHome=join(root,'personal home');await mkdir(userHome);
    const preload=join(root,'home-fixture.mjs');
    await writeFile(preload,`import os from 'node:os';import{syncBuiltinESMExports}from'node:module';os.homedir=()=>${JSON.stringify(userHome)};syncBuiltinESMExports();`);
    // OpenWorker's user-wide folder is its state dir; point the child at a temporary one
    // so the developer's real %APPDATA%\coworker or ~/.config/coworker is never touched.
    const stateDir=join(root,'openworker state');
    const env={...process.env,COWORKER_STATE_DIR:stateDir};delete env.OPENWORKER_BASE_DIR;
    const runGlobal=(args)=>execFileSync(process.execPath,['--import',pathToFileURL(preload).href,join(installed,'install.mjs'),...args],{cwd:consumer,env,encoding:'utf8',stdio:'pipe'});
    const detectedProject=join(root,'detected app');
    for(const hint of ['.opencode','.cursor'])await mkdir(join(detectedProject,hint),{recursive:true});
    const detected=runGlobal(['--detect-agents','--project',detectedProject]);
    assert.match(detected,/^Detected: cursor, opencode$/m);
    assert.equal((detected.match(/^Installed: /gm)??[]).length,1);
    assert.match(await readFile(join(detectedProject,'.agents/skills/openworker-harness-builder/SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
    const folderOf=agent=>({codex:'.agents',claude:'.claude',openworker:'.coworker'})[agent];
    for (const agent of ['codex','claude','openworker']) {
      const project = join(root, `new ${agent} app`);
      await mkdir(project);
      assert.match(run(['--agent',agent,'--project',project]), /Installed:/);
      const dest = join(project,folderOf(agent),'skills/openworker-harness-builder');
      const metadata = JSON.parse(await readFile(join(dest,'references/installation.json'),'utf8'));
      assert.equal(metadata.sdkVersion,pkg.openworkerSdkVersion);
      assert.equal(metadata.sdkPackage,'@openworkerai/harness-sdk');
      assert.equal(metadata.version,pkg.version);
      assert.match(runGlobal(['--agent',agent,'--global']),/Installed:/);
      const globalDest=agent==='openworker'?join(stateDir,'skills/openworker-harness-builder'):join(userHome,folderOf(agent),'skills/openworker-harness-builder');
      assert.deepEqual(JSON.parse(await readFile(join(globalDest,'references/installation.json'),'utf8')),metadata);
      for(const file of ['SKILL.md','references/railway.md','references/tools.md','references/approvals.md','references/memory.md','references/evals.md','references/local-script.md','assets/local-script/organizer.mjs','assets/local-script/file-tools.mjs','assets/railway/Dockerfile','assets/railway/.dockerignore'])
        assert.equal(await readFile(join(globalDest,file),'utf8'),await readFile(join(dest,file),'utf8'));
      await assert.rejects(readFile(join(consumer,folderOf(agent),'skills/openworker-harness-builder/SKILL.md')),{code:'ENOENT'});
      await writeFile(join(globalDest,'SKILL.md'),'personal customization');
      assert.throws(()=>runGlobal(['--global','--agent',agent]));
      assert.equal(await readFile(join(globalDest,'SKILL.md'),'utf8'),'personal customization');
      const globalReplacement=runGlobal(['--global','--agent',agent,'--replace-existing']);
      const globalBackup=globalReplacement.split('Backup saved: ')[1].split('\n')[0];
      assert.equal(await readFile(join(globalBackup,'SKILL.md'),'utf8'),'personal customization');
      assert.match(await readFile(join(globalDest,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
      // Codex's agents/openai.yaml goes only to .agents/skills.
      assert.equal((await readdir(dest)).includes('agents'), agent==='codex');
      for (const folder of ['', 'references', ...(agent==='codex'?['agents']:[])]) {
        for (const file of await readdir(join(dest,folder))) {
          if (!/\.(md|json|yaml)$/.test(file)) continue;
          const text = await readFile(join(dest,folder,file),'utf8');
          assert.ok(!text.includes(await realpath(root)), 'installation must not contain temporary machine paths');
          for (const [,link] of text.matchAll(/\]\(([^)]+)\)/g)) {
            if (/^[a-z]+:|^#/.test(link)) continue;
            await readFile(join(dest,folder,link.split('#')[0]));
          }
        }
      }
      await writeFile(join(dest,'SKILL.md'),'developer customization');
      assert.throws(() => run(['--agent',agent,'--project',project]));
      assert.equal(await readFile(join(dest,'SKILL.md'),'utf8'),'developer customization');
      const replacement=run(['--agent',agent,'--project',project,'--replace-existing']);
      const backup=replacement.split('Backup saved: ')[1].split('\n')[0];
      assert.equal(await readFile(join(backup,'SKILL.md'),'utf8'),'developer customization');
      assert.match(await readFile(join(dest,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
    }
  } finally { await rm(root, {recursive:true,force:true}); }
});
