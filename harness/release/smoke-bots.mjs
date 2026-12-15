// Exercise each public install independently, including npm's actual command shims.
import assert from 'node:assert/strict';
import {execFile,execFileSync,spawn} from 'node:child_process';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {dirname,join,resolve,delimiter} from 'node:path';
import {promisify} from 'node:util';
import {withCandidateRegistry} from './candidate-registry.mjs';

const run=promisify(execFile);
const [candidate,keep]=process.argv.slice(2);
if(!candidate || (keep && keep!=='--keep')) throw Error('Usage: smoke-bots.mjs CLI_TARBALL_OR_ARCHIVES [--keep]');
const root=await mkdtemp(join(tmpdir(),'workerbots-install-'));
const win=process.platform==='win32';
const env={...process.env};
delete env.OPENWORKER_EXECUTABLE;
delete env.OPENWORKER_CLI_SCRIPTED;
const npm=win?process.execPath:'npm';
const npmArgs=win?[join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js')]:[];

async function checkBoard(bin,project,env) {
  // Resolve the command through PATH on both platforms, including Windows .cmd shims.
  const args=[];
  const child=spawn(win?'cmd.exe':bin,win?['/d','/c',bin+'.cmd',...args]:args,
    {cwd:project,env,stdio:['pipe','pipe','pipe']});
  let output='';
  child.stdout.on('data',data=>{output+=data;});
  child.stderr.on('data',data=>{output+=data;});
  const closed=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
  const timer=setTimeout(()=>child.kill(),60000);
  try {
    child.stdin.write('/board-links\n');
    let match;
    for(let i=0;i<450;i++){
      match=output.match(/^Private operator link saved in (.+)$/m);
      if(match || child.exitCode!==null || child.signalCode) break;
      await new Promise(r=>setTimeout(r,100));
    }
    assert.ok(match,'Board startup failed: '+output.replace(/#write=\S+/g,'[operator]').slice(-600));
    assert.ok(!output.includes('#write='),'Operator credential in redirected output');
    const {operator}=JSON.parse(await readFile(match[1].trim(),'utf8'));
    const url=new URL(operator);
    const key=new URLSearchParams(url.hash.slice(1)).get('write');
    const json=await (await fetch(new URL('snapshot.json',url))).json();
    assert.deepEqual(Object.keys(json.workBoard.roles).sort(),['implementer-1','implementer-2','implementer-3']);
    assert.equal(json.workBoard.staffing.presets.length,20);
    const templateResponse=await fetch(new URL('api/worker-access',url),{method:'POST',
      headers:{'Content-Type':'application/json',Origin:url.origin,'X-OpenWorker-Write':key},
      body:JSON.stringify({action:'role-template',role:'journey-designer'})});
    assert.equal(templateResponse.status,200);
    const template=await templateResponse.json();
    assert.ok(template.availableSkills.some(skill=>skill.name==='bundled:journey-mapping'));
    const image=await fetch(new URL('agent-portraits.webp',url));
    assert.equal(image.status,200);
    assert.equal(Buffer.from(await image.arrayBuffer()).toString('ascii',8,12),'WEBP');
    child.stdin.end('/exit\n');
    assert.equal(await closed,0);
  } finally { clearTimeout(timer); if(child.exitCode===null && !child.signalCode)child.kill(); }
}

const cli = '@openworkerai/agent-teams-cli';
const commands = ['owteams-cli','owteams'];

async function checkInstall(label, registry, spec, commands) {
  const prefix = join(root, label);
  await mkdir(prefix);
  await run(npm, [
    ...npmArgs, 'install', '--global', '--prefix', prefix, '--registry', registry,
    '--@openworkerai:registry='+registry, '--no-audit', '--no-fund', spec,
  ], {
    cwd:root,
    env:{...env,npm_config_userconfig:join(root,'isolated.npmrc'),npm_config_cache:join(prefix,'cache')},
    timeout:300000,
  });
  const modules = win ? join(prefix,'node_modules') : join(prefix,'lib','node_modules');
  const packageDir = label === 'unscoped'
    ? resolve(dirname(createRequire(join(modules,'workerbots/package.json')).resolve(cli+'/cli')),'..')
    : join(modules,cli);
  const manifest = JSON.parse(await readFile(join(packageDir,'package.json'),'utf8'));
  assert.equal(manifest.name,cli);
  assert.deepEqual(manifest.bin,{'owteams-cli':'dist/main.js',owteams:'dist/main.js'});
  assert.match(manifest.dependencies['@openworkerai/harness-sdk'],/^\d+\.\d+\.\d+-beta\.\d+$/);

  const project=join(prefix,'Arcade');
  await mkdir(project);
  const local={...env,PATH:(win?prefix:join(prefix,'bin'))+delimiter+env.PATH,
    OW_HOME:join(prefix,'state'),OPENWORKER_MODEL:'openai/fixture',
    OPENAI_API_KEY:'loopback-test',OPENAI_BASE_URL:'http://127.0.0.1:1/v1'};
  for(const bin of commands){
    const invoke=arg=>execFileSync(win?'cmd.exe':bin,win?['/d','/c',bin+'.cmd',arg]:[arg],{cwd:project,env:local,encoding:'utf8'});
    assert.equal(invoke('--version').trim(),'owteams-cli '+manifest.version);
    assert.match(invoke('--help'),/owteams-cli solo/);
    const solo=execFileSync(win?'cmd.exe':bin,win?['/d','/c',bin+'.cmd','solo']:['solo'],
      {cwd:prefix,env:local,input:'/status\n/exit\n',encoding:'utf8',timeout:60000});
    assert.match(solo,/Session   not started yet/);
    await checkBoard(bin,project,local);
  }
  console.log(spec+' installed. '+commands.join(' and ')+' passed version, help, solo, team startup/resume and Board asset checks.');
}

try {
  if (candidate.endsWith('.tgz')) {
    await checkInstall('scoped','https://registry.npmjs.org',resolve(candidate),commands);
  } else {
    await withCandidateRegistry(resolve(candidate),async registry=>{
      await checkInstall('scoped',registry,cli+'@beta',commands);
      await checkInstall('unscoped',registry,'workerbots@beta',['bots','workerbots']);
    });
  }
} finally { if(keep)console.log('Install prefixes: '+root);else await rm(root,{recursive:true,force:true}); }
