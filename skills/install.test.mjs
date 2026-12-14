import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,mkdir,symlink,readdir,realpath,rename,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,relative,sep} from 'node:path';
import {PassThrough} from 'node:stream';
import {AGENTS,install,openworkerStateDir,parseInstallArgs,runCli} from './install.mjs';

const agents=Object.keys(AGENTS);
const sharedAgents=['codex','cursor','gemini','opencode','windsurf','agents'];
const skill='openworker-harness-builder';
// Every test that can reach a user-wide folder gets a fake home and a fake platform/env,
// so neither ~ nor %APPDATA% on the developer's machine is ever written.
const sandbox=(userHome,extra={})=>({userHome,env:{},platform:'linux',...extra});
const folderOf=(agent,global=false)=>({openworker:'.coworker',claude:'.claude',copilot:global?'.copilot':'.github'})[agent]??'.agents';
// Project: <project>/<folder>/skills. Global: <home>/<folder>/skills, except OpenWorker,
// whose global folder is its state dir (sandboxed Linux default: ~/.config/coworker).
const expectedSkills=(agent,global,root)=>agent==='openworker'&&global
 ?join(root,'.config','coworker','skills'):join(root,folderOf(agent,global),'skills');
const scopeOptions=(agent,global,root)=>({agent,...(global?{global:true}:{project:root})});
const scopeArgs=(agent,global,root)=>['--agent',agent,...(global?['--global']:['--project',root])];

test('agent table: every listed agent maps to a documented folder',()=>{
 assert.deepEqual(agents,['openworker','claude','copilot',...sharedAgents]);
 assert.deepEqual(AGENTS.copilot.project,['.github','skills']);
 assert.deepEqual(AGENTS.copilot.global,['.copilot','skills']);
 for(const agent of sharedAgents) {
  assert.deepEqual(AGENTS[agent].project,['.agents','skills']);
  assert.deepEqual(AGENTS[agent].global,['.agents','skills']);
 }
});

for(const agent of agents)for(const global of [false,true]) {
 const scope=global?'global':'project';
 test(`${agent} ${scope}: installs the complete skill in its folder and preserves existing content`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'ow skill '));
  try {
   const dest=await install(scopeOptions(agent,global,root),sandbox(root));
   assert.equal(dest,join(expectedSkills(agent,global,await realpath(root)),skill));
   const text=await readFile(join(dest,'SKILL.md'),'utf8');
   assert.match(text,/^name: openworker-harness-builder$/m);
   for(const [,path] of text.matchAll(/\]\((references\/[^)]+)\)/g)) assert.ok((await readFile(join(dest,path),'utf8')).length>0);
   const metadata=JSON.parse(await readFile(join(dest,'references/installation.json'),'utf8'));
   const pkg=JSON.parse(await readFile(new URL('./package.json',import.meta.url),'utf8'));
   assert.equal(metadata.sdkPackage,'@openworkerai/harness-sdk');
   assert.equal(metadata.sdkVersion,pkg.openworkerSdkVersion);
   assert.equal(metadata.package,'@openworkerai/openworker-harness-builder');
   assert.equal(metadata.checkout,undefined);
   await writeFile(join(dest,'SKILL.md'),'local customization');
   await assert.rejects(install(scopeOptions(agent,global,root),sandbox(root)),{code:'EEXIST'});
   assert.equal(await readFile(join(dest,'SKILL.md'),'utf8'),'local customization');
  } finally {await rm(root,{recursive:true,force:true});}
 });
 test(`${agent} ${scope}: agent-specific files go only where that agent reads them`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'ow-agent-files-'));
  try {
   const dest=await install(scopeOptions(agent,global,root),sandbox(root));
   if(sharedAgents.includes(agent))
    assert.ok((await readFile(join(dest,'agents/openai.yaml'),'utf8')).includes('$openworker-harness-builder'));
   else await assert.rejects(lstat(join(dest,'agents')),{code:'ENOENT'});
  } finally {await rm(root,{recursive:true,force:true});}
 });
}

