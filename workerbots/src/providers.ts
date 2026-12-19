import { suggestedModel } from "./model-catalog.js";
import { ChatGPTPlan } from "./chatgpt-plan.js";
import type { Harness, ModelProvider } from "@openworkerai/harness-sdk";
import { join } from "node:path";
import { readJson, writeJsonAtomic, UsageError, type CliConfig } from "./config.js";

export interface ModelRef {
  provider: string;
  name: string;
}
export interface ProviderSpec {
  id: string;
  cloud?: CloudProvider;
  label: string;
  api: Exclude<ModelProvider["api"], "chatgpt-plan">;
  plan?: ChatGPTPlan;
  baseUrl?: string;
  /** An explicitly configured cloud endpoint binds the environment credential to that host. */
  environmentEndpoint?: string;
  /** Environment variable that holds the key. Absent for a keyless local server. */
  keyEnv?: string;
  /** Used when the user names no model and this is the only usable provider. */
  defaultModel?: string;
  savedKey?: boolean;
  protocol?:ProviderProtocol;
}

export const protocols=["chat-completions","responses","anthropic","gemini"] as const;
export type ProviderProtocol=typeof protocols[number];
export const geminiEndpoint="https://generativelanguage.googleapis.com/v1beta";
const nvidiaEndpoint = "https://integrate.api.nvidia.com/v1";
const huggingFaceEndpoint = "https://router.huggingface.co/v1";
export type CloudProvider = "bedrock" | "azure";
export const ergoProfiles = ["us.amazon.ergo-1.0", "global.amazon.ergo-1.0"] as const;
export const defaultBedrockRegion = "us-west-2";

export function cloudEndpoint(id: CloudProvider, address: string): string {
  const input = address.trim();
  if (id === "bedrock") {
    const region = /^https:\/\/bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com\/openai\/v1\/?$/.exec(input)?.[1] ?? input;
    if (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region) || /^(?:cn-|us-(?:gov|iso))/.test(region))
      throw new UsageError("Enter a commercial AWS region, such as us-west-2.");
    return `https://bedrock-runtime.${region}.amazonaws.com/openai/v1`;
  }
  const url = URL.canParse(input) ? new URL(input) : undefined;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hash || url.search ||
    !/^[a-z0-9-]+\.(?:openai|services\.ai)\.azure\.com$/.test(url.hostname) ||
    !/^\/(?:openai\/v1(?:\/chat\/completions|\/responses)?\/?)?$/.test(url.pathname))
    throw new UsageError("Enter the Azure OpenAI or Foundry resource URL, such as https://my-resource.openai.azure.com.");
  return url.origin + "/openai/v1";
}

export function cloudAddress(id: CloudProvider, endpoint?: string): string {
  if (id === "azure") return endpoint ? new URL(endpoint).origin : "";
  return endpoint ? new URL(endpoint).hostname.split(".")[1] ?? "" : "";
}

export function modelId(value: string): boolean {
  return /^[^\s\x00-\x1f\x7f-\x9f]{1,200}$/u.test(value);
}

