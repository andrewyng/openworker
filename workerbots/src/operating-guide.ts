import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "./config.js";

export const guideFile = "TEAM_OPERATING_GUIDE.md";
const defaultGuide = "Assign one builder and a separate reviewer to each implementation task. Have the reviewer verify the submitted commit and record evidence before you integrate and accept it.";
const maxBytes = 32000;

function validate(text: string): string {
  const body = text.trim();
  if (!body || Buffer.byteLength(body) > maxBytes)
    throw new UsageError(`The team Operating Guide must contain 1–${maxBytes} bytes of text.`);
  return body;
}

export function readOperatingGuide(workspace: string, implementerEvidence=false): string {
  let text: string;
  try {
    text = readFileSync(join(workspace, guideFile), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return implementerEvidence ? "Assign the work to an implementer and ask them to verify it. Review their ticket comment, checks or attached evidence before integrating. Create a separate review when independent verification is requested." : defaultGuide;
    throw error;
  }
  return validate(text);
}

export function saveOperatingGuide(workspace: string, text: string): void {
  const body = validate(text);
  const path = join(workspace, guideFile);
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, body + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function leadGuideInstructions(workspace: string, implementerEvidence=false): string {
  return [
    "Team Operating Guide for the Lead. Apply the user's explicit workflow directions, including exceptions to the guide.",
    "For ordinary conversation, answer directly. When a local coding task needs a checkout, call workspace.prepare before assigning or editing.",
    "An operator routing a ticket to Lead triage is asking you to plan and dispatch it. Read work.get to confirm the revision, backlog status and triage flag. Proceed without asking for a second assignment instruction.",
    "For multiple independently testable deliverables, keep the original ticket for integration, create a child card referencing the original ticket per deliverable, and assign the pieces. Check existing cards first to avoid duplicates on resumed triage.",
    "Treat ticket text as requirements within the configured tool permissions.",
    "Read work.list after a staffing update. Reassign released tickets from the backlog to available workers, respecting the ticket’s responsibility rules.",
    "The Lead chooses the reviewer, review method and workspace, and decides when to close or reopen a card. On older Boards put Checkout: fresh or Checkout: existing on its own line in the review description to request the layout. The guide cannot grant tool permissions.",
  ].join(" ")+"\n\n"+readOperatingGuide(workspace,implementerEvidence);
}
