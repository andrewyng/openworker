export function approvalDecisionOf(
  value: unknown,
): import("./types.js").ApprovalDecision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (
    !["interaction_id", "call_id", "tool"].every((k) => typeof v[k] === "string") ||
    ![
      "reviewer",
      "human",
      "app_policy",
      "session_grant",
      "subagent_creation_grant",
      "workspace_read_grant",
      "workspace_write_grant",
      "hard_policy",
      "bypass",
    ].includes(String(v.origin)) ||
    !["allow", "deny", "unsure"].includes(String(v.verdict))
  )
    return undefined;
  const reason = typeof v.reason === "string" && [...v.reason].length <= 512 ? v.reason : undefined;
  return {
    interactionId: String(v.interaction_id),
    callId: String(v.call_id),
    tool: String(v.tool),
    origin: v.origin as import("./types.js").ApprovalDecision["origin"],
    verdict: v.verdict as import("./types.js").ApprovalDecision["verdict"],
    ...(reason !== undefined ? { reason } : {}),
  };
}
