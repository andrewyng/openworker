#!/usr/bin/env node
// Install the prepared tarballs outside the checkout, compile and run the guide.
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile,execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import {withCandidateRegistry} from './candidate-registry.mjs';
import {checkBuilder} from './check-builder.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const version=JSON.parse(await readFile(join(root,'release/manifest.json'),'utf8')).version;
const cliVersion=JSON.parse(await readFile(join(root,'../workerbots/package.json'),'utf8')).version;
const archives=resolve(process.argv[2]);const dir=await mkdtemp(join(tmpdir(),'ow-packed-consumer-'));
const npm=process.platform==='win32'?process.execPath:'npm';
const npmArgs=process.platform==='win32'?[join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js')]:[];
const builder=JSON.parse(await readFile(join(root,'../skills/package.json'),'utf8'));
assert.equal(builder.openworkerSdkVersion,version);
const env={...process.env};delete env.OPENWORKER_EXECUTABLE;
try {
 const lock=JSON.parse(await readFile(join(root,'../workerbots/package-lock.json'),'utf8'));
 await writeFile(join(dir,'package.json'),JSON.stringify({name:'packed-sdk-consumer',private:true,type:'module'}));
 await withCandidateRegistry(archives,registry=>promisify(execFile)(npm,[
   ...npmArgs,'install','--registry',registry,'--@openworkerai:registry='+registry,'--cache',join(dir,'cache'),'--no-audit','--no-fund',
   '@openworkerai/harness-sdk@'+version,'create-openworker@'+version,'@openworkerai/agent-teams-cli@'+cliVersion,builder.name+'@'+builder.version
 ],{cwd:dir,env}));
 const sdkDir=join(dir,'node_modules/@openworkerai/harness-sdk');
 const sdk=JSON.parse(await readFile(join(sdkDir,'package.json'),'utf8'));
 assert.equal(sdk.bin?.['openworker-eval'],undefined);
 await assert.rejects(readFile(join(sdkDir,'dist/eval-cli.js')),{code:'ENOENT'});
 const cli=JSON.parse(await readFile(join(dir,'node_modules/@openworkerai/agent-teams-cli/package.json'),'utf8'));
 assert.equal(cli.dependencies['@openworkerai/harness-sdk'],version);
 assert.equal(cli.version,cliVersion);
 assert.equal(cli.dependencies['better-sqlite3'],lock.packages[''].dependencies['better-sqlite3']);
 execFileSync(process.execPath,['-e',"new (require('better-sqlite3'))(':memory:').close()"],{cwd:dir});
 assert.deepEqual(cli.bin,{'owteams-cli':'dist/main.js',owteams:'dist/main.js'});
 // The SDK carries the guides of its own version, for the developer's coding agent.
 for(const guide of ['index.md','evals.md'])assert.match(await readFile(join(dir,'node_modules/@openworkerai/harness-sdk/docs/guides',guide),'utf8'),/^# /m);
 await checkBuilder(dir,builder);
 execFileSync(process.execPath,[join(root,'release/check-examples.mjs'),dir],{stdio:'inherit'});
 execFileSync(process.execPath,[join(root,'typescript-sdk/node_modules/typescript/bin/tsc'),join(dir,'desktop.ts'),'--module','nodenext','--target','es2022','--strict','--skipLibCheck','--typeRoots',join(root,'typescript-sdk/node_modules/@types')],{cwd:dir,stdio:'inherit'});
 execFileSync(process.execPath,[join(dir,'node_modules/create-openworker/create.mjs'),join(dir,'new-app')],{cwd:dir,stdio:'inherit'});
 assert.equal(JSON.parse(await readFile(join(dir,'new-app/openworker.json'),'utf8')).sdkRoot,null);
 // The async fixture must keep its own event loop running while the app executes.
 execFileSync(process.execPath,[join(root,'release/run-examples.mjs'),dir,'-',process.execPath],{cwd:dir,stdio:'inherit'});
 await writeFile(join(dir,'observability.mjs'), `
 import assert from 'node:assert/strict';
 import {Harness,langfuseTelemetry} from '@openworkerai/harness-sdk';
 import {evidenceJsonl} from '@openworkerai/harness-sdk/evaluation-export';
 import {join} from 'node:path';
 const h=await Harness.start({stateDir:join(process.cwd(),'observation-state'),sandbox:'off',recording:{database:{type:'sqlite',path:join(process.cwd(),'observation.sqlite')},evaluations:true}});
 try {assert.equal((await h.observability.health()).recording_enabled,true);assert.equal((await h.observability.flush()).recording_drained,true);assert.equal(langfuseTelemetry('http://127.0.0.1:1','AUTH').acknowledgement,'langfuse_v4');assert(evidenceJsonl({selection:{sessionId:'s',turnId:'t'},watermark:0,timeline:{},summary:{}}).includes('selected_pages_only'));}
 finally {await h.shutdown();}
 `);
 execFileSync(process.execPath,[join(dir,'observability.mjs')],{cwd:dir,env,stdio:'inherit'});
 execFileSync(process.execPath,['--test',join(root,'../skills/local-script.test.mjs')],{cwd:dir,env:{...env,OW_SKILL_PACKAGE_DIR:join(dir,'node_modules/@openworkerai/openworker-harness-builder'),OW_SKILL_SDK_NODE_MODULES:join(dir,'node_modules')},stdio:'inherit'});
 console.log('Packed SDK/runtime, builder project/global installs and backups, approval demo, starter and TypeScript guide verified');
} finally {await rm(dir,{recursive:true,force:true});}
