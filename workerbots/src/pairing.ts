import { randomBytes, randomInt, createHash } from "node:crypto";
import { UsageError } from "./config.js";
import { validWorkerName } from "./team-personas.js";
import type { WorkerRequest } from "./work-mcp.js";

type Request = { name: string; runtime: string; key: string; role?: string };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** The visible code identifies a request; the private key binds redemption to its connector. */
export class PairingWindow {
  private until = 0;
  private misses = 0;
  private issued = new Set<string>();
  private requests = new Map<string, Request>();
  constructor(private readonly grant: (name:string, role:string)=>Promise<{token:string;expiresAt:string}>,
    private readonly now = Date.now) {}

  get expiresAt() { return this.until > this.now() ? this.until : 0; }
  start() {
    if (!this.expiresAt) {
      this.stop();
      this.until = this.now() + 300_000;
    }
    return this.until;
  }
  stop() {
    this.requests.clear();
    this.issued.clear();
    this.until = this.misses = 0;
  }
  inspect(code:string) {
    if (!this.expiresAt) throw new UsageError("The pairing window is closed.");
    const request = this.requests.get(code);
    if (!request) {
      if (++this.misses >= 10) this.stop();
      throw new UsageError("Unknown or expired pairing code.");
    }
    return {name:request.name,runtime:request.runtime};
  }
  decide(code:string, role:string | null) {
    this.inspect(code);
    const request = this.requests.get(code)!;
    if (role === null) { this.requests.delete(code); return; }
    if (!validWorkerName.test(role)) throw new UsageError("Choose a lowercase worker role.");
    if (request.role && request.role !== role) throw new UsageError("This request already has an approved role.");
    request.role = role;
  }
  readonly handle: WorkerRequest = async (method,args,bearer):ReturnType<WorkerRequest> => {
    if (!this.expiresAt) return {status:410,error:"Pairing window closed."};
    if (method === "pair.request") {
      if (typeof args.name !== "string" || !validWorkerName.test(args.name) || typeof args.runtime !== "string" ||
        !/^[a-zA-Z0-9_. -]{1,80}$/.test(args.runtime)) return {status:400,error:"Invalid worker name or runtime."};
      if (this.issued.size >= 64) return {status:429,error:"Pairing window is full."};
      const key = randomBytes(32).toString("base64url");
      let code: string;
      do { code = String(randomInt(1_000_000)).padStart(6,"0"); } while (this.issued.has(code));
      this.requests.set(code,{name:args.name,runtime:args.runtime,key:hash(key)});
      this.issued.add(code);
      return {result:{code,key,expiresAt:this.until}};
    }
    if (method !== "pair.redeem") return {status:400,error:"Unknown pairing request."};
    const code = String(args.code);
    const request = this.requests.get(code);
    if (!request || !bearer?.startsWith("Bearer ") || hash(bearer.slice(7)) !== request.key)
      return {status:403,error:"Pairing request unavailable."};
    if (!request.role) return {result:{pending:true}};
    this.requests.delete(code);
    try { return {result:await this.grant(request.name,request.role)}; }
    catch { return {status:409,error:"Could not grant this name. Start a new request with an available name."}; }
  };
}
