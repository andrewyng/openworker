const labels = {
  contains: "Contains text",
  equals: "Exact match",
  tool_call: "Tool call",
  strict_sequence: "Strict tool sequence",
};

export const checkLabel = ({ comparison }) => labels[comparison] ?? "Unknown check";
export const checkExpected = ({ expected, before_reply }) =>
  typeof expected === "string" ? expected
    : [before_reply ? "Complete before the final reply" : "", ...[expected].flat().map(toolLine)]
        .filter(Boolean).join("\n");

const toolLine = ({ tool, arguments: args }) =>
  tool + (args && Object.keys(args).length ? " " + JSON.stringify(args) : "");

export function checkFields(textLabel = "Expected response", { textOnly = false } = {}) {
  return `<div class="ev-capture" data-check-fields>
    <label>Check<select name="comparison" aria-label="Check">${Object.entries(labels).filter(([value]) => !textOnly || ["contains", "equals"].includes(value)).map(([value,label]) =>
      `<option value="${value}">${label}</option>`).join("")}</select></label>
    <div data-check-mode="text">
      <label>${textLabel}<textarea name="expected" rows="3" maxlength="4000" required></textarea></label>
    </div>
    <div class="ev-capture" data-check-mode="tool_call" hidden>
      <label>Tool name<input name="tool_name" placeholder="support.load_document" maxlength="80" disabled required></label>
      <label>Expected argument fields <span class="ev-muted">(optional)</span><textarea name="tool_arguments" rows="2" maxlength="5000" placeholder='{"documentId":"refund-policy"}' disabled></textarea></label>
      <label class="ev-check"><input name="before_reply" type="checkbox" disabled> Complete before the final reply</label>
    </div>
    <div data-check-mode="strict_sequence" hidden>
      <label>Ordered tool calls<textarea name="tool_sequence" rows="4" maxlength="12000" placeholder="support.load_document&#10;support.open_ticket" disabled required></textarea></label>
      <p class="ev-muted">One tool per line. Add a JSON object after a tool name to match argument fields. Extra calls fail the check.</p>
    </div>
  </div>`;
}

function argumentsObject(text) {
  if (!text.trim()) return undefined;
  let args;
  try {
    args = JSON.parse(text);
  } catch {
    throw Error("Expected argument fields must be a JSON object.");
  }
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.values(args).some(value => value !== null && typeof value === "object")) {
    throw Error("Use a JSON object with text, number, boolean, or null argument values.");
  }
  return args;
}

function expectedTool(tool, text) {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(tool)) throw Error("Enter a valid tool name.");
  const args = argumentsObject(text);
  return args && Object.keys(args).length ? { tool, arguments: args } : { tool };
}

export function readCheck(data) {
  const comparison = data.get("comparison");
  if (comparison === "tool_call") {
    return {
      comparison,
      expected: expectedTool(data.get("tool_name").trim(), data.get("tool_arguments")),
      ...(data.has("before_reply") ? { before_reply: true } : {}),
    };
  }
  if (comparison === "strict_sequence") {
    const lines = data.get("tool_sequence").trim().split(/\r?\n/).filter(line => line.trim());
    if (!lines.length || lines.length > 20) throw Error("Enter between one and 20 ordered tool calls.");
    const expected = lines.map((line) => {
      const [tool] = line.trim().split(/\s+/, 1);
      return expectedTool(tool, line.trim().slice(tool.length));
    });
    return { comparison, expected };
  }
  return { comparison, expected: data.get("expected") };
}

export function bindCheckFields(form, original) {
  const fields = form.querySelector("[data-check-fields]");
  const { comparison, expected, tool_name, tool_arguments, before_reply, tool_sequence } = form.elements;
  let enabled = true;
  function render() {
    const mode = ["contains","equals"].includes(comparison.value) ? "text" : comparison.value;
    comparison.disabled = !enabled;
    for (const field of fields.querySelectorAll("[data-check-mode]")) {
      field.hidden = field.dataset.checkMode !== mode;
      for (const input of field.querySelectorAll("input,textarea")) input.disabled = !enabled || field.hidden;
    }
  }
  if (original) {
    comparison.value = original.comparison;
    if (typeof original.expected === "string") expected.value = original.expected;
    else if (original.comparison === "tool_call") {
      tool_name.value = original.expected.tool;
      tool_arguments.value = original.expected.arguments ? JSON.stringify(original.expected.arguments) : "";
      before_reply.checked = original.before_reply ?? false;
    } else if (original.comparison === "strict_sequence") {
      tool_sequence.value = original.expected.map(toolLine).join("\n");
    }
  }
  comparison.addEventListener("change", render);
  render();
  return (active) => {
    enabled = active;
    render();
  };
}
