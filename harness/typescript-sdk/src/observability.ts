/** Optional trace queries. This module neither starts a server nor installs an exporter. */
import { createHash, randomUUID } from "node:crypto";
import { HarnessError, type Telemetry } from "./types.js";
import { hostJson } from "./transport.js";
import { runRecordFromWire, type RunRecord } from "./run-record.js";
import { scoreItems, verdictFromWire, type RunVerdict, type ScoredRun, type Scorer } from "./scorers.js";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatasetError, datasetFromWire, type Dataset } from "./dataset.js";
/** Snapshots up to this size, as JSON text, travel inside the scoring call; larger ones go first, in pieces of this size. */
const FILES_PIECE_BYTES=256*1024;
export interface TraceQuery { sessionId:string; turnId:string; after?:number; through?:number; limit?:number }
export interface TraceStep {
  version:number; deployment:string; role:string; trace_id:string; span_id:string;
  parent_trace_id:string|null; parent_span_id:string|null; session_hash:string|null; turn_hash?:string|null;
  operation:string; outcome:string; started_ms:number; ended_ms:number; duration_us:number|null;
  first_output_us:number|null; attempt:number|null; model:string|null; tool:string|null; purpose:string|null;
  output_bytes:number|null; usage:{input:number|null;output:number|null;cache_read:number|null;cache_write:number|null;reasoning:number|null}|null;
  links?:{trace_id:string;span_id:string}[];
  sandbox?:string|null;enforcement?:string|null;policy_digest?:string|null;
}
export interface Timeline {
  run:{session_id:string;turn_id:string};
  page:{steps:{cursor:number;step:TraceStep}[];through:number;next:number|null};
  coverage:{guarantee:"best_effort";order:"recording_cursor";snapshot_across_requests:false};
}
export interface Measure {total:number|null;known:number;unknown:number;overflow:boolean}
export interface Usage {input:Measure;output:Measure;cache_read:Measure;cache_write:Measure;reasoning:Measure}
export interface TraceGroup {
 name:string|null;purpose:string|null;calls:number;outcomes:Record<string,number>;
 accumulated_us:Measure;active_union_us:number|null;first_output_us:Measure;returned_bytes:Measure;usage:Usage|null;
}
export interface TraceCoverage {
 guarantee:string;scanned_steps:number;scan_truncated:boolean;group_truncated:boolean;
 expected_segments:number|null;recorded_segments:number;all_visible_segments_closed:boolean;pending_waits:number|null;
 requests_without_completion:number;completions_without_start:number;unknown_timing_steps:number;unknown_outcome_steps:number;
 clock_or_range_anomaly:boolean;hierarchy_incomplete:boolean;
}
export interface Summary {
  run:{session_id:string;turn_id:string};
  summary:{projection_version:number;through:number;coverage:TraceCoverage;wall_elapsed_us:number|null;observed_window_us:number|null;active_segments_accumulated_us:Measure;model_accumulated_us:Measure;tool_accumulated_us:Measure;exclusive_observed_us:Record<string,number>;usage:Usage;models:TraceGroup[];tools:TraceGroup[]};
}
export interface TurnPage {turns:{session_id:string;turn_id:string;status:string|null;agent:string;name:string}[];next_cursor:number|null;through:number}
export interface ChildLink {
 origin:{parent_session_id:string;parent_turn_id:string;parent_call_id:string|null};
 child_session_id:string;child_turn_id:string|null;agent_id:string;phase:string;
}
export interface SubtreeSummary {selection:{runs:{session_id:string;turn_id:string}[];selection_truncated:boolean;scope:"root_and_visible_spawned_initial_turns"};summary:Summary["summary"]}
export interface Children {children:ChildLink[];coverage:string}
export interface ObservabilityAdapter {
  subtreeSummary?(query:TraceQuery):Promise<SubtreeSummary>;
  children?(query:TraceQuery):Promise<Children>;

