import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, posix } from "node:path";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { chromium, type Browser, type Page } from "playwright-core";
import type { Json } from "@openworkerai/harness-sdk";

const runFile=promisify(execFile);
const origin="https://preview.openworker.invalid";
const mime:Record<string,string>={".html":"text/html",".css":"text/css",".js":"application/javascript",".png":"image/png",".svg":"image/svg+xml",".jpg":"image/jpeg",".webp":"image/webp",".json":"application/json",".woff2":"font/woff2",".mp3":"audio/mpeg",".wav":"audio/wav"};

const actionSchema = {type:"array",maxItems:32,items:{type:"object",properties:{
  tap:{type:"array",items:{type:"number"}},click:{type:"string"},press:{type:"string"},wait:{type:"number"},
  hold:{type:"object",properties:{key:{type:"string"},ms:{type:"integer",minimum:1,maximum:2500}},required:["key","ms"]},
  drag:{type:"array",description:"Touch drag [fromX, fromY, toX, toY]",items:{type:"number"},minItems:4,maxItems:4}
}}};
export const recordTool = {
  name:"browser_record", description:"Create a silent vertical gameplay promo from the committed site. Starts a fresh game. Specify 1–5 consecutive shots with optional on-screen headlines and ordered browser actions. Duration is in seconds per shot (total up to 30). Each shot shows gameplay throughout. Returns a playable MP4 attached to the current ticket and a video ID for work_share_video.",
  inputSchema:{type:"object",properties:{entry:{type:"string"},caption:{type:"string"},shots:{type:"array",items:{type:"object",properties:{
    headline:{type:"string",maxLength:70},seconds:{type:"integer",minimum:1,maximum:30},actions:actionSchema},required:["seconds"]}}},
    required:["entry","caption","shots"],additionalProperties:false}
};
export const previewTool = {
  name:"browser_play",description:"Play the local committed static site in a mobile Chromium page. Open with a repository-relative HTML entry. Later calls continue the same page. Send ordered actions (tap x/y, click visible text, press a key, wait milliseconds). Returns the visible screen and controls. Set caption to attach the resulting PNG to this review ticket. Supply optional ticket to also attach to another review of the same submitted commit.",
  inputSchema:{type:"object",properties:{entry:{type:"string"},actions:actionSchema,caption:{type:"string"},ticket:{type:"string"}},additionalProperties:false}
};