const BUILT_IN: ProviderSpec[] = [
  { id: "anthropic", label: "Anthropic", api: "anthropic", keyEnv: "ANTHROPIC_API_KEY", defaultModel: "claude-sonnet-5-5" },
  { id: "openai", label: "OpenAI", api: "responses", keyEnv: "OPENAI_API_KEY", defaultModel: "gpt-6.3-astra" },
  { id: "openrouter", label: "OpenRouter", api: "chat-completions", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY" },
  {id:"gemini",label:"Google Gemini",api:"gemini",protocol:"gemini",baseUrl:geminiEndpoint,keyEnv:"GEMINI_API_KEY"},
  {id:"fireworks",label:"Fireworks AI",api:"chat-completions",baseUrl:"https://api.fireworks.ai/inference/v1",keyEnv:"FIREWORKS_API_KEY"},
  {id:"together",label:"Together AI",api:"chat-completions",baseUrl:"https://api.together.xyz/v1",keyEnv:"TOGETHER_API_KEY"},
  { id: "nvidia", label: "NVIDIA Nemotron", api: "chat-completions", baseUrl: nvidiaEndpoint, keyEnv: "NVIDIA_API_KEY" },
  { id: "huggingface", label: "Hugging Face", api: "chat-completions", baseUrl: huggingFaceEndpoint, keyEnv: "HF_TOKEN" },
  { id: "bedrock", cloud: "bedrock", label: "Amazon Bedrock", api: "responses", keyEnv: "AWS_BEARER_TOKEN_BEDROCK" },
  { id: "azure", cloud: "azure", label: "Azure / Microsoft Foundry · Responses", api: "responses", keyEnv: "AZURE_OPENAI_API_KEY" },
  { id: "azure-chat", cloud: "azure", label: "Azure / Microsoft Foundry · Chat Completions", api: "chat-completions", keyEnv: "AZURE_OPENAI_API_KEY" },
  {id:"openrouter-account",label:"OpenRouter account",api:"chat-completions",baseUrl:"https://openrouter.ai/api/v1",keyEnv:"OPENWORKER_OPENROUTER_ACCOUNT_KEY"},
];

export function builtInProtocol(spec: ProviderSpec) {
  const builtIn = BUILT_IN.find(provider => provider.id === spec.id && !provider.cloud);
  if (builtIn && hasPublicChatCatalog(builtIn) && !hasPublicChatCatalog(spec)) return;
  return builtIn?.api;
}

export function hasPublicChatCatalog(spec: ProviderSpec): boolean {
  return spec.api === "chat-completions" &&
    ((spec.id === "nvidia" && spec.baseUrl === nvidiaEndpoint) ||
      (spec.id === "huggingface" && spec.baseUrl === huggingFaceEndpoint));
}

/** Built-in providers, a local server if one is named, and any from config.json. */
export function providerSpecs(config: CliConfig, env: NodeJS.ProcessEnv, local = true): ProviderSpec[] {
  const specs = BUILT_IN.filter(s => local || !s.cloud).map(s => ({ ...s }));
  for (const spec of specs) {
    const cloud = spec.cloud;
    if (!cloud) continue;
    const explicitAddress = cloud === "bedrock" ? env.AWS_REGION || env.AWS_DEFAULT_REGION : env.AZURE_OPENAI_ENDPOINT;
    const address = explicitAddress || (cloud === "bedrock" ? defaultBedrockRegion : undefined);
    if (address) {
      try {
        spec.baseUrl = cloudEndpoint(cloud, address);
        if (explicitAddress) spec.environmentEndpoint = spec.baseUrl;
      }
      catch { spec.environmentEndpoint = explicitAddress; }
    }
  }
  const openaiBase = env.OPENAI_BASE_URL;
  if (openaiBase) Object.assign(specs.find(s=>s.id==="openai")!,{baseUrl:openaiBase,defaultModel:undefined});
  if (env.OPENWORKER_LOCAL_URL)
    specs.push({ id: "local", label: "Local server", api: "chat-completions", baseUrl: env.OPENWORKER_LOCAL_URL });
  for (const p of config.providers ?? []) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(p.id))
      throw new UsageError(`config.json: provider id "${p.id}" must be lower-case letters, digits, "-" or "_"`);
    if (p.id === "chatgpt") throw new UsageError("chatgpt is reserved for ChatGPT plan sign-in.");
    const spec: ProviderSpec = { id: p.id, label: p.id, api: p.api, baseUrl: p.baseUrl, keyEnv: p.apiKeyEnv };
    const at = specs.findIndex((s) => s.id === p.id);
    if (at >= 0) specs[at] = spec;
    else specs.push(spec);
  }
  return specs;
}

export function connectChatGPT(plan: ChatGPTPlan): ProviderSpec {
  return {id:"chatgpt",label:"ChatGPT plan",api:"responses",defaultModel:plan.model,plan};
}

