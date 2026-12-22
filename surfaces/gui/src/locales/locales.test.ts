import { describe, expect, it } from "vitest";
import en from "./en.json";
import zh from "./zh.json";
import vi from "./vi.json";

// OPE-136 test plan #23: every UI string must exist in BOTH locales, or the Chinese
// UI silently falls back to English one key at a time. Flattens both trees and
// compares the full key sets — additions to one file without the other fail here,
// not in production.
function flatten(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      keys.push(...flatten(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

// i18next pluralization: English declares `_one`/`_other` pairs; Chinese has no
// singular category, so it legitimately carries only `_other`. Compare base keys —
// a missing plural VARIANT is correct per-language grammar, a missing base key is
// a real gap.
function baseKeys(keys: string[]): string[] {
  return [...new Set(keys.map((k) => k.replace(/_(zero|one|two|few|many|other)$/, "")))].sort();
}

describe("locale completeness", () => {
  // Chinese and Vietnamese both have a single plural category (`_other` only).
  it.each([
    ["zh", zh],
    ["vi", vi],
  ] as const)("en.json and %s.json declare the same key set", (lang, other) => {
    const enKeys = baseKeys(flatten(en as Record<string, unknown>));
    const otherKeys = baseKeys(flatten(other as Record<string, unknown>));
    const missingInOther = enKeys.filter((k) => !otherKeys.includes(k));
    const missingInEn = otherKeys.filter((k) => !enKeys.includes(k));
    expect(missingInOther, `keys missing in ${lang}.json: ${missingInOther.join(", ")}`).toEqual([]);
    expect(missingInEn, `keys missing in en.json: ${missingInEn.join(", ")}`).toEqual([]);
  });
});
