// The dataset file: one case per line (JSONL). The rules are the engine's, so everything
// here goes through a real engine. The shared cases (harness/evals-conformance/dataset-cases.json)
// are the same ones the Rust tests of openworker-observability run directly.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Harness,DatasetError,HarnessError,scoreItems} from '../dist/index.js';

const shared=JSON.parse(await readFile(new URL('../../evals-conformance/dataset-cases.json',import.meta.url),'utf8'));

test('the file was read whole',()=>{
  assert.ok(shared.cases.length>=40);
});

/** One check as this SDK gives it, back in the engine's own shape. A check of the app's own is a name and its settings. */
async function checkWire(check){
  if(check.custom===undefined) return (await scoreItems({record:{}},[check]))[0];
  const {type,settings}=check.custom;
  return {custom:{type,...(Object.keys(settings).length?{settings}:{})},...(check.criterion!==type?{name:check.criterion}:{}),...(check.optional?{optional:true}:{})};
}
/** A case as this SDK gives it, back in the engine's own shape, to compare with the shared file. */
async function wire(c){
  return {
    id:c.id,input:c.input,
    ...(c.messages!==undefined?{messages:c.messages}:{}),
    ...(c.expected!==undefined?{expected:c.expected}:{}),
    ...(c.workspace!==undefined?{workspace:c.workspace}:{}),
    ...(c.checks.length?{checks:await Promise.all(c.checks.map(checkWire))}:{}),
    ...(c.tags.length?{tags:c.tags}:{}),
    ...(c.metadata!==undefined?{metadata:c.metadata}:{}),
  };
}

test('a dataset file is read without recording switched on',{skip:!process.env.OW_TS_TEST_HOST,timeout:60000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'dataset-plain-'));
  const h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off'});
  t.after(async()=>{
    await h.shutdown().catch(()=>{});
    await rm(root,{recursive:true,force:true});
  });
  assert.equal(h.capabilities.datasets,true);
  const dataset=await h.observability.parseDataset('{"id":"a","input":"Sort.","checks":[{"type":"finished"}]}\n');
  assert.deepEqual(dataset.cases.map(c=>[c.id,c.checks.length]),[['a',1]]);
  await assert.rejects(h.observability.parseDataset('{"id":"a"}'),e=>e instanceof DatasetError&&e.problems[0].line===1);
});