export function usable(spec: ProviderSpec, env: NodeJS.ProcessEnv): boolean {
  if (spec.plan) return !!spec.plan.model;
  return (!spec.cloud || !!spec.baseUrl) &&
    (spec.savedKey === true || (spec.keyEnv ? !!environmentKey(spec, env) : !!spec.baseUrl));
}

export function environmentKey(spec: ProviderSpec, env: NodeJS.ProcessEnv): string | undefined {
  if (spec.environmentEndpoint && spec.baseUrl !== spec.environmentEndpoint) return;
  return spec.keyEnv ? env[spec.keyEnv] : undefined;
}

function requireEndpoint(spec: ProviderSpec): void {
  const cloud = spec.cloud;
  if (!cloud) return;
  if (!spec.baseUrl) throw new UsageError(cloud === "azure"
    ? "Set AZURE_OPENAI_ENDPOINT to your Azure resource URL, or run owteams-cli providers setup."
    : "Set AWS_REGION to your Bedrock region, or run owteams-cli providers setup.");
  cloudEndpoint(cloud, spec.baseUrl);
}

/** `provider/model`. The model part may itself contain slashes. */
export function parseModel(text: string): ModelRef {
  const at = text.indexOf("/");
  if (at <= 0 || at === text.length - 1)
    throw new UsageError(`Model "${text}" must be written as provider/model, for example anthropic/claude-sonnet-5-5`);
  return { provider: text.slice(0, at), name: text.slice(at + 1) };
}
export function formatModel(model: ModelRef): string {
  return `${model.provider}/${model.name}`;
}

export function resolveModel(
  requested: string | undefined,
  config: CliConfig,
  specs: ProviderSpec[],
  env: NodeJS.ProcessEnv,
): ModelRef {
  const text = requested ?? env.OPENWORKER_MODEL ?? config.model;
  if (text) {
    const model = parseModel(text);
    const spec = specs.find((s) => s.id === model.provider);
    if (!spec)
      throw new UsageError(`Unknown provider "${model.provider}". Known providers: ${specs.map((s) => s.id).join(", ")}`);
    requireEndpoint(spec);
    if (!spec.savedKey && spec.environmentEndpoint && spec.environmentEndpoint !== spec.baseUrl)
      throw new UsageError(`The environment endpoint for ${spec.label} differs from this project's saved endpoint. Match the endpoints or run owteams-cli providers setup.`);
    if (!usable(spec, env))
      throw new UsageError(
        spec.keyEnv
          ? `No key for ${spec.label}. Set ${spec.keyEnv} in your environment or in an env file.`
          : `${spec.label} has no address. Set its base URL.`,
      );
    return model;
  }
  const ready = specs.filter((s) => usable(s, env));
  const withDefault = ready.filter((s) => s.defaultModel);
  if (withDefault.length >= 1 && (ready.length === 1 || withDefault[0]!.id === "anthropic"))
    return { provider: withDefault[0]!.id, name: withDefault[0]!.defaultModel! };
  if (!ready.length)
    throw new UsageError(
      "No model key found. Set ANTHROPIC_API_KEY or OPENAI_API_KEY, or set OPENWORKER_LOCAL_URL for a local server. Run `owteams-cli providers` to see what is set.",
    );
  throw new UsageError(
    `Choose a model with -m provider/model. Providers with a key: ${ready.map((s) => s.id).join(", ")}. Run \`owteams-cli models <provider>\` to list models.`,
  );
}

export async function savedProviderConnections(harness: Harness): Promise<Map<string, string | undefined>> {
  const result = await harness.request("provider/list", {}) as {
    connections?: { id: string; persistence: string; configured: boolean; base_url?: string }[];
  };
  return new Map(result.connections?.filter(c => c.persistence === "secure" && c.configured).map(c => [c.id, c.base_url]));
}

