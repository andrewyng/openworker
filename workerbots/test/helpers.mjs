import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const CLI = join(here, "..", "dist", "main.js");
/** A runtime built with test-support, the same one the SDK's own tests use. */
export const HOST = process.env.OW_TS_TEST_HOST;
export const skipWithoutHost = HOST ? false : "Set OW_TS_TEST_HOST to an sdk-test-host built with test-support";

/** A message the scripted model turns into these tool calls, in order. */
export const plan = (steps) => "TEST_RESOURCE_GRANTS " + JSON.stringify(steps);
export const call = (name, args) => ({ name, arguments: args });
export const shell = (command) => call("coding__run_shell", { command, yield_ms: 10000 });

/** A temporary project folder and CLI home, with the scripted runtime selected. */
export async function sandbox(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ow-cli-")));
  const work = join(root, "work");
  const home = join(root, "home");
  await mkdir(work);
  await mkdir(home);
  t.after(() => rm(root, { recursive: true, force: true }));
  const windows = Object.fromEntries(["SystemRoot", "WINDIR", "SystemDrive", "USERPROFILE", "TEMP", "TMP"]
    .filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
  const env = {
    ...windows,
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    OPENWORKER_CLI_HOME: home,
    OPENWORKER_EXECUTABLE: HOST,
    OPENWORKER_CLI_SCRIPTED: "1",
    ANTHROPIC_API_KEY: "test-not-a-real-key",
    NO_COLOR: "1",
  };
  return { root, work, home, env };
}

/** Run the CLI as a person's shell would. Resolves with what it printed and its exit code. */
export function cli(args, { cwd, env, input, onStdout, onStderr } = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    stdout += d;
    onStdout?.(stdout, child);
  });
  child.stderr.on("data", (d) => {
    stderr += d;
    onStderr?.(stderr, child);
  });
  if (input !== undefined) child.stdin.end(input);
  const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })));
  return Object.assign(done, { child });
}

export const jsonLines = (text) => text.split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** Operator controls for a fixture whose stdout is a pipe. */
export function privateBoard(output) {
  if (output.includes("#write=")) throw new Error("Operator credential in redirected output");
  const path = [...output.matchAll(/^Private operator link saved in (.+)$/gm)].at(-1)?.[1];
  if (!path) return;
  const url = new URL(JSON.parse(readFileSync(path,"utf8")).operator);
  const key = new URLSearchParams(url.hash.slice(1)).get("write");
  if (!key) throw new Error("Missing operator credential");
  url.hash = "";
  return {base:url.href, key, url:url.href + "#write=" + key};
}

export async function until(check, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}