for(const agent of agents) test(`install ${agent} user-wide independently of project installs`,async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-global-skill-'));
 try {
  const userHome=join(root,'personal home'),project=join(root,'project');
  await mkdir(userHome);await mkdir(project);
  const local=await install({agent,project});
  const destination=await install({agent,global:true},sandbox(userHome));
  assert.equal(destination,join(expectedSkills(agent,true,await realpath(userHome)),skill));
  for(const name of ['SKILL.md','references/railway.md','assets/railway/Dockerfile','assets/railway/.dockerignore'])
   assert.equal(await readFile(join(destination,name),'utf8'),await readFile(join(local,name),'utf8'));
  await writeFile(join(destination,'SKILL.md'),'personal customization');
  await assert.rejects(install({agent,global:true},sandbox(userHome)),{code:'EEXIST'});
  assert.equal(await readFile(join(destination,'SKILL.md'),'utf8'),'personal customization');
  assert.notEqual(await readFile(join(local,'SKILL.md'),'utf8'),'personal customization');
 } finally {await rm(root,{recursive:true,force:true});}
});

test('agents sharing .agents/skills share one copy; the second install does not silently overwrite it',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-shared-'));
 try {
  const first=await install({agent:'codex',project:root});
  await writeFile(join(first,'SKILL.md'),'codex customization');
  for(const agent of sharedAgents.slice(1)) {
   await assert.rejects(install({agent,project:root}),{code:'EEXIST'});
   assert.equal(join(expectedSkills(agent,false,await realpath(root)),skill),first);
  }
  assert.equal(await readFile(join(first,'SKILL.md'),'utf8'),'codex customization');
  assert.deepEqual((await readdir(root)).sort(),['.agents']);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('OpenWorker state folder follows the desktop app (coworker/secrets.py state_dir)',()=>{
 const userHome=join(tmpdir(),'ow-home');
 assert.equal(openworkerStateDir({env:{COWORKER_STATE_DIR:join(userHome,'custom')},platform:'win32',userHome}),join(userHome,'custom'));
 assert.equal(openworkerStateDir({env:{COWORKER_STATE_DIR:'~/custom'},platform:'linux',userHome}),join(userHome,'custom'));
 assert.equal(openworkerStateDir({env:{OPENWORKER_BASE_DIR:join(userHome,'box'),APPDATA:join(userHome,'roaming')},platform:'win32',userHome}),join(userHome,'box','state'));
 assert.equal(openworkerStateDir({env:{OPENWORKER_BASE_DIR:'  '},platform:'darwin',userHome}),join(userHome,'.config','coworker'));
 assert.equal(openworkerStateDir({env:{APPDATA:join(userHome,'roaming')},platform:'win32',userHome}),join(userHome,'roaming','coworker'));
 assert.equal(openworkerStateDir({env:{},platform:'win32',userHome}),join(userHome,'.config','coworker'));
 assert.equal(openworkerStateDir({env:{APPDATA:join(userHome,'roaming')},platform:'linux',userHome}),join(userHome,'.config','coworker'));
});

for(const [label,extra,expected] of [
 ['Windows %APPDATA%',root=>({platform:'win32',env:{APPDATA:join(root,'Roaming')}}),root=>join(root,'Roaming','coworker')],
 ['COWORKER_STATE_DIR',root=>({env:{COWORKER_STATE_DIR:join(root,'state override')}}),root=>join(root,'state override')],
 ['OPENWORKER_BASE_DIR',root=>({env:{OPENWORKER_BASE_DIR:join(root,'box')}}),root=>join(root,'box','state')],
]) test(`OpenWorker global install uses ${label}; lock, staging and backups stay outside its skills folder`,async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'ow-openworker-state-')));
 try {
  const options={agent:'openworker',global:true},deps=sandbox(join(root,'home'),extra(root));
  if(label.startsWith('Windows'))await mkdir(join(root,'Roaming'));
  const dest=await install(options,deps);
  assert.equal(dest,join(expected(root),'skills',skill));
  await writeFile(join(dest,'SKILL.md'),'mine');
  const backups=[];
  await install({...options,replaceExisting:true},{...deps,onBackup:path=>backups.push(path)});
  assert.equal(await readFile(join(backups[0],'SKILL.md'),'utf8'),'mine');
  assert.equal(dirname(dirname(backups[0])),join(expected(root),'skill-backups'));
  assert.deepEqual(await readdir(join(expected(root),'skills')),[skill]);
  assert.deepEqual((await readdir(expected(root))).sort(),['skill-backups','skills']);
  await assert.rejects(lstat(join(root,'home')),{code:'ENOENT'},'Only the state folder is used');
 } finally {await rm(root,{recursive:true,force:true});}
});

