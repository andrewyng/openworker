import { UsageError } from "./config.js";
import type { BoardModelSettings } from "./board-models.js";
import { protocols,geminiEndpoint, type ProviderProtocol } from "./providers.js";
import type { Prompter } from "./prompter.js";

export async function connectLocalProvider(id:"ollama"|"vllm", settings:BoardModelSettings, prompt:Prompter, say:(s:string)=>void) {
  const endpoint=await prompt.ask("Server base URL (Enter for local default) › ");
  if(typeof endpoint!=="string")return;
  const models=await settings.connectLocal(id,endpoint.trim());
  say("Connected · "+models.length+" models.");
  return id;
}

export async function providerPicker(settings:BoardModelSettings,prompt:Prompter,say:(s:string)=>void,keysOnly=false){
  async function choose(title:string,options:string[],initial=0){
    say(title);
    const index=await prompt.choose(options,initial);
    if(index!==undefined)return index;
    options.forEach((name,i)=>say("  "+(i+1)+". "+name));
    while(true){
      const reply=await prompt.ask("Number · Enter for selected · q to cancel › ");
      if(typeof reply!=="string" || reply==="q")return -1;
      if(!reply.trim())return initial;
      const n=Number(reply)-1;if(Number.isInteger(n)&&n>=0&&n<options.length)return n;
    }
  }
  const providers=settings.read().providers.filter(p=>p.id!=="openrouter-account" && p.canSave);
  const index=await choose("Model providers",[...providers.map(p=>p.label+(p.configured?" · configured":"")),...(keysOnly?[]:["Add custom provider","Sign in with OpenRouter account","Connect Ollama","Connect vLLM"])]);
  if(index<0)return;
  if(index>providers.length+1){
    const id=index===providers.length+2?"ollama":"vllm";
    return connectLocalProvider(id,settings,prompt,say);
  }
  if(index===providers.length+1){
    await settings.connectOpenRouter(say);
    say("OpenRouter connected. Usage is billed to your OpenRouter credits.");
    return "openrouter-account";
  }
  const provider=providers[index];
  const id=provider?.id ?? await prompt.ask("Provider ID › ");
  if(typeof id!=="string" || !id.trim())return;
  const key=await prompt.ask("API key (hidden) › ",{secret:true});if(typeof key!=="string" || !key.trim())return;
  let protocol: ProviderProtocol;
  if(provider?.fixedProtocol) {
    protocol=provider.fixedProtocol;
  } else {
    const selected=await choose("API protocol",["Chat Completions","Responses API","Anthropic Messages","Gemini · generateContent API"],Math.max(0,protocols.indexOf(provider?.protocol ?? "chat-completions")));
    if(selected<0)return;
    protocol=protocols[selected]!;
  }
  const changedWire=provider && provider.protocol!==protocol;
  let endpoint=provider && (provider.fixedProtocol || !changedWire) ? "" : await prompt.ask("API base URL"+(protocol==="gemini"?" (Enter for Google)":provider?" (Enter to keep current)":"")+" › ");
  if(endpoint==="" && protocol==="gemini" && (!provider || (changedWire && !provider.fixedProtocol)))endpoint=geminiEndpoint;
  if(typeof endpoint!=="string")return;
  say("Testing "+id+"…");
  await settings.change({action:"configure",provider:id.trim(),protocol,endpoint:endpoint || (!provider && protocol==="gemini"?geminiEndpoint:""),key:key.trim()});
  say("Saved "+id+" · "+protocol+" · "+settings.read().storage);
  return id.trim();
}

/** Show the provider's catalog and keep manual entry reachable even for large catalogs. */
export async function pickProviderModel(provider: string, catalog: readonly string[], prompt: Prompter): Promise<string | undefined> {
  const models = [...new Set(catalog.filter(id => /^[^\s\x00-\x1f\x7f-\x9f]{1,200}$/u.test(id)))];
  const alias = /^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/;
  if (provider === "openai") {
    models.sort((a,b) => Number(alias.test(b)) - Number(alias.test(a)) || b.localeCompare(a,"en",{numeric:true}));
  }
  const labels = models.map(id => {
    const match = provider === "openai" && alias.exec(id);
    if (!match) return id;
    const family = match[2];
    const name = "GPT-" + match[1] + (family ? " " + family[0]!.toUpperCase() + family.slice(1) : "");
    return name + "  ·  " + id;
  });
  const custom = Math.min(6, labels.length);
  labels.splice(custom, 0, "Type a model name…");
  const index = await prompt.choose(labels,0);
  if (index === undefined || index < 0) return;
  if (index !== custom) return models[index > custom ? index - 1 : index];
  const value = await prompt.ask("Model ID › ");
  if (typeof value !== "string" || !value.trim()) return;
  const id = value.trim();
  if (!/^[^\s\x00-\x1f\x7f-\x9f]{1,200}$/u.test(id)) throw new UsageError("Enter a model ID of up to 200 characters without spaces or control characters.");
  return id;
}
