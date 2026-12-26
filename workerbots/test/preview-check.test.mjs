import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdir,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {TeamPreviews} from "../dist/team-preview.js";
import {browserTools} from "../dist/preview-check.js";
import {sandbox} from "./helpers.mjs";

test("native browser checks an isolated preview and cleans up on navigation, cancellation and timeout",async t=>{
  const {work}=await sandbox(t);
  const previews=new TeamPreviews();
  const other=createServer((req,res)=>{hits++;res.end("outside");});
  let hits=0;
  other.listen(0,"127.0.0.1");await once(other,"listening");
  t.after(()=>{previews.close();other.close();});
  const git=(...args)=>execFileSync("git",args,{cwd:work});
  git("init","-q");
  await mkdir(join(work,"public"));
  await writeFile(join(work,"public/index.html"),`<title>Launch Check</title><link rel="stylesheet" href="style.css">
  <button>Clicks: 0</button><a href="http://127.0.0.1:${other.address().port}/">Exit</a>
  <script>let n=0;document.querySelector('button').onclick=function(){this.textContent="Clicks: "+(++n)}</script>`);
  await writeFile(join(work,"public/style.css"),"button:focus-visible{outline:3px solid red}");
  git("add","public");git("-c","user.name=Fixture","-c","user.email=fixture@localhost","commit","-qm","preview");
  const ctx={sessionId:"mine",callId:"one",signal:new AbortController().signal};
  const {start,stop}=previews.tools(async()=>({owner:"Lead",path:work})).tools;
  const {id}=await start.execute({directory:"public"},ctx);
  assert.ok(id);
  const check=browserTools(previews).tools.check.execute;
  const args={id,actions:[{press:"Tab"},{press:"Enter"},{click:"Clicks: 1"},{reload:true}],screenshot:true};
  assert.match((await check(args,{...ctx,sessionId:"other"})).error,/No matching/);
  const result=await check(args,ctx);
  assert.ok(result.image,result.error);
  assert.equal(result.image.mimeType,"image/png");
  const states=result.data.observations;
  assert.equal(states[0].title,"Launch Check");
  assert.equal(states[0].stylesheets[0].rules,1);
  assert.equal(states[1].focus.visible,true);
  assert.match(states[1].focus.outline,/3px/);
  assert.deepEqual(states.map(s=>s.text.match(/Clicks: \d/)[0]),["Clicks: 0","Clicks: 0","Clicks: 1","Clicks: 2","Clicks: 0"]);
  const denied=await check({id,actions:[{click:"Exit"}]},ctx);
  assert.ok(denied.blockedRequests>0);
  assert.equal(hits,0);
  assert.match((await check(args,{...ctx,signal:AbortSignal.abort()})).error,/cancelled/);
  const controller=new AbortController();
  const pending=check({id,actions:[{click:"missing"}]},{...ctx,signal:controller.signal});
  setTimeout(()=>controller.abort(),750);
  assert.match((await pending).error,/cancelled/);
  const timed=browserTools(previews,1400).tools.check.execute({id,actions:[{click:"missing"}]},ctx);
  // Exercise Node 20's weak references to the sources of AbortSignal.any.
  await new Promise(resolve=>setImmediate(resolve));
  global.gc?.();
  const result2=await timed;
  assert.match(result2.error,/timed out/);
  stop.execute({id},ctx);
  assert.match((await check(args,ctx)).error,/No matching/);
});
