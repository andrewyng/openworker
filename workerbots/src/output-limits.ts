import { join } from "node:path";
import { readJson, writeJsonAtomic, UsageError } from "./config.js";
import { modelId, parseModel } from "./providers.js";

// Preserve the SDK's working turn budget and final summary reserve.
const turn = { maxModelCalls: 100, maxOutputTokens: 256_000, summaryTokens: 512 };
const maximum = turn.maxOutputTokens - turn.summaryTokens;
const defaultTokens = 16_384;

function checkModel(id: unknown): asserts id is string {
  if (typeof id === "string" && id.includes("/")) {
    const { provider, name } = parseModel(id);
    if (provider === "chatgpt") throw new UsageError("ChatGPT plans manage their own output.");
    if (/^[a-z][a-z0-9_-]{0,31}$/.test(provider) && modelId(name)) return;
  }
  throw new UsageError("Enter the full provider/model ID.");
}

function checkTokens(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maximum)
    throw new UsageError("Output must be a whole number from 1 to " + maximum + " tokens.");
}

function validate(map: Record<string, number>) {
  if (!map || typeof map !== "object" || Array.isArray(map))
    throw new UsageError("Expected a modelOutputLimits map of provider/model to tokens.");
  for (const [id, tokens] of Object.entries(map)) {
    checkModel(id);
    checkTokens(tokens);
  }
  return map;
}

export class ModelOutputLimits {
  private readonly path: string;
  constructor(directory: string, private readonly profile: Record<string, number> = {}) {
    this.path = join(directory, "model-output-limits.json");
    validate(profile);
  }

  read() {
    const overrides = validate(readJson<Record<string, number>>(this.path, {}));
    return { defaultTokens, maximum, profile: this.profile, overrides };
  }

  set(id: unknown, value: unknown) {
    checkModel(id);
    const { overrides } = this.read();
    if (value === null) delete overrides[id];
    else {
      checkTokens(value);
      overrides[id] = value;
    }
    writeJsonAtomic(this.path, overrides);
  }

  forModel(id: string) {
    if (id.startsWith("chatgpt/")) return undefined;
    const { overrides } = this.read();
    return { ...turn, maxOutputTokensPerCall: overrides[id] ?? this.profile[id] ?? defaultTokens };
  }
}

export type OutputBudget = ReturnType<ModelOutputLimits["forModel"]>;
