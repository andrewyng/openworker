import type { TicketArtifact } from "./ticket-artifacts.js";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { openSync, closeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Harness, MailroomMessage, RunEvent, Session } from "@openworkerai/harness-sdk";
import type { TicketWatch } from "./denial-watch.js";
import type { WorkItem } from "./work-board.js";

export const usageHour = 3_600_000;

export interface TokenCounts {
  input: number;
  output: number;
  cached: number | null;
}
export interface Attempt extends TokenCounts {
  ref: string;
  card: string;
  revision: number;
  sourceCard: string | null;
  agent: string;
  phase: "implementation" | "review";
  role: string;
  runtime: string;
  model: string | null;
  started: number;
  ended: number | null;
  outcome: string | null;
  observations: number;
  gaps: number;
  muted: string[];
}
export interface ContextObservation {
  agent: string;
  session: string;
  tools?: string[];
  compactions?: number;
  skills?: {name: string; description?: string; source?: string}[];
  capacity: number | null;
  used: number | null;
}
export interface ConversationRoom {
  id:string;
  kind:"channel"|"dm"|"group";
  title:string;
  members:string[];
}
export interface VideoAttachment { id:string; caption:string; seconds:number; }
export interface ChannelPost {
  videos?:VideoAttachment[];
  id: number;
  channel: string;
  sender: string;
  text: string;
  time?: string | null;
  screenshots?: {id:string;caption:string}[];
  reactions?: {emoji:string; count:number}[];
}
export interface ChannelUpdate {
  channel: string;
  post?: number;
  text?: string;
  sender?: string;
  unread?: number;
}

export function counts(input: unknown, output: unknown, cached?: unknown): TokenCounts | undefined {
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!valid(input) || !valid(output) || (cached != null && (!valid(cached) || cached > input))) return;
  return { input, output, cached: typeof cached === "number" ? cached : null };
}