export async function savedProviderNames(harness: Harness): Promise<Set<string>> {
  return new Set((await savedProviderConnections(harness)).keys());
}

export async function saveProviderKey(harness: Harness, spec: ProviderSpec, key: string): Promise<void> {
  requireEndpoint(spec);
  await harness.setModelProvider({
    name: spec.id, api: spec.api, baseUrl: spec.baseUrl,
    credentials: { apiKey: key, storage: "secure" },
  });
}

/** Register one provider with the runtime. The key is read from the environment and held in memory only. */
export async function registerProvider(
  harness: Harness,
  spec: ProviderSpec,
  options: { thinking?: boolean; keyless?: boolean } = {},
): Promise<void> {
  if (spec.plan) {
    const plan = spec.plan;
    await harness.setModelProvider({
      name: "chatgpt", api: "chatgpt-plan", baseUrl: "https://api.openai.com/v1",
      auth: {getToken: ({reason}) => plan.credential(reason === "rejected")},
    });
    return;
  }
  requireEndpoint(spec);
  await harness.setModelProvider({
    name: spec.id,
    api: spec.api,
    ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}),
    ...(spec.keyEnv && !options.keyless ? { credentials: { apiKeyEnv: spec.keyEnv, storage: "memory" as const } } : {}),
    ...(options.thinking && spec.api === "anthropic" ? { thinking: { type: "adaptive" as const } } : {}),
  });
}

