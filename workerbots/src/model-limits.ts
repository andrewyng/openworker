import { UsageError } from "./config.js";

export type ModelLimits = {
  contextWindow:number;
  compactAtPercent:number;
}

export function parseLimits(value:unknown):ModelLimits | undefined {
  if(value==null)return undefined;
  const {contextWindow,compactAtPercent}=value as ModelLimits;
  if(!Number.isSafeInteger(contextWindow) || contextWindow<1024 || contextWindow>2000000 ||
    !Number.isInteger(compactAtPercent) || compactAtPercent<10 || compactAtPercent>90)
    throw new UsageError("Choose 1,024–2,000,000 tokens and a compaction threshold of 10–90%.");
  return {contextWindow,compactAtPercent};
}

export function codexLimits(limits?:ModelLimits):Record<string,number>{
  return limits?{model_context_window:limits.contextWindow,model_auto_compact_token_limit:Math.floor(limits.contextWindow*limits.compactAtPercent/100)}:{};
}
