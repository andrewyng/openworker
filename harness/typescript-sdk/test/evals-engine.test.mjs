// The runner: every case of a dataset, each trial in its own folder, scored with the case's
// checks and counted into one report. The counting is the engine's, so everything here goes
// through a real engine. The shared cases (harness/evals-conformance/report-cases.json) are
// the same ones the Rust tests of openworker-observability run directly.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,readdir,mkdtemp,mkdir,writeFile,rm,stat,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Harness,DatasetError,HarnessError,caseScorers,scorers,reportFromWire,readRecordsFile} from '../dist/index.js';

const shared=JSON.parse(await readFile(new URL('../../evals-conformance/report-cases.json',import.meta.url),'utf8'));
const comparisons=JSON.parse(await readFile(new URL('../../evals-conformance/compare-cases.json',import.meta.url),'utf8'));
const exists=path=>stat(path).then(()=>true,()=>false);
const randomName=()=>Math.random().toString(36).slice(2,10);

test('the file was read whole',()=>{
  assert.ok(shared.length>=20);
  assert.ok(comparisons.length>=5);
});

test('experiments, counted by the engine',{skip:!process.env.OW_TS_TEST_HOST,timeout:240000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'evals-engine-'));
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
    recording:{database:{type:'sqlite',path:join(root,'recordings.sqlite')},evaluations:true,evidence:{userInput:true,assistantOutput:true,toolArguments:true,toolResults:true,maxBytes:16384}},
  });
  assert.equal(h.capabilities.eval_runner,true);

  await t.test('the shared cases',async()=>{
    const wrong=[];
    for(const [n,{name,input,expect}] of shared.entries()){
      // The engine's answer as it is, to compare with the shared file.
      const upload=`shared-${n}`;
      await h.observability.sendPieces('observability/eval-trials',upload,Buffer.from(JSON.stringify(input)));
      const answer=await h.observability.fetchAnswer('observability/eval-report',upload);
      try{
        if(expect.invalid!==undefined) assert.ok(String(answer.invalid).includes(expect.invalid),`${answer.invalid}`);
        else{
          // The version of the rules is the engine's own, so the shared file leaves it out.
          assert.match(answer.report.rules_version,/^\d+\.\d+\.\d+/);
          delete answer.report.rules_version;
          assert.deepEqual(answer,{report:expect.report,text:expect.text});
        }
      }catch(e){wrong.push(`${name}: ${e.message}`);}
    }
    assert.deepEqual(wrong,[]);
  });

  await t.test('the shared comparisons',async()=>{
    const wrong=[];
    // A report as the engine wrote it, with the case's patch written over it.
    const counted=async(input,patch,name)=>{
      const upload=`${name}-${randomName()}`;
      await h.observability.sendPieces('observability/eval-trials',upload,Buffer.from(JSON.stringify(input)));
      const answer=await h.observability.fetchAnswer('observability/eval-report',upload);
      return {wire:{...answer.report,...(patch??{})},text:answer.text};
    };
    for(const [n,{name,before,after,before_patch,after_patch,expect}] of comparisons.entries()){
      try{
        const a=await counted(before,before_patch,`b${n}`),b=await counted(after,after_patch,`a${n}`);
        // The engine's answer as it is, to compare with the shared file.
        const upload=`compare-${n}`;
        await h.observability.sendPieces('observability/eval-compare',upload,Buffer.from(JSON.stringify({before:a.wire,after:b.wire})));
        const answer=await h.observability.fetchAnswer('observability/eval-comparison',upload);
        if(expect.invalid!==undefined){
          assert.ok(String(answer.invalid).includes(expect.invalid),`${answer.invalid}`);
          continue;
        }
        assert.deepEqual(answer,{comparison:expect.comparison,text:expect.text});
        // The same through the SDK's own call, from the reports runEvals gives.
        const made=await h.observability.compareReports(reportFromWire(a.wire,a.text),reportFromWire(b.wire,b.text));
        assert.equal(made.text,expect.text);
        assert.deepEqual([made.worse,made.better,made.same,made.differences.length],[expect.comparison.worse,expect.comparison.better,expect.comparison.same,expect.comparison.differences.length]);
        // Whether a change could be chance, overall and per case, as the engine said.
        assert.deepEqual([made.passRateCouldBeChance,made.changesCouldBeChance,made.cases.map(c=>c.couldBeChance)],[expect.comparison.pass_rate_could_be_chance,expect.comparison.changes_could_be_chance,expect.comparison.cases.map(c=>c.could_be_chance===true)]);
        // A report written to a file and read back compares the same.
        const read=JSON.parse(JSON.stringify(reportFromWire(b.wire,b.text)));
        assert.equal((await h.observability.compareReports(reportFromWire(a.wire,a.text),read)).text,expect.text);
      }catch(e){wrong.push(`${name}: ${e.message}`);}
    }
    assert.deepEqual(wrong,[]);
  });

  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'worker'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  await agent.ready();
  const evals=join(root,'evals');
  await mkdir(join(evals,'fixtures','two'),{recursive:true});
  await writeFile(join(evals,'fixtures','two','b.txt'),'two');
  const file=join(evals,'cases.jsonl');
  await writeFile(file,[
    {id:'inline',input:'Say hello.',workspace:{files:[{path:'a.txt',text:'one'},{path:'deep/er/c.txt',text:'three'}]},checks:[{type:'finished'},{type:'files_unchanged'},{type:'starts_with',files:2}],metadata:{kind:'small'}},
    {id:'folder',input:'Say hello.',workspace:{dir:'fixtures/two'},checks:[{type:'file_exists',path:'b.txt'},{type:'starts_with',files:5,name:'five_files'},{type:'starts_with',files:5,name:'five_maybe',optional:true}]},
    {id:'broken',input:'Say hello.',checks:[{type:'finished'}]},
  ].map(c=>JSON.stringify(c)).join('\n'));
  // A check of the app's own, under a name the file uses. It reads the settings written next to the name.
  const contexts=[];
  const checks={
    starts_with:(run,context)=>{
      contexts.push(context);
      const found=run.files.before.files.length;
      return found===context.settings.files?{outcome:'pass',reason:`The folder started with ${found} file(s).`}:{outcome:'fail',reason:`The folder started with ${found} file(s), not ${context.settings.files}.`};
    },
  };
  const run=seen=>async trial=>{
    seen.push({id:trial.case.id,trial:trial.trial,dir:trial.dir,names:(await readdir(trial.dir,{recursive:true})).map(n=>n.replaceAll('\\','/')).sort()});
    if(trial.case.id==='broken'&&trial.trial===2) throw new Error('the model could not be reached');
    const session=await agent.newSession({workspace:trial.dir,scratch:false});
    const result=await (await session.send(trial.case.input)).result();
    return {sessionId:session.reference().session_id,turnId:result.turnId};
  };

  await t.test('a file that names a check the app did not give is refused',async()=>{
    await assert.rejects(h.observability.loadDataset(file),e=>e instanceof DatasetError&&e.problems.length===2&&e.message.includes('line 1 (case inline): check 3: `starts_with` is not a check'));
    await assert.rejects(h.observability.loadDataset(file,{checks:['finished']}),e=>e instanceof DatasetError&&e.message.includes('`finished` is a ready-made check'));
    // The names alone are enough to read the file.
    const named=await h.observability.loadDataset(file,{checks:['starts_with']});
    assert.deepEqual(named.cases[1].checks.map(c=>[c.criterion,c.custom?.settings,c.optional]),[['file_exists',undefined,undefined],['five_files',{files:5},undefined],['five_maybe',{files:5},true]]);
  });

  const dataset=await h.observability.loadDataset(file,{checks});

  await t.test('every case runs in its own folder and the report counts the trials',async()=>{
    const seen=[];
    const report=await h.observability.runEvals(dataset,run(seen),{experiment:'scripted-baseline',trials:2,checks});
    assert.deepEqual(seen.map(s=>[s.id,s.trial]),[['inline',1],['inline',2],['folder',1],['folder',2],['broken',1],['broken',2]]);
    assert.deepEqual(seen[0].names,['a.txt','deep','deep/er','deep/er/c.txt']);
    assert.deepEqual(seen[2].names,['b.txt']);
    assert.deepEqual(seen[4].names,[]);
    assert.equal(new Set(seen.map(s=>s.dir)).size,6);
    for(const s of seen) assert.equal(await exists(s.dir),false,'the trial folder is removed');
    assert.equal(await exists(join(evals,'fixtures','two','b.txt')),true);

    assert.equal(report.schemaVersion,1);
    assert.equal(report.experiment,'scripted-baseline');
    assert.equal(report.datasetDigest,dataset.digest);
    assert.equal(report.passed,false);
    const {standardError,durationMs,...totals}=report.totals;
    // This model reports no token counts, so the five scored trials have none.
    assert.deepEqual(totals,{cases:3,casesPassedEveryTrial:1,trials:6,trialsPassed:3,trialsFailed:2,trialsUndecided:0,trialsErrored:1,passRate:0.5,everyTrialRate:1/3,trialsWithoutTokens:5,trialsResumed:0});
    assert.ok(durationMs>=0);
    assert.ok(Math.abs(standardError-Math.sqrt(0.25/6))<1e-12);
    const [inline,folder,broken]=report.cases;
    assert.equal(inline.passedEveryTrial,true,report.text);
    assert.deepEqual(inline.trials[0].results.map(r=>[r.criterion,r.outcome,r.optional]),[['finished','pass',false],['files_unchanged','pass',false],['starts_with','pass',false]]);
    assert.match(inline.trials[0].results[0].evaluationId,/^eval-[0-9a-f]{32}$/);
    assert.equal(new Set(report.cases.flatMap(c=>c.trials.flatMap(tr=>tr.results.map(r=>r.evaluationId)))).size,2*3+2*3+1);
    assert.ok(inline.trials[0].recordDigest&&inline.trials[0].sessionId&&inline.trials[0].turnId);
    assert.notEqual(inline.trials[0].turnId,inline.trials[1].turnId);
    assert.ok(inline.trials[0].durationMs>=0);
    // The app's own check decided the second case, under the names the file gave it. The optional one is reported and not counted.
    assert.deepEqual([folder.passed,folder.passRate,folder.passedEveryTrial],[0,0,false]);
    assert.deepEqual(folder.checks,[
      {criterion:'file_exists',optional:false,passed:2,failed:0,undecided:0,errored:0},
      {criterion:'five_files',optional:false,passed:0,failed:2,undecided:0,errored:0},
      {criterion:'five_maybe',optional:true,passed:0,failed:2,undecided:0,errored:0},
    ]);
    // The check was given the settings and the case.
    assert.deepEqual(contexts[0].settings,{files:2});
    assert.equal(contexts[0].case.id,'inline');
    assert.deepEqual(contexts[0].case.metadata,{kind:'small'});
    // The trial the app's code threw in is an error of that trial only.
    assert.equal(broken.passed,1);
    assert.deepEqual([broken.trials[1].outcome,broken.trials[1].error,broken.trials[1].results],['error','The app\'s code failed: the model could not be reached',[]]);
    assert.ok(report.text.startsWith('Experiment scripted-baseline: 1 of 3 case(s) passed every trial. Trials: 3 passed, 2 failed, 0 undecided, 1 error(s); pass rate 50%'),report.text);
    // Each failed check's line ends with its reason, when it gave one.
    assert.match(report.text,/  FAIL folder: 0 of 2 \(fail, fail\)\n      trial 1: fail five_files[^\n]*\n      trial 2: fail five_files/);

    // The same experiment again gives the same IDs; another name gives others.
    const again=await h.observability.runEvals(dataset,run([]),{experiment:'scripted-baseline',checks});
    assert.equal(again.trials,1);
    assert.equal(again.cases[0].trials[0].results[0].evaluationId,inline.trials[0].results[0].evaluationId);
    assert.equal(again.passed,false);
    const other=await h.observability.runEvals(dataset,run([]),{experiment:'second',checks,scorers:[scorers.custom('always',()=>true)]});
    assert.notEqual(other.cases[0].trials[0].results[0].evaluationId,inline.trials[0].results[0].evaluationId);
    // A scorer given to the runner is made on every case, after the case's own checks.
    assert.deepEqual(other.cases.map(c=>c.trials[0].results.at(-1).criterion),['always','always','always']);
  });

  await t.test('what is wrong with the call is said before anything runs',async()=>{
    let ran=false;
    const never=()=>{ran=true;throw new Error('not reached');};
    const refused=part=>e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes(part);
    await assert.rejects(h.observability.runEvals(dataset,never,{experiment:'two words',checks}),refused("experiment's name"));
    await assert.rejects(h.observability.runEvals(dataset,never,{experiment:'x',trials:0,checks}),refused('trials must be 1 to 100'));
    await assert.rejects(h.observability.runEvals(dataset,never,{experiment:'x',trials:1.5,checks}),refused('invalid type'));
    await assert.rejects(h.observability.runEvals(dataset,never,{experiment:'x'}),refused('uses the check `starts_with`, which is written as code and was not given. Given: none'));
    await assert.rejects(h.observability.runEvals(dataset,'run',{experiment:'x',checks}),refused('runEvals needs'));
    // A case that starts from a folder needs the dataset's own folder.
    const text=await h.observability.parseDataset(await readFile(file,'utf8'),{checks});
    await assert.rejects(h.observability.runEvals(text,never,{experiment:'x',checks}),refused('Read the file with loadDataset'));
    assert.equal(ran,false);
    // Scoring one run by hand: a check of the app's own is a name until its code is put in.
    await assert.rejects(h.observability.runScorers({record:{sessionId:'s',turnId:'t'}},dataset.cases[0].checks),refused('`starts_with` is a check written as code'));
    assert.deepEqual(caseScorers(dataset.cases[0],checks).map(s=>[s.criterion,typeof s.score,s.spec?.type]),[['finished','undefined','finished'],['files_unchanged','undefined','files_unchanged'],['starts_with','function',undefined]]);
  });

  await t.test('a slow trial, a turn given twice, labels and a starting folder that is a link',async()=>{
    const one=await h.observability.parseDataset(['a','b','c'].map(id=>JSON.stringify({id,input:'Say hello.',checks:[{type:'finished'}]})).join('\n'));
    const real=async({case:testCase,dir})=>{
      const session=await agent.newSession({workspace:dir,scratch:false});
      const result=await(await session.send(testCase.input)).result();
      return {sessionId:session.reference().session_id,turnId:result.turnId};
    };
    // A function that does not answer in time is an error of that trial; the next one starts.
    const signals=[];
    const before=Date.now();
    const late=await h.observability.runEvals(one,trial=>{
      signals.push(trial.signal);
      if(trial.case.id==='a') return new Promise(()=>{});
      // Fails after its time is up: nobody waits for it, and the process goes on.
      if(trial.case.id==='b') return new Promise((_,reject)=>setTimeout(()=>reject(new Error('too late')),400));
      // Answers in time: this trial goes on to the run record, which is not there.
      return {sessionId:'s_nowhere',turnId:'t_nowhere'};
    },{experiment:'slow',trialTimeoutMs:200,labels:{model:'fixture',commit:'abc1234'}});
    assert.deepEqual(late.cases.map(c=>c.trials[0].outcome),['error','error','error']);
    assert.equal(late.cases[1].trials[0].error,late.cases[0].trials[0].error);
    assert.match(late.cases[2].trials[0].error,/^The run (record could not be read|could not be scored)/);
    assert.equal(late.cases[0].trials[0].error,"The app's code did not answer within 0.2 seconds, the time one trial may take");
    assert.deepEqual(signals.map(s=>s.aborted),[true,true,false]);
    await new Promise(resolve=>setTimeout(resolve,400));
    // The report says what was run and when, and which rules counted it.
    assert.deepEqual(late.labels,{commit:'abc1234',model:'fixture'});
    assert.ok(late.startedMs>=before&&late.finishedMs>=late.startedMs);
    assert.match(late.rulesVersion,/^\d+\.\d+\.\d+/);
    assert.ok(late.cases.every(c=>c.trials[0].leftFolder===undefined));
    const refused=part=>e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes(part);
    const never=()=>{throw new Error('not reached');};
    await assert.rejects(h.observability.runEvals(one,never,{experiment:'x',trialTimeoutMs:0}),refused('trialTimeoutMs must be'));
    await assert.rejects(h.observability.runEvals(one,never,{experiment:'x',labels:{n:1}}),refused('labels must be'));
    await assert.rejects(h.observability.runEvals(one,never,{experiment:'x',labels:{note:'x'.repeat(300)}}),refused('the label `note` cannot be kept'));
    // An experiment too large to count is refused before the first trial, not after the last.
    const big=await h.observability.parseDataset(Array.from({length:400},(_,n)=>JSON.stringify({id:`c${n}`,input:'x',checks:Array.from({length:8},(_,k)=>({type:'finished',name:`f${k}`}))})).join('\n'));
    await assert.rejects(h.observability.runEvals(big,never,{experiment:'x',trials:100}),refused('would make 320000 check results, and one experiment takes at most 300000'));

    // A run is counted once: the same turn for another trial is an error of that trial.
    let first;
    const twice=await h.observability.runEvals(one,async trial=>first??=await real(trial),{experiment:'twice'});
    assert.deepEqual(twice.cases.map(c=>c.trials[0].outcome),['pass','error','error']);
    assert.equal(twice.cases[1].trials[0].error,"The app's code answered with a turn that case `a`, trial 1 already used. Every trial needs a run of its own");
    assert.deepEqual(twice.cases[1].trials[0].results,[]);

    // A starting folder cannot be a link to another place, or be reached through one.
    const outside=join(root,'outside');
    await mkdir(join(outside,'keys'),{recursive:true});
    await writeFile(join(outside,'keys','id'),'secret');
    const kept=join(root,'linked');
    await mkdir(join(kept,'fixtures','plain'),{recursive:true});
    await writeFile(join(kept,'fixtures','plain','a.txt'),'a');
    await symlink(outside,join(kept,'fixtures','away'),'junction');
    const path=join(kept,'cases.jsonl');
    for(const dir of ['fixtures/away','fixtures/away/keys']){
      await writeFile(path,JSON.stringify({id:'c',input:'Say hello.',workspace:{dir},checks:[{type:'finished'}]}));
      await assert.rejects(h.observability.loadDataset(path),e=>e instanceof DatasetError&&e.message===`The dataset has 1 problem:\n  case c: the workspace folder \`${dir}\` cannot be used: \`fixtures/away\` is a link to another place, and a starting folder is plain files and folders next to the dataset file`);
    }
    // A folder that became a link after the file was read: the trial is an error, and nothing was copied or run.
    await writeFile(path,JSON.stringify({id:'c',input:'Say hello.',workspace:{dir:'fixtures/plain'},checks:[{type:'finished'}]}));
    const plain=await h.observability.loadDataset(path);
    await rm(join(kept,'fixtures','plain'),{recursive:true});
    await symlink(join(outside,'keys'),join(kept,'fixtures','plain'),'junction');
    let ran=false;
    const swapped=await h.observability.runEvals(plain,()=>{ran=true;},{experiment:'swapped'});
    assert.match(swapped.cases[0].trials[0].error,/^The trial's folder could not be made: `fixtures\/plain` is a link to another place/);
    assert.equal(ran,false);
    assert.equal(await exists(join(outside,'keys','id')),true);
  });

  await t.test('run control: picked cases, a pass mark, progress, a results file and a resumed run',async()=>{
    const path=join(root,'tagged.jsonl');
    await writeFile(path,[['one','smoke'],['two','smoke'],['three','slow']].map(([id,tag])=>JSON.stringify({id,input:'Say hello.',tags:[tag],checks:[{type:'finished'}]})).join('\n'));
    const tagged=await h.observability.loadDataset(path);
    const resultsFile=join(root,'results.jsonl');
    const told=[];
    const sessions=[];
    const run=failTwo=>h.observability.runEvals(tagged,async({case:testCase,dir})=>{
      if(failTwo&&testCase.id==='two') throw new Error('the model could not be reached');
      const session=await agent.newSession({workspace:dir,scratch:false});
      sessions.push(session);
      const result=await(await session.send(testCase.input)).result();
      return {sessionId:session.reference().session_id,turnId:result.turnId};
    },{experiment:'control',trials:2,only:{tags:['smoke']},passMark:0.5,resultsFile,onTrial:p=>told.push(p)});
    const first=await run(true);
    assert.deepEqual(first.cases.map(c=>c.id),['one','two']);
    assert.equal(first.casesInDataset,3);
    assert.deepEqual(first.only,{tags:['smoke']});
    assert.equal(first.passMark,0.5);
    assert.deepEqual([first.totals.trialsPassed,first.totals.trialsErrored,first.passed],[2,2,true]);
    assert.match(first.text,/Ran 2 of the dataset's 3 case\(s\), picked by tags smoke\.\nPass mark 50%: reached\./);
    // Time for every trial, and the tokens the records hold.
    assert.ok(first.totals.durationMs>=0);
    assert.equal(first.slowest.length,3);
    assert.ok(first.cases[0].trials[0].inputTokens!==undefined||first.totals.trialsWithoutTokens===2);
    assert.deepEqual(told.map(p=>[p.caseId,p.trial,p.outcome,p.done,p.total]),[['one',1,'pass',1,4],['one',2,'pass',2,4],['two',1,'error',3,4],['two',2,'error',4,4]]);
    assert.match(told[2].error,/the model could not be reached/);
    const written=await readFile(resultsFile,'utf8');
    assert.equal(written.trim().split('\n').length,4);
    // The runner closed each trial's session once it was scored.
    const status=async session=>(await h.observability.request('session/state',{session_id:session.reference().session_id})).status;
    for(const session of sessions.splice(0)) assert.equal(await status(session),'closed');

    // The run stopped while writing a line. Started again with the same file, it runs only the trials that ended in an error.
    await writeFile(resultsFile,written+'{"case_id":"tw');
    told.length=0;
    const second=await run(false);
    assert.deepEqual([second.totals.trialsResumed,second.totals.trialsPassed],[2,4]);
    assert.deepEqual(second.cases.map(c=>c.trials.map(t=>t.resumed)),[[true,true],[false,false]]);
    assert.deepEqual(told.map(p=>[p.caseId,p.trial,p.done]),[['two',1,3],['two',2,4]]);
    assert.equal((await readFile(resultsFile,'utf8')).trim().split('\n').length,6);
    assert.match(second.text,/2 trial\(s\) were taken from the results file of an earlier run\./);
    const third=await run(true);
    assert.equal(third.totals.trialsResumed,4);
    assert.equal(sessions.length,2);
    // The file belongs to this experiment.
    const refused=part=>e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes(part);
    const never=()=>{throw new Error('not reached');};
    await assert.rejects(h.observability.runEvals(tagged,never,{experiment:'another',resultsFile}),refused('is from the experiment `control`, and this is `another`'));
    await assert.rejects(h.observability.runEvals(tagged,never,{experiment:'x',only:{tags:['smok']}}),refused('`only` names the tag `smok`, and no case of the dataset has it'));
    await assert.rejects(h.observability.runEvals(tagged,never,{experiment:'x',passMark:90}),refused('pass_mark must be a share of the trials'));
    // Sessions are kept when asked.
    const kept=await h.observability.runEvals(tagged,async({case:testCase,dir})=>{
      const session=await agent.newSession({workspace:dir,scratch:false});
      sessions.push(session);
      const result=await(await session.send(testCase.input)).result();
      return {sessionId:session.reference().session_id,turnId:result.turnId};
    },{experiment:'kept',only:{ids:['three']},keepSessions:true});
    assert.equal(kept.totals.trialsPassed,1);
    assert.notEqual(await status(sessions.at(-1)),'closed');
  });

  await t.test('saved scores, the setup of each trial, and a comparison of two runs',async()=>{
    const path=join(root,'tagged.jsonl');
    const tagged=await h.observability.loadDataset(path);
    const resultsFile=join(root,'saved.jsonl');
    const real=async({case:testCase,dir})=>{
      const session=await agent.newSession({workspace:dir,scratch:false});
      const result=await(await session.send(testCase.input)).result();
      return {sessionId:session.reference().session_id,turnId:result.turnId};
    };
    const options={experiment:'saved',only:{tags:['smoke']},resultsFile,saveScores:true};
    const saved=await h.observability.runEvals(tagged,real,options);
    assert.equal(saved.totals.trialsPassed,2,saved.text);
    // Every trial ran with the same agent, model and tools, and the report says so.
    assert.equal(saved.setups.length,1);
    assert.deepEqual([saved.setups[0].agent,saved.setups[0].model,saved.setups[0].trials],['worker','worker',2]);
    assert.match(saved.setups[0].bundleDigest,/^[0-9a-f]{64}$/);
    assert.match(saved.text,/\nSetup: agent worker, model worker, bundle [0-9a-f]{12}, tools /);
    // Each check result is in the store, as an evaluation of the trial's turn.
    const first=saved.cases[0].trials[0];
    const stored=async()=>(await h.observability.evaluations({sessionId:first.sessionId,turnId:first.turnId,limit:25})).results;
    const [score]=await stored();
    assert.equal(score.evaluation.result.id,first.results[0].evaluationId);
    assert.deepEqual([score.evaluation.result.experiment,score.evaluation.result.dataset_case,score.evaluation.result.score],['saved','one',{type:'boolean',value:true}]);
    // Started again with the same file: the trials are taken from it, and their scores count as already there.
    const again=await h.observability.runEvals(tagged,real,options);
    assert.equal(again.totals.trialsResumed,2);
    assert.equal((await stored()).length,1);
    // The same name for a new run, without the file: its scores would replace the first run's, so the run stops.
    await assert.rejects(h.observability.runEvals(tagged,real,{...options,resultsFile:undefined}),e=>e instanceof HarnessError&&e.code==='Remote'&&e.message.includes('is already saved, and it differs'));
    // A new name runs, and the two compare as the same, apart from a label.
    const recordsFile=join(root,'saved-again.records.jsonl');
    const other=await h.observability.runEvals(tagged,real,{...options,experiment:'saved-again',resultsFile:undefined,recordsFile,labels:{commit:'b'}});
    // Each trial's run record was kept in the records file, with what it belongs to.
    const records=await readRecordsFile(recordsFile);
    assert.deepEqual(records.map(r=>[r.experiment,r.caseId,r.trial]),[['saved-again','one',1],['saved-again','two',1]]);
    assert.deepEqual(records.map(r=>[r.sessionId,r.turnId,r.recordDigest,r.record.digest]),other.cases.map(c=>[c.trials[0].sessionId,c.trials[0].turnId,c.trials[0].recordDigest,c.trials[0].recordDigest]));
    // The kept record scores again as it did, with no engine state left to read.
    const rescored=await h.observability.runScorers({record:records[0].record},[scorers.finished()]);
    assert.equal(rescored.outcome,'pass');
    await assert.rejects(h.observability.runEvals(tagged,()=>{throw new Error('not reached');},{experiment:'x',resultsFile,recordsFile:resultsFile}),e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes('not the results file'));
    // A run with saved scores saved its report too: listed newest first, with what tells runs apart.
    const page=await h.observability.listExperiments();
    assert.deepEqual(page.experiments.map(e=>e.experiment),['saved-again','saved']);
    const [newest]=page.experiments;
    assert.deepEqual([newest.labels,newest.ranWith,newest.trials,newest.trialsPassed,newest.passRate,newest.passed],[{commit:'b'},[{agent:'worker',model:'worker'}],2,2,1,true]);
    assert.equal(page.nextBefore,undefined);
    const firstPage=await h.observability.listExperiments({limit:1});
    assert.deepEqual([firstPage.experiments.map(e=>e.experiment),firstPage.nextBefore?.experiment],[['saved-again'],'saved-again']);
    assert.deepEqual((await h.observability.listExperiments({before:firstPage.nextBefore})).experiments.map(e=>e.experiment),['saved']);
    // Read back by name: the report of the run started again, whole.
    assert.equal((await h.observability.experimentReport('saved')).text,again.text);
    assert.equal(await h.observability.experimentReport('never-ran'),undefined);
    // Compared and set side by side by name, as the reports themselves.
    assert.equal((await h.observability.compareExperiments('saved','saved-again')).text,(await h.observability.compareReports(again,other)).text);
    assert.equal((await h.evals.compareSaved('saved','saved-again')).worse,0);
    assert.deepEqual((await h.observability.benchmarkExperiments(['saved','saved-again'])).rows.map(r=>r.name),['saved','saved-again']);
    await assert.rejects(h.observability.compareExperiments('never-ran','saved'),e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes('There is no saved report of the experiment `never-ran`'));
    // Deleted by name; its scores stay.
    assert.equal(await h.observability.deleteExperiment('saved-again'),true);
    assert.equal(await h.observability.deleteExperiment('saved-again'),false);
    assert.deepEqual((await h.observability.listExperiments()).experiments.map(e=>e.experiment),['saved']);
    assert.equal((await h.observability.evaluations({sessionId:other.cases[0].trials[0].sessionId,turnId:other.cases[0].trials[0].turnId,limit:25})).results.length,1);
    // Saved again from a report read back from a file.
    await h.observability.saveReport(JSON.parse(JSON.stringify(other)));
    assert.deepEqual((await h.observability.listExperiments()).experiments.map(e=>e.experiment),['saved-again','saved']);
    const compared=await h.observability.compareReports(saved,other);
    assert.deepEqual([compared.same,compared.worse,compared.better,compared.setupUnknown],[2,0,0,false]);
    assert.deepEqual(compared.differences,[{what:'label commit',before:'(none)',after:'b'}]);
    assert.match(compared.text,/label commit: \(none\) -> b/);
    await assert.rejects(h.observability.compareReports(saved,{...other,schemaVersion:9}),e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes('the after report has version 9'));
    await assert.rejects(h.observability.compareReports(saved,'report'),e=>e instanceof HarnessError&&e.code==='InvalidInput');
  });

  await t.test('a busy engine is asked again before that is an error',async()=>{
    // Eight uploads that nobody fetches fill the engine's places.
    for(let n=0;n<8;n++) await h.observability.sendPieces('observability/dataset-text',`busy-${n}`,Buffer.from('{"id":"a","input":"x"}'));
    const started=Date.now();
    const read=await h.observability.parseDataset('{"id":"a","input":"x"}');
    assert.equal(read.cases[0].id,'a');
    // It waited until the unused uploads were old enough to make room.
    assert.ok(Date.now()-started>=4000,`${Date.now()-started} ms`);
  });

  await t.test('a case without checks, and an answer that is not a turn, are errors of their trials',async()=>{
    const bare=await h.observability.parseDataset('{"id":"bare","input":"Say hello."}\n{"id":"one","input":"Say hello.","checks":[{"type":"finished"}]}');
    const report=await h.observability.runEvals(bare,()=>({sessionId:'s_nowhere'}),{experiment:'bare'});
    assert.match(report.cases[0].trials[0].error,/^The case has no checks/);
    assert.match(report.cases[1].trials[0].error,/it must answer with \{ sessionId, turnId \}/);
    const lost=await h.observability.runEvals(bare,()=>({sessionId:'s_nowhere',turnId:'t_nowhere'}),{experiment:'bare',scorers:[scorers.finished()]});
    assert.deepEqual(lost.cases.map(c=>c.trials[0].outcome),['error','error']);
    assert.match(lost.cases[0].trials[0].error,/^The run (record could not be read|could not be scored)/);
    assert.equal(lost.totals.trialsErrored,2);
  });
});

