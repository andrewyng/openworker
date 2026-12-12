import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { lock } from "proper-lockfile";
import { UsageError, writeJsonAtomic } from "./config.js";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const scope = "chatgpt.tokens.use.direct";
const keys = createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer));
const random = () => randomBytes(32).toString("base64url");

interface Account {
  clientId: string;
  subject: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  model?: string;
}

async function exchange(params: Record<string,string>) {
  const response = await fetch(issuer + "/api/accounts/oauth/token", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    body: new URLSearchParams({ ...params, resource }),
  });
  if (!response.ok) throw new UsageError("ChatGPT authorization failed (HTTP " + response.status + "). Use providers chatgpt to reconnect.");
  const body = await response.json();
  if (typeof body.access_token !== "string" || !body.access_token || !Number.isFinite(body.expires_in) || body.expires_in <= 0)
    throw new UsageError("ChatGPT returned an incomplete credential.");
  return body;
}

export class ChatGPTPlan {
  private readonly file: string;
  constructor(private readonly home: string) { this.file = join(home, "chatgpt-plan.json"); }
  private account(): Account | undefined {
    if (!existsSync(this.file)) return;
    return JSON.parse(readFileSync(this.file, "utf8")) as Account;
  }
  get model() { return this.account()?.model; }
  private hostId() {
    mkdirSync(this.home, {recursive:true, mode:0o700});
    const file = join(this.home, "chatgpt-host-id");
    try { writeFileSync(file, "urn:uuid:" + randomUUID(), {flag:"wx",mode:0o600}); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    return readFileSync(file, "utf8").trim();
  }
  async credential(rejected = false) {
    const before = this.account();
    if (!before) throw new UsageError("Connect your ChatGPT plan first.");
    const release = await lock(this.home, {lockfilePath:this.file+".lock", retries:{retries:30,minTimeout:100,maxTimeout:1000}});
    try {
      let current = this.account();
      if (!current) throw new UsageError("ChatGPT was disconnected.");
      if (current.expiresAt < Date.now()/1000 + 90 || (rejected && current.accessToken === before.accessToken)) {
        const token = await exchange({grant_type:"refresh_token",client_id:current.clientId,refresh_token:current.refreshToken});
        if (token.scope !== undefined && !String(token.scope).split(" ").includes(scope)) throw new UsageError("ChatGPT plan access was withdrawn. Reconnect to continue.");
        current = {...current, accessToken:token.access_token, refreshToken:token.refresh_token ?? current.refreshToken,
          expiresAt:Math.floor(Date.now()/1000 + token.expires_in)};
        writeJsonAtomic(this.file,current);
      }
      return {accessToken:current.accessToken,expiresAt:current.expiresAt};
    } finally { await release(); }
  }
  async models(accessToken?: string): Promise<string[]> {
    const token = accessToken ?? (await this.credential()).accessToken;
    const response = await fetch(resource + "/models", {
      headers: {Authorization: "Bearer " + token}, redirect: "error", signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new UsageError("ChatGPT could not list the models for this account (HTTP " + response.status + ").");
    const catalog = (await response.json()).models;
    const models = Array.isArray(catalog) ? catalog.filter(m => m.visibility === "list" && typeof m.slug === "string" && m.slug).map(m => String(m.slug)) : [];
    if (!models.length) throw new UsageError("This account has no available ChatGPT plan models.");
    return models;
  }

  async signIn(show: (url:string)=>void) {
    const host = this.hostId();
    const previous = this.account();
    const state = random(), nonce = random(), verifier = random();
    let finish!: (value: URLSearchParams)=>void;
    const callback = new Promise<URLSearchParams>(resolve=>{finish=resolve;});
    const server = createServer((req,res)=>{
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method!=="GET" || url.pathname!=="/auth/callback" || url.searchParams.get("state")!==state) {
        res.writeHead(400).end(); return;
      }
      res.writeHead(200, {"Content-Type":"text/plain","Cache-Control":"no-store","Referrer-Policy":"no-referrer"}).end("Return to WorkerBots to finish connecting.");
      finish(url.searchParams);
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
      const address = server.address();
      if (!address || typeof address==="string") throw new UsageError("Could not start local sign-in.");
      const redirect = "http://127.0.0.1:"+address.port+"/auth/callback";
      const url = new URL("/api/accounts/authorize",issuer);
      url.search = new URLSearchParams({
        client_id:previous?.clientId ?? "dynamic_agent_client", ...(!previous && {agent_name_hint:"WorkerBots"}),
        ext_agent_host_id:host, response_type:"code", redirect_uri:redirect, resource, state, nonce,
        scope:"openid profile email offline_access resource.invoke "+scope, code_challenge_method:"S256",
        code_challenge:createHash("sha256").update(verifier).digest("base64url"),
      }).toString();
      show(url.href);
      const params = await Promise.race([callback, new Promise<never>((_,reject)=>{
        timeout=setTimeout(()=>reject(new UsageError("ChatGPT sign-in timed out.")),300_000);
      })]);
      const code = params.get("code"), clientId = params.get("client_id") ?? previous?.clientId;
      if (params.has("error") || !code || !clientId || clientId==="dynamic_agent_client" || (previous && clientId!==previous.clientId))
        throw new UsageError("ChatGPT sign-in was cancelled or incomplete.");
      const token = await exchange({grant_type:"authorization_code",code,client_id:clientId,code_verifier:verifier,redirect_uri:redirect});
      const {payload} = await jwtVerify(token.id_token,keys,{issuer,audience:clientId,algorithms:["RS256"],requiredClaims:["exp","sub","nonce"]});
      if (!payload.sub || payload.nonce!==nonce || (previous && previous.subject!==payload.sub) ||
          !String(token.scope).split(" ").includes(scope) || !token.refresh_token)
        throw new UsageError("ChatGPT did not authorize this account for plan usage.");
      const models = await this.models(token.access_token);
      const model = previous?.model && models.includes(previous.model) ? previous.model : models[0]!;
      const release=await lock(this.home,{lockfilePath:this.file+".lock",retries:5});
      try {
        writeJsonAtomic(this.file,{clientId,subject:payload.sub,accessToken:token.access_token,refreshToken:token.refresh_token,
          expiresAt:Math.floor(Date.now()/1000+token.expires_in),model});
      } finally { await release(); }
      return String(model);
    } finally {
      clearTimeout(timeout);
      server.close();
      server.closeAllConnections();
    }
  }
}
