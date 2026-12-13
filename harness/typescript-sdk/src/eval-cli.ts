#!/usr/bin/env node
// `openworker-eval run <cases.jsonl> --config <eval.json>`: the engine program's `eval`
// command, from the runtime this package installed. The engine does the work; this passes the
// arguments on and answers with its exit code (0 passed, 1 failed, 2 a mistake, 3 not run).
import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { resolveRuntimeExecutable } from "./runtime-package.js";

function engine(): string {
  const chosen = process.env.OPENWORKER_EXECUTABLE;
  if (chosen) {
    if (!isAbsolute(chosen)) { console.error("OPENWORKER_EXECUTABLE must be an absolute path"); process.exit(2); }
    return chosen;
  }
  try { return resolveRuntimeExecutable(); }
  catch (error) { console.error((error as Error).message); process.exit(3); }
}
const ran = spawnSync(engine(), ["eval", ...process.argv.slice(2)], { stdio: "inherit" });
if (ran.error) { console.error(`The engine could not be started: ${ran.error.message}`); process.exit(3); }
process.exit(ran.status ?? 3);
