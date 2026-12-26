import { createInterface } from "node:readline";
import WebSocket from "ws";
import type { Json } from "@openworkerai/harness-sdk";
import { UsageError } from "./config.js";
import { openManagedTransport } from "./managed-transport.js";
import type { OpenShellSession } from "./openshell.js";

type Fields = Record<string,Json>;
type Connection = {
  boardUrl: string;
  write(message:Fields): void;
  listen(line:(text:string)=>void, disconnected:()=>void): void;
  close(): void;
};

export async function connectCodex(workspace:string, env:NodeJS.ProcessEnv, url:string,
  signal:AbortSignal, target?:OpenShellSession):Promise<Connection> {
  signal.throwIfAborted();
  if (!target?.appServerUrl) {
    const transport=await openManagedTransport("codex",workspace,env,url,signal,target,
      ["app-server","--listen","stdio://","--disable","shell_tool","--disable","multi_agent","--disable","apps","--disable","plugins"]);
    const lines=createInterface({input:transport.stdout});
    return {
      boardUrl:transport.url,
      write:message=>{transport.stdin.write(JSON.stringify(message)+"\n");},
      listen(line,disconnected){
        lines.on("line",line);
        transport.child.once("error",disconnected);
        transport.child.once("close",disconnected);
        transport.stdin.on("error",disconnected);
      },
      close(){lines.close();transport.close();},
    };
  }
  // Route by the OpenShell virtual Host, but only dial the operator's loopback gateway.
  const service=new URL(target.appServerUrl);
  if (!["ws:","wss:"].includes(service.protocol) || service.username || service.password ||
      service.hostname!==target.gatewayWorkspace+"--"+target.name+".openshell.localhost" ||
      service.pathname!=="/" || service.search || service.hash) throw new UsageError("Invalid sandbox app-server endpoint.");
  const loopback=new URL(service);
  loopback.hostname="127.0.0.1";
  const options={headers:{Host:service.host},servername:service.hostname,
    handshakeTimeout:10000,perMessageDeflate:false,maxPayload:8*1024*1024};
  const socket=new WebSocket(loopback,options);
  const aborted=()=>socket.terminate();
  signal.addEventListener("abort",aborted,{once:true});
  socket.once("close",()=>signal.removeEventListener("abort",aborted));
  await new Promise<void>((resolve,reject)=>{
    socket.once("open",()=>{signal.removeEventListener("abort",aborted);resolve();});
    socket.on("error",()=>reject(new UsageError("Could not connect to the local OpenShell Codex service.")));
  });
  return {
    boardUrl:url,
    write:message=>{if (socket.readyState===WebSocket.OPEN) socket.send(JSON.stringify(message));},
    listen(line,disconnected){socket.on("message",data=>line(data.toString()));socket.once("close",disconnected);},
    close(){socket.close();},
  };
}

/** The Board endpoint and its authority stay on the host. Only the scoped tool schema and results cross the socket. */
export async function boardRpc(url:string,method:string,params:Fields,id:string,signal:AbortSignal) {
  const response=await fetch(url,{method:"POST",redirect:"error",signal,headers:{"content-type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id,method,params})});
  if (!response.ok) throw new UsageError("The assignment Board service is unavailable.");
  const message=await response.json() as {result?:Fields;error?:unknown};
  if (!message.result || message.error) throw new UsageError("The Board rejected this assignment request.");
  return message.result;
}
