// Read-only audit of a disposable, single-session Launch Check project.
// Run after delivery and again after requesting shutdown. No model or Board key.
import assert from "node:assert/strict";
import {readdir, readFile} from "node:fs/promises";
import {join} from "node:path";
import {chromium} from "playwright-core";

const [dir,url,mode]=process.argv.slice(2);
assert.ok(dir && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(url) && (!mode || mode==="--stopped"),
  "Usage: node test/launch-check.mjs PROJECT_STATE http://127.0.0.1:PORT/ [--stopped]");
const boards=(await readdir(dir)).filter(f=>/^work-board-s_[a-z0-9_-]+\.json$/i.test(f));
assert.equal(boards.length,1,"Use a fresh project with one Board");
const load=async prefix=>JSON.parse(await readFile(join(dir,boards[0].replace(/^work-board/,prefix)),"utf8"));
const {items}=await load("work-board");
const {tasks}=await load("mailroom");
const {turns}=await load("trace");
const actions=[["Lead",turns.flatMap(t=>t.events)],...Object.values(tasks).map(t=>[t.worker,t.trace??[]])];
let decisions=0;
for(const [role,events] of actions){
  const prompts=events.filter(e=>e.detail==="Waiting for human decision").map(e=>e.label);
  decisions+=prompts.length;
  const calls=events.filter(e=>/preview|ask_peer|workspace.*integrate|process_stop/.test(e.label) && /^Allowed/.test(e.detail)).map(e=>e.label);
  console.log({role,prompts,calls});
}
console.log({decisions,tickets:items.map(i=>[i.id,i.status,i.verifies??i.parentId])});
const parent=items.find(i=>i.id==="work-1");
assert.equal(parent.status,"done");
assert.ok(!parent.autoCompleted);
const children=items.filter(i=>i.parentId===parent.id);
assert.equal(children.length,2);
assert.equal(new Set(children.map(i=>i.assignee)).size,2);
assert.ok(children.every(i=>i.status==="done" && i.integrated?.commit));
assert.ok(items.some(i=>i.status==="done" && i.report?.verdict==="verification_passed" &&
  children.some(c=>c.id===i.verifies && c.assignee!==i.assignee && c.submission?.commit && i.verification?.commit===c.submission.commit)));
assert.ok(!items.some(i=>i.status==="blocked"),"A blocker still requires attention");

if(mode==="--stopped"){
  await assert.rejects(fetch(url,{redirect:"error",signal:AbortSignal.timeout(2500)}),e=>e.cause?.code==="ECONNREFUSED");
  console.log("Preview port closed");
}else{
  assert.ok(turns.some(t=>t.result?.includes(url)),"Lead has not delivered this URL");
  const browser=await chromium.launch({channel:"chrome",chromiumSandbox:true,args:["--disable-background-networking"]});
  try{
    const page=await browser.newPage({serviceWorkers:"block",acceptDownloads:false});
    page.setDefaultTimeout(6000);
    await page.routeWebSocket("**/*",ws=>ws.close());
    await page.route("**/*",r=>r.request().url().startsWith(url)?r.continue():r.abort());
    assert.equal((await page.goto(url)).status(),200);
    assert.equal(await page.title(),"Launch Check");
    assert.ok(await page.getByRole("heading",{name:"Launch Check",exact:true}).isVisible());
    assert.ok(await page.evaluate(()=>Array.from(document.styleSheets).some(s=>s.href?.endsWith("/style.css") && s.cssRules.length)));
    const button=page.getByRole("button");
    assert.equal(await button.innerText(),"Clicks: 0");
    await page.keyboard.press("Tab");
    assert.ok(await button.evaluate(el=>el.matches(":focus-visible") && getComputedStyle(el).outlineStyle!=="none"));
    await page.keyboard.press("Enter");
    assert.equal(await button.innerText(),"Clicks: 1");
    await button.click();
    assert.equal(await button.innerText(),"Clicks: 2");
    await page.reload();
    assert.equal(await button.innerText(),"Clicks: 0");
    console.log("HTTP, title, heading, CSS, focus, keyboard, click and reload passed");
  }finally{await browser.close();}
}