  timeline(query:TraceQuery):Promise<Timeline>;
  summary(query:TraceQuery):Promise<Summary>;
}
const CHANGED=Symbol("changed");
function checked(q:TraceQuery):void {
  if (![q.sessionId,q.turnId].every(s=>typeof s==="string"&&/^[a-zA-Z0-9_-]{1,80}$/.test(s)) ||
      ![q.after??0,q.through??0,q.limit??100].every(n=>Number.isSafeInteger(n)&&n>=0) ||
      (q.limit??100)<1 || (q.limit??100)>200 || (q.through!==undefined&&q.through<(q.after??0)))
    throw new HarnessError("InvalidInput","Invalid trace scope or page bounds");
}
function wire(q:TraceQuery):Record<string,unknown> {
  checked(q);
  return {session_id:q.sessionId,turn_id:q.turnId,after:q.after??0,through:q.through??null,limit:q.limit??100};
}
export class Observability implements ObservabilityAdapter {
  constructor(private readonly request:(method:string,args:Record<string,unknown>)=>Promise<unknown>){}
  async flush(timeoutMs=5000):Promise<Record<string,unknown>> {if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>5000)throw new HarnessError("InvalidInput","Flush budget must be 1..5000ms");return await this.request("observability/flush",{timeout_ms:timeoutMs}) as Record<string,unknown>;}
  async health():Promise<Record<string,unknown>> {return await this.request("observability/health",{}) as Record<string,unknown>;}
  async evidence(q:{sessionId:string;turnId:string;afterEventId?:number}):Promise<Record<string,unknown>> {
    checked({sessionId:q.sessionId,turnId:q.turnId});
    return await this.request("observability/evidence",{session_id:q.sessionId,turn_id:q.turnId,after_event_id:q.afterEventId??0}) as Record<string,unknown>;
  }
  /**
   * The record of one turn, for evals: replies, tool calls with outcomes, approval decisions,
   * usage, and a label saying how much of each part was really recorded.
   *
   * The engine builds it from what it stored, so it is the same for every SDK and can be read
   * long after the run. Content follows the recording's `evidence` options; without them the
   * record has names, order, outcomes and cost only. Recorded steps are written in the
   * background: call `flush()` first when the turn has just ended. The record is frozen.
   */
  async runRecord(q:{sessionId:string;turnId:string}):Promise<RunRecord> {
    checked({sessionId:q.sessionId,turnId:q.turnId});
    // A turn that is still running can change between two reads of a large record. The
    // engine says so instead of mixing them, and the read starts again.
    for (let attempt=0;attempt<3;attempt++) {
      const wire=await this.readRunRecord(q);
      if (wire!==CHANGED) return runRecordFromWire(wire);
    }
    throw new HarnessError("Remote","The run record kept changing while it was being read; is the turn still running?");
  }
  /**
   * Run checks on one finished run and get one verdict.
   *
   * `run.record` comes from `runRecord()`. `run.files` are two snapshots of a folder, taken
   * with `snapshotFiles()` before the run and after it; the file checks need them.
   *
   * The ready-made checks run in the engine, by the rules every SDK shares: the checks on
   * the record, and the file checks on the snapshots, which are sent along (in pieces when
   * they are large; the two together may be 16 MiB of JSON at most). Your own
   * `scorers.custom` code runs here. The engine combines all of them: `fail` if any check
   * failed, else `error`, else `insufficient_evidence`, else `pass`, over the checks that
   * are not optional.
   *
   * A RegExp is sent as its source, in a file check too. The engine's patterns have no
   * look-around and no back-references; a pattern that uses them is refused with
   * `InvalidInput`. And `\d`, `\w`, `\s` and `\b` also match non-English letters and digits.
   *
   * Throws `InvalidInput` when a check is written wrongly, and `Remote` when the record is
   * not the turn's current record (the turn went on, or the record was not read from this engine).
   */
  async runScorers(run:ScoredRun,list:Scorer[],options:{timeoutMs?:number}={}):Promise<RunVerdict> {
    const items=await scoreItems(run,list,options);
    checked({sessionId:run.record.sessionId,turnId:run.record.turnId});
    const files=run.files===undefined?{}:await this.sendFiles(run.files);
    const answer=await this.request("observability/score",{session_id:run.record.sessionId,turn_id:run.record.turnId,items,record_digest:run.record.digest,...files}) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    if (answer?.changed===true) throw new HarnessError("Remote","The run record is not the turn's current record: the turn went on after it was read, or the record was not read from this engine. Read it again with runRecord() and score that.");
    const verdict=verdictFromWire(answer?.verdict);
    if (verdict.recordDigest!==run.record.digest) throw new HarnessError("Remote","The engine returned a verdict for another run record");
    return verdict;
  }
  /**
   * How the snapshots reach the engine. Small ones travel inside the scoring call. Larger
   * ones are sent first, in pieces, under a name the scoring call then refers to; the
   * engine drops them once that call has used them.
   */
  private async sendFiles(files:unknown):Promise<Record<string,unknown>> {
    if (files===null||typeof files!=="object") throw new HarnessError("InvalidInput","files must be two snapshots: `before` and `after`");
    // The same text the transport would write for them: a file name that is not valid Unicode is sent with U+FFFD.
    const bytes=Buffer.from(hostJson(files));
    if (bytes.length<=FILES_PIECE_BYTES) return {files};
    const upload=`files-${randomUUID()}`;
    await this.sendPieces("observability/score-files",upload,bytes);
    return {files_upload:upload};
  }
  /** Sends a text that may be larger than one message, in pieces, under a name. */
  private async sendPieces(method:string,upload:string,bytes:Buffer):Promise<void> {
    for (let start=0,index=0;;index++) {
      let end=Math.min(start+FILES_PIECE_BYTES,bytes.length);
      // Never cut inside a character.
      while (end<bytes.length&&(bytes[end]!&0xc0)===0x80) end--;
      const last=end===bytes.length;
      // With the last piece goes the fingerprint of the whole text: the engine checks that the pieces add up to it.
      const answer=await this.request(method,{upload,index,chunk:bytes.subarray(start,end).toString("utf8"),last,...(last?{sha256:createHash("sha256").update(bytes).digest("hex")}:{})}) as Record<string,unknown>|null;
      if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
      if (last) return;
      start=end;
    }
  }
  /**
   * Reads the text of a dataset file: one case per line, each a JSON object (see `Dataset`).
   * The engine checks every case and every check in it, by the rules every SDK shares.
   *
   * Throws `DatasetError` (code `InvalidInput`) when anything is written wrongly. Its
   * message lists every problem with its line, and `problems` has them as data.
   * A `workspace.dir` of a case is not looked at here; `loadDataset` does that.
   */
  async parseDataset(text:string):Promise<Dataset> {
    if (typeof text!=="string") throw new HarnessError("InvalidInput","parseDataset needs the text of a dataset file");
    return datasetFromWire(await this.readDataset(text),null);
  }
  /**
   * Reads a dataset file, like `parseDataset`, and also checks that every `workspace.dir`
   * is a folder next to the file. `dir` of the result is the folder of the file.
   */
  async loadDataset(path:string):Promise<Dataset> {
    if (typeof path!=="string"||path==="") throw new HarnessError("InvalidInput","loadDataset needs the path of a dataset file");
    let text:string;
    try { text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await readFile(path)); }
    catch (e) { throw new HarnessError("InvalidInput",`The dataset file ${path} cannot be read: ${e instanceof TypeError?"it is not valid UTF-8 text":e instanceof Error?e.message:String(e)}`); }
    const dir=dirname(resolve(path));
    const dataset=datasetFromWire(await this.readDataset(text),dir);
    const missing=[];
    for (const c of dataset.cases) {
      if (c.workspace===undefined||!("dir" in c.workspace)) continue;
      const found=await stat(join(dir,...c.workspace.dir.split("/"))).then(s=>s.isDirectory(),()=>false);
      if (!found) missing.push({line:0,id:c.id,message:`the workspace folder \`${c.workspace.dir}\` was not found next to the dataset file`});
    }
    if (missing.length) throw new DatasetError([`The dataset has ${missing.length} problem${missing.length===1?"":"s"}:`,...missing.map(p=>`  case ${p.id}: ${p.message}`)].join("\n"),missing);
    return dataset;
  }
  /** Sends a dataset text to the engine and fetches what reading it came to. Both can be larger than one message. */
  private async readDataset(text:string):Promise<unknown> {
    const upload=`dataset-${randomUUID()}`;
    await this.sendPieces("observability/dataset-text",upload,Buffer.from(text));
    let answer="",offset=0;
    for (;;) {
      const part=await this.request("observability/dataset",{upload,offset}) as Record<string,unknown>|null;
      if (typeof part?.invalid==="string") throw new HarnessError("Remote",part.invalid);
      if (typeof part?.chunk!=="string") throw new HarnessError("Remote","The engine returned a malformed dataset answer");
      answer+=part.chunk;
      if (part.next_offset===null||part.next_offset===undefined) break;
      if (typeof part.next_offset!=="number"||part.next_offset<=offset) throw new HarnessError("Remote","The engine returned a malformed dataset answer");
      offset=part.next_offset;
    }
    try { return JSON.parse(answer); } catch { throw new HarnessError("Remote","The engine returned a dataset answer that is not valid JSON"); }
  }
  /** A record larger than one message arrives in pieces; offsets are the engine's, in bytes. */
  private async readRunRecord(q:{sessionId:string;turnId:string}):Promise<unknown> {
    let text="",offset=0,digest:string|null=null;
    for (;;) {
      const part=await this.request("observability/run-record",{session_id:q.sessionId,turn_id:q.turnId,offset,digest}) as Record<string,unknown>;
      if (part?.changed===true) return CHANGED;
      if (typeof part?.chunk!=="string"||typeof part.digest!=="string") throw new HarnessError("Remote","The engine returned a malformed run record answer");
      text+=part.chunk; digest=part.digest;
      if (part.next_offset===null||part.next_offset===undefined) break;
      if (typeof part.next_offset!=="number"||part.next_offset<=offset) throw new HarnessError("Remote","The engine returned a malformed run record answer");
      offset=part.next_offset;
    }
    let value:unknown;
    try { value=JSON.parse(text); } catch { throw new HarnessError("Remote","The engine returned a run record that is not valid JSON"); }
    if ((value as Record<string,unknown>|null)?.digest!==digest) throw new HarnessError("Remote","The run record does not match the digest the engine announced");
    return value;
  }
  async recordEvaluation(q:TraceQuery,input:EvaluationInput,spanId?:string):Promise<{result:Evaluation;duplicate:boolean}> {
    checked(q);
    return await this.request("observability/evaluation-record",{session_id:q.sessionId,turn_id:q.turnId,span_id:spanId??null,result:evaluationWire(input)}) as {result:Evaluation;duplicate:boolean};
  }
  async evaluations(q:TraceQuery):Promise<EvaluationPage> {
    return await this.request("observability/evaluation-list",wire({...q,limit:q.limit??25})) as EvaluationPage;
  }
  async listTurns(q:{sessionId:string;after?:number;limit?:number}):Promise<TurnPage> {
    if(!Number.isSafeInteger(q.after??0)||(q.after??0)<0||!Number.isSafeInteger(q.limit??25)||(q.limit??25)<1||(q.limit??25)>100)throw new HarnessError("InvalidInput","Invalid turn page");
    return await this.request("observability/turns",{session_id:q.sessionId,after:q.after??0,limit:q.limit??25}) as TurnPage;
  }
  async subtreeSummary(q:TraceQuery):Promise<SubtreeSummary>{return await this.request("observability/subtree-summary",wire(q)) as SubtreeSummary;}
  async children(q:TraceQuery):Promise<Children>{return await this.request("observability/children",wire(q)) as Children;}
  async timeline(q:TraceQuery):Promise<Timeline>{return await this.request("observability/timeline",wire(q)) as Timeline;}
  async summary(q:TraceQuery):Promise<Summary>{return await this.request("observability/summary",wire(q)) as Summary;}
}
/** Authenticated service APIs enforce access on every read, including descendants. */
export class ServiceObservability implements ObservabilityAdapter {
  constructor(private readonly get:(path:string)=>Promise<unknown>){}
  async health():Promise<Record<string,unknown>> {return await this.get("/v1/observability/health") as Record<string,unknown>;}
  async search(q:{q?:string;agent?:string;limit?:number;after?:string}={}):Promise<{runs:Record<string,unknown>[];next_cursor:string|null;as_of_us:number}> {
    const query=new URLSearchParams();for(const [k,v] of Object.entries(q))if(v!==undefined)query.set(k,String(v));
    return await this.get(`/v1/observability/runs?${query}`) as {runs:Record<string,unknown>[];next_cursor:string|null;as_of_us:number};
  }
  private path(q:TraceQuery,kind:string):string {
    checked(q);const args=new URLSearchParams();
    if(kind!=="children"&&q.through!==undefined)args.set("through",String(q.through));
    if(kind==="timeline"){if(q.after!==undefined)args.set("after",String(q.after));if(q.limit!==undefined)args.set("limit",String(q.limit));}
    return `/v1/sessions/${encodeURIComponent(q.sessionId)}/observability/${encodeURIComponent(q.turnId)}/${kind}${args.size ? `?${args}` : ""}`;
  }
  async subtreeSummary(q:TraceQuery):Promise<SubtreeSummary>{return await this.get(this.path(q,"subtree-summary")) as SubtreeSummary;}
  async children(q:TraceQuery):Promise<Children>{return await this.get(this.path(q,"children")) as Children;}
  async timeline(q:TraceQuery):Promise<Timeline>{return await this.get(this.path(q,"timeline")) as Timeline;}
  async summary(q:TraceQuery):Promise<Summary>{return await this.get(this.path(q,"summary")) as Summary;}
}
/** Direct Langfuse traces; auth is read in the trusted harness process. */
export function langfuseTelemetry(endpoint:string, authorizationEnv:string):Telemetry {
  return {endpoint,signals:["traces"],acknowledgement:"langfuse_v4",headers:[{name:"Authorization",value_env:authorizationEnv},{name:"x-langfuse-ingestion-version",value:"4"}],content:{capture:"metadata"}};
}

