import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { workerEnv } from "./external-worker.js";
import { localWorkerExecutable } from "./worker-runtime.js";
import { modelId } from "./providers.js";

// Only start a local app server on an operator request. No conversation or tools.
export async function listCodexModels(source: NodeJS.ProcessEnv) {
  const executable = localWorkerExecutable("codex", source);
  if (!executable) throw Error("Codex is unavailable.");
  const child = spawn(executable, ["app-server","--listen","stdio://"], {
    cwd:homedir(), env:workerEnv("codex",source), windowsHide:true, stdio:["pipe","pipe","ignore"],
  });
  const stop = () => { child.stdin.destroy(); child.kill("SIGKILL"); };
  const timer = setTimeout(stop, 8000);
  child.stdin.on("error",stop);
  child.on("error",()=>child.stdout.destroy());
  const send = (message:object) => child.stdin.write(JSON.stringify(message)+"\n");
  let next = 1, buffer = "", pages = 0, bytes = 0;
  const models = new Set<string>();
  let preferred: string | undefined;
  try {
    send({id:next,method:"initialize",params:{clientInfo:{name:"openworker_teams",version:"1.0.0"}}});
    for await (const chunk of child.stdout.setEncoding("utf8")) {
      bytes += chunk.length;
      if (bytes > 4_000_000) break;
      buffer += chunk;
      let end;
      while ((end=buffer.indexOf("\n"))>=0) {
        const line = buffer.slice(0,end);
        buffer = buffer.slice(end+1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== next || msg.method) continue;
        if (msg.error || !msg.result) throw Error("Codex request failed.");
        let cursor;
        if (next === 1) send({method:"initialized"});
        else {
          for (const entry of msg.result.data) {
            const id = entry.model || entry.id;
            if (entry.hidden || typeof id !== "string" || !modelId(id) || id.startsWith("-")) continue;
            models.add(id);
            if (entry.isDefault) preferred = id;
          }
          cursor = msg.result.nextCursor;
          if (!cursor) return {models:[...models],preferred};
        }
        if (++pages>20) throw Error("Codex model list is too large.");
        send({id:++next,method:"model/list",params:{includeHidden:false,limit:100,cursor}});
      }
    }
    throw Error("Codex did not return a model list.");
  } finally {
    clearTimeout(timer);
    stop();
  }
}
