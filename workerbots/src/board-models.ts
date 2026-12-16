import { listCodexModels } from "./codex-models.js";
import { claudeModels, suggestedModel } from "./model-catalog.js";
import { randomBytes, createHash } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Json } from "@openworkerai/harness-sdk";
import { readJson, writeJsonAtomic, UsageError } from "./config.js";
import type { Engine, Conversation } from "./engine.js";
import { builtInProtocol, cloudAddress, cloudEndpoint, ergoProfiles, hasPublicChatCatalog, listModels, modelId, probeCloudModel, registerProvider, saveProviderKey, usable, protocols, geminiEndpoint, storeEndpoint, type CloudProvider, type ProviderSpec, type ProviderProtocol } from "./providers.js";

export interface BoardModels {
  vendorDefaults?: Record<string,string | undefined>;
  nativeDefault?: string;
  outputLimits?: ReturnType<Engine["outputLimits"]["read"]>;
  providers:{id:string;verified?:boolean;defaultModel?:string;label:string;configured:boolean;endpoint:string;cloud?:CloudProvider;address?:string;publicCatalog?:boolean;fixedProtocol?:ProviderProtocol;protocol:ProviderProtocol;models:string[];canSave:boolean}[];
  vendorLogins:Record<string,string>;vendors:Record<string,string[]>;
  lead:{runtime:string;model:string;limits?:import("./model-limits.js").ModelLimits;editable:boolean};
  customLimits:string[];
  storage:string;
  roleConnectors?: boolean;
}

