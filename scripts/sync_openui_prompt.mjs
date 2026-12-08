/**
 * Generate coworker/generative_ui_prompt.txt from the locally built vendor/weopenui
 * openuiChatLibrary so the Python backend always stays in sync with the React Renderer.
 *
 * Configured for Hybrid Mode: Markdown for everyday prose/code/artifact links, and
 * fenced ```openui code blocks whenever an interactive visual UI screen fits best.
 *
 * Usage: node scripts/sync_openui_prompt.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const genuiLibUrl = pathToFileURL(
  path.join(root, "vendor/weopenui/packages/react-ui/dist/genui-lib/index.mjs"),
).href;
const promptOptsUrl = pathToFileURL(
  path.join(root, "vendor/weopenui/packages/react-ui/dist/genui-lib/prompt-options/index.mjs"),
).href;

const { openuiChatLibrary } = await import(genuiLibUrl);
const { openuiChatPromptOptions } = await import(promptOptsUrl);

const hybridPreamble =
  "When you emit a fenced ```openui code block, the code INSIDE that block must be valid openui-lang — no markdown, no comments, and no explanations inside the fence. Outside the fence, you may write normal Markdown.";

// Keep the prompt concise and high-signal (two representative examples: data/chart + interactive form).
const selectedExamples = (openuiChatPromptOptions.examples || []).slice(0, 2);

const prompt = openuiChatLibrary.prompt({
  ...openuiChatPromptOptions,
  preamble: hybridPreamble,
  examples: selectedExamples,
});

const outPath = path.join(root, "coworker/generative_ui_prompt.txt");
fs.writeFileSync(outPath, prompt.trim() + "\n", "utf8");
console.log(`Wrote ${outPath} (${prompt.length} chars)`);