export class AttemptJournal {
  private db: InstanceType<typeof Database>;
  private board: string;
  constructor(boardPath: string) {
    this.board = basename(boardPath);
    const path = join(dirname(boardPath), "telemetry.sqlite");
    closeSync(openSync(path, "a", 0o600));
    this.db = new Database(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS denial_watches (
        board TEXT, card TEXT, watch TEXT NOT NULL, PRIMARY KEY(board,card)
      );
      CREATE TABLE IF NOT EXISTS attempts (
        board TEXT, ref TEXT, card TEXT NOT NULL, revision INTEGER NOT NULL, sourceCard TEXT, agent TEXT NOT NULL,
        runtime TEXT NOT NULL, model TEXT, role TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, outcome TEXT, PRIMARY KEY(board,ref)
      );
      CREATE TABLE IF NOT EXISTS observations (
        board TEXT, session TEXT, event TEXT, ref TEXT, turn TEXT, input INTEGER, output INTEGER, cached INTEGER,
        PRIMARY KEY(board, session, event), FOREIGN KEY(board,ref) REFERENCES attempts(board,ref)
      );
      CREATE TABLE IF NOT EXISTS context_state (
        board TEXT, agent TEXT, session TEXT, capacity INTEGER, used INTEGER, cursor INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(board,agent)
      );
      CREATE TABLE IF NOT EXISTS session_inspection (
        board TEXT, session TEXT, tools TEXT, compactions INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(board,session)
      );
      CREATE TABLE IF NOT EXISTS session_skills (board TEXT, session TEXT, catalogue TEXT NOT NULL, PRIMARY KEY(board,session));
      CREATE TABLE IF NOT EXISTS counter_samples (
        board TEXT, session TEXT, event TEXT, ref TEXT, input INTEGER, output INTEGER, cached INTEGER,
        PRIMARY KEY(board,session,event)
      );
      CREATE INDEX IF NOT EXISTS counter_by_attempt ON counter_samples(board,ref,session);
      CREATE INDEX IF NOT EXISTS usage_by_attempt ON observations(board,ref);
      CREATE TABLE IF NOT EXISTS mutes (board TEXT, ref TEXT, channel TEXT, PRIMARY KEY(board,ref,channel));
      CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY, board TEXT, operation TEXT, channel TEXT, sender TEXT, text TEXT,
        UNIQUE(board,operation));
      CREATE TABLE IF NOT EXISTS videos(board TEXT,id TEXT,body BLOB NOT NULL,poster BLOB NOT NULL,seconds REAL NOT NULL,PRIMARY KEY(board,id));
      CREATE TABLE IF NOT EXISTS ticket_videos(board TEXT,card TEXT,id TEXT,caption TEXT,agent TEXT,revision TEXT,PRIMARY KEY(board,card,id));
      CREATE TABLE IF NOT EXISTS post_videos(board TEXT,post INTEGER,id TEXT,caption TEXT,PRIMARY KEY(board,post));
      CREATE TABLE IF NOT EXISTS chat_blobs(board TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(board,id));
      CREATE TABLE IF NOT EXISTS ticket_artifacts (
        board TEXT, id TEXT, card TEXT, filename TEXT, caption TEXT, mediaType TEXT, agent TEXT,
        assignmentRef TEXT, sha TEXT, time TEXT, body BLOB NOT NULL, PRIMARY KEY(board,id)
      );
      CREATE TABLE IF NOT EXISTS screenshot_activity (
        board TEXT, card TEXT, id TEXT, assignmentRef TEXT, time TEXT, PRIMARY KEY(board,card,id,assignmentRef)
      );
      CREATE TABLE IF NOT EXISTS screenshots(board TEXT,id TEXT,body BLOB NOT NULL,PRIMARY KEY(board,id));
      CREATE TABLE IF NOT EXISTS ticket_images(board TEXT,card TEXT,id TEXT,caption TEXT,agent TEXT,revision TEXT,PRIMARY KEY(board,card,id));
      CREATE TABLE IF NOT EXISTS post_images(board TEXT,post INTEGER,id TEXT,caption TEXT,PRIMARY KEY(board,post,id));
      CREATE TABLE IF NOT EXISTS conversations (board TEXT, id TEXT, title TEXT NOT NULL, members TEXT NOT NULL, PRIMARY KEY(board,id));
      CREATE TABLE IF NOT EXISTS reactions (board TEXT, post INTEGER, agent TEXT, emoji TEXT, PRIMARY KEY(board,post,agent,emoji));
      CREATE TABLE IF NOT EXISTS updates (board TEXT, recipient TEXT, ref TEXT, post INTEGER, channel TEXT, suppressed INTEGER,
        receipt TEXT, PRIMARY KEY(board,recipient,post));
      CREATE INDEX IF NOT EXISTS pending_updates ON updates(board,recipient,receipt);
      CREATE TABLE IF NOT EXISTS channel_receipts (board TEXT, operation TEXT, result TEXT, PRIMARY KEY(board,operation));
    `);
    if (!(this.db.pragma("table_info(observations)") as {name:string}[]).some(column => column.name === "observed_at")) {
      this.db.exec("ALTER TABLE observations ADD COLUMN observed_at INTEGER");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS lead_usage_by_time ON observations(board,observed_at) WHERE ref IS NULL");
    if (!(this.db.pragma("table_info(posts)") as {name:string}[]).some(c=>c.name==="time"))
      this.db.exec("ALTER TABLE posts ADD COLUMN time TEXT");
  }
  start(item: WorkItem, role = item.role ?? "worker") {
    if (!item.assignmentRef || !item.assignee) throw new Error("Missing assignment identity.");
    this.db
      .prepare("INSERT OR IGNORE INTO attempts VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)")
      .run(
        this.board,
        item.assignmentRef,
        item.id,
        item.revision,
        item.verifies ?? null,
        item.assignee,
        item.execution?.runtime ?? "openworker",
        item.execution?.model ?? null,
        item.role ?? role,
        Date.now(),
      );
  }
  nativeWorkerSession(ref:string):string|undefined {
    const rows=this.db.prepare("SELECT DISTINCT session FROM observations WHERE board=? AND ref=? AND session GLOB 's_*' LIMIT 2").all(this.board,ref) as {session:string}[];
    return rows.length===1 ? rows[0]!.session : undefined;
  }

  finish(ref: string, outcome: string) {
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE attempts SET ended=COALESCE(ended,?), outcome=? WHERE board=? AND ref=?")
        .run(Date.now(), outcome, this.board, ref);
      // An interrupted steer may have reached the old turn. Offer an unread count on the next assignment.
      this.db
        .prepare(
          "UPDATE updates SET receipt=NULL,suppressed=1 WHERE board=? AND ref=? AND (receipt IS NULL OR receipt='steering')",
        )
        .run(this.board, ref);
      this.db.prepare("DELETE FROM mutes WHERE board=? AND ref=?").run(this.board, ref);
    })();
  }
  record(ref: string | null, session: string, event: string, turn: string | null, usage: TokenCounts, observedAt: number | null = null) {
    this.db
      .prepare("INSERT OR IGNORE INTO observations (board,session,event,ref,turn,input,output,cached,observed_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(this.board, session, event, ref, turn, usage.input, usage.output, usage.cached, observedAt);
  }
  cumulative(ref: string, session: string, event: string, turn: string | null, value: TokenCounts, baseline: boolean) {
    this.db.transaction(() => {
      if (
        this.db
          .prepare("SELECT 1 FROM counter_samples WHERE board=? AND session=? AND event=?")
          .get(this.board, session, event)
      )
        return;
      const previous = this.db
        .prepare(
          "SELECT input,output,cached FROM counter_samples WHERE board=? AND ref=? AND session=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(this.board, ref, session) as TokenCounts | undefined;
      this.db
        .prepare("INSERT INTO counter_samples VALUES (?,?,?,?,?,?,?)")
        .run(this.board, session, event, ref, value.input, value.output, value.cached);
      if (baseline && !previous) return;
      if (previous && !baseline && value.input >= previous.input && value.output >= previous.output) {
        const cached =
          value.cached !== null && previous.cached !== null && value.cached >= previous.cached
            ? value.cached - previous.cached
            : null;
        this.record(ref, session, event, turn, {
          input: value.input - previous.input,
          output: value.output - previous.output,
          cached,
        });
      } else {
        this.db
          .prepare("INSERT OR IGNORE INTO observations (board,session,event,ref,turn) VALUES(?,?,?,?,?)")
          .run(this.board, session, event, ref, turn);
      }
    })();
  }
  private retainedSkills(keys: unknown) {
    if (!Array.isArray(keys)) return [];
    return keys.flatMap(key => {
      if (typeof key !== "string") return [];
      const match = /^(project|personal|bundled):(.+)$/.exec(key);
      return match ? [{ name: match[2]!, source: match[1]! }] : [];
    });
  }
  async bindContext(agent: string, session: Session, harness?: Harness) {
    const current = this.db
      .prepare("SELECT session FROM context_state WHERE board=? AND agent=?")
      .get(this.board, agent) as { session: string } | undefined;
    const state = (await session.snapshot().catch(() => null)) as {
      session?: { tool_policy?: { tools?: unknown }; skills?: unknown; retained_keys?: unknown; compaction_config?: { context_window?: number } };
    } | null;
    // Keep only registered names. Never copy payloads, tool policies or credentials.
    const tools = state?.session?.tool_policy?.tools;
    if (tools && typeof tools === "object" && !Array.isArray(tools)) {
      this.db.prepare(`INSERT INTO session_inspection(board,session,tools) VALUES(?,?,?)
        ON CONFLICT(board,session) DO UPDATE SET tools=excluded.tools`)
        .run(this.board,session.id,JSON.stringify(Object.keys(tools).sort()));
    }
    const names = state?.session?.skills;
    if (Array.isArray(names) && names.every((name): name is string => typeof name === "string")) {
      const catalogue = names.length && harness ? await harness.request<{skills?: {name:string; description?:string; source?:string}[]}>(
        "skills/list", {session_id:session.id}).catch(() => undefined) : undefined;
      const skills = names.map(name => {
        const entry = catalogue?.skills?.find(skill => skill.name === name);
        return {name, description:entry?.description, source:entry?.source ?? "coworker_bundle"};
      });
      this.db.prepare("INSERT OR REPLACE INTO session_skills VALUES(?,?,?)").run(this.board,session.id,JSON.stringify([...skills,...this.retainedSkills(state?.session?.retained_keys)]));
    }
    if (current?.session === session.id) return;
    const size = state?.session?.compaction_config?.context_window;
    this.db
      .prepare("INSERT OR REPLACE INTO context_state VALUES(?,?,?,?,NULL,0)")
      .run(
        this.board,
        agent,
        session.id,
        typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : null,
      );
  }
  recordCompaction(session:string, estimate:unknown, cursor?:number) {
    const used=typeof estimate==="number" && Number.isSafeInteger(estimate) && estimate>=0 ? estimate : null;
    this.db.transaction(()=>{
      const result=this.db.prepare(`UPDATE context_state SET used=?,cursor=coalesce(?,cursor)
        WHERE board=? AND session=? AND (? IS NULL OR cursor<?)`)
        .run(used,cursor??null,this.board,session,cursor??null,cursor??null);
      if(result.changes)this.db.prepare(`INSERT INTO session_inspection(board,session,compactions) VALUES(?,?,1)
        ON CONFLICT(board,session) DO UPDATE SET compactions=compactions+1`).run(this.board,session);
    })();
  }
  native(ref: string | null, item: RunEvent) {
    const data = item.event.data;
    if (item.event.type === "turn_accepted" && data && typeof data === "object" && !Array.isArray(data) && Array.isArray(data.retained_keys)) {
      const row = this.db.prepare("SELECT catalogue FROM session_skills WHERE board=? AND session=?").get(this.board,item.sessionId) as {catalogue:string} | undefined;
      const bundle = row ? (JSON.parse(row.catalogue) as {source:string}[]).filter(s => !["personal","project","bundled"].includes(s.source)) : [];
      this.db.prepare("INSERT OR REPLACE INTO session_skills VALUES(?,?,?)").run(this.board,item.sessionId,JSON.stringify([...bundle,...this.retainedSkills(data.retained_keys)]));
      return;
    }
    if (item.event.type === "compacted") {
      // Manual compaction runs outside a turn. Its caller records the successful reply.
      const report=data && typeof data==="object" && !Array.isArray(data) ? data : undefined;
      if (report?.manual!==true) this.recordCompaction(item.sessionId,report?.estimatedTokensAfter,item.event.event_id);
      return;
    }
    if (item.event.type !== "model_usage" || !data || typeof data !== "object" || Array.isArray(data)) return;
    const usage = counts(data.input_tokens, data.output_tokens, data.cached_input_tokens);
    if (usage)
      this.db.transaction(() => {
        this.record(ref, item.sessionId, String(item.event.event_id), item.event.turn_id, usage, ref === null ? Date.now() : null);
        this.db
          .prepare("UPDATE context_state SET used=?,cursor=? WHERE board=? AND session=? AND cursor<?")
          .run(usage.input + usage.output, item.event.event_id, this.board, item.sessionId, item.event.event_id);
      })();
  }
  leadUsage(now = Date.now()) {
    const start = Math.floor(now / usageHour) * usageHour - 23 * usageHour;
    return this.db.prepare(
      `SELECT CAST(observed_at / ? AS INTEGER) * ? AS start, sum(input+output) AS tokens
       FROM observations WHERE board=? AND ref IS NULL AND observed_at BETWEEN ? AND ?
       GROUP BY start ORDER BY start`
    ).all(usageHour,usageHour,this.board,start,now) as {start:number; tokens:number}[];
  }
  snapshot() {
    const rows = this.db
      .prepare(
        `SELECT a.ref,a.card,a.revision,a.sourceCard,a.agent,a.runtime,a.model,a.role,CASE WHEN a.sourceCard IS NOT NULL OR lower(a.role) IN ('reviewer','verifier') THEN 'review' ELSE 'implementation' END AS phase,a.started,a.ended,a.outcome, count(o.input) AS observations, count(o.event)-count(o.input) AS gaps, coalesce(sum(o.input),0) AS input,
      coalesce(sum(o.output),0) AS output, CASE WHEN count(o.cached)=count(o.input) THEN sum(o.cached) END AS cached FROM attempts a LEFT JOIN observations o
      ON o.board=a.board AND o.ref=a.ref WHERE a.board=? GROUP BY a.ref ORDER BY a.started,a.rowid`,
      )
      .all(this.board) as Attempt[];
    const mutes = this.db.prepare("SELECT ref, channel FROM mutes WHERE board=? ORDER BY channel").all(this.board) as {
      ref: string;
      channel: string;
    }[];
    for (const row of rows) row.muted = mutes.filter((m) => m.ref === row.ref).map((m) => m.channel);
    const totals = this.db
      .prepare(
        `SELECT count(input) AS observations,count(CASE WHEN ref IS NULL THEN input END) AS coordinationObservations, coalesce(sum(input+output),0) AS tokens,
      coalesce(sum(CASE WHEN ref IS NULL THEN input+output ELSE 0 END),0) AS coordination
      FROM observations WHERE board=?`,
      )
      .all(this.board)[0] as {
      observations: number;
      coordinationObservations: number;
      tokens: number;
      coordination: number;
    };
    const byCard: Record<string, { implementation: number; review: number; measured: number; partial: boolean }> = {};
    for (const row of rows) {
      for (const card of [row.card, ...(row.sourceCard ? [row.sourceCard] : [])]) {
        const summary = (byCard[card] ??= { implementation: 0, review: 0, measured: 0, partial: false });
        summary[row.phase] += row.input + row.output;
        summary.measured += row.observations;
        if (!row.observations || row.gaps || row.outcome === "needs_check") summary.partial = true;
      }
    }
    const contextRows = this.db
      .prepare(`SELECT c.agent,c.session,c.capacity,c.used,s.catalogue,i.tools,i.compactions
        FROM context_state c LEFT JOIN session_skills s USING(board,session)
        LEFT JOIN session_inspection i USING(board,session) WHERE c.board=?`)
      .all(this.board) as (Omit<ContextObservation,"tools"|"compactions"> & {
        catalogue:string|null; tools:string|null; compactions:number|null;
      })[];
    const contexts = contextRows.map(({catalogue,tools,compactions,...row}):ContextObservation => ({
      ...row, ...(catalogue===null ? {} : {skills:JSON.parse(catalogue)}),
      ...(tools===null ? {} : {tools:JSON.parse(tools)}), ...(compactions===null ? {} : {compactions}),
    }));
    return { attempts: rows, totals, byCard, contexts, leadUsage: this.leadUsage() };
  }
  saveVideo(clip:{body:Buffer;poster:Buffer;seconds:number},card:string,caption:string,agent:string,revision:string){
    const id=createHash("sha256").update(clip.body).digest("hex");
    this.db.transaction(()=>{
      this.db.prepare("INSERT OR IGNORE INTO videos VALUES(?,?,?,?,?)").run(this.board,id,clip.body,clip.poster,clip.seconds);
      this.db.prepare("INSERT OR IGNORE INTO ticket_videos VALUES(?,?,?,?,?,?)").run(this.board,card,id,caption,agent,revision);
    })();
    return id;
  }
  ticketVideos(){
    return this.db.prepare("SELECT card,id,caption,agent,revision,seconds FROM ticket_videos JOIN videos USING(board,id) WHERE board=? ORDER BY ticket_videos.rowid")
      .all(this.board) as (VideoAttachment & {card:string;agent:string;revision:string})[];
  }
  video(id:string,poster=false){
    return (this.db.prepare(poster?"SELECT poster AS bytes FROM videos WHERE board=? AND id=?":"SELECT body AS bytes FROM videos WHERE board=? AND id=?")
      .get(this.board,id) as {bytes:Buffer}|undefined)?.bytes;
  }
  shareVideo(agent:string,channel:string,id:string,text:string,operation:string){
    return this.db.transaction(()=>{
      const clip=this.db.prepare("SELECT caption FROM ticket_videos WHERE board=? AND agent=? AND id=? LIMIT 1").get(this.board,agent,id) as {caption:string}|undefined;
      if(!clip)return {error:"Choose a clip recorded by this agent."};
      const post=this.post(agent,channel,text,operation);
      const prior=this.db.prepare("SELECT id FROM post_videos WHERE board=? AND post=?").get(this.board,post.id) as {id:string}|undefined;
      if(prior && prior.id!==id)return {error:"Request already used for another clip."};
      this.db.prepare("INSERT OR IGNORE INTO post_videos VALUES(?,?,?,?)").run(this.board,post.id,id,clip.caption);
      return post;
    })();
  }
  saveChatBlob(id:string,body:Buffer) {
    this.db.prepare("INSERT OR IGNORE INTO chat_blobs VALUES(?,?,?)").run(this.board,id,body);
  }
  chatBlob(id:string):Buffer|undefined {
    return (this.db.prepare("SELECT body FROM chat_blobs WHERE board=? AND id=?").get(this.board,id) as {body:Buffer}|undefined)?.body;
  }
  saveArtifact(artifact: TicketArtifact, bytes: Buffer): TicketArtifact {
    const {id, card, filename, caption, mediaType, agent, assignmentRef, sha, time} = artifact;
    this.db.prepare("INSERT OR IGNORE INTO ticket_artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(this.board,id,card,filename,caption,mediaType,agent,assignmentRef ?? null,sha ?? null,time,bytes);
    return this.db.prepare(`SELECT id,card,filename,caption,mediaType,agent,assignmentRef,sha,time
      FROM ticket_artifacts WHERE board=? AND id=?`).get(this.board,id) as TicketArtifact;
  }
  ticketArtifacts(): TicketArtifact[] {
    return this.db.prepare(`SELECT id,card,filename,caption,mediaType,agent,assignmentRef,sha,time
      FROM ticket_artifacts WHERE board=? ORDER BY rowid`).all(this.board) as TicketArtifact[];
  }
  artifact(id: string) {
    return this.db.prepare("SELECT filename,mediaType,body FROM ticket_artifacts WHERE board=? AND id=?")
      .get(this.board,id) as {filename:string;mediaType:string;body:Buffer}|undefined;
  }
  saveCapture(png:Buffer,cards:string[],caption:string,agent:string,revision:string,assignment?:{card:string;ref:string}){

    const id=createHash("sha256").update(png).digest("hex");
    this.db.transaction(()=>{
      this.db.prepare("INSERT OR IGNORE INTO screenshots VALUES(?,?,?)").run(this.board,id,png);
      for(const card of cards)this.db.prepare("INSERT OR IGNORE INTO ticket_images VALUES(?,?,?,?,?,?)").run(this.board,card,id,caption,agent,revision);
      if (assignment && cards.includes(assignment.card))
        this.db.prepare("INSERT OR IGNORE INTO screenshot_activity VALUES(?,?,?,?,?)")
          .run(this.board,assignment.card,id,assignment.ref,new Date().toISOString());
    })();
    return id;
  }
  ticketImages(){
    return this.db.prepare("SELECT card,id,caption,agent,revision FROM ticket_images WHERE board=? ORDER BY rowid").all(this.board) as {card:string;id:string;caption:string;agent:string;revision:string}[];
  }
  screenshotActivity() {
    return this.db.prepare(`SELECT card,id,assignmentRef,time FROM screenshot_activity WHERE board=? ORDER BY rowid`)
      .all(this.board) as {card:string;id:string;assignmentRef:string;time:string}[];
  }
  image(id:string){
    return (this.db.prepare("SELECT body FROM screenshots WHERE board=? AND id=?").get(this.board,id) as {body:Buffer}|undefined)?.body;
  }
  shareCapture(sender:string,agent:string,channel:string,id:string,text:string,operation:string){
    return this.db.transaction(()=>{
      const img=this.db.prepare("SELECT caption FROM ticket_images WHERE board=? AND agent=? AND id=? LIMIT 1").get(this.board,agent,id) as {caption:string}|undefined;
      if(!img)return {error:"Choose a screenshot captured by this agent."};
      const post=this.post(sender,channel,text,operation);
      const prior=this.db.prepare("SELECT id FROM post_images WHERE board=? AND post=?").get(this.board,post.id) as {id:string}|undefined;
      if(prior && prior.id!==id)return {error:"Request ID already used for a different screenshot."};
      this.db.prepare("INSERT OR IGNORE INTO post_images VALUES(?,?,?,?)").run(this.board,post.id,id,img.caption);
      return post;
    })();
  }
  rooms():ConversationRoom[] {
    const channels=this.db.prepare("SELECT DISTINCT channel FROM posts WHERE board=? AND instr(channel,':')=0 ORDER BY channel").all(this.board) as {channel:string}[];
    const publicRooms=[...new Set(["common","celebration",...channels.map(c=>c.channel)])].map(id=>({id,kind:"channel" as const,title:"#"+id,members:[]}));
    const privateRooms=this.db.prepare("SELECT id,title,members FROM conversations WHERE board=? ORDER BY title,id").all(this.board) as {id:string;title:string;members:string}[];
    return [...publicRooms,...privateRooms.map(r=>({...r,kind:r.id.startsWith("dm:")?"dm" as const:"group" as const,members:JSON.parse(r.members) as string[]}))];
  }
  openRoom(members:string[], title?:string) {
    const sorted=[...new Set(members)].sort();
    const label=title ?? sorted.join(" & ");
    const kind=title?"group":"dm";
    const id=kind+":"+createHash("sha256").update(JSON.stringify([sorted,title])).digest("hex").slice(0,24);
    this.db.prepare("INSERT OR IGNORE INTO conversations VALUES(?,?,?,?)").run(this.board,id,label,JSON.stringify(sorted));
    return {id,title:label,kind,members:sorted};
  }
  importDirect(message:MailroomMessage) {
    this.db.transaction(()=>{
      const peer=message.worker==="lead"?"worker:lead":message.worker;
      const room=this.openRoom(["lead",peer]);
      this.db.prepare("INSERT OR IGNORE INTO posts(board,operation,channel,sender,text,time) VALUES(?,?,?,?,?,?)")
        .run(this.board,"mailroom:"+message.id,room.id,message.from==="lead"?"lead":peer,message.text,message.time);
    })();
  }
  members(channel:string):string[]|undefined {
    const row=this.db.prepare("SELECT members FROM conversations WHERE board=? AND id=?").get(this.board,channel) as {members:string}|undefined;
    return row && JSON.parse(row.members);
  }
  react(agent:string,channel:string,post:number,emoji:string) {
    const exists=this.db.prepare("SELECT 1 FROM posts WHERE board=? AND channel=? AND id=?").get(this.board,channel,post);
    if(!exists)return {error:"Unknown post in this conversation."};
    this.db.prepare("INSERT OR IGNORE INTO reactions VALUES(?,?,?,?)").run(this.board,post,agent,emoji);
    return {post,emoji};
  }
  history(channel?: string, before = Number.MAX_SAFE_INTEGER) {
    return (
      this.db
        .prepare(
          `SELECT id,channel,sender,text,time,(SELECT json_group_array(json_object('emoji',emoji,'count',n)) FROM
          (SELECT emoji,count(*) AS n FROM reactions WHERE board=posts.board AND post=posts.id GROUP BY emoji ORDER BY emoji)) AS reactionList
          FROM posts WHERE board=? AND id<? AND ((? IS NULL AND instr(channel,':')=0) OR channel=?)
      ORDER BY id DESC LIMIT 50`,
        )
        .all(this.board, before, channel ?? null, channel ?? null) as (ChannelPost & {reactionList:string})[]
    ).reverse().map(({reactionList,...post})=>({...post,videos:this.db.prepare("SELECT id,caption,seconds FROM post_videos JOIN videos USING(board,id) WHERE board=? AND post=?").all(this.board,post.id) as VideoAttachment[],screenshots:this.db.prepare("SELECT id,caption FROM post_images WHERE board=? AND post=?").all(this.board,post.id) as {id:string;caption:string}[],reactions:JSON.parse(reactionList) as {emoji:string;count:number}[]}));
  }
  readChannel(reader: string, channel: string, before?: number) {
    return this.db.transaction(() => {
      const posts = this.history(channel,before);
      const mark = this.db.prepare("UPDATE updates SET receipt='read' WHERE board=? AND recipient=? AND post=? AND receipt IS NULL");
      for (const post of posts) mark.run(this.board,reader,post.id);
      return posts;
    })();
  }
  postQuestion(sender:string,channel:string,text:string,operation:string){
    if(this.db.prepare("SELECT 1 FROM posts WHERE board=? AND operation=?").get(this.board,operation))return false;
    this.post(sender,channel,text,operation);
    return true;
  }
  post(sender: string, channel: string, text: string, operation: string) {
    return this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT id,channel,text,sender FROM posts WHERE board=? AND operation=?")
        .get(this.board, operation) as ChannelPost | undefined;
      if (existing) {
        if (existing.channel !== channel || existing.text !== text || existing.sender !== sender)
          throw new Error("Request ID already used for a different channel post.");
        return { id: existing.id };
      }
      const { lastInsertRowid } = this.db
        .prepare("INSERT INTO posts(board,operation,channel,sender,text,time) VALUES(?,?,?,?,?,?)")
        .run(this.board, operation, channel, sender, text,new Date().toISOString());
      if (channel.includes(":")) {
        const members=this.members(channel);
        if(!members?.includes(sender))throw Error("Conversation membership required.");
        const deliver=this.db.prepare(`INSERT INTO updates SELECT ?,?,COALESCE((SELECT ref FROM attempts
          WHERE board=? AND agent=? AND ended IS NULL ORDER BY started DESC LIMIT 1),''),?,?,0,NULL`);
        for(const member of members) {
          if(member===sender)continue;
          const recipient=member==="lead"?"@lead":member==="worker:lead"?"lead":member;
          deliver.run(this.board,recipient,this.board,recipient,lastInsertRowid,channel);
        }
      } else
      this.db
        .prepare(
          `INSERT INTO updates SELECT a.board,a.agent,a.ref,?,?, EXISTS (
        SELECT 1 FROM mutes m WHERE m.board=a.board AND m.ref=a.ref AND m.channel IN (?, '*')),NULL
        FROM attempts a WHERE a.board=? AND a.ended IS NULL AND a.agent<>?`,
        )
        .run(lastInsertRowid, channel, channel, this.board, sender);
      return { id: Number(lastInsertRowid) };
    })();
  }
  mute(ref: string, channel: string, enabled: boolean, operation: string) {
    return this.db.transaction(() => {
      const prior = this.db
        .prepare("SELECT result FROM channel_receipts WHERE board=? AND operation=?")
        .get(this.board, operation) as { result: string } | undefined;
      if (prior) return JSON.parse(prior.result) as { channel: string; muted: boolean };
      if (enabled) {
        this.db.prepare("INSERT OR IGNORE INTO mutes VALUES (?,?,?)").run(this.board, ref, channel);
        this.db
          .prepare(
            "UPDATE updates SET suppressed=1 WHERE board=? AND ref=? AND (receipt IS NULL OR receipt='steering') AND instr(channel,':')=0 AND (?='*' OR channel=?)",
          )
          .run(this.board, ref, channel, channel);
      } else this.db.prepare("DELETE FROM mutes WHERE board=? AND ref=? AND channel=?").run(this.board, ref, channel);
      const result = { channel, muted: enabled };
      this.db.prepare("INSERT INTO channel_receipts VALUES (?,?,?)").run(this.board, operation, JSON.stringify(result));
      return result;
    })();
  }
  pendingSteers(ref: string): ChannelPost[] {
    return this.db
      .prepare(
        `SELECT p.id,p.channel,p.sender,p.text FROM updates u JOIN posts p ON p.id=u.post
      WHERE u.board=? AND u.ref=? AND u.suppressed=0 AND u.receipt IS NULL ORDER BY u.post LIMIT 12`,
      )
      .all(this.board, ref) as ChannelPost[];
  }
  reserveSteer(ref: string, post: number) {
    this.db
      .prepare("UPDATE updates SET receipt='steering' WHERE board=? AND ref=? AND post=? AND receipt IS NULL")
      .run(this.board, ref, post);
  }
  settleSteer(ref: string, post: number, delivered: boolean) {
    this.db
      .prepare("UPDATE updates SET receipt=? WHERE board=? AND ref=? AND post=? AND receipt='steering'")
      .run(delivered ? "delivered" : null, this.board, ref, post);
  }
  /** Attach the same delivery to a retried tool response. Muted posts collapse to counts. */
  updates(worker: string, operation: string): ChannelUpdate[] {
    return this.db.transaction(() => {
      const previous = this.db
        .prepare("SELECT result FROM channel_receipts WHERE board=? AND operation=?")
        .get(this.board, operation) as { result: string } | undefined;
      if (previous) return JSON.parse(previous.result) as ChannelUpdate[];
      const rows = this.db
        .prepare(
          `SELECT u.post,u.channel,u.suppressed,p.text,p.sender FROM updates u JOIN posts p ON p.id=u.post
        WHERE u.board=? AND u.recipient=? AND u.receipt IS NULL AND NOT EXISTS (
          SELECT 1 FROM mutes m JOIN attempts a ON a.board=m.board AND a.ref=m.ref
          WHERE m.board=u.board AND a.agent=u.recipient AND instr(u.channel,':')=0 AND m.channel IN (u.channel,'*'))
        ORDER BY u.post`,
        )
        .all(this.board, worker) as {
        post: number;
        channel: string;
        suppressed: number;
        text: string;
        sender: string;
      }[];
      const result: ChannelUpdate[] = [];
      const unread = new Map<string, ChannelUpdate>();
      const mark = this.db.prepare("UPDATE updates SET receipt=? WHERE board=? AND recipient=? AND post=?");
      for (const row of rows) {
        if (row.suppressed) {
          let summary = unread.get(row.channel);
          if (!summary) {
            summary = { channel: row.channel, unread: 0 };
            unread.set(row.channel, summary);
            result.push(summary);
          }
          summary.unread!++;
        } else {
          if (result.length >= 12) continue;
          result.push({ channel: row.channel, post: row.post, sender: row.sender, text: row.text });
        }
        mark.run(operation, this.board, worker, row.post);
      }
      this.db.prepare("INSERT INTO channel_receipts VALUES (?,?,?)").run(this.board, operation, JSON.stringify(result));
      return result;
    })();
  }
  releaseAgentMutes(agent: string) {
    this.db
      .prepare("DELETE FROM mutes WHERE board=? AND ref IN (SELECT ref FROM attempts WHERE board=? AND agent=?)")
      .run(this.board, this.board, agent);
  }
  denialWatches(): Record<string,TicketWatch> {
    const rows = this.db.prepare("SELECT card, watch FROM denial_watches WHERE board=?").all(this.board) as {card:string;watch:string}[];
    return Object.fromEntries(rows.map(row => [row.card, JSON.parse(row.watch)]));
  }

  saveDenialWatch(card:string, watch:TicketWatch) {
    this.db.prepare("INSERT OR REPLACE INTO denial_watches(board,card,watch) VALUES(?,?,?)").run(this.board,card,JSON.stringify(watch));
  }

  close() {
    this.db.close();
  }
}
