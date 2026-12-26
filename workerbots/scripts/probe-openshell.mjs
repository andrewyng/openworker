#!/usr/bin/env node
// Check whether a running sandbox carries Harness JSON-RPC over non-PTY exec.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { createInterface } from "node:readline";

const [sandbox, executable, stateDir, sshConfig] = process.argv.slice(2);
if (!sandbox || ![executable, stateDir].every((path) => path && posix.isAbsolute(path))) {
  console.error("Usage: node probe-openshell.mjs SANDBOX ABS_SANDBOX_RUNTIME FRESH_ABS_SANDBOX_STATE [SSH_CONFIG]");
  process.exit(2);
}

const config = {
  state_dir: stateDir,
  runner: executable,
  coworkers: [],
  sandbox: "off",
};
const remote = [executable, "harness-stdio", JSON.stringify(config)];
const execArgs = [
  "sandbox", "exec", "--name", sandbox, "--no-tty", "--no-login-shell", "--timeout", "25", "--",
  ...remote,
];
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const sshTarget = sshConfig ? /^Host\s+(\S+)/m.exec(readFileSync(sshConfig, "utf8"))?.[1] : undefined;
if (sshConfig && !sshTarget) throw new Error("Expected an OpenShell SSH config with a Host entry.");
const child = sshTarget
  ? spawn("ssh", ["-F", sshConfig, "-T", "-o", "BatchMode=yes", "--", sshTarget, remote.map(quote).join(" ")],
      { stdio: ["pipe", "pipe", "inherit"] })
  : spawn("openshell", execArgs, { stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: child.stdout });
const closed = new Promise((resolve) => {
  child.once("error", (error) => resolve({ error }));
  child.once("exit", (code) => resolve({ code }));
});
const deadline = setTimeout(() => child.kill(), 30_000);

try {
  child.stdin.on("error", () => {});
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize", params: { protocol_version: "0.1" },
  }) + "\n");
  let initialized = false;
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.id !== 1) continue;
    if (frame.result?.protocol_version !== "0.1")
      throw new Error("The sandbox runner rejected initialization.");
    initialized = true;
    child.stdin.end();
    break;
  }
  const { code, error } = await closed;
  if (error) throw error;
  if (!initialized || code !== 0)
    throw new Error("OpenShell did not deliver initialization before stdin closed, or the runner failed to exit cleanly.");
  console.log("Harness initialization streamed before stdin closed. The remote runner exited cleanly.");
} catch (error) {
  child.stdin.end();
  child.kill();
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
}
