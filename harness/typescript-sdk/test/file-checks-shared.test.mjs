// The cases every SDK runs (harness/evals-conformance/file-checks.json). The six file checks
// and the folder listing are written once per SDK, because the folder is on the application's
// machine. This file is what keeps the copies the same: the Rust tests read it too.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {scorers,scoreItems,snapshotFiles,filesDigest} from '../dist/scorers.js';

const cases=JSON.parse(await readFile(new URL('../../evals-conformance/file-checks.json',import.meta.url),'utf8'));

test('the file was read whole',()=>{
  assert.ok(cases.check_cases.length>=90&&cases.digest_cases.length>=2&&cases.fingerprint_cases.length>=4&&cases.snapshot_cases.length>=6);
});

test('shared cases: the six file checks',async()=>{
  const wrong=[];
  for(const {name,before,after,check,expect} of cases.check_cases){
    const run={record:{},...(before===undefined?{}:{files:{before:cases.listings[before],after:cases.listings[after]}})};
    let got;
    try{
      const {criterion,outcome,reason,value,settings}=(await scoreItems(run,[scorers.fromData(check)])).items[0].result;
      got={criterion,outcome,reason,...(value===undefined?{}:{value}),...(settings===undefined?{}:{settings})};
    }catch(e){
      if(e?.code!=='InvalidInput')throw e;
      got={refused:true};
    }
    const want=expect.refused?expect:{criterion:check.type,...expect};
    try{assert.deepEqual(got,want);}catch{wrong.push({name,got,want});}
  }
  assert.deepEqual(wrong,[]);
});

test('shared cases: fingerprints of listings and of content',async t=>{
  for(const {name,files,digest} of cases.digest_cases)assert.equal(filesDigest(files),digest,name);
  // The listing fingerprints content with SHA-256; a one-file folder shows the value it writes.
  const root=await mkdtemp(join(tmpdir(),'file-cases-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const {text,sha256} of cases.fingerprint_cases){
    await writeFile(join(root,'f'),text);
    assert.equal((await snapshotFiles(root)).files[0].sha256,sha256,JSON.stringify(text));
    assert.equal(createHash('sha256').update(text).digest('hex'),sha256);
  }
});

test('shared cases: the listing of a folder',async t=>{
  for(const {name,tree,options,expect} of cases.snapshot_cases){
    const root=await mkdtemp(join(tmpdir(),'file-cases-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    for(const [path,content] of Object.entries(tree.files)){
      await mkdir(dirname(join(root,path)),{recursive:true});
      await writeFile(join(root,path),content);
    }
    for(const dir of tree.dirs)await mkdir(join(root,dir),{recursive:true});
    const listing=await snapshotFiles(root,{
      ...(options.hash===undefined?{}:{hash:options.hash}),...(options.max_entries===undefined?{}:{maxEntries:options.max_entries}),
      ignore:(options.ignore??[]).map(rule=>rule.name??new RegExp(rule.pattern)),
    });
    assert.deepEqual(listing,expect,name);
  }
});
