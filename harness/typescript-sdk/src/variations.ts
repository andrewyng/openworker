import { createHash } from "node:crypto";
import type { AgentDefinition } from "./types.js";

/** Copy an embedded definition. Callbacks remain in the owner process. */
export function agentVariation(
  base: AgentDefinition,
  name: string,
  overrides: Partial<Omit<AgentDefinition, "name">> = {},
): AgentDefinition {
  if (!name.trim() || name === base.name) throw new Error("Choose a new variation name");
  const { reviewContextProvider, ...settings } = { ...base, ...overrides };
  return { ...structuredClone(settings), reviewContextProvider, name };
}

/** Integer percentages, in declared order. Use one opaque key per new conversation.
 * Retain the returned handle and session reference for retries and subsequent turns. */
export function selectVariation<T>(key: string, choices: readonly { weight: number; value: T }[]): T {
  if (
    !key ||
    choices.length < 2 ||
    choices.length > 100 ||
    choices.some((x) => !Number.isInteger(x.weight) || x.weight < 0 || x.weight > 100) ||
    choices.reduce((n, c) => n + c.weight, 0) !== 100
  )
    throw new RangeError("Supply a stable key and whole percentages totaling 100");
  const bucket =
    createHash("sha256")
      .update("ow-route-v1:" + key)
      .digest()
      .readUInt32BE(0) % 100;
  let end = 0;
  for (const choice of choices) {
    end += choice.weight;
    if (bucket < end) return choice.value;
  }
  throw new Error("Invalid routing table");
}

export interface ServerVariation {
  family: string;
  title: string;
  variation: string;
  model: string;
  prompt: string;
  description?: string;
  tools?: string[];
  skills?: string[];
  rules?: string[];
  /** Previous immutable pin for a revision. Omit for a new variation. */
  base?: string;
}
