// Benchmarks: the same cases run once per variant, set side by side by the engine. Two local
// fixture models stand in for two real ones: `quick` answers "Done.", `slow` answers "Sorry."
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Harness,scorers} from '../dist/index.js';

const skip=!process.env.OW_TS_TEST_HOST;
const refused=pattern=>e=>pattern.test(e?.message??'');

test('variants run the same cases and are set side by side',{skip,timeout:240000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'evals-bench-'));
  const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req) body+=chunk;
    const text=JSON.parse(body).model==='quick'?'Done.':'Sorry.';
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({id:'f',choices:[{index:0,delta:{content:text},finish_reason:'stop'}]})}\n\n`+
      `data: ${JSON.stringify({id:'f',choices:[],usage:{prompt_tokens:1000,completion_tokens:200,total_tokens:1200}})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
    evals:{evidence:{userInput:true,assistantOutput:true,maxBytes:4096}}});
  t.after(async()=>{
    await h.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  const agents={};
  for(const model of ['quick','slow'])
    agents[model]=h.createAgent({name:`worker-${model}`,instructions:'Answer.',defaultModel:{provider:'Fixture',name:model},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  const file=join(root,'cases.jsonl');
  await writeFile(file,['a','b','c'].map(id=>JSON.stringify({id,input:'Finish the task.'})).join('\n')+'\n');
  const dataset=await h.observability.loadDataset(file);
  const saysDone=scorers.custom('says_done',run=>run.record.finalOutput?.includes('Done')===true);
  const seen=[];
  const {reports,benchmark}=await h.observability.runBenchmark(dataset,[{name:'quick',model:'quick'},{name:'slow',model:'slow'}],async(trial,variant)=>{
    seen.push(`${variant.name}:${trial.case.id}:${trial.trial}`);
    const session=await agents[variant.model].newSession({workspace:trial.dir,scratch:false});
    const result=await (await session.send(trial.case.input)).result();
    return {sessionId:session.id,turnId:result.turnId};
  },{experiment:'models',trials:2,scorers:[saysDone],resultsFile:join(root,'results.jsonl'),prices:{quick:{inputPerMillion:1,outputPerMillion:5}}});

  assert.equal(seen.length,12);
  assert.deepEqual(reports.map(r=>[r.name,r.report.experiment,r.report.labels.variant]),[['quick','models-quick','quick'],['slow','models-slow','slow']]);
  // Each variant kept its own results file, so a stopped benchmark resumes per variant.
  assert.deepEqual((await readdir(root)).filter(n=>n.startsWith('results')).sort(),['results.quick.jsonl','results.slow.jsonl']);
  const [quick,slow]=benchmark.rows;
  assert.equal(benchmark.cases,3);
  assert.equal(quick.passRate,1);
  assert.equal(slow.passRate,0);
  assert.ok(quick.p50Ms>=0&&quick.p95Ms>=quick.p50Ms);
  assert.equal(quick.inputTokensPerTrial,1000);
  // Prices are matched to the model's name as the report shows it.
  assert.equal(quick.model,'quick');
  assert.ok(Math.abs(quick.costPerTrial-0.002)<1e-9,`${quick.costPerTrial}`);
  assert.ok(Math.abs(quick.costTotal-0.012)<1e-9,`${quick.costTotal}`);
  assert.match(slow.costUnknown,/no price was given/);
  assert.equal(slow.againstFirst.passRateChange,-1);
  assert.equal(slow.againstFirst.couldBeChance,false);
  assert.equal(slow.againstFirst.worse,3);
  assert.ok(slow.againstFirst.differences.some(d=>d.what==='model'||d.what==='agent'),JSON.stringify(slow.againstFirst.differences));
  assert.match(benchmark.text,/slow against quick: -100 points; 3 case\(s\) worse, 0 better\./);

  // Saved reports are set side by side the same way.
  const again=await h.observability.benchmarkReports(reports);
  assert.equal(again.rows[1].againstFirst.worse,3);
  // Refused, in words.
  await assert.rejects(h.observability.benchmarkReports([reports[0]]),refused(/2 to 20 variants/));
  const fewer={...reports[1].report,cases:reports[1].report.cases.slice(0,2)};
  await assert.rejects(h.observability.benchmarkReports([reports[0],{name:'fewer',report:fewer}]),refused(/ran other cases than `quick` \(missing: c; more: none\)/));
  await assert.rejects(h.observability.benchmarkReports(reports,{prices:{m:{inputPerMillion:-1,outputPerMillion:0}}}),refused(/from 0 to/));
  await assert.rejects(h.observability.benchmarkReports(reports,{prices:{m:{input:1}}}),refused(/inputPerMillion and outputPerMillion/));
  const never=()=>{throw new Error('not run');};
  await assert.rejects(h.observability.runBenchmark(dataset,[{name:'one'}],never,{experiment:'x',scorers:[saysDone]}),refused(/2 to 20 variants/));
  await assert.rejects(h.observability.runBenchmark(dataset,[{name:'a'},{name:'a'}],never,{experiment:'x',scorers:[saysDone]}),refused(/given twice/));
  await assert.rejects(h.observability.runBenchmark(dataset,[{name:'a'},{name:'has space'}],never,{experiment:'x',scorers:[saysDone]}),refused(/cannot name a variant/));
  await readFile(join(root,'results.quick.jsonl'),'utf8');
});
