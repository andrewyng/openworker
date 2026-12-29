import { suggestedModel } from "./model-catalog.js";
import { UsageError } from "./config.js";
import type { BoardModelSettings } from "./board-models.js";
import { defaultBedrockRegion, geminiEndpoint, modelId, protocols, type ProviderProtocol } from "./providers.js";
import type { Prompter } from "./prompter.js";

export async function connectLlamaProvider(settings:BoardModelSettings,prompt:Prompter,say:(s:string)=>void) {
  const endpoint=await prompt.ask("Server base URL (Enter for http://127.0.0.1:8080/v1) › ");
  if(typeof endpoint!=="string")return;
  const key=await prompt.ask("Optional llama.cpp key (hidden, Enter to skip) › ",{secret:true});
  if(typeof key!=="string")return;
  const models=await settings.discoverLlama(endpoint.trim(),key.trim());
  say("Choose a llama.cpp model to test with a short chat request");
  const index=await prompt.choose(models,0);
  if(index===undefined || !models[index])return;
  const model=models[index]!;
  await settings.connectLlama(endpoint.trim(),key.trim(),model);
  say("Connected · "+model);
  return {id:"llamacpp",model};
}

export async function connectLocalProvider(id:"ollama"|"vllm", settings:BoardModelSettings, prompt:Prompter, say:(s:string)=>void) {
  const endpoint=await prompt.ask("Server base URL (Enter for local default) › ");
  if(typeof endpoint!=="string")return;
  const models=await settings.connectLocal(id,endpoint.trim());
  say("Connected · "+models.length+" models.");
  return id;
}

export async function providerPicker(settings:BoardModelSettings,prompt:Prompter,say:(s:string)=>void,keysOnly=false): Promise<{ id: string; model?: string } | undefined>{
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
  const available=settings.read().providers.filter(p=>p.id!=="openrouter-account" && p.canSave);
  const azureChoices=available.filter(p=>p.cloud==="azure");
  const providers=available.filter(p=>p.cloud!=="azure" || p===azureChoices[0]);
  const labels=providers.map(p=>p.cloud==="azure"
    ? "Azure / Microsoft Foundry"+(azureChoices.some(choice=>choice.configured)?" · configured":"")
    : p.label+(p.configured?" · configured":""));
  const index=await choose("Model providers",[...labels,...(keysOnly?[]:["Add custom provider","Sign in with OpenRouter account","Connect Ollama","Connect vLLM","Connect llama.cpp"])]);
  if(index<0)return;
  if(index===providers.length+4)return connectLlamaProvider(settings,prompt,say);
  if(index>providers.length+1){
    const id=index===providers.length+2?"ollama":"vllm";
    const connected = await connectLocalProvider(id,settings,prompt,say);
    if (connected) return { id: connected };
    return;
  }
  if(index===providers.length+1){
    await settings.connectOpenRouter(say);
    say("OpenRouter connected. Usage is billed to your OpenRouter credits.");
    return { id: "openrouter-account" };
  }
  let provider=providers[index];
  if (provider?.cloud === "azure" && azureChoices.length > 1) {
    const selected = await choose("Azure API", azureChoices.map(choice =>
      choice.protocol === "responses" ? "Responses API" : "Chat Completions"));
    provider = azureChoices[selected];
    if (!provider) return;
  }
  const id=provider?.id ?? await prompt.ask("Provider ID › ");
  if(typeof id!=="string" || !id.trim())return;
  if (provider?.cloud) {
    const cloud = provider.cloud;
    const current = provider.address || (cloud === "bedrock" ? defaultBedrockRegion : "");
    const label = cloud === "bedrock" ? "AWS region" : "Azure resource URL";
    const address = await prompt.ask(label + (current ? ` (Enter for ${current})` : "") + " › ");
    if (typeof address !== "string") return;
    const endpoint = address.trim() || current;
    const key = await prompt.ask(cloud === "bedrock" ? "Bedrock API key (hidden) › " : "Azure API key (hidden) › ", { secret: true });
    if (typeof key !== "string" || !key.trim()) return;
    say(cloud === "bedrock" ? "Choose a Bedrock inference profile" : "Choose an Azure deployment");
    const model = await pickProviderModel(cloud, provider.models, prompt);
    if (!model) return;
    say("Testing " + provider.label + "…");
    await settings.change({ action: "configure", provider: provider.id, endpoint, key: key.trim(), model });
    say("Saved " + provider.label + " · " + settings.read().storage);
    return { id: provider.id, model };
  }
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
  say(provider?.publicCatalog ? "Loading " + provider.label + " models…" : "Testing "+id+"…");
  await settings.change({action:"configure",provider:id.trim(),protocol,endpoint:endpoint || (!provider && protocol==="gemini"?geminiEndpoint:""),key:key.trim()});
  say("Saved "+id+" · "+protocol+" · "+settings.read().storage);
  return { id: id.trim() };
}

/** Show the provider's catalog and keep manual entry reachable even for large catalogs. */
export async function pickProviderModel(provider: string, catalog: readonly string[], prompt: Prompter, saved?:string): Promise<string | undefined> {
  const models = [...new Set(catalog.filter(modelId))];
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
  labels.splice(custom, 0, provider === "azure" ? "Type a deployment name…" : provider === "bedrock" ? "Type an inference profile ID…" : "Type a model name…");
  const preferred = suggestedModel(provider,models,saved);
  const at = preferred ? models.indexOf(preferred) : 0;
  const index = await prompt.choose(labels, at >= custom && preferred ? at+1 : at);
  if (index === undefined || index < 0) return;
  if (index !== custom) return models[index > custom ? index - 1 : index];
  const value = await prompt.ask(provider === "azure" ? "Deployment name › " : provider === "bedrock" ? "Inference profile ID › " : "Model ID › ");
  if (typeof value !== "string" || !value.trim()) return;
  const id = value.trim();
  if (!modelId(id)) throw new UsageError("Enter up to 200 characters without spaces or control characters.");
  return id;
}
