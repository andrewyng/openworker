import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BrowserPreview } from "../dist/browser-preview.js";

test("the decoded portrait recording includes the bottom of the mobile viewport",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"ow-portrait-test-"));
  const git=(...args)=>execFileSync("git",args,{cwd:dir,encoding:"utf8"});
  const preview=new BrowserPreview(dir,"HEAD");
  t.after(async()=>{await preview.close();await rm(dir,{recursive:true,force:true});});
  await writeFile(join(dir,"index.html"),`<meta name="viewport" content="width=device-width,initial-scale=1">
    <style>body{margin:0;background:#ff0000}footer{position:fixed;bottom:0;width:100%;height:70px;background:#0000ff}</style><footer></footer>`);
  git("init","-q");git("add","index.html");
  git("-c","user.name=Test","-c","user.email=test@example.invalid","-c","commit.gpgsign=false","commit","-qm","Add viewport fixture");
  const clip=await preview.record({entry:"index.html",shots:[{seconds:2,headline:"Full frame"}]});
  const file=join(dir,"promo.mp4");await writeFile(file,clip.body);
  const frame=execFileSync("ffmpeg",["-v","error","-ss","1","-i",file,"-frames:v","1","-f","rawvideo","-pix_fmt","rgb24","pipe:1"]);
  assert.equal(frame.length,390*750*3);
  const pixel=(x,y)=>[...frame.subarray((y*390+x)*3,(y*390+x)*3+3)];
  assert.ok(pixel(180,100)[0]>230,"top of frame should be red");
  const [red,green,blue]=pixel(180,730);
  assert.ok(blue>230 && red<30 && green<30,"bottom of frame should show the blue footer");
});
