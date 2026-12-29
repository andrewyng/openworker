import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { TicketArtifact } from "./ticket-artifacts.js";

// This function is sent to the sandbox, never executed by the CLI. A request
// carries a single-use reply port. No Board state or credentials cross over.
function installCapture() {
  window.addEventListener("message",async event=>{
    const reply=event.ports[0];
    if(event.source!==parent || event.data!=="capture" || !reply)return;
    try {
      const width=innerWidth,height=innerHeight;
      // Record the hit areas at capture time, before a resize or animation
      // can move them. Prefer a whole control over its decorative children.
      const targets=[];
      const controls="button,a[href],input,textarea,select,label,[role=button],[role=tab]";
      for(const el of document.body.querySelectorAll<HTMLElement>("*")){
        if(targets.length>=600)break;
        if(!(el instanceof HTMLElement) || el.parentElement?.closest(controls))continue;
        const r=el.getBoundingClientRect();
        const left=Math.max(0,r.left),top=Math.max(0,r.top);
        const w=Math.min(width,r.right)-left,h=Math.min(height,r.bottom)-top;
        if(w<3 || h<3 || w*h>width*height*0.75)continue;
        const hit=document.elementFromPoint(left+w/2,top+h/2);
        if(!hit || !el.contains(hit))continue;
        if(!el.matches(controls+",img,h1,h2,h3,h4,p,li,th,td,[aria-label]") &&
            ![...el.childNodes].some(n=>n.nodeType===3 && n.textContent?.trim()))continue;
        const label=(el.getAttribute("aria-label") || el.getAttribute("alt") || el.innerText ||
          el.getAttribute("placeholder") || el.localName).trim().replace(/\s+/g," ").slice(0,80);
        const path:string[]=[];
        for(let n:Element|null=el;n && n!==document.body;n=n.parentElement){
          if(n.id && document.querySelectorAll("#"+CSS.escape(n.id)).length===1){
            path.unshift("#"+CSS.escape(n.id));break;
          }
          const index=[...n.parentElement!.children].indexOf(n)+1;
          path.unshift(CSS.escape(n.localName)+":nth-child("+index+")");
        }
        const selector=(path[0]?.startsWith("#")?"":"body > ")+path.join(" > ");
        if(selector.length<=240)targets.push({label,selector,left:left/width,top:top/height,width:w/width,height:h/height});
      }
      targets.sort((a,b)=>a.width*a.height-b.width*b.height);
      const root=document.documentElement.cloneNode(true) as HTMLElement;
      const fields=document.querySelectorAll("input,textarea,select");
      root.querySelectorAll("input,textarea,select").forEach((field,i)=>{
        const original=fields[i];
        if(original instanceof HTMLInputElement){
          if(original.type==="password" || original.type==="file")field.removeAttribute("value");
          else field.setAttribute("value",original.value);
          field.toggleAttribute("checked",original.checked);
        }else if(original instanceof HTMLTextAreaElement)field.textContent=original.value;
        else if(original instanceof HTMLSelectElement)
          field.querySelectorAll("option").forEach((o,j)=>o.toggleAttribute("selected",!!original.options[j]?.selected));
      });
      root.querySelectorAll("script,iframe,object,embed").forEach(n=>n.remove());
      const xml=new XMLSerializer().serializeToString(root);
      const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'">'+
        '<foreignObject x="'+(-scrollX)+'" y="'+(-scrollY)+'" width="'+width+'" height="'+Math.max(height,document.documentElement.scrollHeight)+'">'+
        xml+'</foreignObject></svg>';
      const image=new Image();
      image.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(svg);
      await image.decode();
      const canvas=document.createElement("canvas");
      const scale=Math.min(1,1920/width,1440/height);
      canvas.width=width*scale;canvas.height=height*scale;
      const ctx=canvas.getContext("2d")!;
      ctx.fillStyle="white";
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(image,0,0,canvas.width,canvas.height);
      reply.postMessage({capture:canvas.toDataURL("image/png"),targets});
    } catch { reply.postMessage(null); }
    finally { reply.close(); }
  });
}

// Executable attachments must never run on the operator Board's origin.
// One loopback listener per Board, with a separate opaque URL per mock.
export class MockPreviews {
  private server?: Server;
  private ready?: Promise<void>;
  private readonly urls = new Map<string,string>();
  private readonly paths = new Map<string,string>();
  private closed = false;
  private readonly parents=new Set<string>();

  allowBoard(origin:string){
    this.parents.add(origin);
    return ()=>this.parents.delete(origin);
  }

  constructor(private readonly read:(id:string)=>Buffer|undefined) {}

  url(id:string) { return this.urls.get(id); }

  async publish(file: TicketArtifact) {
    if (this.closed || !/\.html?$/i.test(file.filename) || file.mediaType!=="application/octet-stream") return;
    this.ready ??= this.listen();
    try { await this.ready; } catch { this.ready=undefined; return; }
    if (this.closed) return;
    if (!this.urls.has(file.id)) {
      const address=this.server!.address();
      if (!address || typeof address==="string") return;
      const path="/"+randomBytes(18).toString("base64url");
      this.paths.set(path,file.id);
      this.urls.set(file.id,"http://127.0.0.1:"+address.port+path);
    }
    return this.url(file.id);
  }

  private async listen() {
    const server=this.server=createServer((req,res)=>{
      const embedded=req.url?.endsWith("?frame");
      const id=this.paths.get(embedded ? req.url!.slice(0,-6) : req.url ?? "");
      const ancestors=embedded && this.parents.size ? [...this.parents].join(" ") : "'none'";
      const addr=server.address();
      if (!id || this.closed || !addr || typeof addr==="string" || req.headers.host!=="127.0.0.1:"+addr.port ||
          (req.method!=="GET" && req.method!=="HEAD")) return res.writeHead(404).end();
      const body=this.read(id);
      if (!body) return res.writeHead(404).end();
      res.writeHead(200,{
        "Content-Type":"text/html; charset=utf-8", "Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",
        "Cross-Origin-Opener-Policy":"same-origin",
        "Content-Security-Policy":"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors "+ancestors
      });
      if(embedded)res.end(body.toString("utf8")+"<script>("+installCapture.toString()+")()</script>");
      else res.end(body);
    });
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    if (this.closed) server.close();
  }

  close() {
    this.closed=true;
    this.urls.clear();
    this.paths.clear();
    this.server?.close();
    this.server?.closeAllConnections();
  }
}
