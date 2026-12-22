import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { extname } from "node:path";
import { promisify } from "node:util";
import type { ApplicationTools, ReviewEvidence, Json } from "@openworkerai/harness-sdk";

const run = promisify(execFile);
const types:Record<string,string>={".html":"text/html",".css":"text/css",".js":"text/javascript",".mjs":"text/javascript",
  ".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".webp":"image/webp",".svg":"image/svg+xml",".woff2":"font/woff2"};
const policy="default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-scripts allow-same-origin";
type Checkout={path:string;owner:string;commit?:string};
type Preview={server:Server;id:string;url:string;directory:string;commit:string;owner:string;path:string;launch:string};
export type Delivery = { id:string; directory:string; commit:string; url?:string };
export type ResolveCheckout=(session:string)=>Promise<Checkout|undefined>;

// Serve immutable Git blobs. Never follow links or read secrets from untracked files.
async function snapshot(root:Checkout, directory:string, signal:AbortSignal) {
  if(!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(directory))throw Error("Choose a relative public subdirectory.");
  const opts={cwd:root.path,signal,timeout:4000,env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("GIT_"))),GIT_NO_REPLACE_OBJECTS:"1",GIT_NO_LAZY_FETCH:"1"}};
  const commit=(await run("git",["rev-parse","--verify","HEAD"],opts)).stdout.trim();
  if(!/^[0-9a-f]{40,64}$/.test(commit) || root.commit && root.commit!==commit)throw Error("Checkout revision changed.");
  const {stdout}=await run("git",["ls-tree","-rz",commit,"--",directory+"/"],opts);
  const files=new Map<string,{type:string;body:Buffer}>();
  let total=0;
  for(const entry of stdout.split("\0")){
    const parts=/^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/.exec(entry);
    if(!parts || !parts[2]!.startsWith(directory+"/"))continue;
    const file=parts[2]!.slice(directory.length+1);
    const type=types[extname(file).toLowerCase()];
    if(!type || file.split("/").some(s=>s.startsWith(".")))continue;
    if(files.size>=128)throw Error("Preview supports up to 128 static files.");
    const body=(await run("git",["cat-file","blob",parts[1]!],{...opts,encoding:"buffer",maxBuffer:8*1024*1024})).stdout;
    total+=body.length;
    if(total>16*1024*1024)throw Error("Preview exceeds 16 MiB.");
    files.set("/"+file,{type,body});
  }
  if(!files.has("/index.html"))throw Error("Choose a committed folder containing index.html.");
  return {files,commit};
}

export class TeamPreviews {
  private readonly active=new Map<string,Preview>();
  private readonly deliveries=new Map<string,Delivery & {resolve:ResolveCheckout}>();
  private readonly starting=new Set<string>();
  private closed=false;
  current(session:string){
    const p=this.active.get(session);
    const addr=p?.server.address();
    if(p && p.server.listening && addr && typeof addr!=="string" && addr.address==="127.0.0.1" &&
      p.url==="http://127.0.0.1:"+addr.port+"/")return p;
  }
  evidence(session:string, args:unknown, tool?:string):ReviewEvidence[]{
    if(tool==="preview__start")return [{
      source:"application_fact",reference:"preview.start/contract",
      text:"This local application tool binds only to 127.0.0.1 on an OS-selected port. It serves a snapshot of supported committed static assets from the requested subdirectory of this session’s integration or assignment checkout. It cannot launch commands, bind to other interfaces, follow symlinks or serve untracked files. This describes the proposed action. No live listener is asserted."
    }];
    const p=this.current(session);
    if(!p)return [];
    const serialized=JSON.stringify(args)??"";
    if(!serialized.includes(p.url) && !serialized.includes(p.id))return [];
    return [{source:"application_fact",reference:"managed-preview/"+p.id,text:JSON.stringify({
      owner:p.owner,session,launchCall:p.launch,checkout:p.path,servedDirectory:p.directory,commit:p.commit,
      url:p.url,status:"listening",source:"Live session-owned loopback socket serving only committed static assets. Applies only to this listener and origin.",
      ...(tool==="preview__check" ? {check:"Uses a fresh installed Chrome context for this preview only. Restricted to GET requests to the preview origin, key presses, visible text clicks, reload and optional screenshot. No personal profile."} : {})
    })}];
  }
  stop(session:string){
    const p=this.active.get(session);
    this.active.delete(session);
    p?.server.close();
    p?.server.closeAllConnections();
  }
  delivery(session:string):Delivery|undefined {
    const saved=this.deliveries.get(session);
    if(!saved)return;
    const {id,commit,directory}=saved;
    const live=this.current(session);
    return {id,commit,directory,url:live?.id===id ? live.url : undefined};
  }

