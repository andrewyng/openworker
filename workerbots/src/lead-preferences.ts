export const verificationChoices = [
  "Let the Lead decide — Request independent verification when the complexity or risk warrants it.",
  "Always use an independent Verifier — Verify every implementation independently before integration.",
  "Use Implementer verification — Have the Lead review the Implementer’s checks.",
] as const;

export const leadPreferenceFields = [
  {
    id: "requirements",
    label: "Requirements",
    key: "requirements",
    starter: "Ask when a decision would materially change the outcome.",
    presets: ["Ask me only when you’re blocked.", "Ask me before making decisions that would change the outcome."],
    example: "Ask me before deciding whether the app needs accounts or can run locally.",
  },
  {
    id: "plan",
    label: "Plan",
    key: "planning",
    starter: "Share a short plan before starting larger tasks.",
    presets: ["Show me a short plan for larger tasks.", "Show me a plan for larger tasks and wait for my approval before starting."],
    example: "For a task involving multiple workers, show me the split and wait for my approval in chat.",
  },
  {
    id: "spec",
    label: "Spec",
    key: "specification",
    starter: "",
    presets: ["Write a spec when the requirements are unclear.", "Agree on a spec with me before starting larger tasks."],
    example: "For a new feature, write down what it must do and how we’ll verify it.",
  },
  {
    id: "mocks",
    label: "UX and mocks",
    key: "ux",
    starter: "Show a mock before building a new screen or substantially changing an existing one.",
    presets: ["Show me a mock for significant UI changes.", "Wait for my approval on an HTML mock before building new screens or redesigning existing ones."],
    example: "Show me a clickable mock for changes to Settings. For small copy edits, go ahead.",
  },
  {
    id: "tests",
    label: "Tests",
    key: "testing",
    starter: "Run the relevant checks and summarize the results.",
    presets: ["Run the relevant existing checks.", "Add or update tests for changed behavior and report the results."],
    example: "Run the browser smoke test for Board changes and tell me which flows you checked.",
  },
  {
    id: "review",
    label: "PR review",
    key: "review",
    starter: "",
    presets: ["Have another agent review the PR before merge.", "Have another agent review the PR, then wait for my approval before merge."],
    example: "Summarize the reviewer’s findings and ask me before merging.",
  },
] as const;

export const leadPreferenceChoices = ["first", "second", "custom"] as const;
export const leadPreferenceMaxLength = 1500;
type Field = typeof leadPreferenceFields[number]["id"];
type Preference = { enabled: boolean; choice: typeof leadPreferenceChoices[number]; custom: string };
export type LeadPreferences = Record<Field, Preference>;
export type SavedLeadPreferences = { revision: number; preferences: LeadPreferences };

export function defaultLeadPreferences(): SavedLeadPreferences {
  const preferences = Object.fromEntries(leadPreferenceFields.map(({ id }) =>
    [id, { enabled: false, choice: "first", custom: "" }])) as LeadPreferences;
  return { revision: 0, preferences };
}

export function validLeadPreferences(value: unknown): value is LeadPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== leadPreferenceFields.length)
    return false;
  const preferences = value as Partial<Record<Field, Partial<Preference>>>;
  return leadPreferenceFields.every(({ id }) => {
    if (!Object.hasOwn(preferences, id)) return false;
    const preference = preferences[id];
    return preference && typeof preference === "object" && Object.keys(preference).length === 3 &&
      typeof preference.enabled === "boolean" && preference.choice !== undefined && leadPreferenceChoices.includes(preference.choice) &&
      typeof preference.custom === "string" && preference.custom.length <= leadPreferenceMaxLength &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(preference.custom) &&
      (!preference.enabled || preference.choice !== "custom" || !!preference.custom.trim());
  });
}

export function leadPreferenceSections(preferences: LeadPreferences) {
  return leadPreferenceFields.flatMap(({ id, label, presets }) => {
    const { enabled, choice, custom } = preferences[id];
    if (!enabled) return [];
    const body = choice === "custom" ? custom : presets[choice === "first" ? 0 : 1];
    return body.trim() ? [{ heading: label, body }] : [];
  });
}

export function formatLeadPreferences(preferences: LeadPreferences): string {
  return leadPreferenceSections(preferences).map(({ heading, body }) => "### " + heading + "\n\n" + body).join("\n\n");
}