test('require exactly one scope and reject unknown CLI arguments',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-skill-invalid-scope-'));
 try {
  assert.deepEqual({...parseInstallArgs(['--global','--agent','claude'])},{global:true,agent:'claude'});
  assert.deepEqual({...parseInstallArgs(['--project',root,'--agent','codex'])},{project:root,agent:'codex'});
  assert.deepEqual({...parseInstallArgs(['--agent','openworker','--project',root])},{agent:'openworker',project:root});
  assert.deepEqual({...parseInstallArgs(['--agent','claude','--global','--replace-existing'])},{agent:'claude',global:true,replaceExisting:true});
  assert.deepEqual({...parseInstallArgs(['--dir',root,'--replace-existing'])},{dir:root,replaceExisting:true});
  assert.deepEqual({...parseInstallArgs(['--detect-agents','--project',root])},{detect:true,project:root});
  assert.deepEqual({...parseInstallArgs(['--global','--detect-agents'])},{detect:true,global:true});
  for(const args of [['--detect-agents'],['--detect-agents','--dir',root],['--detect-agents','--agent','opencode','--global'],['--detect-agents','--global','--project',root]])
   assert.throws(()=>parseInstallArgs(args));
  for(const args of [[],['--agent','claude'],['--global'],['--agent','claude','--global','--project',root],['--agent','claude','--global','extra'],['--agent','claude','--globall'],['--agent','claude','--project',''],
   ['--dir',''],['--dir',root,'--global'],['--dir',root,'--project',root],['--dir',root,'--agent','claude'],['--agent','claude,openworker','--project',root]])
   assert.throws(()=>parseInstallArgs(args));
  await assert.rejects(install({agent:'claude',project:root,global:true},sandbox(root)),/exactly one/);
  await assert.rejects(install({agent:'claude',global:'yes'},sandbox(root)),/exactly one/);
  await assert.rejects(install({agent:'claude',global:true,replaceExisting:'yes'},sandbox(root)),/exactly one/);
  await assert.rejects(install({dir:root,global:true},sandbox(root)),/--dir replaces/);
  assert.deepEqual(await readdir(root),[]);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('unknown or missing agent explains the valid choices and --dir',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-skill-unknown-'));
 try {
  for(const agent of ['other','Claude','toString','__proto__','claude,openworker']) {
   assert.throws(()=>parseInstallArgs(['--agent',agent,'--project',root]),error=>{
    assert.match(error.message,new RegExp(`^Unknown agent "${agent.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}"`));
    for(const name of agents) assert.ok(error.message.includes(name),`lists ${name}`);
    assert.match(error.message,/--dir/);
    return true;
   });
  }
  assert.throws(()=>parseInstallArgs(['--project',root]),/Choose an agent with --agent \(openworker, claude, copilot, codex/);
  const errorOutput=new PassThrough();let errors='';errorOutput.on('data',c=>{errors+=c;});
  assert.equal(await runCli(['--agent','openworkr','--project',root],{...sandbox(root),errorOutput,output:new PassThrough()}),1);
  assert.match(errors,/Unknown agent "openworkr"\. Choose one of: openworker, claude, copilot, codex, cursor, gemini, opencode, windsurf, agents\./);
  assert.deepEqual(await readdir(root),[]);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('--help lists every agent, its folders and --dir',async()=>{
 const output=new PassThrough();let text='';output.on('data',c=>{text+=c;});
 assert.equal(await runCli(['--help'],{output}),0);
 for(const name of agents) assert.ok(text.includes(name),`help lists ${name}`);
 for(const folder of ['.coworker/skills','.claude/skills','.github/skills','.copilot/skills','.agents/skills','%APPDATA%\\coworker\\skills','--dir','--replace-existing','--global'])
  assert.ok(text.includes(folder),`help mentions ${folder}`);
});

test('CLI success message names who reads the folder',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-cli-readers-'));
 try {
  for(const [agent,reader] of [['openworker',/OpenWorker desktop app\.\nOpenWorker picks it up from your next message in a conversation using that project folder\./],
   ['claude',/Read by Claude Code\.\nOpen a new coding-agent session in that project/],['copilot',/Read by GitHub Copilot \(VS Code, CLI and cloud agent\)\./],
   ['gemini',/Read by Codex, Cursor, Gemini CLI, OpenCode, Windsurf, GitHub Copilot CLI/]]) {
   const output=new PassThrough();let text='';output.on('data',c=>{text+=c;});
   assert.equal(await runCli(['--agent',agent,'--project',root],{...sandbox(root),output}),0);
   assert.match(text,reader);
  }
 } finally {await rm(root,{recursive:true,force:true});}
});

test('detect uses configured agents and writes one shared copy at the selected scope',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-skill-detect-'));
 try {
  const home=join(root,'home'),project=join(root,'project');
  for(const folder of [join(home,'.config','opencode'),join(home,'.codex'),join(home,'.claude'),join(project,'.cursor'),join(project,'.github')])
   await mkdir(folder,{recursive:true});
  const output=new PassThrough();let text='';output.on('data',chunk=>{text+=chunk;});
  assert.equal(await runCli(['--detect-agents','--project',project],{...sandbox(home),output}),0);
  assert.match(text,/^Detected: claude, codex, cursor, opencode$/m);
  assert.equal((text.match(/^Installed: /gm)??[]).length,2);
  for(const agent of ['claude','codex']) assert.match(await readFile(join(expectedSkills(agent,false,project),skill,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
  await assert.rejects(lstat(join(home,'.agents')),{code:'ENOENT'});
  await assert.rejects(lstat(join(project,'.github','skills')),{code:'ENOENT'});
  text='';
  assert.equal(await runCli(['--detect-agents','--global'],{...sandbox(home),output}),0);
  assert.match(text,/^Detected: claude, codex, opencode$/m);
  assert.equal((text.match(/^Installed: /gm)??[]).length,2);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('detection skips missing, non-directory, and linked markers without creating folders',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-skill-undetected-'));
 try {
  await writeFile(join(root,'.codex'),'not a directory');
  await mkdir(join(root,'.github'));
  await symlink(join(root,'.github'),join(root,'.claude'),process.platform==='win32'?'junction':'dir');
  const errorOutput=new PassThrough();let errors='';errorOutput.on('data',chunk=>{errors+=chunk;});
  assert.equal(await runCli(['--detect-agents','--project',root],{...sandbox(root),output:new PassThrough(),errorOutput}),1);
  assert.match(errors,/No known agent folders detected/);
  assert.deepEqual((await readdir(root)).sort(),['.claude','.codex','.github']);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('detect leaves customized copies alone without the flag and backs up each replaced copy',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-skill-detect-replace-'));
 try {
  const claude=await install({agent:'claude',global:true},sandbox(root));
  await writeFile(join(claude,'SKILL.md'),'custom Claude');
  await mkdir(join(root,'.config','opencode'),{recursive:true});
  const output=new PassThrough(),errorOutput=new PassThrough();
  let text='',errors='';output.on('data',chunk=>{text+=chunk;});errorOutput.on('data',chunk=>{errors+=chunk;});
  const config={...sandbox(root),output,errorOutput};
  assert.equal(await runCli(['--detect-agents','--global'],config),1);
  assert.match(errors,/^claude: An installation already exists/m);
  assert.equal(await readFile(join(claude,'SKILL.md'),'utf8'),'custom Claude');
  const shared=join(expectedSkills('opencode',true,root),skill);
  assert.match(await readFile(join(shared,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
  await writeFile(join(shared,'SKILL.md'),'custom shared');
  text='';
  assert.equal(await runCli(['--detect-agents','--global','--replace-existing'],config),0);
  const copies=await Promise.all([...text.matchAll(/^Backup saved: (.+)$/gm)].map(([,path])=>readFile(join(path,'SKILL.md'),'utf8')));
  assert.deepEqual(copies,['custom Claude','custom shared']);
 } finally {await rm(root,{recursive:true,force:true});}
});

for(const agent of agents)for(const global of [false,true]) {
 const scope = global ? 'global' : 'project';
 test(`${agent} ${scope} replacement backs up custom files and removes obsolete active files`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'ow-replace-'));
  try {
   const options=scopeOptions(agent,global,root);
   const dest=await install(options,sandbox(root));
   await writeFile(join(dest,'SKILL.md'),'my customization');
   await writeFile(join(dest,'obsolete.md'),'old reference');
   const backups=[];
   assert.equal(await install({...options,replaceExisting:true},{...sandbox(root),
    confirmReplace:()=>{throw Error('Flag must not prompt');},onBackup:path=>backups.push(path)}),dest);
   assert.equal(await readFile(join(backups[0],'SKILL.md'),'utf8'),'my customization');
   assert.equal(await readFile(join(backups[0],'obsolete.md'),'utf8'),'old reference');
   assert.ok(relative(dirname(dest),backups[0]).startsWith('..'+sep),'Backup is outside active skills');
   assert.equal(dirname(dirname(backups[0])),join(dirname(dirname(dest)),'skill-backups'));
   assert.match(await readFile(join(dest,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
   await assert.rejects(lstat(join(dest,'obsolete.md')),{code:'ENOENT'});
   await install({...options,replaceExisting:true},{...sandbox(root),onBackup:path=>backups.push(path)});
   assert.notEqual(backups[0],backups[1]);
   assert.equal(await readFile(join(backups[0],'SKILL.md'),'utf8'),'my customization');
   assert.deepEqual(await readdir(dirname(dest)),[skill]);
   await assert.rejects(lstat(join(dirname(dirname(dest)),'.openworker-harness-builder.install-lock')),{code:'ENOENT'});
  }finally{await rm(root,{recursive:true,force:true});}
 });
 test(`${agent} ${scope} CLI prompt accepts yes and defaults to no`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'ow-prompt-'));
  try {
   const options=scopeOptions(agent,global,root),args=scopeArgs(agent,global,root);
   const dest=await install(options,sandbox(root));
   await writeFile(join(dest,'SKILL.md'),'prompt customization');
   async function invoke(answer,tty=true) {
    const input=new PassThrough(),output=new PassThrough(),errorOutput=new PassThrough();
    input.isTTY=tty;output.isTTY=tty;
    let text='',errors='',answered=false;
    output.on('data',chunk=>{
     text+=chunk.toString();
     if(!answered&&text.includes('[y/N]')){answered=true;queueMicrotask(()=>input.end(answer===null?'':answer+'\n'));}
    });
    errorOutput.on('data',chunk=>{errors+=chunk.toString();});
    const code=await runCli(args,{...sandbox(root),input,output,errorOutput});
    input.destroy();output.destroy();errorOutput.destroy();
    return {code,text,errors};
   }
   for(const answer of ['n','',null]) {
    const result=await invoke(answer);
    assert.equal(result.code,0);assert.match(result.text,/cancelled/);
    assert.equal(await readFile(join(dest,'SKILL.md'),'utf8'),'prompt customization');
   }
   const noninteractive=await invoke('y',false);
   assert.equal(noninteractive.code,1);assert.match(noninteractive.errors,/--replace-existing/);
   assert.ok(!noninteractive.text.includes('[y/N]'));
   const result=await invoke('yes');
   assert.equal(result.code,0);assert.match(result.text,/Backup saved:/);
   const backup=result.text.split('Backup saved: ')[1].split('\n')[0];
   assert.equal(await readFile(join(backup,'SKILL.md'),'utf8'),'prompt customization');
   assert.match(await readFile(join(dest,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
  }finally{await rm(root,{recursive:true,force:true});}
 });
}

test('--dir installs into any skills folder with backups beside it and no agent-specific files',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-dir-'));
 try {
  const tool=join(root,'.continue');await mkdir(tool);
  const skills=join(tool,'skills');
  const dest=await install({dir:skills},sandbox(root));
  assert.equal(dest,join(await realpath(tool),'skills',skill));
  assert.match(await readFile(join(dest,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
  await assert.rejects(lstat(join(dest,'agents')),{code:'ENOENT'});
  await writeFile(join(dest,'SKILL.md'),'continue customization');
  await assert.rejects(install({dir:skills},sandbox(root)),{code:'EEXIST'});
  const backups=[];
  await install({dir:skills,replaceExisting:true},{...sandbox(root),onBackup:path=>backups.push(path)});
  assert.equal(await readFile(join(backups[0],'SKILL.md'),'utf8'),'continue customization');
  assert.equal(dirname(dirname(backups[0])),join(await realpath(tool),'skill-backups'));
  assert.deepEqual(await readdir(skills),[skill]);
  assert.deepEqual((await readdir(tool)).sort(),['skill-backups','skills']);
  const output=new PassThrough();let text='';output.on('data',c=>{text+=c;});
  assert.equal(await runCli(['--dir',join(root,'other','skills')],{...sandbox(root),output,errorOutput:new PassThrough()}),1,'The folder containing --dir must exist');
  assert.equal(await runCli(['--dir',join(root,'fresh')],{...sandbox(root),output}),0);
  assert.match(text,/Read by the agent that reads that folder\.\nOpen a new coding-agent session to use/);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('--dir refuses a linked skills folder',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-dir-link-')),outside=await mkdtemp(join(tmpdir(),'ow-dir-outside-'));
 try {
  await symlink(outside,join(root,'skills'),'junction');
  await assert.rejects(install({dir:join(root,'skills')},sandbox(root)),/real directory/);
  assert.deepEqual(await readdir(outside),[]);
  await assert.rejects(install({dir:'/'},sandbox(root)),/not a filesystem root/);
 } finally {await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
});

test('failed activation restores the complete previous installation',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-rollback-'));
 try {
  const options={agent:'claude',project:root};
  const dest=await install(options);
  await writeFile(join(dest,'SKILL.md'),'original');
  await writeFile(join(dest,'custom.txt'),'keep me');
  await assert.rejects(install({...options,replaceExisting:true},{renamePath:async(from,to)=>{
   if(from.includes('.harness-builder-stage-'))throw Error('Simulated activation failure');
   await rename(from,to);
  }}),/previous installation was restored/);
  assert.equal(await readFile(join(dest,'SKILL.md'),'utf8'),'original');
  assert.equal(await readFile(join(dest,'custom.txt'),'utf8'),'keep me');
  const settings=dirname(dirname(dest));
  assert.deepEqual((await readdir(settings)).sort(),['skill-backups','skills']);
  assert.deepEqual(await readdir(join(settings,'skill-backups')),[]);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('replacement rejects linked skill and backup directories without modifying existing files',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-replace-links-'));
 const outside=await mkdtemp(join(tmpdir(),'ow-replace-outside-'));
 try {
  const options={agent:'codex',project:root};
  const dest=await install(options);
  await writeFile(join(dest,'SKILL.md'),'original');
  await symlink(outside,join(root,'.agents/skill-backups'),'junction');
  await assert.rejects(install({...options,replaceExisting:true}),/real directory/);
  assert.equal(await readFile(join(dest,'SKILL.md'),'utf8'),'original');
  assert.deepEqual(await readdir(outside),[]);
  await rm(dest,{recursive:true});
  await symlink(outside,dest,'junction');
  await assert.rejects(install({...options,replaceExisting:true}),/real skill directory/);
  assert.deepEqual(await readdir(outside),[]);
 }finally{await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
});

test('backup failure leaves the active copy unchanged; failed rollback retains the original backup',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-backup-failure-'));
 try {
  const options={agent:'claude',project:root};
  const dest=await install(options);
  await writeFile(join(dest,'SKILL.md'),'original');
  const backupRoot=join(root,'.claude/skill-backups');
  await writeFile(backupRoot,'blocked backup path');
  await assert.rejects(install({...options,replaceExisting:true}),/real directory/);
  assert.equal(await readFile(join(dest,'SKILL.md'),'utf8'),'original');
  await rm(backupRoot);
  await assert.rejects(install({...options,replaceExisting:true},{renamePath:async(from,to)=>{
   if(from!==dest)throw Error('Simulated activation and restoration failure');
   await rename(from,to);
  }}),/backup is preserved at/);
  const backups=await readdir(backupRoot);
  assert.equal(backups.length,1);
  assert.equal(await readFile(join(backupRoot,backups[0],'openworker-harness-builder/SKILL.md'),'utf8'),'original');
  await assert.rejects(lstat(join(root,'.claude/.openworker-harness-builder.install-lock')),{code:'ENOENT'});
 }finally{await rm(root,{recursive:true,force:true});}
});

test('concurrent installer cannot replace an installation being reviewed',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-install-lock-'));
 try {
  const options={agent:'claude',project:root};await install(options);
  let reached,finish;
  const reviewing=new Promise(done=>{reached=done;});
  const decision=new Promise(done=>{finish=done;});
  const first=install(options,{confirmReplace:()=>{reached();return decision;}});
  const declined=assert.rejects(first,{code:'INSTALL_CANCELLED'});
  await reviewing;
  await assert.rejects(install({...options,replaceExisting:true}),/Installation lock exists/);
  finish(false);await declined;
 }finally{await rm(root,{recursive:true,force:true});}
});

for(const [agent,linked] of [['codex','.agents'],['claude','.claude'],['openworker','.config'],['openworker','.config/coworker/skills']])
 test(`user-wide ${agent} install refuses a linked ${linked} directory`,async()=>{
  const root=await mkdtemp(join(tmpdir(),'ow-global-linked-')),outside=await mkdtemp(join(tmpdir(),'ow-global-outside-'));
  try {
   await mkdir(dirname(join(root,linked)),{recursive:true});
   await symlink(outside,join(root,linked),'junction');
   if(linked==='.config') {
    // The app follows a linked state folder (dotfile managers do this); only folders
    // the installer creates below it must be real.
    const dest=await install({agent,global:true},sandbox(root));
    assert.equal(dest,join(await realpath(outside),'coworker','skills',skill));
   } else {
    await assert.rejects(install({agent,global:true},sandbox(root)),/real directory/);
    assert.deepEqual(await readdir(outside),[]);
   }
  } finally {await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
 });

for(const agent of agents) test(`reject linked ${agent} project folders`,async()=>{
 const root=await mkdtemp(join(tmpdir(),'ow-skill-scope-'));const outside=await mkdtemp(join(tmpdir(),'ow-skill-other-'));
 try {
  await symlink(outside,join(root,folderOf(agent)),'junction');
  await assert.rejects(install({agent,project:root}),/real directory/);
  assert.deepEqual(await readdir(outside),[]);
 } finally {await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
});

for(const agent of agents)test(`renamed ${agent} skill preserves the legacy install`,async()=>{
 const project=await mkdtemp(join(tmpdir(),'ow-skill-rename-'));
 try {
  const legacy=join(project,folderOf(agent),'skills/openworker-apps');
  await mkdir(legacy,{recursive:true});
  await writeFile(join(legacy,'SKILL.md'),'legacy customization');
  const current=await install({agent,project});
  assert.notEqual(current,legacy);
  assert.equal(await readFile(join(legacy,'SKILL.md'),'utf8'),'legacy customization');
  assert.match(await readFile(join(current,'SKILL.md'),'utf8'),/^name: openworker-harness-builder$/m);
 }finally{await rm(project,{recursive:true,force:true});}
});

test('SKILL.md frontmatter works for every listed agent',async()=>{
 const text=await readFile(new URL('./openworker-harness-builder/SKILL.md',import.meta.url),'utf8');
 const block=text.match(/^---\r?\n([\s\S]*?)\r?\n---/);assert.ok(block,'frontmatter');
 // OpenWorker reads each field from one line; strict Agent Skills readers (VS Code,
 // Cursor, Roo, Cline, Augment) skip a skill whose name is not the folder name.
 const fields=Object.fromEntries(block[1].split(/\r?\n/).map(line=>{
  assert.match(line,/^[a-z-]+: \S/,`single-line field: ${line}`);
  const at=line.indexOf(':');return [line.slice(0,at),line.slice(at+1).trim()];
 }));
 assert.deepEqual(Object.keys(fields).sort(),['description','name']);
 assert.equal(fields.name,skill);
 assert.match(fields.name,/^[a-z0-9]+(-[a-z0-9]+)*$/);
 assert.ok(fields.name.length<=64);
 assert.ok(fields.description.length>0&&fields.description.length<=1024);
});