/** Operator-only writes. Public snapshots contain connection metadata and model names. */
export class BoardModelSettings {
  private pending?:{state:string;verifier:string;expires:number};
  private readonly catalogPath:string;
  private readonly catalogs:Record<string,string[]>;
  private readonly entered=new Map<string,string>();
  private codex: string[];
  private codexDefault?: string;
  private refreshing?: Promise<void>;
  private readonly defaultsPath: string;
  private readonly defaults: Record<string,string>;
  private readonly vendorLogins:Record<string,string>={codex:"Unchecked",claude:"Unchecked"};
  constructor(private engine:Engine,private conversation?:Conversation){
    this.catalogPath=join(engine.options.paths.dir,"model-catalogs.json");
    this.catalogs=readJson(this.catalogPath,{});
    this.defaultsPath=join(engine.options.paths.dir,"provider-defaults.json");
    this.defaults=readJson(this.defaultsPath,{});
    this.codex=this.cachedCodex();
  }
  private cachedCodex() {
    const engine=this.engine;
    const cache=readJson<{models?:{slug?:string;visibility?:string}[]}>(join(engine.options.env.CODEX_HOME ?? join(homedir(),".codex"),"models_cache.json"),{});
    return (Array.isArray(cache.models)?cache.models:[]).filter(m=>m && m.visibility!=="hide" && typeof m.slug==="string" && modelId(m.slug)).map(m=>m.slug!);
  }
  async refreshCodex() {
    if (this.engine.options.openshell) throw new UsageError("Use the sandbox runtime’s model catalog.");
    this.refreshing ??= listCodexModels(this.engine.options.externalWorkerEnv ?? this.engine.options.env)
      .then(({models,preferred}) => {
        this.codex=models;
        this.codexDefault=preferred ?? models[0];
      }).catch(()=>{
        const cached=this.cachedCodex();
        if(cached.length && !this.codexDefault) this.codex=cached;
        throw new UsageError("Codex could not refresh its models. Use the saved list or enter a model ID.");
      }).finally(()=>{this.refreshing=undefined;});
    return this.refreshing;
  }
  rememberModel(id:string, model:string) {
    const spec=this.engine.options.specs.find(s=>s.id===id);
    if (!spec || !modelId(model)) throw new UsageError("Choose a valid model for this provider.");
    this.defaults[id]=model;
    // A vendor Lead can start before the operator connects a native worker account.
    if (this.engine.options.leadRuntime && !this.engine.options.defaultWorkerModel && !this.engine.options.openshell) {
      this.engine.options.defaultWorkerModel = id+"/"+model;
      this.engine.team?.setNativeWorkerDefault(this.engine.options.defaultWorkerModel);
    }
    writeJsonAtomic(this.defaultsPath,this.defaults);
    spec.defaultModel=model;
  }
  private saveCatalog(spec:ProviderSpec, models:string[], chosen?:string) {
    this.catalogs[spec.id]=models;
    writeJsonAtomic(this.catalogPath,this.catalogs);
    const model=chosen ?? suggestedModel(spec.id,models,this.defaults[spec.id]);
    if(model)this.rememberModel(spec.id,model);
    else {
      delete this.defaults[spec.id];
      spec.defaultModel=undefined;
      writeJsonAtomic(this.defaultsPath,this.defaults);
    }
  }
  read():BoardModels {
    const {specs,env,openshell,leadRuntime}=this.engine.options;
    const runtime=leadRuntime ?? "openworker";
    const model=this.conversation?.entry?.leadModel ?? (leadRuntime==="codex"?env.OPENWORKER_CODEX_MODEL:undefined) ?? this.conversation?.entry?.vendorModel ?? (leadRuntime?"":this.conversation?.entry?.model ?? "");
    const native = this.engine.options.defaultWorkerModel || (leadRuntime ? undefined :
      model || (this.conversation?.choice?.model ? this.conversation.choice.model.provider+"/"+this.conversation.choice.model.name : undefined));
    const fallback = specs.find(s=>usable(s,env) && s.defaultModel);
    const nativeDefault = native && specs.some(s=>native.startsWith(s.id+"/") && usable(s,env)) ? native :
      fallback ? fallback.id+"/"+fallback.defaultModel : undefined;
    return {nativeDefault,outputLimits:this.engine.outputLimits?.read(),providers:specs.map(s=>{
      const cloud = s.cloud;
      return {id:s.id,verified:this.verifiedLocal.has(s.id),defaultModel:this.defaults[s.id] ?? s.defaultModel,label:s.label,configured:usable(s,env),fixedProtocol:cloud?s.api:builtInProtocol(s),protocol:s.protocol ?? s.api,
        endpoint:cloud ? s.baseUrl ?? "" : new URL(s.baseUrl ?? (s.api==="anthropic"?"https://api.anthropic.com":s.api==="gemini"?geminiEndpoint:"https://api.openai.com")).origin,
        ...(cloud ? { cloud, address: cloudAddress(cloud, s.baseUrl) } : {}),
        ...(hasPublicChatCatalog(s) ? { publicCatalog: true } : {}),
        ...(s.id==="llamacpp" ? {address:s.baseUrl} : {}),canSave:!!s.keyEnv && !openshell && s.id!=="llamacpp",models:[...new Set([...(this.defaults[s.id]?[this.defaults[s.id]!]:[]),...(cloud==="bedrock"?ergoProfiles:this.catalogs[s.id] ?? (s.defaultModel?[s.defaultModel]:[]))])]};
    }),
      vendorLogins:{...this.vendorLogins},vendors:{codex:[...new Set([...this.codex,...(runtime==="codex" && model?[model]:[])])],claude:[...claudeModels]},
      vendorDefaults:{claude:claudeModels[0],codex:env.OPENWORKER_CODEX_MODEL || this.codexDefault || this.codex[0]},
      customLimits:[...(!openshell && this.engine.options.teamProtocol!=="acp"?["codex","claude"]:[]),...(!openshell && this.engine.harness?.capabilities?.session_context_limits?["openworker"]:[])],
      lead:{runtime,model:model || (!leadRuntime ? nativeDefault ?? "" : ""),limits:this.conversation?.entry?.leadLimits,editable:!!leadRuntime && !openshell},storage:process.platform==="linux"?"This process":"System credential store",
      ...(this.engine.team?.connectors ? { roleConnectors: true } : {})};
  }
  private readonly verifiedLocal = new Set<string>();
  private llamaSpec(address: string, key: string) {
    if (this.engine.options.openshell) throw new UsageError("Connect local models on the host.");
    let endpoint: URL;
    try { endpoint = new URL(address || "http://127.0.0.1:8080/v1"); }
    catch { throw new UsageError("Enter a loopback llama.cpp URL."); }
    if (!["127.0.0.1","localhost","[::1]"].includes(endpoint.hostname) || !["http:","https:"].includes(endpoint.protocol) ||
        endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
      throw new UsageError("Use a loopback llama.cpp URL without credentials.");
    if (endpoint.pathname === "/") endpoint.pathname="/v1";
    const baseUrl=endpoint.href.replace(/\/+$/,"");
    const existing=this.engine.options.specs.find(p=>p.id==="llamacpp");
    if (existing?.savedKey && existing.baseUrl!==baseUrl)
      throw new UsageError("Remove the saved llama.cpp credential before changing servers.");
    if (key && (/[\s\x00-\x1f]/.test(key) || key.length>4096)) throw new UsageError("Enter a valid API key.");
    const token=key || this.engine.options.env.LLAMA_API_KEY;
    const spec: ProviderSpec={id:"llamacpp",label:"llama.cpp",api:"chat-completions",baseUrl,
      keyEnv:token ? "LLAMA_API_KEY" : undefined};
    return {spec,token,existing};
  }

  async discoverLlama(address: string, key="") {
    const {spec,token}=this.llamaSpec(address,key);
    let models:string[];
    try {
      models=await listModels(spec,{LLAMA_API_KEY:token});
    } catch { throw new UsageError("Could not list llama.cpp models. Check the server address and API key."); }
    const ids=[...new Set(models.filter(id=>modelId(id) && !id.startsWith("-")))].slice(0,5000);
    if (!ids.length) throw new UsageError("Load a model in llama-server and try again.");
    return ids;
  }

  async connectLlama(address: string, key: string, model: string) {
    const {spec,token,existing}=this.llamaSpec(address,key);
    const models=await this.discoverLlama(address,key);
    if (!models.includes(model)) throw new UsageError("Choose a model currently loaded on the server.");
    try {
      const response=await fetch(spec.baseUrl+"/chat/completions",{
        method:"POST",redirect:"error",signal:AbortSignal.timeout(45000),
        headers:{"content-type":"application/json",...(token?{authorization:"Bearer "+token}:{})},
        body:JSON.stringify({model,messages:[{role:"user",content:"Reply with OK."}],max_tokens:1024,stream:false}),
      });
      if(!response.ok) throw Error();
      const body=await response.json() as {choices?:{message?:{content?:unknown}}[]};
      const text=body.choices?.[0]?.message?.content;
      if(typeof text!=="string" || !text.trim()) throw Error();
    } catch { throw new UsageError("llama.cpp did not return a chat reply. Check the model and server."); }
    if (key) {
      await this.storeCredential(spec,key);
      spec.savedKey=true;
    } else {
      if (existing?.savedKey) throw new UsageError("Re-enter your saved llama.cpp key to reconnect.");
      await registerProvider(this.engine.harness,spec);
    }
    if(existing)Object.assign(existing,spec);else this.engine.options.specs.push(spec);
    this.saveCatalog(spec,models,model);
    storeEndpoint(this.engine.options.paths.dir,spec);
    this.verifiedLocal.add(spec.id);
  }

  async connectLocal(id: "ollama" | "vllm", address: string) {
    if (this.engine.options.openshell) throw new UsageError("Connect local models on the host.");
    const endpoint = new URL(address || (id === "ollama" ? "http://127.0.0.1:11434/v1" : "http://127.0.0.1:8000/v1"));
    if (!["127.0.0.1","localhost","[::1]"].includes(endpoint.hostname) || !["http:","https:"].includes(endpoint.protocol) ||
        endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new UsageError("Use a loopback model server URL.");
    const {env, specs, paths} = this.engine.options;
    const keyEnv = id === "vllm" && env.VLLM_API_KEY ? "VLLM_API_KEY" : undefined;
    const spec:ProviderSpec = {id, label:id==="ollama"?"Ollama":"vLLM", api:"chat-completions", baseUrl:endpoint.href.replace(/\/+$/,""), keyEnv};
    const models = await listModels(spec,env);
    if (!models.length) throw new UsageError("Start a tool-capable model on this server and reconnect.");
    await registerProvider(this.engine.harness,spec);
    const current = specs.find(p=>p.id===id);
    if (current) Object.assign(current,spec); else specs.push(spec);
    this.saveCatalog(spec,models);
    storeEndpoint(paths.dir,spec);
    return models;
  }

  startAccount(callback?:string){
    if(this.engine.options.openshell)throw new UsageError("Connect model accounts on the sandbox host.");
    const verifier=randomBytes(48).toString("base64url"),state=randomBytes(24).toString("base64url");
    this.pending={verifier,state,expires:Date.now()+600000};
    const url=new URL("https://openrouter.ai/auth");
    if (callback) {
      const target = new URL(callback);
      target.searchParams.set("state",state);
      url.searchParams.set("callback_url",target.href);
    }
    url.searchParams.set("state",state);url.searchParams.set("key_label","OpenWorker");
    url.searchParams.set("code_challenge_method","S256");
    url.searchParams.set("code_challenge",createHash("sha256").update(verifier).digest("base64url"));
    return url.href;
  }
  async connectOpenRouter(show: (url:string)=>void) {
    let expected = "";
    let finish!: (code:string)=>void;
    const callback=new Promise<string>(resolve=>{finish=resolve;});
    const server=createServer((req,res)=>{
      const url=new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method!=="GET" || url.pathname!=="/openrouter-callback" || !expected || url.searchParams.get("state")!==expected) {
        res.writeHead(400).end(); return;
      }
      res.writeHead(200,{"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}).end("Return to WorkerBots.");
      finish(url.searchParams.get("code") ?? "");
    });
    let timer:ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
      const address=server.address();
      if (!address || typeof address==="string") throw new UsageError("Could not start the OpenRouter callback.");
      const url=new URL(this.startAccount("http://127.0.0.1:"+address.port+"/openrouter-callback"));
      expected=url.searchParams.get("state")!;
      show(url.href);
      const code=await Promise.race([callback,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new UsageError("OpenRouter sign-in timed out.")),300_000);
      })]);
      await this.finishAccount(code,expected);
    } finally {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    }
  }
  async finishAccount(code:string,state:string){
    const pending=this.pending;
    if(!pending || pending.state!==state || Date.now()>pending.expires || !code || code.length>2048)throw new UsageError("Expired or invalid authorization. Start sign-in again.");
    this.pending=undefined;
    const response=await fetch("https://openrouter.ai/api/v1/auth/keys",{method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),headers:{"Content-Type":"application/json"},
      body:JSON.stringify({code,code_verifier:pending.verifier,code_challenge_method:"S256"})});
    if(!response.ok)throw new UsageError("OpenRouter declined the authorization code.");
    const info=await response.json() as {key?:string};
    if(!info.key)throw new UsageError("OpenRouter returned no credential.");
    const spec=this.engine.options.specs.find(p=>p.id==="openrouter-account");
    if(!spec || spec.baseUrl!=="https://openrouter.ai/api/v1" || spec.api!=="chat-completions")throw new UsageError("Unexpected OpenRouter account endpoint.");
    await this.change({action:"save",provider:spec.id,key:info.key});
  }
  async change(args:Record<string,Json>){
    if (args.action === "codex-models") return this.refreshCodex();
    if (args.action === "output-limit") {
      this.engine.outputLimits.set(args.model, args.tokens);
      return;
    }
    if (args.action==="local" && args.provider==="llamacpp" && typeof args.endpoint==="string" && typeof args.model==="string") {
      return this.connectLlama(args.endpoint,typeof args.key==="string"?args.key:"",args.model);
    }
    if (args.action==="local" && (args.provider==="ollama" || args.provider==="vllm") && typeof args.endpoint==="string") {
      await this.connectLocal(args.provider,args.endpoint);
      return;
    }
    if(args.action==="login-status"){
      const vendor=args.vendor;
      if(this.engine.options.openshell || (vendor!=="codex" && vendor!=="claude"))throw new UsageError("Choose a managed local runtime.");
      try{
        const result=await promisify(execFile)(vendor,vendor==="codex"?["login","status"]:["auth","status","--json"],{env:this.engine.options.env,timeout:10000,maxBuffer:16384});
        if(vendor==="claude"){
          const status=JSON.parse(result.stdout);
          this.vendorLogins[vendor]=status.loggedIn!==true?"Sign-in required":/api.?key/i.test(String(status.authMethod))?"CLI uses API key":"Signed in to Claude Code";
        }else this.vendorLogins[vendor]=/api key/i.test(result.stdout+" "+result.stderr)?"CLI uses API key":"Signed in to Codex";
      }catch{this.vendorLogins[vendor]="Check installation and login";}
      return;
    }
    if(args.action==="lead"){
      if(!this.conversation || !this.read().lead.editable)throw new UsageError("This Lead uses its session model.");
      this.conversation.setLeadModel(args.model,args.limits);return;
    }
    const existing=this.engine.options.specs.find(s=>s.id===args.provider);
    if (existing?.cloud) {
      const cloud = existing.cloud;
      if (this.engine.options.openshell || args.action !== "configure")
        throw new UsageError("Use provider setup to test and save this cloud connection.");
      const baseUrl = cloudEndpoint(cloud, String(args.endpoint || existing.baseUrl || ""));
      if (existing.savedKey && existing.baseUrl !== baseUrl)
        throw new UsageError("Remove the saved provider key before changing its region or resource.");
      const model = typeof args.model === "string" ? args.model.trim() : "";
      if (!modelId(model)) throw new UsageError(cloud === "azure" ? "Enter your Azure deployment name." : "Choose a Bedrock inference profile.");
      if (cloud === "bedrock" && model === "amazon.ergo-1.0")
        throw new UsageError("Use a Bedrock inference profile, such as us.amazon.ergo-1.0.");
      const key = args.key;
      if (!existing.keyEnv || typeof key !== "string" || !key || /[\s\x00-\x1f]/.test(key) || key.length > 4096)
        throw new UsageError("Enter a valid provider credential.");
      const spec: ProviderSpec = { ...existing, baseUrl, savedKey: true };
      try { await probeCloudModel(spec, model, key); }
      catch (error) {
        if (error instanceof UsageError) throw error;
        throw new UsageError("Connection test failed. Check the endpoint, key, and selected model.");
      }
      await this.storeCredential(spec, key);
      storeEndpoint(this.engine.options.paths.dir, spec);
      Object.assign(existing, spec);
      this.saveCatalog(spec,[...new Set([model,...(this.catalogs[spec.id] ?? [])])],model);
      return;
    }
    let spec=existing;
    const setup=args.action==="configure";
    if(setup){
      if(this.engine.options.openshell || typeof args.provider!=="string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(args.provider) || (args.provider==="openrouter-account" || args.provider==="chatgpt" || Object.hasOwn(Object.prototype,args.provider)) || !protocols.includes(args.protocol as ProviderProtocol))
        throw new UsageError("Choose a valid provider and protocol.");
      const protocol=args.protocol as ProviderProtocol;
      const currentEndpoint=existing?.baseUrl || (existing?.id==="anthropic"?"https://api.anthropic.com/v1":existing?.id==="openai"?"https://api.openai.com/v1":"");
      const googleCompatibility=existing?.id==="gemini" && protocol==="chat-completions" && currentEndpoint===geminiEndpoint;
      const restoreGemini=existing?.id==="gemini" && protocol==="gemini" && currentEndpoint===geminiEndpoint+"/openai";
      const address=String(args.endpoint || (restoreGemini?geminiEndpoint:googleCompatibility?geminiEndpoint+"/openai":currentEndpoint));
      let endpoint:URL;try{endpoint=new URL(address);}catch{throw new UsageError("Enter the provider’s HTTPS endpoint.");}
      if(endpoint.username || endpoint.password || endpoint.hash || endpoint.search || (endpoint.protocol!=="https:" && !(endpoint.protocol==="http:" && ["127.0.0.1","localhost","[::1]"].includes(endpoint.hostname))))throw new UsageError("Use HTTPS or loopback HTTP without URL credentials.");
      if(existing){
        if (hasPublicChatCatalog(existing) && (protocol !== existing.api || endpoint.href.replace(/\/$/, "") !== existing.baseUrl))
          throw new UsageError("Use a custom provider ID for a different endpoint or protocol.");
        const original=new URL(existing.baseUrl ?? (existing.api==="anthropic"?"https://api.anthropic.com":"https://api.openai.com"));
        if(endpoint.origin!==original.origin)throw new UsageError("Add a new provider ID to use a different host.");
      }
      if(protocol==="gemini" && !this.engine.harness.capabilities.gemini_api)throw new UsageError("Update the OpenWorker runtime to use the native Gemini API.");
      spec={id:args.provider,label:existing?.label ?? args.provider,protocol,api:protocol,baseUrl:endpoint.href.replace(/\/$/,""),keyEnv:existing?.keyEnv ?? "OW_PROVIDER_"+args.provider.toUpperCase().replaceAll("-","_")+"_KEY",defaultModel:existing?.defaultModel};
    }
    if(!spec || this.engine.options.openshell || !["configure","save","test"].includes(String(args.action)))throw new UsageError("Choose a configured local provider.");
    const saving=setup || args.action==="save",key=saving?args.key:this.entered.get(spec.id);
    if(saving && (!spec.keyEnv || typeof key!=="string" || !key.trim() || /[\s\x00-\x1f]/.test(key) || key.length>4096))throw new UsageError("Enter a valid provider credential.");
    const env=key && spec.keyEnv?{...this.engine.options.env,[spec.keyEnv]:String(key)}:this.engine.options.env;
    if(spec.keyEnv && !env[spec.keyEnv]){
      const name=this.catalogs[spec.id]?.[0] ?? spec.defaultModel;
      if(!spec.savedKey || !name)throw new UsageError("Enter the key to discover models for this provider.");
      try{await this.engine.harness.testModelProvider({provider:spec.id,name});}
      catch{throw new UsageError("Connection test failed. Check the stored credential and provider endpoint.");}
      return;
    }
    let models:string[];
    try{
      if(spec.baseUrl==="https://openrouter.ai/api/v1" && key){
        const auth=await fetch(spec.baseUrl+"/key",{headers:{authorization:"Bearer "+key},signal:AbortSignal.timeout(15000),redirect:"error"});
        if(!auth.ok)throw new Error("Invalid credential");
      }
      models=await listModels(spec,env);
    }catch{
      if (hasPublicChatCatalog(spec)) throw new UsageError(`Could not load the ${spec.label} model catalog. Try again.`);
      throw new UsageError("Connection test failed. Check the key and provider endpoint.");
    }
    if(saving){
      await this.storeCredential(spec, String(key));
      spec.savedKey=true;
    }
    if(setup){storeEndpoint(this.engine.options.paths.dir,spec);if(existing)Object.assign(existing,spec);else this.engine.options.specs.push(spec);}
    this.saveCatalog(spec,models.filter(m=>typeof m==="string" && modelId(m)).slice(0,5000));
  }
  private async storeCredential(spec: ProviderSpec, key: string): Promise<void> {
    try {
      if (process.platform === "linux") {
        await this.engine.harness.setModelProvider({ name: spec.id, api: spec.api, baseUrl: spec.baseUrl, credentials: { apiKey: key, storage: "memory" } });
      } else {
        await saveProviderKey(this.engine.harness, spec, key);
      }
    } catch {
      throw new UsageError("The host could not store this credential.");
    }
    this.entered.set(spec.id, key);
  }
}
