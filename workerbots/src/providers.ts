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
  label: string;
  api: Exclude<ModelProvider["api"], "chatgpt-plan">;
  plan?: ChatGPTPlan;
  baseUrl?: string;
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
const BUILT_IN: ProviderSpec[] = [
  { id: "anthropic", label: "Anthropic", api: "anthropic", keyEnv: "ANTHROPIC_API_KEY", defaultModel: "claude-sonnet-5-5" },
  { id: "openai", label: "OpenAI", api: "responses", keyEnv: "OPENAI_API_KEY" },
  { id: "openrouter", label: "OpenRouter", api: "chat-completions", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY" },
  {id:"gemini",label:"Google Gemini",api:"gemini",protocol:"gemini",baseUrl:geminiEndpoint,keyEnv:"GEMINI_API_KEY"},
  {id:"fireworks",label:"Fireworks AI",api:"chat-completions",baseUrl:"https://api.fireworks.ai/inference/v1",keyEnv:"FIREWORKS_API_KEY"},
  {id:"together",label:"Together AI",api:"chat-completions",baseUrl:"https://api.together.xyz/v1",keyEnv:"TOGETHER_API_KEY"},
  {id:"openrouter-account",label:"OpenRouter account",api:"chat-completions",baseUrl:"https://openrouter.ai/api/v1",keyEnv:"OPENWORKER_OPENROUTER_ACCOUNT_KEY"},
];

export function builtInProtocol(id: string) {
  return BUILT_IN.find(provider => provider.id === id)?.api;
}

/** Built-in providers, a local server if one is named, and any from config.json. */
export function providerSpecs(config: CliConfig, env: NodeJS.ProcessEnv): ProviderSpec[] {
  const specs = BUILT_IN.map((s) => ({ ...s }));
  const openaiBase = env.OPENAI_BASE_URL;
  if (openaiBase) specs.find((s) => s.id === "openai")!.baseUrl = openaiBase;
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
  return spec.savedKey === true || (spec.keyEnv ? !!env[spec.keyEnv] : !!spec.baseUrl);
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

export async function savedProviderNames(harness: Harness): Promise<Set<string>> {
  const result = await harness.request("provider/list", {}) as { connections?: { id: string; persistence: string; configured: boolean }[] };
  return new Set(result.connections?.filter((c) => c.persistence === "secure" && c.configured).map((c) => c.id));
}

export async function saveProviderKey(harness: Harness, spec: ProviderSpec, key: string): Promise<void> {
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
  const key = spec.keyEnv ? env[spec.keyEnv] : undefined;
  if (spec.keyEnv && !key) throw new UsageError(`No key for ${spec.label}. Set ${spec.keyEnv}.`);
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
  return (body.data ?? []).flatMap(m=>typeof m?.id==="string" && m.id.trim() ? [m.id] : []).sort();
}

type SavedEndpoint=Pick<ProviderSpec,"id"|"label"|"api"|"protocol"|"baseUrl"|"keyEnv">;
export function loadProjectEndpoints(directory:string,specs:ProviderSpec[]){
  for(const saved of readJson<SavedEndpoint[]>(join(directory,"provider-endpoints.json"),[])){
    if(saved.id==="openrouter-account" || saved.id==="chatgpt")continue;
    const current=specs.find(p=>p.id===saved.id);
    if(current)Object.assign(current,saved);else specs.push({...saved});
  }
}
export function storeEndpoint(directory:string,spec:ProviderSpec){
  const path=join(directory,"provider-endpoints.json");
  const {id,label,api,protocol,baseUrl,keyEnv}=spec;
  const rows=readJson<SavedEndpoint[]>(path,[]).filter(p=>p.id!==id);
  writeJsonAtomic(path,[...rows,{id,label,api,protocol,baseUrl,keyEnv}]);
}