test('the runner works with recording switched off: checks read the journal',{skip:!process.env.OW_TS_TEST_HOST,timeout:120000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'evals-plain-'));
  // A model that answers "Done." and reports its token counts, as providers do.
  const server=createServer(async(req,res)=>{
    for await(const _ of req);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({id:'fixture',choices:[{index:0,delta:{content:'Done.'},finish_reason:'stop'}]})}\n\ndata: ${JSON.stringify({id:'fixture',choices:[],usage:{prompt_tokens:120,completion_tokens:7,total_tokens:127}})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let h;
  t.after(async()=>{
    await h?.shutdown().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  });
  // No `recording`: what content checks may read is given in `evals`.
  h=await Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',
    evals:{evidence:{userInput:true,assistantOutput:true,maxBytes:4096}}});
  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,credentials:{apiKey:'synthetic-fixture-key',storage:'memory'}});
  const agent=h.createAgent({name:'worker',instructions:'Answer.',defaultModel:{provider:'Fixture',name:'worker'},tools:[],planning:false,memory:false,scheduling:false,builtinTools:{askUser:false,readHistory:false},approvals:{mode:'never'}});
  const dataset=await h.observability.parseDataset([
    '{"id":"a","input":"Sort.","checks":[{"type":"finished"},{"type":"reply_contains","text":["Done"]},{"type":"max_tokens","max":1000}]}',
    '{"id":"timed","input":"Sort.","checks":[{"type":"max_duration","max_ms":60000}]}',
  ].join('\n'));
  const report=await h.observability.runEvals(dataset,async trial=>{
    const session=await agent.newSession({workspace:trial.dir,scratch:false});
    const result=await (await session.send(trial.case.input)).result();
    return {sessionId:session.reference().session_id,turnId:result.turnId};
  },{experiment:'plain'});
  const [a,timed]=report.cases;
  assert.equal(a.trials[0].error,undefined);
  assert.deepEqual(a.trials[0].results.map(r=>[r.criterion,r.outcome]),[['finished','pass'],['reply_contains','pass'],['max_tokens','pass']]);
  // Token counts come from the journal.
  assert.deepEqual([a.trials[0].inputTokens,a.trials[0].outputTokens],[120,7]);
  // Time is the one thing only recording measures.
  assert.deepEqual(timed.trials[0].results.map(r=>[r.criterion,r.outcome]),[['max_duration','insufficient_evidence']]);
  // A run record read directly says the same.
  const record=await h.observability.runRecord({sessionId:a.trials[0].sessionId,turnId:a.trials[0].turnId});
  assert.equal(record.input,'Sort.');
  assert.equal(record.wallMs,null);
  assert.equal(record.coverage.usage,'complete');
  // Saving scores needs a recording: refused before anything runs.
  let ran=false;
  await assert.rejects(h.observability.runEvals(dataset,()=>{ran=true;},{experiment:'plain',saveScores:true}),e=>e instanceof HarnessError&&e.code==='InvalidInput'&&e.message.includes("Scores cannot be saved: saving scores needs the engine's recording"));
  assert.equal(ran,false);
});

test('the evidence policy is given once',{skip:!process.env.OW_TS_TEST_HOST,timeout:60000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'evals-twice-'));
  try{
    const evidence={userInput:true,maxBytes:4096};
    await assert.rejects(Harness.start({executable:process.env.OW_TS_TEST_HOST,stateDir:join(root,'state'),sandbox:'off',evals:{evidence},
      recording:{database:{type:'sqlite',path:join(root,'r.sqlite')},evidence}}),/Give the evidence policy once/);
  }finally{await rm(root,{recursive:true,force:true});}
});
