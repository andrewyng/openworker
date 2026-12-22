import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { TicketArtifact } from "./ticket-artifacts.js";

// Executable attachments must never run on the operator Board's origin.
// One loopback listener per Board, with a separate opaque URL per mock.
export class MockPreviews {
  private server?: Server;
  private ready?: Promise<void>;
  private readonly urls = new Map<string,string>();
  private readonly paths = new Map<string,string>();
  private closed = false;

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
      const id=this.paths.get(req.url ?? "");
      const addr=server.address();
      if (!id || this.closed || !addr || typeof addr==="string" || req.headers.host!=="127.0.0.1:"+addr.port ||
          (req.method!=="GET" && req.method!=="HEAD")) return res.writeHead(404).end();
      const body=this.read(id);
      if (!body) return res.writeHead(404).end();
      res.writeHead(200,{
        "Content-Type":"text/html; charset=utf-8", "Cache-Control":"no-store",
        "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",
        "Cross-Origin-Opener-Policy":"same-origin",
        "Content-Security-Policy":"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
      }).end(body);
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
