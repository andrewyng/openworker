import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { WorkerAssignment } from "./work-board.js";

type Sandbox = NonNullable<WorkerAssignment["sandbox"]>;
type Status = "connecting" | "listening" | "interrupted";
type Denial = { at: number; action: string; subject: string; reason?: string };
export type TicketWatch = {
  enabled: boolean; started: number; status: Status | "waiting" | "stopped"; gap?: number;
  saveFailed?: boolean;
  events: (Denial & { attempt: string; sandbox: string; count: number })[];
};
type Listener = { status(value: Status): void; event(value: Denial): void };

// Only retain structured supervisor decisions. Application output, HTTP paths,
// arguments, credentials and arbitrary diagnostic text do not belong on tickets.
export function parseDenial(line: string): Denial | undefined {
  const match = /^\[(\d{9,12}\.\d+)\]\s+\[sandbox\]\s+\[OCSF\s*\]\s+\[ocsf\]\s+([A-Z0-9_:]+)\s+\[\w+\]\s+(?:DENIED|BLOCKED)\b(.*)$/.exec(line);
  if (!match) return;
  const [,stamp,action,body] = match;
  const reason = /\[reason:([a-zA-Z0-9_-]{1,100})\]/.exec(body!)?.[1];
  const endpoint = /^\s*(?:(\/[\w./+-]+)\(\d+\)\s+->\s+)?([\w.:[\]-]{1,255})(?=\s|$)/.exec(body!);
  let subject = "";
  if (action!.startsWith("HTTP:")) {
    const url = /^\s*[A-Z]+ (https?:\/\/\S+)/.exec(body!);
    if (url) {
      try { subject = new URL(url[1]!).host; } catch { /* Omit malformed request targets. */ }
    }
  } else if (action!.startsWith("NET:") && endpoint) {
    subject = [endpoint[1]?.split("/").pop(), endpoint[2]].filter(Boolean).join(" → ");
  }
  return {at: Math.round(Number(stamp)*1000), action: action!, subject, reason};
}

const exec = promisify(execFile);
const streams = new Map<string, { listeners: Set<Listener>; status: Status; stop(): void }>();
function subscribe(target: Sandbox, listener: Listener): () => void {
  const key = JSON.stringify([target.gateway, target.gatewayWorkspace, target.id]);
  let stream = streams.get(key);
  if (!stream) {
    const listeners = new Set<Listener>();
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry = 1000;
    const shared = {listeners, status: "connecting" as Status, stop() { clearTimeout(timer); abort.abort(); }};
    streams.set(key, shared);
    const status = (value: Status) => {
      shared.status = value;
      for (const sub of listeners) sub.status(value);
    };
    const connect = async () => {
      const flags = ["--gateway",target.gateway,"--workspace",target.gatewayWorkspace];
      try {
        const {stdout} = await exec("openshell",[...flags,"sandbox","get",target.name,"-o","json"],
          {timeout:10000,maxBuffer:512_000,signal:abort.signal});
        if (JSON.parse(stdout).id !== target.id) throw Error("Sandbox identity changed");
        if (abort.signal.aborted) return;
        const child = spawn("openshell",[...flags,"logs",target.name,"--source","sandbox","--tail","-n","0","--color","never"],
          {stdio:["ignore","pipe","ignore"],signal:abort.signal});
        const lines = createInterface({input:child.stdout});
        lines.on("line", line => {
          if (abort.signal.aborted) return;
          const event = parseDenial(line);
          if (event) for (const sub of listeners) sub.event(event);
        });
        await new Promise<void>((resolve,reject) => {
          child.once("error", reject);
          child.once("spawn", () => status("listening"));
          child.once("close", () => { lines.close(); resolve(); });
        });
      } catch { /* The UI records gaps. Retry only while this sandbox is watched. */ }
      if (abort.signal.aborted) return;
      status("interrupted");
      timer = setTimeout(connect,retry);
      retry = Math.min(retry*2,30000);
    };
    void connect();
    stream = shared;
  }
  stream.listeners.add(listener);
  listener.status(stream.status);
  return () => {
    stream.listeners.delete(listener);
    if (!stream.listeners.size) { stream.stop(); streams.delete(key); }
  };
}

export class DenialWatches {
  private active = new Map<string,{key:string;stop():void}>();
  private dirty = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(readonly tickets: Record<string,TicketWatch>, private save:(card:string,watch:TicketWatch)=>void) {
    for (const watch of Object.values(tickets)) if (watch.enabled) {
      watch.gap = Date.now();
      watch.status = "waiting";
    }
  }

  toggle(card:string, enabled:boolean) {
    const old = this.tickets[card];
    if (!!old?.enabled === enabled) return;
    const watch: TicketWatch = {started:Date.now(),events:[],...old,enabled,status:enabled ? "waiting" : "stopped"};
    if (enabled) { watch.started = Date.now(); delete watch.gap; }
    this.save(card,watch);
    this.tickets[card] = watch;
  }

  sync(card:string, terminal:boolean, assignment?:WorkerAssignment) {
    if (terminal) this.toggle(card,false);
    const watch = this.tickets[card];
    if (!watch) return;
    const target = watch.enabled && assignment?.sandbox;
    const key = target && JSON.stringify([assignment.ref,target.gateway,target.gatewayWorkspace,target.id]);
    const previous = this.active.get(card);
    if (previous && previous.key === key) return;
    previous?.stop();
    this.active.delete(card);
    if (!target || !assignment || !key) {
      if (watch.enabled) watch.status="waiting";
      return;
    }
    const since = Date.now();
    const stop = subscribe(target,{
      status:value => {
        watch.status=value;
        if (value==="interrupted") { watch.gap=Date.now(); this.changed(card); }
      },
      event:event => {
        if (event.at < since) return;
        const last=watch.events.at(-1);
        if (last && last.at>=since && last.attempt===assignment.ref && last.sandbox===target.name && last.action===event.action &&
          last.subject===event.subject && last.reason===event.reason && event.at >= last.at && event.at-last.at < 60000) {
          last.count++;
          last.at=event.at;
        } else {
          watch.events.push({...event,attempt:assignment.ref,sandbox:target.name,count:1});
          if(watch.events.length>50)watch.events.shift();
        }
        this.changed(card);
      }
    });
    this.active.set(card,{key,stop});
  }

  private changed(card:string) {
    this.dirty.add(card);
    this.timer ??= setTimeout(()=>this.flush(),1000);
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer=undefined;
    for(const card of this.dirty) {
      const watch = this.tickets[card]!;
      try {
        delete watch.saveFailed;
        this.save(card,watch);
        this.dirty.delete(card);
      } catch { watch.saveFailed=true; }
    }
  }

  close() {
    for(const subscription of this.active.values())subscription.stop();
    this.active.clear();
    this.flush();
  }
}
