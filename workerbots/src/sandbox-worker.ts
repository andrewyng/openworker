// Runs as a standalone Node program inside the assigned OpenShell sandbox.
// Only assignment-scoped MCP requests cross the SSH stream.
import { mkdtempSync,writeFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";

const path = "/" + randomUUID();
const pending = new Map<string, ServerResponse>();
const send = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + "\n");
const server = createServer(async (request, response) => {
  if (request.url !== path || request.method !== "POST") { response.writeHead(404).end(); return; }
  if (pending.size >= 16) { response.writeHead(429).end(); return; }
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 32768) { response.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const id = randomUUID();
    pending.set(id, response);
    response.on("close", () => pending.delete(id));
    send({ kind: "rpc", id, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
  } catch { response.writeHead(400).end(); }
});
let child: ChildProcess | undefined;
let adapterDirectory:string|undefined;
function finish(code: number) {
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
  }
  if(adapterDirectory)rmSync(adapterDirectory,{recursive:true,force:true});
  process.exit(code);
}
process.on("SIGTERM", () => finish(130));
const input = createInterface({ input: process.stdin });
input.on("close", () => finish(130));
input.on("line", line => {
  const frame = JSON.parse(line);
  if (frame.kind === "start" && !child) {
    const env = { ...process.env, ...frame.env };
    if (frame.runtime === "opencode" && process.env.OPENCODE_CONFIG_CONTENT) {
      const configured = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
      const assigned = JSON.parse(frame.env.OPENCODE_CONFIG_CONTENT);
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...configured, mcp: { ...configured.mcp, ...assigned.mcp } });
    }
    let args=frame.args;
    if(frame.adapter && frame.runtime==="node" && frame.native){
      adapterDirectory=mkdtempSync(join(tmpdir(),"ow-native-acp-"));
      const module=join(adapterDirectory,"agent.mjs");
      writeFileSync(module,frame.adapter,{mode:0o600});
      args=[module,JSON.stringify(frame.native)];
    }
    child = spawn(frame.runtime, args, { cwd: frame.cwd, env,
      detached: true, stdio: [frame.interactive ? "pipe" : "ignore", "pipe", "pipe"] });
    child.stdin?.on("error",()=>{});
    createInterface({ input: child.stdout! }).on("line", line => send({ kind: "event", line }));
    child.stderr!.pipe(process.stderr);
    child.once("error", () => finish(127));
    child.once("close", code => finish(code ?? 1));
  } else if (frame.kind === "acp" && typeof frame.line === "string") {
    child?.stdin?.write(frame.line+"\n");
  } else if (frame.kind === "reply") {
    const response = pending.get(frame.id);
    if (response) response.writeHead(frame.status, { "Content-Type": "application/json" }).end(frame.body);
  }
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") send({ kind: "ready", url: `http://127.0.0.1:${address.port}${path}` });
});
