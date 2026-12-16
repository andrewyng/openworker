import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {copyGuides,rewriteLinks} from './guides.mjs';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');

test('links out of the guides folder point at the package README or GitHub',()=>{
  assert.equal(rewriteLinks('[SDK](../../../harness/typescript-sdk/README.md#start)'),'[SDK](../../README.md#start)');
  assert.equal(rewriteLinks('[Skills](../../../skills/README.md)'),'[Skills](https://github.com/andrewyng/openworker/blob/main/skills/README.md)');
  for(const kept of ['[Tools](tools.md#names)','[Map](../assets/architecture.svg)','![x](images/a.jpg)','[Web](https://example.com/a)'])
    assert.equal(rewriteLinks(kept),kept);
});

test('the package gets every guide, its images and the assets, with no link left outside',async()=>{
  const dest=await mkdtemp(join(tmpdir(),'ow-guides-'));
  try {
    const guides=await copyGuides(dest);
    const source=(await readdir(join(repo,'docs/harness/guides'))).filter(n=>n.endsWith('.md')).sort();
    assert.deepEqual(guides,source);
    assert.ok(guides.includes('evals.md'));
    await access(join(dest,'docs/assets/architecture.svg'));
    for(const name of await readdir(join(repo,'docs/harness/guides/images'))) await access(join(dest,'docs/guides/images',name));
    for(const name of guides) {
      const text=await readFile(join(dest,'docs/guides',name),'utf8');
      assert.doesNotMatch(text,/\]\((\.\.\/){3}/,`${name} still links outside the package`);
    }
  } finally { await rm(dest,{recursive:true,force:true}); }
});
