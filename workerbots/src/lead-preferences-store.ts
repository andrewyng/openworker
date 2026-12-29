import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { lockSync } from "proper-lockfile";
import { UsageError, writeJsonAtomic } from "./config.js";
import { defaultLeadPreferences, validLeadPreferences, type SavedLeadPreferences } from "./lead-preferences.js";

export function loadLeadPreferences(path: string): SavedLeadPreferences {
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as SavedLeadPreferences;
    if (saved && Number.isSafeInteger(saved.revision) && saved.revision >= 0 && validLeadPreferences(saved.preferences)) return saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultLeadPreferences();
  }
  throw new UsageError("Cannot read the workspace Lead preferences.");
}

export function saveLeadPreferences(path: string, args: Record<string, unknown>) {
  if (!validLeadPreferences(args.preferences) || typeof args.revision !== "number" || !Number.isSafeInteger(args.revision))
    return { status: 400, body: { error: "Check that each enabled custom preference has an instruction." } };
  let unlock: () => void;
  try {
    unlock = lockSync(dirname(path), { lockfilePath: path + ".lock" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOCKED")
      return { status: 409, body: { error: "Lead preferences are being saved in another window." } };
    throw error;
  }
  try {
    const current = loadLeadPreferences(path);
    if (current.revision !== args.revision)
      return { status: 409, body: { error: "Lead preferences changed in another window." } };
    const updated = { revision: current.revision + 1, preferences: args.preferences };
    writeJsonAtomic(path, updated);
    return { status: 200, body: updated };
  } finally {
    unlock();
  }
}