/** Ask the provider which models the key can use. */
export async function listModels(spec: ProviderSpec, env: NodeJS.ProcessEnv): Promise<string[]> {
  if (spec.plan) return spec.plan.models();
  requireEndpoint(spec);
  if (spec.cloud === "bedrock") return [...ergoProfiles];
  if (spec.cloud === "azure") throw new UsageError(`Use your Azure deployment name with -m ${spec.id}/DEPLOYMENT. You can find it in Foundry.`);
  const publicCatalog = hasPublicChatCatalog(spec);
  const key = publicCatalog ? undefined : environmentKey(spec, env);
  if (!publicCatalog && spec.keyEnv && !key) throw new UsageError(`No key for ${spec.label}. Set ${spec.keyEnv}.`);
  const base = (spec.baseUrl ?? (spec.api === "anthropic" ? "https://api.anthropic.com/v1" : spec.api==="gemini" ? geminiEndpoint : "https://api.openai.com/v1")).replace(/\/+$/, "");
  if(spec.api==="gemini"){
    const models=new Set<string>(),pages=new Set<string>();let token="";
    do{
      const url=new URL(base+"/models");url.searchParams.set("pageSize","100");
      if(token)url.searchParams.set("pageToken",token);
      const reply=await fetch(url,{headers:{"x-goog-api-key":key??""},redirect:"error",signal:AbortSignal.timeout(20000)});
      if(!reply.ok)throw new UsageError("Gemini refused the model list request.");
      const data=await reply.json() as {models?:{name:string;supportedGenerationMethods?:string[]}[];nextPageToken?:string};
      for(const model of data.models ?? [])if(model.supportedGenerationMethods?.includes("generateContent") && typeof model.name==="string")models.add(model.name.replace(/^models\//,""));
      token=data.nextPageToken??"";if(token && pages.has(token))throw new UsageError("Gemini returned a repeated model page.");pages.add(token);
    }while(token && pages.size<100);
    return [...models].sort();
  }
  const headers: Record<string, string> =
    spec.api === "anthropic"
      ? { "x-api-key": key ?? "", "anthropic-version": "2023-06-01" }
      : key
        ? { authorization: `Bearer ${key}` }
        : {};
  const response = await fetch(`${base}/models`, { headers, redirect:"error", signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${spec.label} refused the request (HTTP ${response.status})`);
  const body = (await response.json()) as { data?: { id?: unknown }[] };
  const models = (body.data ?? []).flatMap(m => typeof m?.id === "string" && m.id.trim() ? [m.id] : []);
  if (publicCatalog && spec.id === "nvidia") {
    // NVIDIA's catalog also includes models served on embedding, safety and speech endpoints.
    return models.filter(id => modelId(id) && /^nvidia\/.*nemotron/i.test(id) &&
      !/(?:^|[-/])(?:safety|guard|embed|embedding|rerank|asr|tts|parse|transcribe|reward)(?:[-/]|$)/i.test(id)).sort();
  }
  return (publicCatalog ? models.filter(modelId) : models).sort();
}

type SavedEndpoint=Pick<ProviderSpec,"id"|"label"|"api"|"protocol"|"baseUrl"|"keyEnv"|"cloud">;
export function loadProjectEndpoints(directory:string,specs:ProviderSpec[]){
  for(const saved of readJson<SavedEndpoint[]>(join(directory,"provider-endpoints.json"),[])){
    if(saved.id==="openrouter-account" || saved.id==="chatgpt")continue;
    const current=specs.find(p=>p.id===saved.id);
    const cloud = saved.cloud;
    if (cloud) {
      if (current?.cloud === cloud && saved.baseUrl) {
        try { current.baseUrl = cloudEndpoint(cloud, saved.baseUrl); }
        catch { /* Keep the valid endpoint from configuration. */ }
      }
      continue;
    }
    if(current)Object.assign(current,{cloud:undefined,environmentEndpoint:undefined},saved);else specs.push({...saved});
  }
  const defaults=readJson<Record<string,string>>(join(directory,"provider-defaults.json"),{});
  const catalogs=readJson<Record<string,string[]>>(join(directory,"model-catalogs.json"),{});
  for(const spec of specs){
    if(spec.plan)continue;
    const saved=defaults[spec.id];
    const models=catalogs[spec.id];
    if(typeof saved==="string" && modelId(saved))spec.defaultModel=saved;
    else if(Array.isArray(models))spec.defaultModel=suggestedModel(spec.id,models.filter(m=>typeof m==="string" && modelId(m)));
  }
}

/** Verify the exact cloud deployment before persisting an API key. */
export async function probeCloudModel(spec: ProviderSpec, model: string, key: string): Promise<void> {
  const cloud = spec.cloud;
  if (!cloud || !spec.baseUrl) throw new UsageError("Set the cloud provider endpoint first.");
  const chat = spec.api === "chat-completions";
  const prompt = "Reply with OK.";
  const response = await fetch(cloudEndpoint(cloud, spec.baseUrl) + (chat ? "/chat/completions" : "/responses"), {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify(chat
      ? { model, messages: [{ role: "user", content: prompt }], max_tokens: 8192 }
      : { model, input: prompt, store: false, max_output_tokens: 8192 }),
    signal: AbortSignal.timeout(45_000),
    redirect: "error",
  });
  if (!response.ok) throw new UsageError(`${spec.label} returned HTTP ${response.status}. Check the key and selected model.`);
  const body = await response.json() as {
    choices?: { finish_reason?: string; message?: { content?: string } }[];
    status?: string;
    output?: { type?: string; content?: { type?: string; text?: string }[] }[];
  };
  const choice = body.choices?.[0];
  const completed = chat
    ? choice?.finish_reason === "stop" && typeof choice.message?.content === "string" && choice.message.content.trim()
    : body.status === "completed" && body.output?.some(item =>
      item.type === "message" && item.content?.some(part => part.type === "output_text" && typeof part.text === "string" && part.text.trim()));
  if (!completed) {
    throw new UsageError(`${spec.label} did not return a completed reply for this model.`);
  }
}
export function storeEndpoint(directory:string,spec:ProviderSpec){
  const path=join(directory,"provider-endpoints.json");
  const {id,label,api,protocol,baseUrl,keyEnv,cloud}=spec;
  const rows=readJson<SavedEndpoint[]>(path,[]).filter(p=>p.id!==id);
  writeJsonAtomic(path,[...rows,{id,label,api,protocol,baseUrl,keyEnv,cloud}]);
}
