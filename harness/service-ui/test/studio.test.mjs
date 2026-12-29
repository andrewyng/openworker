import test from "node:test";
import assert from "node:assert/strict";
import { toolDetails } from "../public/agent-studio.js";
test("two calls to one tool keep their own arguments, result and finding", () => {
  const started = (id) => ({
    turn_id: "turn",
    type: "tool_started",
    data: { call_id: id, name: "read_file", arguments: { path: id } },
  });
  const finished = (id) => ({
    turn_id: "turn",
    type: "tool_finished",
    data: {
      call_id: id,
      name: "read_file",
      result: id + " result",
      executed: true,
    },
  });
  const html = toolDetails(
    [
      started("first"),
      started("second"),
      finished("second"),
      finished("first"),
    ],
    "turn",
    [
      { call_id: "second", hit: true },
      { call_id: null, hit: true },
    ],
  );
  const [first, second] = html.split("</details>");
  assert(!first.includes("Guardrail hit"));
  assert(first.includes("first result"));
  assert(second.includes("Guardrail hit"));
  assert(second.includes("second result"));
});
