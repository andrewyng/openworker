// The cases every SDK runs (harness/evals-conformance/file-checks.json). The Rust tests of
// openworker-observability read the same file.
//
// The six file checks have one set of rules, in the engine. This SDK only writes a check as
// data and sends the two listings along, so the check cases are run here through the real
// engine: what this SDK sends for each case must come back as the expected result. The
// folder listing and the fingerprints are still written once per SDK, because the folder is
// on the application's machine; their cases keep the copies the same.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {Harness,scorers,snapshotFiles,filesDigest} from '../dist/index.js';

const cases=JSON.parse(await readFile(new URL('../../evals-conformance/file-checks.json',import.meta.url),'utf8'));

test('the file was read whole',()=>{
  assert.ok(cases.check_cases.length>=90&&cases.digest_cases.length>=2&&cases.fingerprint_cases.length>=4&&cases.snapshot_cases.length>=6);
});

test('shared cases: the six file checks, made by the engine on what this SDK sends',{skip:!process.env.OW_TS_TEST_HOST,timeout:180000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'file-cases-engine-'));
  await mkdir(join(root,'work'));
  // A model that answers "Done." at once: the checks need a finished run, not a clever one.
  const server=createServer(async(req,res)=>{
    for await(const _ of req);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({id:'fixture',choices:[{index:0,delta:{content:'Done.'},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let h;
  t.after(async()=>{
    await h?.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  h=await Harness.start({
    executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
    recording:{database:{type:'sqlite',path:join(root,'recordings.sqlite')},evidence:{userInput:true,assistantOutput:true,toolArguments:true,toolResults:true,maxBytes:16384}},
  });
  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'worker'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  await agent.ready();
  const session=await agent.newSession({workspace:join(root,'work'),scratch:false});
  const result=await (await session.send('Sort the files.')).result();
  assert.equal(result.status,'completed',JSON.stringify(result));
  await h.observability.flush(5000);
  const record=await h.observability.runRecord({sessionId:session.reference().session_id,turnId:result.turnId});

  const wrong=[];
  for(const {name,before,after,check,expect} of cases.check_cases){
    const files=before===undefined?undefined:{before:cases.listings[before],after:cases.listings[after]};
    let got;
    try{
      const verdict=await h.observability.runScorers({record,...(files?{files}:{})},[scorers.fromData(check)]);
      const [{criterion,outcome,reason,value,settings}]=verdict.results;
      got={criterion,outcome,reason,...(value===undefined?{}:{value}),...(settings===undefined?{}:{settings})};
      // The verdict names the listings it was made on, by the fingerprint this SDK computes too.
      assert.equal(verdict.filesDigest,files?filesDigest(files):null,name);
    }catch(e){
      if(e?.code!=='InvalidInput')throw e;
      got={refused:true};
    }
    const want=expect.refused?expect:{criterion:check.type,...expect};
    try{assert.deepEqual(got,want);}catch{wrong.push({name,got,want});}
  }
  assert.deepEqual(wrong,[]);

  // A RegExp is read by the engine's pattern rules, not by JavaScript's. `\w` is the plain
  // example: in JavaScript it is A-Z, a-z, 0-9 and _, in the engine it is any letter.
  const accents={before:cases.listings.organizer_before,after:{files:[{path:'résumé.txt',size:1,sha256:null}],dirs:[],truncated:false,unreadable:[],ignored:[]}};
  assert.equal(/^\w+\.txt$/.test('résumé.txt'),false);
  const letters=await h.observability.runScorers({record,files:accents},[scorers.fileExists(/^\w+\.txt$/),scorers.withName('shouted',scorers.fileExists(/^RÉSUMÉ\.TXT$/i))]);
  assert.deepEqual(letters.results.map(r=>[r.criterion,r.outcome,r.reason,r.settings]),[
    ['file_exists','pass','Found résumé.txt.',{pattern:'^\\w+\\.txt$'}],
    ['shouted','pass','Found résumé.txt.',{pattern:'^RÉSUMÉ\\.TXT$',ignore_case:true}],
  ]);
  // What JavaScript's patterns have and the engine's do not is refused, not guessed at.
  await assert.rejects(h.observability.runScorers({record,files:accents},[scorers.fileAbsent(/draft(?!s)/)]),e=>e.code==='InvalidInput'&&/no look-around/.test(e.message));

  // Listings too large for one message. 6,000 files on each side are about 1.7 MiB of JSON;
  // one message carries 1 MiB at most, so the SDK sends them ahead in pieces.
  const many=moved=>({files:Array.from({length:6000},(_,i)=>({path:`${moved?'sorted/':''}fichier-é-${String(i).padStart(5,'0')}.txt`,size:10,sha256:i.toString(16).padStart(64,'0')})),dirs:moved?['sorted']:[],truncated:false,unreadable:[],ignored:[]});
  const large={before:many(false),after:many(true)};
  assert.ok(Buffer.byteLength(JSON.stringify(large))>1024*1024);
  const big=await h.observability.runScorers({record,files:large},[
    scorers.noFilesLost(),scorers.fileExists('sorted/fichier-é-05999.txt'),scorers.fileAbsent(/^fichier-/),scorers.dirExists('sorted'),
    scorers.custom('sees_the_listings',({files})=>files.after.files.length===6000),
  ]);
  assert.deepEqual([big.outcome,big.results.map(r=>r.outcome),big.results[0].reason,big.filesDigest],
    ['pass',['pass','pass','pass','pass','pass'],'All 6000 file(s) still exist, by content.',filesDigest(large)]);
  // More than the engine takes at all is refused with a message that says what to do.
  const huge={before:many(false),after:{...many(true),unreadable:Array.from({length:70000},(_,i)=>`locked/${'x'.repeat(220)}-${i}`)}};
  await assert.rejects(h.observability.runScorers({record,files:huge},[scorers.noFilesLost()]),e=>e.code==='InvalidInput'&&/larger than 16 MiB/.test(e.message));
  // Something that is not two listings.
  await assert.rejects(h.observability.runScorers({record,files:{before:large.before}},[scorers.noFilesLost()]),e=>e.code==='InvalidInput'&&/^files: /.test(e.message));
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
