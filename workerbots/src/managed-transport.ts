import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { UsageError } from "./config.js";
import type { OpenShellSession } from "./openshell.js";

export async function openManagedTransport(binary:string, workspace:string, env:NodeJS.ProcessEnv, url:string,
  signal:AbortSignal, target?:OpenShellSession, binaryArgs:string[]=[], native?:import("./acp.js").NativeLeadOptions & {executable:string;stateDir:string;role:"lead"|"worker"}) {
  const mxc = target?.transport === "mxc";
  if (mxc && !native) throw new UsageError("MXC requires the native ACP runtime.");
  const program = target && !mxc ? await readFile(new URL("./sandbox-worker.js",import.meta.url),"utf8") : undefined;
  const adapter = native && !mxc ? await readFile(new URL("./native-acp-agent.bundle.mjs",import.meta.url),"utf8") : undefined;
  signal.throwIfAborted();
  let launch: string | undefined;
  if (mxc && native) {
    const role = native.role;
    const identity = createHash("sha256").update(target.id + "\0" + workspace + "\0" + role).digest("hex").slice(0,20);
    const shell = ["coding.process_start","coding.process_status","coding.process_stop"];
    const tools = role === "lead" ? ["coding.read_file", ...shell] : [
      "coding.read_file","coding.list_files","coding.write_file","coding.edit_file","coding.apply_patch", ...shell,
    ];
    const reviewer = native.reviewer ?? native.model;
    if (native.approvalMode === "auto-approve" && reviewer.provider !== native.provider.id)
      throw new UsageError("Use the worker's gateway provider for its MXC reviewer.");
    const approvals = native.approvalMode === "auto-approve"
      ? {mode:"auto",tools:{connection:reviewer.provider,model:reviewer.name}}
      : native.approvalMode === "bypass-approvals" ? {mode:"never"} : {
        mode:"only", tools:tools.filter(t=>!["coding.read_file","coding.list_files","coding.process_status"].includes(t)),
      };
    const config = {
      board: true, grant_root: target.workspace, workspace,
      state_dir: win32.join(target.workspace,".ow-state-" + identity),
      provider: {name:native.provider.id,api:native.provider.api,base_url:native.provider.baseUrl,
        key_env:native.keyless ? undefined : native.provider.keyEnv},
      agent: {id:"board-" + role,limits:native.limits,instructions:"You are the OpenWorker " + role + ". Follow the assigned Board procedure.",
        model:{connection:native.model.provider,model:native.model.name},tools,approvals,
        builtin_tools:{askUser:false,readHistory:true}, never_allow_read_write_outside_workspace:true},
    };
    launch = "launch=" + Buffer.from(JSON.stringify(config)).toString("base64url");
  }
  const args = mxc ? [
    "--gateway",target.gateway,"--workspace",target.gatewayWorkspace,"sandbox","exec",target.name,"--no-tty",
    "--workdir",workspace,"--",target.executable,"acp","--inside-mxc",launch!,
  ] : target ? ["--gateway",target.gateway,"--workspace",target.gatewayWorkspace,"sandbox","exec",
    "--no-tty",target.name,"--","node","--input-type=module","-e",program!] : binaryArgs;
  const child = spawn(target ? "openshell" : binary,args,{
    cwd:target ? undefined : workspace, env:target ? process.env : env,
    detached:process.platform!=="win32",stdio:["pipe","pipe","pipe"],
  });
  child.stderr.resume();
  child.stdin.on("error",()=>{});
  function kill(sig:NodeJS.Signals) {
    if (!child.pid) return;
    try { if (process.platform==="win32") child.kill(sig); else process.kill(-child.pid,sig); }
    catch { /* The child already exited. */ }
  }
  function close() {
    child.stdin.end();
    if (child.exitCode!==null || child.signalCode) return;
    // Give cancellation and EOF time to reach the peer before forcing shutdown.
    const term=setTimeout(()=>kill("SIGTERM"),250).unref();
    const force=setTimeout(()=>kill("SIGKILL"),1750).unref();
    child.once("close",()=>{clearTimeout(term);clearTimeout(force);});
  }
  if (!target || mxc) return {child,stdin:child.stdin,stdout:child.stdout,url,close};
  const stdin = new PassThrough(), stdout = new PassThrough();
  const send = (frame:unknown) => child.stdin.write(JSON.stringify(frame)+"\n");
  createInterface({input:stdin}).on("line",line=>send({kind:"acp",line}));
  const stream = createInterface({input:child.stdout});
  try {
    const remoteUrl=await new Promise<string>((resolve,reject)=>{
      const setup=AbortSignal.any([signal,AbortSignal.timeout(30000)]);
      const cancel=()=>reject(new UsageError("The OpenShell adapter bridge did not start."));
      setup.addEventListener("abort",cancel,{once:true});
      child.once("error",cancel);
      child.once("close",()=>{cancel();stdout.end();});
      stream.on("line",line=>{
        let frame;
        try { frame=JSON.parse(line); } catch { close();cancel();return; }
        if (frame.kind==="ready" && /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36}$/.test(frame.url)) {
          setup.removeEventListener("abort",cancel);
          send({kind:"start",interactive:true,cwd:workspace,runtime:binary,args:binaryArgs,adapter,native,
            env:env.CODEX_CONFIG?{CODEX_CONFIG:env.CODEX_CONFIG}:{}});
          resolve(frame.url);
        } else if(frame.kind==="event" && typeof frame.line==="string") {
          stdout.write(frame.line+"\n");
        } else if(frame.kind==="rpc" && typeof frame.id==="string") {
          void fetch(url,{method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},
            body:JSON.stringify(frame.body),signal}).then(async response=>{
              send({kind:"reply",id:frame.id,status:response.status,body:await response.text()});
            }).catch(()=>send({kind:"reply",id:frame.id,status:503,body:""}));
        }
      });
    });
    return {child,stdin,stdout,url:remoteUrl,close};
  } catch(error) {close();throw error;}
}
