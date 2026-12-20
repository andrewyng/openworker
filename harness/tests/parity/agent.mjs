// Run from harness after building the Rust binaries and TypeScript SDK.
// The decision client can disappear independently of the callback owner.
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {Harness} from '../../typescript-sdk/dist/index.js';
import {registerAgent} from '../../server/client/serve.mjs';

const root = await mkdtemp(join(tmpdir(), 'ow-parity-'));
const file = join(root,'answer.txt');
let effects = 0;
const tools = {
  edit: {
    description: 'Replace the test value in answer.txt',
    inputSchema: {type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},
    async execute({value}) {
      assert.equal(value,'after');
      assert.equal(await readFile(file,'utf8'),'before');
      await writeFile(file,value);
      effects++;
      return {written:true};
    }
  }
};
const model = createServer(async(req,res)=>{
  let raw = '';
  for await(const chunk of req) raw += chunk;
  const {messages} = JSON.parse(raw);
  const call = messages.at(-1).role === 'user';
  const delta = call ? {tool_calls:[{index:0,id:randomUUID(),type:'function',
    function:{name:'app__edit',arguments:'{"value":"after"}'}}]} : {content:'Finished.'};
  res.writeHead(200, {'content-type':'text/event-stream'});
  res.end('data: '+JSON.stringify({id:'test',choices:[{index:0,delta,finish_reason:call?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
});
model.listen(0,'127.0.0.1');
await once(model,'listening');
const baseUrl = 'http://127.0.0.1:'+model.address().port+'/v1';
const name = 'parity', instructions = 'Edit the test file once.';
const host = resolve('target/debug/openworker-harness');
const token = randomUUID();
let h,child,owner,reg,client;
try {
  h = await Harness.start({executable:host,stateDir:join(root,'local'),sandbox:'off'});
  await h.setModelProvider({name:'Fixture',api:'chat-completions',baseUrl});
  await h.registerTools({namespace:'app',tools});
  const agent = await h.createAgent({name,instructions,defaultModel:{provider:'Fixture',name:'fixture'},
    tools:['app.edit'],approvals:{mode:'always'},planning:false,memory:false,scheduling:false});
  for(const decision of ['once','deny']){
    await writeFile(file,'before');
    const count = effects;
    const session = await agent.newSession();
    const run = await session.send(instructions);
    const result = await run.result();
    assert.equal(result.status,'interrupted');
    assert.equal(effects,count);
    await session.send({type:'approval',interactionId:result.interruptions[0].id,decision});
    assert.equal((await run.result()).status,'completed');
    assert.equal(effects,count+Number(decision==='once'));
    console.log('PASS start',decision,await readFile(file,'utf8'));
  }
  child = spawn(resolve('target/debug/openworker-server'),
    ['--only-serve','--runtime-port','0','--ui-port','0','--state-dir',join(root,'serve')],
    {cwd:root,env:{HOME:root,OW_APP_TOKEN:token,OW_SERVE_VIEW_TOKEN:randomUUID(),OW_MODEL_URL:baseUrl},
      stdio:['ignore','pipe','inherit']});
  let url;
  for await(const line of createInterface({input:child.stdout})){
    if(line.startsWith('Server ')){url=new URL(line.split(' ')[1]).origin;break;}
  }
  assert.ok(url);
  const connect = ()=>Harness.connect({url,namespace:'default',credentials:{getToken:async()=>token}});
  owner = await connect();
  const supported = owner.capabilities.features.toolApprovals === true;
  reg = await registerAgent(owner,{name,instructions,model:'fixture',tools,requireApproval:!supported,
    ...(supported?{toolApprovals:true}:{})});
  for(const response of ['once','deny']){
    const count = effects;
    await writeFile(file,'before');
    const session = await reg.agent.newSession();
    const ref = session.reference();
    client = await connect();
    const run = await (await client.resume(ref)).send(instructions);
    const initial = await run.result();
    assert.equal(initial.status,'interrupted');
    const [a] = initial.interruptions;
    assert.equal(effects,count);
    if(supported) assert.deepEqual(a.call.arguments,{value:'after'});
    else assert.equal(a.call.tool,'model.request');
    client.disconnect();
    if(response==='once') await wait(Number(process.env.PARITY_DELAY_MS ?? 300000));
    client = await connect();
    const resumed = await client.resume(ref);
    const recovered = await resumed.resumeRun(run.submissionId);
    assert.deepEqual((await recovered.snapshot()).interruptions,[a]);
    const action = {kind:'response',interaction_id:a.id,response,
      binding:Object.fromEntries(['bundle_digest','schema_digest','policy_digest','resource_policy_digest'].map(k=>[k,a[k]]))};
    const decide = ()=>resumed.control(run.id,action,{idempotencyKey:'answer'});
    const receipt = await decide();
    assert.deepEqual(await decide(),receipt);
    assert.deepEqual(await resumed.controlReceipt('answer'),receipt);
    await assert.rejects(resumed.control(run.id,{kind:'cancel'},{idempotencyKey:'answer'}));
    const end = await recovered.result();
    assert.equal(end.status, response==='once'||supported?'completed':'cancelled');
    const events = async()=>{const rows=[];for await(const e of recovered.events())rows.push(e.event);return rows;};
    const rows = await events();
    assert.deepEqual(await events(),rows);
    assert.equal(effects,count+Number(response==='once'));
    assert.equal(await readFile(file,'utf8'),response==='once'?'after':'before');
    console.log('PASS connect',response,a.call.tool,rows.map(r=>r.type));
    client.disconnect();
  }
  if(!supported) console.log('GAP pre-turn approval only, no connected tool proposal');
}finally{
  client?.disconnect();
  await reg?.close();
  owner?.disconnect();
  if(child?.exitCode===null && !child.signalCode){const done=once(child,'exit');child.kill();await done;}
  await h?.shutdown();
  model.closeAllConnections();
  model.close();
  await rm(root,{recursive:true,force:true});
}
