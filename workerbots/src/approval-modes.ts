import type { ApprovalMode } from "./config.js";

export const approvalLabels: Record<ApprovalMode, string> = {
  ask: "Ask me",
  "auto-approve": "Approve for me",
  "bypass-approvals": "Bypass approvals",
};

export const approvalHelp: Record<ApprovalMode, string> = {
  ask: "The agent asks you before taking an action that needs approval.",
  "auto-approve": "AI reviews the agent’s tool calls and asks you when unsure.",
  "bypass-approvals": "Skip routine prompts. Fixed restrictions and owner merge approvals still apply.",
};
