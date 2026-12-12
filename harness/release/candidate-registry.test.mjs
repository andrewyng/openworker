import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {withCandidateRegistry} from './candidate-registry.mjs';

test('candidate registry serves real archives from drive-like paths without contacting npm',async t=>{
  const root=await mkdtemp(join(tmpdir(),'ow-candidate-registry-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  // Windows exercises an actual drive path. POSIX can additionally put a colon
  // in the archive name, which triggers GNU tar's remote-host interpretation.
  const archives=join(root,process.platform==='win32'?'archives with spaces':'D: archives with spaces');
  await mkdir(join(archives,'package'),{recursive:true});
  const pkg={name:'@openworkerai/registry-fixture',version:'1.2.3'};
  await writeFile(join(archives,'package/package.json'),JSON.stringify(pkg));
  const name=process.platform==='win32'?'fixture.tgz':'C:fixture.tgz';
  execFileSync('tar',['-czf','./'+name,'package'],{cwd:archives});
  const body=await readFile(join(archives,name));
  await withCandidateRegistry(archives,async registry=>{
    const metadata=await (await fetch(registry+'/'+encodeURIComponent(pkg.name))).json();
    assert.equal(metadata['dist-tags'].beta,pkg.version);
    assert.equal(metadata.versions[pkg.version].name,pkg.name);
    const dist=metadata.versions[pkg.version].dist;
    assert.equal(dist.integrity,'sha512-'+createHash('sha512').update(body).digest('base64'));
    assert.deepEqual(Buffer.from(await (await fetch(dist.tarball)).arrayBuffer()),body);
    assert.equal((await fetch(registry+'/'+encodeURIComponent('@openworkerai/missing'))).status,404);
    assert.equal((await fetch(registry+'/'+encodeURIComponent(pkg.name),{method:'POST'})).status,405);
  });
});
