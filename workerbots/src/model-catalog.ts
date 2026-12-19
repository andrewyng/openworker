// Shared by the terminal, Board and provider setup. Keep wire IDs separate from labels.
export const claudeModels = ["claude-sonnet-5-5","claude-opus-5-5","claude-fable-5-2","claude-haiku-5-5"];
const preferences: Record<string, string[]> = {
  anthropic: claudeModels,
  openai: ["gpt-6.3-astra","gpt-6.2-sol"],
  openrouter: ["anthropic/claude-sonnet-5.5","openai/gpt-6.3-astra"],
  gemini: ["gemini-2.5-flash"],
  nvidia: ["nvidia/nemotron-3.5-super-vl-120b-a12b"],
  huggingface: ["Qwen/Qwen3-Coder-Next"],
  fireworks: ["accounts/fireworks/models/qwen3-coder-480b-a35b-instruct"],
  together: ["Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8"],
  bedrock: ["us.amazon.ergo-1.0"],
};

export function suggestedModel(provider: string, available: readonly string[], saved?: string) {
  if (saved && available.includes(saved)) return saved;
  const id = provider === "openrouter-account" ? "openrouter" : provider;
  const preferred = Object.hasOwn(preferences,id) ? preferences[id]!.find(m => available.includes(m)) : undefined;
  if (preferred) return preferred;
  if (id === "chatgpt") return available[0];
  // Never invent deployment names or select embedding/image models for chat.
  const candidates = available.filter(m => !/(?:^|[-/])(?:embed(?:ding)?s?|rerank|whisper|tts|image|audio|moderation|realtime|sora|transcribe)(?:[-/]|$)/i.test(m));
  if (id === "openai") return candidates.filter(m=>/^gpt-\d/i.test(m)).sort((a,b)=>b.localeCompare(a,"en",{numeric:true}))[0] ?? candidates[0];
  if (id === "anthropic") return candidates.find(m=>/^claude-sonnet-\d/.test(m)) ?? candidates[0];
  if (id === "gemini") return candidates.find(m=>m.includes("flash")) ?? candidates[0];
  if (["huggingface","together","fireworks"].includes(id))
    return candidates.find(m=>/coder|instruct/i.test(m)) ?? candidates[0];
  return candidates[0];
}

export function isClaudeAlias(runtime: string, id: unknown) {
  return runtime === "claude" && typeof id === "string" && /^(?:best|default|opus(?:plan)?|sonnet|haiku|fable)(?:\[1m\])?$/i.test(id.trim());
}

export function modelName(id: string) {
  const claude = /^(?:anthropic\/)?claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)$/.exec(id);
  if (claude) return claude[1]![0]!.toUpperCase()+claude[1]!.slice(1)+" "+claude[2]+"."+claude[3];
  if (/^(chatgpt\/|openai\/)?gpt-\d/i.test(id))
    return id.replace(/^(chatgpt\/|openai\/)?gpt-/, "GPT-").replace(/-(astra|sol|terra|luna)$/, (_,name:string) => " " + name[0]!.toUpperCase()+name.slice(1));
  return id;
}