  // The browser can only control the previously approved integration snapshot.
  async control(session:string, id:string, action:"stop"|"restart") {
    const saved=this.deliveries.get(session);
    if(!saved || saved.id!==id || this.closed || this.starting.has(session))return false;
    const live=this.current(session);
    if(action==="stop"){
      if(live?.id!==id)return false;
      this.stop(session);
      return true;
    }
    if(action!=="restart" || live)return false;
    const result=await this.start(saved.resolve,saved.directory,session,"operator-restart",AbortSignal.timeout(15000),saved);
    return "url" in result;
  }

  close(){this.deliveries.clear();this.closed=true;for(const session of this.active.keys())this.stop(session);}
  private async start(resolve:ResolveCheckout,directory:unknown,sessionId:string,callId:string,signal:AbortSignal,saved?:Delivery):Promise<Record<string,Json>> {
    const root=await resolve(sessionId);
    if(!root || typeof directory!=="string" || this.closed || (saved && (root.owner!=="Lead" || this.deliveries.get(sessionId)!==saved)))return {error:"Prepare the checkout first."};
    if(this.starting.has(sessionId) || this.current(sessionId))return {error:"Stop the previous preview first."};
    this.starting.add(sessionId);
    let server:Server|undefined;
    try{
      const {files,commit}=await snapshot(saved ? {...root,commit:saved.commit} : root,directory,signal);
      signal.throwIfAborted();
      let host="";
      server=createServer((req,res)=>{
        let path="";
        try{path=decodeURIComponent((req.url??"").split("?")[0]!);}catch{}
        const file=files.get(path==="/"?"/index.html":path);
        if(!host || req.headers.host!==host || !file || !["GET","HEAD"].includes(req.method??"")){
          res.writeHead(404).end();return;
        }
        res.writeHead(200,{"Content-Type":file.type,"Content-Security-Policy":policy,"X-Content-Type-Options":"nosniff","Cache-Control":"no-store","Cross-Origin-Resource-Policy":"same-origin"});
        res.end(file.body);
      });
      server.listen(0,"127.0.0.1");
      await once(server,"listening");
      const addr=server.address();
      if(this.closed || !addr || typeof addr==="string")throw Error("Assignment expired.");
      signal.throwIfAborted();
      host="127.0.0.1:"+addr.port;
      const id=randomUUID(),url="http://"+host+"/";
      const response=await fetch(url,{redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(3000)])});
      if(!response.ok || !Buffer.from(await response.arrayBuffer()).equals(files.get("/index.html")!.body))
        throw Error("Preview did not serve the expected index.");
      if((await resolve(sessionId))?.path!==root.path || this.closed || signal.aborted)throw Error("Assignment expired.");
      if(root.owner==="Lead")this.deliveries.set(sessionId,{id,commit,directory,resolve});
      this.active.set(sessionId,{server,id,url,commit,directory,path:root.path,owner:root.owner,launch:callId});
      return {id,url,commit,directory};
    }catch(e){
      server?.close();
      return {error:e instanceof Error && !("code" in e)?e.message:"Unable to read the committed static site."};
    }finally{this.starting.delete(sessionId);}
  }

  tools(resolve:ResolveCheckout):ApplicationTools{
    const schema=(key:string)=>({type:"object",properties:{[key]:{type:"string"}},required:[key],additionalProperties:false});
    return {namespace:"preview",tools:{
      start:{description:"Start a session-owned loopback preview of a committed static subdirectory (e.g. public) containing index.html. Serves only static HTML/CSS/JS, images and fonts. Returns URL and preview ID.",
        inputSchema:schema("directory"),execute:({directory},{sessionId,callId,signal})=>
          this.start(resolve,directory,sessionId,callId,signal)},
      stop:{description:"Stop this session’s managed preview by ID.",inputSchema:schema("id"),execute:({id},{sessionId}):Json=>{
        if(!id || this.current(sessionId)?.id!==id)return {error:"No matching live preview."};
        this.stop(sessionId);return {status:"stopped"};
      }},
    }};
  }
}