export class BrowserPreview {
  private browser?:Browser;
  private page?:Page;
  private root="";
  constructor(private readonly workspace:string,private readonly commit:string){}
  private async open(entry:Json){
      if(typeof entry!=="string" || !/^[a-zA-Z0-9_/.-]+\.html$/.test(entry) || entry.startsWith("/") || entry.includes(".."))throw Error("Choose a repository-relative HTML file.");

      if(!this.browser)this.browser=await chromium.launch({channel:"chrome",chromiumSandbox:true,args:["--disable-background-networking","--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]});
      await this.page?.context().close();
      const ctx=await this.browser.newContext({viewport:{width:390,height:750},deviceScaleFactor:1,hasTouch:true,isMobile:true,serviceWorkers:"block",acceptDownloads:false,offline:true});
      this.root=posix.dirname(entry);
      await ctx.routeWebSocket("**/*",ws=>ws.close());
      await ctx.route("**/*",async route=>{
        try{
          const url=new URL(route.request().url());
          const file=decodeURIComponent(url.pathname.slice(1));
          const type=mime[posix.extname(file)];
          if(url.origin!==origin || route.request().method()!=="GET" || !type || file.includes("..") || (this.root!=="." && !file.startsWith(this.root+"/")))return await route.abort();
          const {stdout}=await runFile("git",["cat-file","blob",this.commit+":"+file],{cwd:this.workspace,encoding:"buffer",maxBuffer:8*1024*1024});
          await route.fulfill({contentType:type,body:stdout,headers:{"Content-Security-Policy":"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self'; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'; sandbox allow-scripts allow-same-origin"}});
        }catch{await route.fulfill({status:404,body:"Preview asset unavailable"}).catch(()=>{});}
      });
      this.page=await ctx.newPage();
      const response=await this.page.goto(origin+"/"+entry,{timeout:10000});
      if(!response?.ok())throw Error("Could not open that HTML file at the submitted commit.");
  }
  private async actions(actions:Json, deadline=Infinity){
    const page=this.page;
    if(!page)throw Error("Open a local HTML entry first.");
    if(!Array.isArray(actions)||actions.length>32)throw Error("Use up to 32 actions per call.");
    for(const a of actions){
      if(performance.now()>deadline)throw Error("The actions exceeded their shot duration.");
      if(!a || typeof a!=="object" || Array.isArray(a))throw Error("Invalid browser action.");
      if(Array.isArray(a.tap) && a.tap.length===2 && a.tap.every(v=>typeof v==="number" && Number.isFinite(v)))await page.touchscreen.tap(Number(a.tap[0]),Number(a.tap[1]));
      else if(typeof a.click==="string")await page.getByText(a.click,{exact:true}).first().click({timeout:2500});
      else if(typeof a.press==="string")await page.keyboard.press(a.press);
      else if(typeof a.wait==="number" && a.wait>=0 && a.wait<=2500)await page.waitForTimeout(a.wait);
      else if(a.hold && typeof a.hold==="object" && !Array.isArray(a.hold) && typeof a.hold.key==="string" && typeof a.hold.ms==="number" && a.hold.ms>=1 && a.hold.ms<=2500){
        await page.keyboard.down(a.hold.key);
        try { await page.waitForTimeout(a.hold.ms); } finally { await page.keyboard.up(a.hold.key); }
      } else if(Array.isArray(a.drag) && a.drag.length===4 && a.drag.every(v=>typeof v==="number" && Number.isFinite(v))){
        const [x,y,endX,endY]=a.drag as [number,number,number,number];
        const session=await page.context().newCDPSession(page);
        try {
          await session.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]});
          for(let i=1;i<=8;i++){
            await session.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:x+(endX-x)*i/8,y:y+(endY-y)*i/8}]});
            await page.waitForTimeout(20);
          }
          await session.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        } finally { await session.detach(); }
      } else throw Error("Use tap, click, press, hold, drag or wait.");
    }
    return page;
  }
  async run(args:Record<string,Json>){
    if(args.entry!==undefined)await this.open(args.entry);
    const page=await this.actions(args.actions ?? []);
    const text=(await page.locator("body").innerText({timeout:4000})).slice(0,2000);
    const png=await page.screenshot({timeout:6000});
    return {text,png};
  }
  async record(args:Record<string,Json>){
    const shots=args.shots;
    if(typeof args.entry!=="string" || !Array.isArray(shots) || shots.length<1 || shots.length>5)
      throw Error("Provide an HTML entry and 1–5 shots.");
    const plan=shots.map(shot=>{
      if(!shot || typeof shot!=="object" || Array.isArray(shot) || typeof shot.seconds!=="number" ||
        !Number.isInteger(shot.seconds) || shot.seconds<1 || shot.seconds>30 ||
        (shot.headline!==undefined && (typeof shot.headline!=="string" || shot.headline.length>70)))
        throw Error("Each shot needs 1–30 seconds and an optional short headline.");
      return {seconds:shot.seconds,headline:shot.headline ?? "",actions:shot.actions ?? []};
    });
    if(plan.reduce((sum,shot)=>sum+shot.seconds,0)>30)throw Error("Keep the total duration at or below 30 seconds.");
    const directory=await mkdtemp(join(tmpdir(),"openworker-clip-"));
    const frames:{name:string;time:number}[]=[];
    let capturing=true;
    let capture:Promise<void>|undefined;
    let captureError:unknown;
    try {
      await this.open(args.entry);
      const page=this.page!;
      // Chromium's screencast can pad or crop tall mobile viewports on smaller host displays.
      // Capture the complete CSS viewport and retain presentation timestamps for encoding.
      const captureViewport=async()=>{
        while(capturing){
          const started=performance.now();
          const name="frame-"+frames.length+".jpg";
          await page.screenshot({path:join(directory,name),type:"jpeg",quality:86,timeout:3500});
          frames.push({name,time:started});
          const delay=50-(performance.now()-started);
          if(delay>0)await new Promise(resolve=>setTimeout(resolve,delay));
        }
      };
      let poster:Buffer|undefined;
      const deadline=performance.now()+32000;
      for(const shot of plan){
        await page.evaluate((headline)=>{
          let banner=document.getElementById("ow-promo-caption");
          if(!banner){
            banner=document.createElement("aside");banner.id="ow-promo-caption";
            Object.assign(banner.style,{position:"fixed",bottom:"9%",left:"5%",maxWidth:"90%",zIndex:"2147483647",
              pointerEvents:"none",font:"600 21px/1.15 system-ui",color:"white",background:"rgba(16,16,26,.9)",
              padding:"8px 12px",borderRadius:"9px",boxSizing:"border-box"});
            document.body.append(banner);
          }
          banner.textContent=headline;
          banner.hidden=!headline;
        },shot.headline);
        const started=Date.now();
        poster??=await page.screenshot({timeout:5000});
        capture??=captureViewport().catch(error=>{captureError=error;});
        await this.actions(shot.actions,Math.min(deadline,performance.now()+shot.seconds*1000+2500));
        const remaining=shot.seconds*1000-(Date.now()-started);
        if(remaining < -2500 || performance.now()+Math.max(0,remaining)>deadline)throw Error("The actions exceed their shot duration. Shorten the actions or extend the shot.");
        if(remaining>0)await page.waitForTimeout(remaining);
      }
      capturing=false;
      const finished=performance.now();
      await capture;
      if(captureError)throw captureError;
      if(frames.length<2)throw Error("Could not capture enough gameplay frames.");
      const sequence=frames.map((frame,i)=>{
        const next=frames[i+1]?.time ?? finished;
        return "file "+frame.name+"\nduration "+Math.max(0.001,(next-frame.time)/1000).toFixed(4);
      }).join("\n")+"\nfile "+frames.at(-1)!.name+"\n";
      const manifest=join(directory,"frames.txt");
      await writeFile(manifest,sequence);
      await page.context().close();
      this.page=undefined;
      const output=join(directory,"promo.mp4");
      await runFile("ffmpeg",["-hide_banner","-loglevel","error","-nostdin","-f","concat","-safe","1","-i",manifest,"-vf","fps=25","-an","-c:v","libx264","-pix_fmt","yuv420p","-movflags","+faststart",output],{timeout:30000});
      if((await stat(output)).size>16*1024*1024)throw Error("Clip exceeds 16 MiB.");
      const {stdout}=await runFile("ffprobe",["-v","error","-show_entries","format=duration","-of","csv=p=0",output],{timeout:5000});
      const seconds=Number(stdout);
      if(!Number.isFinite(seconds)||seconds<=0)throw Error("Recorded duration unavailable.");
      return {body:await readFile(output),poster:poster!,seconds};
    } finally {
      capturing=false;
      await capture;
      await this.page?.context().close().catch(()=>{});
      this.page=undefined;
      await rm(directory,{recursive:true,force:true});
    }
  }
  async close(){await this.browser?.close();}
}