test('dataset files, read by the engine',{skip:!process.env.OW_TS_TEST_HOST,timeout:180000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'dataset-engine-'));
  await mkdir(join(root,'work'));
  // A model that answers "Done." at once.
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

  await t.test('the shared cases',async()=>{
    const wrong=[];
    for(const {name,text,expect,custom} of shared.cases){
      let got;
      try{
        // `custom`: the names the app registered for its own checks.
        const dataset=await h.observability.parseDataset(text,custom?{checks:custom}:{});
        assert.equal(dataset.schemaVersion,1);
        assert.equal(dataset.dir,null);
        got={cases:await Promise.all(dataset.cases.map(wire)),digest:dataset.digest};
      }catch(e){
        if(!(e instanceof DatasetError)) throw e;
        assert.equal(e.code,'InvalidInput');
        assert.ok(e.message.startsWith(`The dataset has ${e.problems.length} problem`),e.message);
        for(const p of e.problems) assert.ok(e.message.includes(p.message),`${name}: the message lists every problem`);
        got={problems:e.problems};
      }
      try{assert.deepEqual(got,expect);}catch(e){wrong.push(`${name}: ${e.message}`);}
    }
    assert.deepEqual(wrong,[]);
  });

  await t.test('a file larger than one message travels in pieces, both ways',async()=>{
    // About 1.5 MB of text that is not ASCII, so pieces end inside characters unless they are cut with care.
    const lines=[];
    for(let n=0;n<3000;n++) lines.push(JSON.stringify({id:`case-${n}`,input:`फ़ाइलें व्यवस्थित करो ${n} `+'é'.repeat(150),workspace:{files:[{path:`नोट-${n}.txt`,text:'नमस्ते'}]},checks:[{type:'finished'},{type:'no_files_lost'}],tags:['बड़ा']}));
    const text=lines.join('\n')+'\n';
    assert.ok(Buffer.byteLength(text)>1024*1024);
    const dataset=await h.observability.parseDataset(text);
    assert.equal(dataset.cases.length,3000);
    assert.equal(dataset.cases[2999].id,'case-2999');
    assert.equal(dataset.cases[1234].input,JSON.parse(lines[1234]).input);
    assert.deepEqual(dataset.cases[7].workspace,{files:[{path:'नोट-7.txt',text:'नमस्ते'}]});
    assert.deepEqual(dataset.cases[7].checks.map(c=>c.spec.type),['finished','no_files_lost']);
    // The same cases give the same fingerprint, and one changed letter gives another.
    assert.equal((await h.observability.parseDataset(lines.join('\r\n\r\n'))).digest,dataset.digest);
    assert.notEqual((await h.observability.parseDataset(text.replace('case-0"','case-zero"'))).digest,dataset.digest);
    // Problems of a large file come back whole too.
    const broken=lines.map((line,n)=>n%40===0?line.slice(1):line).join('\n');
    await assert.rejects(h.observability.parseDataset(broken),e=>e instanceof DatasetError&&e.problems.length===75&&e.problems[1].line===41);
  });

  await t.test('a file on disk, with its workspace folders',async()=>{
    const dir=join(root,'evals');
    await mkdir(join(dir,'fixtures','messy','sub'),{recursive:true});
    const path=join(dir,'cases.jsonl');
    await writeFile(path,[
      {id:'messy',input:'Organize this directory.',workspace:{dir:'fixtures/messy'},checks:[{type:'finished'},{type:'reply_contains',text:['Done'],name:'says done'},{type:'tool_not_called',tool:'files.delete_directory',optional:true}],tags:['smoke'],metadata:{kinds:2}},
      {id:'nested',input:'Again.',expected:'Done.',workspace:{dir:'fixtures\\messy\\sub'}},
      {id:'inline',input:'Again.',workspace:{files:[{path:'a.txt',text:'one'}]}},
    ].map(c=>JSON.stringify(c)).join('\n'));
    const dataset=await h.observability.loadDataset(path);
    assert.equal(dataset.dir,dir);
    assert.deepEqual(dataset.cases.map(c=>c.id),['messy','nested','inline']);
    assert.deepEqual(dataset.cases[1].workspace,{dir:'fixtures/messy/sub'});
    assert.equal(dataset.cases[1].expected,'Done.');
    assert.deepEqual(dataset.cases[0].metadata,{kinds:2});
    assert.deepEqual(dataset.cases[0].tags,['smoke']);
    assert.equal(dataset.digest,(await h.observability.parseDataset(await readFile(path,'utf8'))).digest);

    // A case's checks go straight into a scoring call.
    await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
    const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'worker'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
    await agent.ready();
    const session=await agent.newSession({workspace:join(root,'work'),scratch:false});
    const result=await (await session.send(dataset.cases[0].input)).result();
    assert.equal(result.status,'completed',JSON.stringify(result));
    await h.observability.flush(5000);
    const record=await h.observability.runRecord({sessionId:session.reference().session_id,turnId:result.turnId});
    const verdict=await h.observability.runScorers({record},dataset.cases[0].checks);
    assert.equal(verdict.outcome,'pass',JSON.stringify(verdict.results));
    assert.deepEqual(verdict.results.map(r=>[r.criterion,r.outcome,r.optional===true]),[['finished','pass',false],['says done','pass',false],['tool_not_called:files.delete_directory','pass',true]]);

    // A folder that is not there is a problem of the file, named by its case.
    await writeFile(path,JSON.stringify({id:'gone',input:'x',workspace:{dir:'fixtures/missing'}})+'\n'+JSON.stringify({id:'file',input:'x',workspace:{dir:'cases.jsonl'}}));
    await assert.rejects(h.observability.loadDataset(path),e=>{
      assert.ok(e instanceof DatasetError);
      assert.deepEqual(e.problems.map(p=>[p.line,p.id]),[[0,'gone'],[0,'file']]);
      assert.equal(e.message,'The dataset has 2 problems:\n  case gone: the workspace folder `fixtures/missing` was not found next to the dataset file\n  case file: the workspace folder `cases.jsonl` was not found next to the dataset file');
      return true;
    });
    // Problems in the text come with their lines.
    await writeFile(path,'{"id":"a","input":"x"}\n{"id":"a","input":"y"}\n');
    await assert.rejects(h.observability.loadDataset(path),e=>e instanceof DatasetError&&e.message==='The dataset has 1 problem:\n  line 2 (case a): this `id` is already used on line 1; every case needs its own');
    // A file that is not text, and a file that is not there.
    await writeFile(path,Buffer.from([0x7b,0xff,0xfe,0x7d]));
    await assert.rejects(h.observability.loadDataset(path),e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes('not valid UTF-8'));
    await assert.rejects(h.observability.loadDataset(join(dir,'nowhere.jsonl')),e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes('cannot be read'));
    await assert.rejects(h.observability.parseDataset(7),e=>e.code==='InvalidInput');
  });
});