export interface EvaluationInput {
 id:string;name:string;evaluator:{name:string;version:string;source:"human"|"code"|"model";model?:string;usage?:TraceStep["usage"]};
 status:"completed"|"skipped"|"error";
 score?:{type:"numeric";value:number}|{type:"boolean";value:boolean}|{type:"categorical"|"text";value:string};
 createdMs:number;explanation?:string;datasetCase?:string;experiment?:string;supersedes?:string;
}
export interface Evaluation {
 version:1;deployment:string;
 target:{session_hash:string;turn_hash:string;trace_id:string|null;span_id:string|null};
 result:{id:string;name:string;evaluator:EvaluationInput["evaluator"];status:EvaluationInput["status"];score:EvaluationInput["score"]|null;created_ms:number;explanation:string|null;dataset_case:string|null;experiment:string|null;supersedes:string|null};
}
export interface EvaluationPage {results:{cursor:number;evaluation:Evaluation}[];next:number|null}
export function evaluationWire(input:EvaluationInput):Record<string,unknown> {
 return {id:input.id,name:input.name,evaluator:input.evaluator,status:input.status,score:input.score??null,created_ms:input.createdMs,explanation:input.explanation??null,dataset_case:input.datasetCase??null,experiment:input.experiment??null,supersedes:input.supersedes??null};
}
