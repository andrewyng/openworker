/** Optional trace queries. This module neither starts a server nor installs an exporter. */
import { createHash, randomUUID } from "node:crypto";
import { HarnessError, type Telemetry } from "./types.js";
import { hostJson } from "./transport.js";
import { runRecordFromWire, type RunRecord } from "./run-record.js";
import { scoreItems, verdictFromWire, type RunVerdict, type ScoreOutcome, type ScoredRun, type Scorer } from "./scorers.js";
import { appendFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { benchmarkFromWire, pricesToWire, type EvalBenchmark, type EvalVariant, type ModelPrice } from "./evals.js";
import { caseScorers, checkNames, comparisonFromWire, linkIn, reportFromWire, reportToWire, savedExperimentFromWire, trialFolder, usageWire, type EvalExperimentPage, type EvalSavedAt, type EvalSavedExperiment, type EvalChecks, type EvalComparison, type EvalOptions, type EvalRan, type EvalReport, type EvalTrial } from "./evals.js";
import { FILE_CHECKS, snapshotFiles } from "./scorers.js";
import { engineItem, type EvalRule } from "./evaluate.js";
import { dirname, extname, join, resolve } from "node:path";
import { DatasetError, datasetFromWire, type Dataset, type EvalCase } from "./dataset.js";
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
  approval_origin?: import("./types.js").ApprovalDecision["origin"];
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
/** Which past turns to list or add up. Every field narrows; the default is every turn of real use. */
export interface RunFilter {
  /** Turns started at or after this time, and before `until`. Turns saved before the journal kept times are left out by either. */
  since?:Date|number; until?:Date|number;
  agent?:string;
  /** completed, failed, cancelled, interrupted, truncated, blocked, or running. */
  status?:string;
  sessionId?:string;
  /** Also the eval runner's trials. Off by default. */
  includeTrials?:boolean;
  /** Also turns of agent-team members that another agent started. Off by default. */
  includeSubRuns?:boolean;
  /** Only turns carrying every one of these labels. */
  labels?:Record<string,string>;
  /**
   * Only turns in which this tool was called, by its registered name (`orders.refund`) or the
   * name the model called (`orders__refund`). How the call went is `toolOutcome`: `succeeded`
   * (the default: it ran and did not fail), `ran` (it ran, failed or not), or `attempted`
   * (the model asked for it, whatever happened, refused and denied calls too).
   */
  toolCalled?:string;
  toolOutcome?:"succeeded"|"ran"|"attempted";
  /** Only turns with a saved score of this check that failed (needs recording with `evaluations: true`). */
  failedCheck?:string;
  /**
   * Only turns whose user message or replies contain this text, without regard to case. It searches only
   * what checks may read (the evidence switches `userInput` and `assistantOutput`). A page with `toolCalled`,
   * `failedCheck` or `contains` looks at most at 5,000 turns; `next_before` goes on from there.
   */
  contains?:string;
  /**
   * Only the sessions a live rule with this name and `sample` share covers: the same draw as live checks,
   * so a session is in or out for good and a conversation is taken whole.
   */
  sample?:{rule:string;share:number};
}
/** What `observability.health()` answers. Counts are since the engine started. */
export interface HealthReport extends Record<string, unknown> {
  scope:string;
  /** The journal: how long sessions are kept, and what retention deleted. */
  journal:{session_retention_days?:number|null;retention?:Record<string,unknown>}&Record<string,unknown>;
  recording_enabled:boolean;
  /** Recording's counts (steps written, dropped, queue), or null with recording off. */
  recording:Record<string,unknown>|null;
  telemetry:Record<string,unknown>;
  exporter_enabled:boolean;
  /** Delivery of saved scores to sinks such as Langfuse, or null without one. */
  evaluation_export:Record<string,unknown>|null;
  /** Judge calls: judged, could not judge, errored, over the daily limits, and tokens. */
  judge?:Record<string,number>;
  /** Live checks: each rule's counts, and the queue (`waiting`, `running`, `with_app`). */
  evals?:{rules:{agent:string;rule:string;active:boolean;counts:Record<string,number>}[];waiting:number;running:number;with_app:number;missed_streams:number;trial_folders_open:number;conversations?:Record<string,unknown>};
}
/** With `preview: true`: the first 80 characters of the turn's request and last reply, keys and tokens masked; null where checks may not read it. */
export interface RunPreview {input:string|null;reply:string|null}
export interface PastRun {session_id:string;turn_id:string;agent:string|null;model:string|null;status:string;started_ms:number|null;ended_ms:number|null;duration_ms:number|null;kind:"real"|"trial"|"sub_run";labels:Record<string,string>;preview?:RunPreview}
/** `turns_read`: turns the engine looked at for this page; `not_sampled`: of those, left out by `sample`. */
export interface RunPage {runs:PastRun[];next_before:number|null;turns_read?:number;not_sampled?:number}
/** How much of the verdicts one past-report request carries: well under the 1 MiB message limit. */
const PAST_PART_BYTES=400_000;
/** One saved score, as `scores()` gives it. */
export interface SavedScore {
  id:string; name:string;
  /** `pass`, `fail`, `skipped`, `error`, or `scored` for a number, category or text. */
  outcome:"pass"|"fail"|"skipped"|"error"|"scored";
  score:unknown;
  /** The check's reason, keys and tokens masked. Kept in the local store; files and sinks leave it out unless asked. */
  explanation:string|null;
  /** What made it: `kind` (a check's type, `judge`, `custom`), `version`, `source`, and a judge's model and tokens. */
  evaluator:{name:string;version:string;source:"code"|"model"|"human";kind?:string;model?:string;usage?:Record<string,number|null>};
  createdMs:number; recordedMs:number;
  /** The turn it is about, while the journal holds that turn; else null, and the hashes (SHA-256 of the IDs) remain. */
  sessionId:string|null; turnId:string|null; sessionHash:string; turnHash:string;
  datasetCase:string|null; experiment:string|null;
}
/** How one check did over the past turns `checkPast` checked. */
export interface PastCheck {name:string;passed:number;failed:number;undecided:number;errored:number}
/** What `checkPast` found. `text` is the report in words, to print. */
export interface PastReport {
  rule:string;
  /** Turns checked, and how their verdicts came out. */
  turns:number; passed:number; failed:number; undecided:number; errored:number;
  /** Turns that could not be checked at all, such as one whose journal was deleted. */
  notChecked:number;
  turnsRead:number; notSampled:number;
  /** False when `limit` stopped it before the oldest turn that matched. */
  complete:boolean;
  checks:PastCheck[];
  /** Checks that did not pass, newest turn first, at most 200: which turn, why, and how the user's message started. */
  failures:{sessionId:string;turnId:string;check:string;outcome:"pass"|"fail"|"insufficient_evidence"|"error";reason:string;asked?:string}[];
  /** Turns that could not be checked, at most 50. */
  errors:{sessionId:string;turnId:string;why:string}[];
  /** With `save`: scores saved now, already saved the same, and already saved with another result (kept). */
  saved:number; alreadySaved:number; savedDifferently:number;
  /** Every turn passed every check that counts, and none was left out. */
  passedAll:boolean;
  text:string;
}
/** What `checkPast` looks at and does. Every filter narrows, on top of the rule's own `when`. */
export interface PastOptions {
  since?:Date|number; until?:Date|number;
  labels?:Record<string,string>;
  toolCalled?:string; toolOutcome?:"succeeded"|"ran"|"attempted";
  failedCheck?:string; contains?:string; sessionId?:string;
  /**
   * Check only this share of the sessions found, more than 0 to 1: a draw seeded by the rule's name and each
   * session's ID, so the same call checks the same sessions and a conversation is checked whole or not at all.
   * The rule's live `sample` is not used: looking back, you say how much to check.
   */
  sample?:number;
  /** The most turns checked, newest first: 1 to 1000. Default 100. */
  limit?:number;
  /** Save the scores as the rule's live scores are saved, under the same IDs: a turn already scored live is not saved twice. */
  save?:boolean;
}
export interface RunSummaryTokens {input:number|null;output:number|null;cache_read:number|null;reasoning:number|null}
export interface RunSummaryDurations {measured:number;total_ms:number;p50_ms:number|null;p95_ms:number|null;max_ms:number|null}
export interface RunSummaryTotals {runs:number;running:number;by_status:Record<string,number>;not_completed:number;duration:RunSummaryDurations;model_calls:number;tokens:RunSummaryTokens;other_model_calls:number;other_tokens:RunSummaryTokens;tool_calls:number;tool_errors:number;tools_denied:number}
export interface RunSummary {since_ms:number|null;until_ms:number|null;turns_read:number;complete:boolean;limit:number;
  summary:{all:RunSummaryTotals;trials:number;sub_runs:number;agents:Record<string,RunSummaryTotals>;models:Record<string,RunSummaryTotals>;
    tools:Record<string,{calls:number;errors:number;denied:number;not_run:number;duration:RunSummaryDurations}>}}
/** An answer that says the request was wrong becomes an error with the engine's words. */
/** Sends a case to a session: its input, or each of its messages once the agent has answered the one before. */
async function converse(testCase:EvalCase,session:Parameters<EvalTrial["converse"]>[0],signal:AbortSignal):Promise<EvalRan> {
  if (session===null||typeof session!=="object"||typeof session.send!=="function"||typeof session.id!=="string") throw new HarnessError("InvalidInput","converse needs the session to send the case to");
  const messages=testCase.messages??[testCase.input];
  let first:string|undefined,last:string|undefined;
  for (const message of messages) {
    if (signal.aborted) break;
    const result=await (await session.send(message)).result();
    if (typeof result.turnId!=="string") throw new Error("The engine did not say which turn ran; update the engine");
    first??=result.turnId; last=result.turnId;
    // A turn that did not complete ends the conversation: the next message would answer nothing.
    if (result.status!==undefined&&result.status!=="completed") break;
  }
  if (last===undefined) throw new Error("No message was sent: the trial's time was up");
  return {sessionId:session.id,turnId:last,...(messages.length>1?{fromTurnId:first!}:{})};
}
function refusedInWords(answer:unknown):unknown {
  const invalid=(answer as {invalid?:unknown}|null)?.invalid;
  if(typeof invalid==="string")throw new HarnessError("InvalidInput",invalid);
  return answer;
}
function runFilterWire(f:RunFilter):Record<string,unknown> {
  const time=(t:Date|number|undefined,name:string)=>{
    if(t===undefined)return undefined;
    const ms=t instanceof Date?t.getTime():t;
    if(!Number.isSafeInteger(ms)||ms<0)throw new HarnessError("InvalidInput",`\`${name}\` must be a date or milliseconds since 1970`);
    return ms;
  };
  const wire:Record<string,unknown>={since_ms:time(f.since,"since"),until_ms:time(f.until,"until"),agent:f.agent,status:f.status,session_id:f.sessionId,include_trials:f.includeTrials??false,include_sub_runs:f.includeSubRuns??false,labels:f.labels,
    tool_called:f.toolCalled,tool_outcome:f.toolOutcome,failed_check:f.failedCheck,contains:f.contains,sample:f.sample};
  for(const k of Object.keys(wire))if(wire[k]===undefined)delete wire[k];
  return wire;
}
/** Which saved scores count. Every field narrows. */
export interface ScoreFilter {
  /** One check's name. */
  name?:string;
  /** Scores of one runner experiment. */
  experiment?:string;
  /** Only scores of live turns, which belong to no experiment. */
  liveOnly?:boolean;
  /** Who scored. */
  source?:"code"|"model"|"human";
}
export interface ScoreTally {scored:number;passed:number;failed:number;insufficient:number;errors:number;pass_rate:number|null;mean:number|null}
export interface ScorePoint extends ScoreTally {start_ms:number;name:string;experiment:string|null}
export interface ScoreTrend {since_ms:number;until_ms:number;bucket:"hour"|"day";points:ScorePoint[];scores_read:number;complete:boolean}
export interface ScoreFall {name:string;experiment:string|null;before:ScoreTally;now:ScoreTally}
export interface ScoreDrops {baseline_start_ms:number;window_start_ms:number;now_ms:number;drops:ScoreFall[];checks_looked_at:number;scores_read:number;complete:boolean}
/** When a fall counts as a drop. */
export interface DropRule {
  /** The recent window, in hours. Default 24. */
  windowHours?:number;
  /** The window before it, compared against, in hours. Default 168 (a week). */
  baselineHours?:number;
  /** Both windows need at least this many pass-or-fail scores. Default 20. */
  minScored?:number;
  /** How far the pass rate must fall, 0 to 1. Default 0.1 (ten points). */
  fall?:number;
}
function scoreFilterWire(f:ScoreFilter):Record<string,unknown> {
  const wire:Record<string,unknown>={name:f.name,experiment:f.experiment,source:f.source,...(f.liveOnly?{live_only:true}:{})};
  for(const k of Object.keys(wire))if(wire[k]===undefined)delete wire[k];
  return wire;
}
function msOf(t:Date|number|undefined,name:string):number|undefined {
  if(t===undefined)return undefined;
  const ms=t instanceof Date?t.getTime():t;
  if(!Number.isSafeInteger(ms)||ms<0)throw new HarnessError("InvalidInput",`\`${name}\` must be a date or milliseconds since 1970`);
  return ms;
}
function dropRuleWire(r:DropRule):Record<string,unknown> {
  const wire:Record<string,unknown>={window_hours:r.windowHours,baseline_hours:r.baselineHours,min_scored:r.minScored,fall:r.fall};
  for(const k of Object.keys(wire))if(wire[k]===undefined)delete wire[k];
  return wire;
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
/**
 * Reads a results file, or nothing when it is not there yet. A last line cut short when an
 * earlier run stopped is cut off the file, so the lines written now start on a line of their own.
 */
async function readResultsFile(path:string):Promise<string> {
  let bytes:Buffer;
  try { bytes=await readFile(path); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code==="ENOENT") return "";
    throw new HarnessError("InvalidInput",`The results file ${path} cannot be read: ${e instanceof Error?e.message:String(e)}`);
  }
  let text:string;
  try { text=new TextDecoder("utf-8",{fatal:true}).decode(bytes); }
  catch { throw new HarnessError("InvalidInput",`The results file ${path} cannot be read: it is not UTF-8 text`); }
  if (text!==""&&!text.endsWith("\n")) {
    text=text.slice(0,text.lastIndexOf("\n")+1);
    await writeFile(path,text);
  }
  return text;
}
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
  /** How the engine's recording, journal, judge and live checks are doing. */
  async health():Promise<HealthReport> {return await this.request("observability/health",{}) as HealthReport;}
  /**
   * Where live checks stand now: turns waiting to be scored, being scored, and handed to this app's checks written
   * as code and not reported on yet. `idle` is all three at zero. `harness.evals.idle()` waits for it.
   */
  async evalsStatus():Promise<{idle:boolean;waiting:number;running:number;withApp:number}> {
    const a=refusedInWords(await this.request("observability/evals-status",{})) as {idle:boolean;waiting:number;running:number;with_app:number};
    return {idle:a.idle,waiting:a.waiting,running:a.running,withApp:a.with_app};
  }
  async evidence(q:{sessionId:string;turnId:string;afterEventId?:number}):Promise<Record<string,unknown>> {
    checked({sessionId:q.sessionId,turnId:q.turnId});
    return await this.request("observability/evidence",{session_id:q.sessionId,turn_id:q.turnId,after_event_id:q.afterEventId??0}) as Record<string,unknown>;
  }
  /**
   * The record of one turn, for evals: replies, tool calls with outcomes, approval decisions,
   * usage, and a label saying how much of each part was really recorded.
   *
   * The engine builds it from what it stored, so it is the same for every SDK and can be read
   * long after the run. It is read from the working journal, so it works with recording off;
   * time and the reviewer's tokens come from recorded steps and are labelled when missing.
   * Content follows the `evidence` options (in `evals`, or in `recording`); without them the
   * record has names, order, outcomes and cost only. With recording on, recorded steps are
   * written in the background: call `flush()` first when the turn has just ended. The record is frozen.
   */
  /** A turn's run record; with `fromTurnId`, the turns from that one to `turnId` read as one conversation. */
  async runRecord(q:{sessionId:string;turnId:string;fromTurnId?:string}):Promise<RunRecord> {
    checked({sessionId:q.sessionId,turnId:q.turnId});
    if (q.fromTurnId!==undefined) checked({sessionId:q.sessionId,turnId:q.fromTurnId});
    // A turn that is still running can change between two reads of a large record. The
    // engine says so instead of mixing them, and the read starts again.
    return runRecordFromWire(await this.runRecordWire(q));
  }
  /** The run record as the engine sends it: the form a records file keeps, the same from every SDK. */
  private async runRecordWire(q:{sessionId:string;turnId:string;fromTurnId?:string}):Promise<unknown> {
    for (let attempt=0;attempt<3;attempt++) {
      const wire=await this.readRunRecord(q);
      if (wire!==CHANGED) return wire;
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
    return (await this.scoreRaw(run,list,options)).verdict;
  }
  /** `runScorers`, with the verdict also as the engine wrote it, to send back. */
  private async scoreRaw(run:ScoredRun,list:Scorer[],options:{timeoutMs?:number}={}):Promise<{verdict:RunVerdict;wire:unknown}> {
    const items=await scoreItems(run,list,options);
    checked({sessionId:run.record.sessionId,turnId:run.record.turnId});
    const files=run.files===undefined?{}:await this.sendFiles(run.files);
    const answer=await this.request("observability/score",{session_id:run.record.sessionId,turn_id:run.record.turnId,items,record_digest:run.record.digest,...files,...(run.record.fromTurnId!==undefined?{from_turn_id:run.record.fromTurnId}:{})}) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    if (answer?.changed===true) throw new HarnessError("Remote","The run record is not the turn's current record: the turn went on after it was read, or the record was not read from this engine. Read it again with runRecord() and score that.");
    const verdict=verdictFromWire(answer?.verdict);
    if (verdict.recordDigest!==run.record.digest) throw new HarnessError("Remote","The engine returned a verdict for another run record");
    return {verdict,wire:answer?.verdict};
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
  private async sendPieces(method:string,upload:string,bytes:Buffer,withLast:Record<string,unknown>={}):Promise<void> {
    // The engine holds a few uploads at a time. When all of them are in use it refuses a new
    // one; it is tried again a few times, over about 8 seconds, before that is an error.
    for (let attempt=0;;attempt++) {
      try { return await this.sendPiecesOnce(method,upload,bytes,withLast); }
      catch (e) {
        if (attempt>=5||!(e instanceof HarnessError)||!e.message.includes("holding as many uploads as it can")) throw e;
        await new Promise(resolve=>setTimeout(resolve,250*2**attempt));
      }
    }
  }
  private async sendPiecesOnce(method:string,upload:string,bytes:Buffer,withLast:Record<string,unknown>):Promise<void> {
    for (let start=0,index=0;;index++) {
      let end=Math.min(start+FILES_PIECE_BYTES,bytes.length);
      // Never cut inside a character.
      while (end<bytes.length&&(bytes[end]!&0xc0)===0x80) end--;
      const last=end===bytes.length;
      // With the last piece goes the fingerprint of the whole text: the engine checks that the pieces add up to it.
      const answer=await this.request(method,{upload,index,chunk:bytes.subarray(start,end).toString("utf8"),last,...(last?{sha256:createHash("sha256").update(bytes).digest("hex"),...withLast}:{})}) as Record<string,unknown>|null;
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
   *
   * `options.checks` are your own checks, written as code, by name (or only their names). A
   * case may then list such a name as a check's `type`. A `type` that is neither ready-made
   * nor given here is a problem. `runEvals` runs the code.
   */
  async parseDataset(text:string,options:{checks?:EvalChecks|string[]}={}):Promise<Dataset> {
    if (typeof text!=="string") throw new HarnessError("InvalidInput","parseDataset needs the text of a dataset file");
    return datasetFromWire(await this.readDataset(text,checkNames(options.checks)),null);
  }
  /**
   * Reads a dataset file, like `parseDataset`, and also checks that every `workspace.dir`
   * is a folder next to the file. `dir` of the result is the folder of the file.
   */
  async loadDataset(path:string,options:{checks?:EvalChecks|string[]}={}):Promise<Dataset> {
    if (typeof path!=="string"||path==="") throw new HarnessError("InvalidInput","loadDataset needs the path of a dataset file");
    let text:string;
    try { text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await readFile(path)); }
    catch (e) { throw new HarnessError("InvalidInput",`The dataset file ${path} cannot be read: ${e instanceof TypeError?"it is not valid UTF-8 text":e instanceof Error?e.message:String(e)}`); }
    const dir=dirname(resolve(path));
    const dataset=datasetFromWire(await this.readDataset(text,checkNames(options.checks)),dir);
    const missing=[];
    for (const c of dataset.cases) {
      if (c.workspace===undefined||!("dir" in c.workspace)) continue;
      const link=await linkIn(dir,c.workspace.dir);
      if (link!==undefined) { missing.push({line:0,id:c.id,message:`the workspace folder \`${c.workspace.dir}\` cannot be used: \`${link}\` is a link to another place, and a starting folder is plain files and folders next to the dataset file`}); continue; }
      const found=await stat(join(dir,...c.workspace.dir.split("/"))).then(s=>s.isDirectory(),()=>false);
      if (!found) missing.push({line:0,id:c.id,message:`the workspace folder \`${c.workspace.dir}\` was not found next to the dataset file`});
    }
    if (missing.length) throw new DatasetError([`The dataset has ${missing.length} problem${missing.length===1?"":"s"}:`,...missing.map(p=>`  case ${p.id}: ${p.message}`)].join("\n"),missing);
    return dataset;
  }
  /** Sends a dataset text to the engine and fetches what reading it came to. Both can be larger than one message. */
  private async readDataset(text:string,checks:string[]):Promise<unknown> {
    const upload=`dataset-${randomUUID()}`;
    await this.sendPieces("observability/dataset-text",upload,Buffer.from(text),checks.length?{checks}:{});
    return await this.fetchAnswer("observability/dataset",upload);
  }
  /**
   * Runs every case of a dataset `options.trials` times and returns the report.
   *
   * `run` is your code: it is given one trial (the case, and a new folder that holds the
   * case's starting files), runs your agent there, and answers with the turn:
   * `trial.converse(session)` sends the case's `input`, or each of its `messages` in order,
   * and answers for you. A case of several messages is scored as one conversation, from its
   * first turn to its last. Cases and trials run one after the other. Each trial is scored
   * with the case's checks, then `options.scorers`.
   *
   * A trial is scored from the run record of its turn, which comes from the working journal,
   * so recording is not needed. `saveScores` and `maxDuration` checks need it.
   *
   * Throws `InvalidInput`, before anything is run, when the experiment's name or the number
   * of trials cannot be used, when a case names a check of your own that is not in
   * `options.checks`, or when a case starts from a folder and the dataset was read from
   * text. After that nothing throws: what goes wrong in a trial is in the report, as that
   * trial's `error`.
   */
  async runEvals(dataset:Dataset,run:(trial:EvalTrial)=>EvalRan|Promise<EvalRan>,options:EvalOptions):Promise<EvalReport> {
    if (dataset===null||typeof dataset!=="object"||!Array.isArray(dataset.cases)||typeof run!=="function"||options===null||typeof options!=="object") throw new HarnessError("InvalidInput","runEvals needs a dataset, a function that runs one trial, and options with the experiment's name");
    const trials=options.trials??1;
    const limit=options.trialTimeoutMs??30*60*1000;
    if (typeof limit!=="number"||!(limit>0)||limit>2147483647) throw new HarnessError("InvalidInput","trialTimeoutMs must be a number of milliseconds above 0, at most 2147483647 (about 24 days)");
    if (options.labels!==undefined&&(options.labels===null||typeof options.labels!=="object"||Array.isArray(options.labels)||Object.values(options.labels).some(v=>typeof v!=="string"))) throw new HarnessError("InvalidInput","labels must be an object of names with text values");
    const lists=dataset.cases.map(c=>{
      if (c.workspace!==undefined&&"dir" in c.workspace&&dataset.dir===null) throw new HarnessError("InvalidInput",`Case \`${c.id}\` starts from the folder \`${c.workspace.dir}\`, and the dataset was read from text, so there is no folder to look in. Read the file with loadDataset`);
      return [...caseScorers(c,options.checks),...(options.scorers??[])];
    });
    if (options.onTrial!==undefined&&typeof options.onTrial!=="function") throw new HarnessError("InvalidInput","onTrial must be a function");
    if (options.resultsFile!==undefined&&(typeof options.resultsFile!=="string"||options.resultsFile==="")) throw new HarnessError("InvalidInput","resultsFile must be the path of a file");
    if (options.recordsFile!==undefined&&(typeof options.recordsFile!=="string"||options.recordsFile===""||options.recordsFile===options.resultsFile)) throw new HarnessError("InvalidInput","recordsFile must be the path of a file, not the results file");
    // Opened before the first trial: a file that cannot be written costs nothing.
    if (options.recordsFile!==undefined) await appendFile(options.recordsFile,"").catch(e=>{throw new HarnessError("InvalidInput",`The records file ${options.recordsFile} cannot be written: ${e instanceof Error?e.message:String(e)}`);});
    const earlier=options.resultsFile===undefined?undefined:await readResultsFile(options.resultsFile);
    const startedMs=Date.now();
    const input=(results:unknown[],finishedMs?:number)=>({
      experiment:options.experiment,dataset_digest:dataset.digest,case_ids:dataset.cases.map(c=>c.id),case_tags:dataset.cases.map(c=>c.tags),case_checks:lists.map(l=>l.length),
      trials,results,started_ms:startedMs,...(finishedMs===undefined?{}:{finished_ms:finishedMs}),...(options.labels?{labels:options.labels}:{}),
      ...(options.only===undefined?{}:{only:options.only}),...(options.passMark===undefined?{}:{pass_mark:options.passMark}),...(earlier===undefined?{}:{results_file_text:earlier}),
    });
    // The engine's rules refuse what they cannot use (a name, a count, a label, an experiment
    // too large to count, a results file of another experiment) and say, before anything
    // runs, which cases and trials are still to be run.
    const plan=await this.countTrials(input([]));
    const at=new Map(dataset.cases.map((c,n)=>[c.id,n]));
    const todo=plan.cases.flatMap(c=>c.trials.filter(t=>!t.resumed).map(t=>[at.get(c.id)!,t.trial] as const));
    const total=plan.totals.trials;
    let done=plan.totals.trialsResumed;
    if (options.saveScores!==undefined&&typeof options.saveScores!=="boolean") throw new HarnessError("InvalidInput","saveScores must be true or false");
    if (options.saveScores) {
      await this.saveScores(options.experiment);
      // Trials from the results file are saved again: the earlier run can have stopped after
      // writing a trial's line and before saving its scores. Scores already there count as the same.
      for (const c of plan.cases) for (const t of c.trials) {
        if (!t.resumed||t.error!==undefined) continue;
        await this.saveScores(options.experiment,{case_id:c.id,trial:t.trial,session_id:t.sessionId,turn_id:t.turnId,results:t.results.map(r=>({criterion:r.criterion,outcome:r.outcome,...(r.optional?{optional:true}:{}),
          ...(r.value!==undefined?{value:r.value}:{}),...(r.reason!==undefined?{reason:r.reason}:{}),...(r.kind!==undefined?{kind:r.kind}:{}),...(r.version!==undefined?{version:r.version}:{}),...(r.judge!==undefined?{judge:r.judge}:{})}))});
      }
    }
    const said=(e:unknown):string=>e instanceof Error?e.message:String(e);
    const results:Record<string,unknown>[]=[];
    for (const [n,trial] of todo) {
      const testCase=dataset.cases[n]!;
      {
        const started=Date.now();
        const result:Record<string,unknown>={case_id:testCase.id,trial};
        const stage=async<T>(what:string,work:()=>T|Promise<T>):Promise<T>=>{try{return await work();}catch(e){throw new Error(`${what}: ${said(e)}`);}};
        let dir:string|undefined;
        let kept:unknown;
        let outcome:ScoreOutcome="error";
        try {
          if (lists[n]!.length===0) throw new Error("The case has no checks, so there is nothing to score. Give the case `checks`, or give runEvals `scorers`");
          dir=await stage("The trial's folder could not be made",()=>trialFolder(dataset,testCase));
          const folder=dir;
          // The engine is told the folder is a trial's, so checks on live turns leave the trial's turns to the runner.
          await stage("The trial's folder could not be named to the engine",()=>this.request("observability/evals-trial",{dir:folder,open:true}));
          const before=await stage("The trial's folder could not be listed",()=>snapshotFiles(folder,options.snapshot));
          const stop=new AbortController();
          let timer:ReturnType<typeof setTimeout>|undefined;
          const late=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{stop.abort();reject(new Error(`The app's code did not answer within ${limit/1000} seconds, the time one trial may take`));},limit);});
          let ran:EvalRan;
          const running=stage("The app's code failed",()=>run({case:testCase,dir:folder,trial,signal:stop.signal,converse:session=>converse(testCase,session,stop.signal)}));
          // A function that fails after its time is up has nobody waiting for it.
          running.catch(()=>{});
          try { ran=await Promise.race([running,late]); }
          finally { clearTimeout(timer); }
          if (typeof ran?.sessionId!=="string"||typeof ran?.turnId!=="string") throw new Error("The app's code failed: it must answer with { sessionId, turnId }");
          if (ran.fromTurnId!==undefined&&typeof ran.fromTurnId!=="string") throw new Error("The app's code failed: `fromTurnId` must be a turn ID");
          // A conversation is scored from its first turn, so the runner must know it.
          if (testCase.messages!==undefined&&ran.fromTurnId===undefined) throw new Error("The case is a conversation (`messages`), so it is scored from its first turn: answer with { sessionId, turnId, fromTurnId }, or with trial.converse(session)");
          result.session_id=ran.sessionId; result.turn_id=ran.turnId;
          if (ran.fromTurnId!==undefined&&ran.fromTurnId!==ran.turnId) result.from_turn_id=ran.fromTurnId;
          // Recorded steps are written in the background; the record is read after them.
          await stage("The recording could not be flushed",()=>this.flush(5000));
          const wire=await stage("The run record could not be read",()=>this.runRecordWire({sessionId:ran.sessionId,turnId:ran.turnId,...(typeof result.from_turn_id==="string"?{fromTurnId:result.from_turn_id}:{})}));
          const record=runRecordFromWire(wire);
          result.record_digest=record.digest;
          const after=await stage("The trial's folder could not be listed",()=>snapshotFiles(folder,options.snapshot));
          result.usage=usageWire(record.usage);
          if (record.config) result.setup={agent:record.config.agent,model:record.config.model,bundle_digest:record.config.bundleDigest,tool_schema_digest:record.config.toolSchemaDigest};
          const verdict=await stage("The run could not be scored",()=>this.runScorers({record,files:{before,after}},lists[n]!,options.timeoutMs===undefined?{}:{timeoutMs:options.timeoutMs}));
          // A judge's result keeps who judged, so its saved score names the judge model.
          // Each result keeps its reason, its measured value and what made it, so the report and saved scores have them.
          result.results=verdict.results.map(r=>({criterion:r.criterion,outcome:r.outcome,...(r.optional?{optional:true}:{}),...(r.scoredBy==="model"&&r.settings?.judge?{judge:r.settings.judge}:{}),
            ...(r.reason?{reason:r.reason}:{}),...(r.value!==undefined?{value:r.value}:{}),...(r.kind!==undefined?{kind:r.kind}:{}),...(r.version!==undefined?{version:r.version}:{})}));
          outcome=verdict.outcome;
          kept=wire;
        } catch (e) { delete result.results; result.error=said(e).slice(0,4000); outcome="error"; kept=undefined; }
        // Closed before the folder is removed: a session can hold files in it open. A session
        // the app closed itself, or never had, is not the trial's problem.
        if (!options.keepSessions&&typeof result.session_id==="string") await this.request("agent/close",{session_id:result.session_id}).catch(()=>{});
        // A folder that cannot be removed is left behind and named in the report; the trial's result stands.
        if (dir!==undefined&&!await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100}).then(()=>true,()=>false)) result.left_folder=dir;
        result.duration_ms=Date.now()-started;
        // Before the results line: a run that stops in between runs the trial again.
        if (options.recordsFile!==undefined&&kept!==undefined) {
          const line={experiment:options.experiment,case_id:result.case_id,trial:result.trial,session_id:result.session_id,turn_id:result.turn_id,record_digest:result.record_digest,record:kept,...(typeof result.from_turn_id==="string"?{from_turn_id:result.from_turn_id}:{})};
          try { await appendFile(options.recordsFile,JSON.stringify(line)+"\n"); }
          catch (e) { throw new HarnessError("Remote",`The records file ${options.recordsFile} could not be written, so the run stopped. The trials written so far are kept; run again with the same files to go on: ${said(e)}`); }
        }
        // Written before the next trial starts: a run that stops loses at most the trial it was in.
        if (options.resultsFile!==undefined) {
          try { await appendFile(options.resultsFile,JSON.stringify({...result,experiment:options.experiment,dataset_digest:dataset.digest})+"\n"); }
          catch (e) { throw new HarnessError("Remote",`The results file ${options.resultsFile} could not be written, so the run stopped. The trials written so far are kept; run again with the same file to go on: ${said(e)}`); }
        }
        // Saved after the line is written: a run that stops in between saves them when it is
        // started again with the same file.
        if (options.saveScores&&result.error===undefined) await this.saveScores(options.experiment,result);
        done++;
        options.onTrial?.({caseId:testCase.id,trial,outcome,...(typeof result.error==="string"?{error:result.error}:{}),done,total});
        results.push(result);
      }
    }
    const report=await this.countTrials(input(results,Math.max(Date.now(),startedMs)));
    // With its scores, the report is saved too, so the run can be found by its name.
    if (options.saveScores) {
      try { await this.saveReport(report); }
      catch (e) { throw new HarnessError("Remote",`The report was made, and its scores saved, but the report itself could not be saved: ${said(e)}${options.resultsFile!==undefined?". The results file has every trial: run again with it to make the report again without running any trial":""}`); }
    }
    return report;
  }
  /**
   * Saves a report in the engine's recording store under its experiment's name, in place of one saved before
   * under that name. `runEvals` does this itself with `saveScores`; call it for a report read back from a file.
   * Kept as long as scores are; deleting a session one of its trials ran in deletes it too, since it names the
   * session and its reasons can quote it. Needs recording with `evaluations: true`.
   */
  async saveReport(report:EvalReport):Promise<EvalSavedExperiment> {
    const upload=`experiment-${randomUUID()}`;
    await this.sendPieces("observability/eval-experiment-put",upload,Buffer.from(hostJson(reportToWire(report))));
    const answer=await this.request("observability/eval-experiment-save",{upload}) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    return savedExperimentFromWire(answer?.listed);
  }
  /**
   * Saved experiments, newest first: each one's name, when it was saved, its totals, its labels, and the agents
   * and models it ran with. `since` is a time in milliseconds since 1970; `limit` is 1 to 100 (default 25); go on
   * with a page's `nextBefore` as `before`. Read one whole with `experimentReport`.
   */
  async listExperiments(options:{since?:number;before?:EvalSavedAt;limit?:number}={}):Promise<EvalExperimentPage> {
    const limit=options.limit??25, since=options.since??0;
    if (!Number.isSafeInteger(limit)||limit<1||limit>100) throw new HarnessError("InvalidInput","`limit` is 1 to 100");
    if (!Number.isSafeInteger(since)||since<0) throw new HarnessError("InvalidInput","`since` is a time in milliseconds since 1970");
    const before=options.before===undefined?null:{saved_ms:options.before.savedMs,experiment:options.before.experiment};
    const answer=await this.request("observability/eval-experiments",{since_ms:since,before,limit}) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    if (!Array.isArray(answer?.experiments)) throw new HarnessError("Remote","The engine returned a malformed answer");
    const next=answer.next_before as {saved_ms:number;experiment:string}|null|undefined;
    return {experiments:answer.experiments.map(savedExperimentFromWire),...(next?{nextBefore:{savedMs:next.saved_ms,experiment:next.experiment}}:{})};
  }
  /** The report saved under an experiment's name, or `undefined` when there is none. */
  async experimentReport(experiment:string):Promise<EvalReport|undefined> {
    const upload=`saved-${randomUUID()}`;
    const answer=await this.request("observability/eval-experiment",{experiment,upload}) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    if (answer?.found!==true) return undefined;
    const whole=await this.fetchAnswer("observability/eval-report",upload) as Record<string,unknown>|null;
    return reportFromWire(whole?.report,whole?.text);
  }
  /** Compares two saved experiments by name, as `compareReports` compares two reports. Throws `InvalidInput` naming one that has no saved report. */
  async compareExperiments(before:string,after:string):Promise<EvalComparison> {
    return await this.compareReports(await this.savedReport(before),await this.savedReport(after));
  }
  /** Sets saved experiments side by side by name, as `benchmarkReports` does: each experiment is a variant, named by the experiment. */
  async benchmarkExperiments(experiments:string[],options:{prices?:Record<string,ModelPrice>}={}):Promise<EvalBenchmark> {
    if (!Array.isArray(experiments)) throw new HarnessError("InvalidInput","benchmarkExperiments needs a list of experiment names");
    const reports:{name:string;report:EvalReport}[]=[];
    for (const name of experiments) reports.push({name,report:await this.savedReport(name)});
    return await this.benchmarkReports(reports,options);
  }
  /** Deletes the report saved under an experiment's name. Its scores stay. True when there was one. */
  async deleteExperiment(experiment:string):Promise<boolean> {
    const answer=await this.request("observability/eval-experiment-delete",{experiment}) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    return answer?.deleted===true;
  }
  private async savedReport(experiment:string):Promise<EvalReport> {
    const report=await this.experimentReport(experiment);
    if (report===undefined) throw new HarnessError("InvalidInput",`There is no saved report of the experiment \`${experiment}\`. Reports are saved by runs with saveScores, or with saveReport`);
    return report;
  }
  /** Saves the scores of one trial in the recording store, or without a trial says whether they can be saved. What the engine refuses stops the run. */
  private async saveScores(experiment:string,trial?:Record<string,unknown>):Promise<void> {
    const answer=await this.request("observability/eval-save",{experiment,...(trial===undefined?{}:{trial})}) as Record<string,unknown>|null;
    if (typeof answer?.invalid!=="string") return;
    if (trial===undefined) throw new HarnessError("InvalidInput",`Scores cannot be saved: ${answer.invalid}`);
    throw new HarnessError("Remote",`The scores of a trial could not be saved, so the run stopped: ${answer.invalid}`);
  }
  /**
   * Compares two reports, an earlier one and a later one, by the engine's rules: first what
   * was not the same in how they ran (the dataset, the agent, the model, the tools, your
   * labels, the trials), then the cases that got worse or better. `text` has it for a person.
   *
   * A report read back from a file written with `JSON.stringify` can be given as it is.
   * Throws `InvalidInput` when a report is of another format version or lists a case twice.
   */
  /**
   * Runs the same cases once per variant (a model, a prompt, a setting) and sets the runs side by side:
   * pass rate, whether a change could be chance, p50 and p95 time, tokens and, for models you give a price
   * for, cost per trial. `run` is called for every trial with the variant, and starts the agent the way that
   * variant says. Each variant is an experiment of its own, named `<experiment>-<variant>`, with the label
   * `variant`; with `resultsFile`, each writes its own file (`results.haiku.jsonl` for `results.jsonl`).
   */
  async runBenchmark<V extends EvalVariant>(dataset:Dataset,variants:V[],run:(trial:EvalTrial,variant:V)=>EvalRan|Promise<EvalRan>,options:EvalOptions&{prices?:Record<string,ModelPrice>}):Promise<{reports:{name:string;report:EvalReport}[];benchmark:EvalBenchmark}> {
    if (!Array.isArray(variants)||variants.length<2||variants.length>20||variants.some(v=>v===null||typeof v!=="object"||typeof v.name!=="string")) throw new HarnessError("InvalidInput","runBenchmark needs 2 to 20 variants, each with a `name`");
    if (typeof run!=="function"||options===null||typeof options!=="object") throw new HarnessError("InvalidInput","runBenchmark needs a function that runs one trial of a variant, and options with the experiment's name");
    const {prices,...shared}=options;
    pricesToWire(prices);
    // The engine checks the names before the first variant runs, so a bad one costs nothing.
    refusedInWords(await this.request("observability/eval-bench-check",{experiment:shared.experiment,names:variants.map(v=>v.name)}));
    const reports:{name:string;report:EvalReport}[]=[];
    for (const variant of variants) {
      const per=(path:string|undefined)=>path===undefined?undefined:(()=>{const ext=extname(path);return `${path.slice(0,path.length-ext.length)}.${variant.name}${ext}`;})();
      const file=per(shared.resultsFile), records=per(shared.recordsFile);
      const report=await this.runEvals(dataset,trial=>run(trial,variant),{...shared,experiment:`${shared.experiment}-${variant.name}`,labels:{...(shared.labels??{}),variant:variant.name},...(file===undefined?{}:{resultsFile:file}),...(records===undefined?{}:{recordsFile:records})});
      reports.push({name:variant.name,report});
    }
    return {reports,benchmark:await this.benchmarkReports(reports,{prices})};
  }
  /**
   * Sets reports of the same cases side by side, as `runBenchmark` does: for reports saved by separate runs,
   * such as one CI job per model. Throws `InvalidInput` when they did not run the same cases of one dataset.
   */
  async benchmarkReports(variants:{name:string;report:EvalReport}[],options:{prices?:Record<string,ModelPrice>}={}):Promise<EvalBenchmark> {
    if (!Array.isArray(variants)) throw new HarnessError("InvalidInput","benchmarkReports needs a list of variants, each with a name and a report");
    const wire={variants:variants.map(v=>({name:v?.name,report:reportToWire(v?.report)})),prices:pricesToWire(options.prices)};
    const upload=`bench-${randomUUID()}`;
    await this.sendPieces("observability/eval-bench",upload,Buffer.from(hostJson(wire)));
    const answer=await this.fetchAnswer("observability/eval-bench-table",upload) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    return benchmarkFromWire(answer?.benchmark,answer?.text);
  }
  async compareReports(before:EvalReport,after:EvalReport):Promise<EvalComparison> {
    const upload=`compare-${randomUUID()}`;
    await this.sendPieces("observability/eval-compare",upload,Buffer.from(hostJson({before:reportToWire(before),after:reportToWire(after)})));
    const answer=await this.fetchAnswer("observability/eval-comparison",upload) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    return comparisonFromWire(answer?.comparison,answer?.text);
  }
  /** Has the engine count what a runner collected. The results and the report can both be larger than one message. */
  private async countTrials(input:Record<string,unknown>):Promise<EvalReport> {
    const upload=`report-${randomUUID()}`;
    await this.sendPieces("observability/eval-trials",upload,Buffer.from(hostJson(input)));
    const answer=await this.fetchAnswer("observability/eval-report",upload) as Record<string,unknown>|null;
    if (typeof answer?.invalid==="string") throw new HarnessError("InvalidInput",answer.invalid);
    return reportFromWire(answer?.report,answer?.text);
  }
  /** Fetches an answer the engine made from uploaded text, piece by piece. */
  private async fetchAnswer(method:string,upload:string):Promise<unknown> {
    let answer="",offset=0;
    for (;;) {
      const part=await this.request(method,{upload,offset}) as Record<string,unknown>|null;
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
  private async readRunRecord(q:{sessionId:string;turnId:string;fromTurnId?:string}):Promise<unknown> {
    let text="",offset=0,digest:string|null=null;
    for (;;) {
      const part=await this.request("observability/run-record",{session_id:q.sessionId,turn_id:q.turnId,offset,digest,...(q.fromTurnId!==undefined?{from_turn_id:q.fromTurnId}:{})}) as Record<string,unknown>;
      if (typeof part?.invalid==="string") throw new HarnessError("InvalidInput",part.invalid);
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
  /**
   * Past turns across sessions, newest first, from the journal; works with recording off. A page can hold fewer than
   * `limit` turns when trials or sub-runs were left out, or when a filter looked at its most turns: go on with
   * `next_before`. `preview: true` gives each turn the start of its request and last reply, to tell turns apart.
   */
  async listRuns(q:RunFilter&{before?:number;limit?:number;preview?:boolean}={}):Promise<RunPage> {
    const limit=q.limit??50;
    if(!Number.isSafeInteger(limit)||limit<1||limit>500||(q.before!==undefined&&!Number.isSafeInteger(q.before)))throw new HarnessError("InvalidInput","`limit` is 1 to 500, and `before` a cursor from an earlier page");
    return refusedInWords(await this.request("observability/runs",{...runFilterWire(q),limit,...(q.before!==undefined?{before:q.before}:{}),...(q.preview?{preview:true}:{})})) as RunPage;
  }
  /**
   * Saved scores, newest first: each with its outcome in a word, its reason and what made it, and the session and
   * turn it is about while the journal holds them. `turnId` needs `sessionId`. `limit` is 1 to 500 (default 100).
   * Reads at most 20,000 scores of the window, newest first; `complete` is false when it stopped there without
   * finding `limit` that match, or when the answer reached its size limit (about 600 KB): narrow the query. Needs recording with
   * `evaluations: true`.
   */
  async scores(q:{sessionId?:string;turnId?:string;name?:string;outcome?:SavedScore["outcome"];since?:Date|number;until?:Date|number;limit?:number}={}):Promise<{scores:SavedScore[];complete:boolean}> {
    const since=msOf(q.since,"since"), until=msOf(q.until,"until");
    const answer=refusedInWords(await this.request("observability/scores",{
      ...(q.sessionId!==undefined?{session_id:q.sessionId}:{}),...(q.turnId!==undefined?{turn_id:q.turnId}:{}),
      ...(q.name!==undefined?{name:q.name}:{}),...(q.outcome!==undefined?{outcome:q.outcome}:{}),
      ...(since!==undefined?{since_ms:since}:{}),...(until!==undefined?{until_ms:until}:{}),...(q.limit!==undefined?{limit:q.limit}:{}),
    })) as {scores:Record<string,unknown>[];complete:boolean};
    const textOrNull=(v:unknown)=>typeof v==="string"?v:null;
    return {complete:answer.complete,scores:answer.scores.map(s=>({
      id:String(s.id),name:String(s.name),outcome:s.outcome as SavedScore["outcome"],score:s.score??null,explanation:textOrNull(s.explanation),
      evaluator:s.evaluator as SavedScore["evaluator"],createdMs:Number(s.created_ms),recordedMs:Number(s.recorded_ms),
      sessionId:textOrNull(s.session_id),turnId:textOrNull(s.turn_id),sessionHash:String(s.session_hash),turnHash:String(s.turn_hash),
      datasetCase:textOrNull(s.dataset_case),experiment:textOrNull(s.experiment),
    }))};
  }
  /**
   * Checks past turns with a live rule's turn checks, as if they had just ended: the turns of `agent` that the rule's
   * `when` covers, narrowed by `options`, newest first. Ready-made checks and judges run in the engine; checks written
   * as code run here. Gives a report (`text` to print); with `save`, saves the scores as the rule's live scores.
   *
   * Each judge check is a model call per turn. Conversation checks are not made here: `scoreConversation` makes them
   * on one conversation. The rule need not be registered with `evaluate`.
   */
  async checkPast(agent:string,rule:EvalRule,options:PastOptions={}):Promise<PastReport> {
    if(typeof agent!=="string"||agent==="")throw new HarnessError("InvalidInput","checkPast needs the agent whose turns to check");
    if(rule===null||typeof rule!=="object"||typeof rule.name!=="string")throw new HarnessError("InvalidInput","checkPast needs a rule with a `name`");
    const checks=rule.turn??[];
    if(!checks.length)throw new HarnessError("InvalidInput","the rule has no turn checks to make on past turns");
    if(checks.some(s=>s.spec&&FILE_CHECKS.has(s.spec.type)))throw new HarnessError("InvalidInput","a file check needs folder listings from before the turn, which a past turn does not have");
    const limit=options.limit??100;
    if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw new HarnessError("InvalidInput","`limit` is 1 to 1000 turns");
    if(options.sample!==undefined&&!(options.sample>0&&options.sample<=1))throw new HarnessError("InvalidInput","`sample` is more than 0 and at most 1");
    const labels={...(options.labels??{})};
    for(const [k,v] of Object.entries(rule.when?.labels??{})){
      if(labels[k]!==undefined&&labels[k]!==v)throw new HarnessError("InvalidInput","the options ask for a label the rule's `when` does not");
      labels[k]=v;
    }
    const tool=rule.when?.toolCalled;
    if(tool!==undefined&&options.toolCalled!==undefined&&options.toolCalled!==tool)throw new HarnessError("InvalidInput","the options ask for another tool than the rule's `when`");
    const filter:RunFilter={
      agent,since:options.since,until:options.until,sessionId:options.sessionId,failedCheck:options.failedCheck,contains:options.contains,
      ...(Object.keys(labels).length?{labels}:{}),
      // A live rule's `when` counts a call however it went.
      ...(tool!==undefined?{toolCalled:tool,toolOutcome:options.toolOutcome??"attempted"}:options.toolCalled!==undefined?{toolCalled:options.toolCalled,toolOutcome:options.toolOutcome}:options.toolOutcome!==undefined?{toolOutcome:options.toolOutcome}:{}),
      ...(options.sample!==undefined?{sample:{rule:rule.name,share:options.sample}}:{}),
    };
    // Refused now, not after every check (and judge call) has been made.
    if(options.save)refusedInWords(await this.request("observability/rule-save",{agent,rule:rule.name}));
    const picked:{sessionId:string;turnId:string;asked?:string}[]=[];
    let before:number|undefined, complete=true, turnsRead=0, notSampled=0;
    for(;;){
      const page=await this.listRuns({...filter,limit:500,preview:true,...(before!==undefined?{before}:{})});
      turnsRead+=page.turns_read??0; notSampled+=page.not_sampled??0;
      for(const r of page.runs.filter(r=>r.status!=="running")){
        if(picked.length===limit){complete=false;break;}
        picked.push({sessionId:r.session_id,turnId:r.turn_id,...(typeof r.preview?.input==="string"?{asked:r.preview.input}:{})});
      }
      if(!complete||page.next_before===null)break;
      before=page.next_before;
    }
    // The engine makes the report from the verdicts, in parts that each fit one message:
    // each part goes with the report of the parts before.
    let turns:Record<string,unknown>[]=[], size=0, made:{report:Record<string,unknown>;text:string;passed_all:boolean}|undefined;
    let saved=0, alreadySaved=0, savedDifferently=0;
    const send=async()=>{
      made=refusedInWords(await this.request("observability/past-report",{rule:rule.name,turns,turns_read:turnsRead,not_sampled:notSampled,complete,saved,already_saved:alreadySaved,saved_differently:savedDifferently,
        ...(made?{so_far:made.report}:{})})) as typeof made;
      turns=[]; size=0;
    };
    const add=async(turn:Record<string,unknown>)=>{
      const length=JSON.stringify(turn).length;
      if(turns.length&&size+length>PAST_PART_BYTES)await send();
      turns.push(turn); size+=length;
    };
    for(const turn of picked){
      let wire:unknown;
      try { wire=(await this.scoreRaw({record:await this.runRecord(turn)},checks)).wire; }
      catch(e) { await add({session_id:turn.sessionId,turn_id:turn.turnId,error:(e instanceof Error?e.message:String(e)).slice(0,2000)}); continue; }
      if(options.save){
        const answer=refusedInWords(await this.request("observability/rule-save",{agent,rule:rule.name,verdict:wire})) as Record<string,number>;
        saved+=answer.saved??0; alreadySaved+=answer.already_saved??0; savedDifferently+=(answer.saved_differently??0)+(answer.not_saved??0);
      }
      // Only what the report reads goes to it: each check's name, outcome and reason.
      const v=wire as {results?:Record<string,unknown>[]}&Record<string,unknown>;
      await add({session_id:turn.sessionId,turn_id:turn.turnId,...(turn.asked!==undefined?{asked:turn.asked}:{}),
        verdict:{...v,results:(v.results??[]).map(r=>({...r,reason:String(r.reason??"").slice(0,600),evidence_ids:[],settings:undefined}))}});
    }
    await send();
    const r=made!.report as {rule:string;turns:number;passed:number;failed:number;undecided:number;errored:number;not_checked:number;turns_read:number;not_sampled:number;complete:boolean;
      checks:PastCheck[];failures:{session_id:string;turn_id:string;check:string;outcome:PastReport["failures"][number]["outcome"];reason:string;asked?:string}[];errors:{session_id:string;turn_id:string;why:string}[];saved:number;already_saved:number;saved_differently:number};
    return {rule:r.rule,turns:r.turns,passed:r.passed,failed:r.failed,undecided:r.undecided,errored:r.errored,notChecked:r.not_checked,turnsRead:r.turns_read,notSampled:r.not_sampled,complete:r.complete,
      checks:r.checks,failures:r.failures.map(f=>({sessionId:f.session_id,turnId:f.turn_id,check:f.check,outcome:f.outcome,reason:f.reason,...(f.asked!==undefined?{asked:f.asked}:{})})),
      errors:r.errors.map(e=>({sessionId:e.session_id,turnId:e.turn_id,why:e.why})),saved:r.saved,alreadySaved:r.already_saved,savedDifferently:r.saved_differently,passedAll:made!.passed_all,text:made!.text};
  }
  /** Saved scores per check, by hour or day (UTC), from `since` to `until` (now by default). At most 90 days. */
  async scoreTrend(q:ScoreFilter&{since:Date|number;until?:Date|number;bucket?:"hour"|"day"}):Promise<ScoreTrend> {
    const until=msOf(q.until,"until");
    return refusedInWords(await this.request("observability/score-trend",{since_ms:msOf(q.since,"since"),...(until!==undefined?{until_ms:until}:{}),bucket:q.bucket??"hour",...scoreFilterWire(q)})) as ScoreTrend;
  }
  /** The checks whose pass rate in the last `windowHours` is lower than in the `baselineHours` before, by at least `fall`. */
  async scoreDrops(q:ScoreFilter&DropRule={}):Promise<ScoreDrops> {
    return refusedInWords(await this.request("observability/score-drops",{...dropRuleWire(q),...scoreFilterWire(q)})) as ScoreDrops;
  }
  /**
   * Writes the saved scores of a window to `path`, one JSON object per line, oldest first: `{"recorded_ms":…,"evaluation":{…},"labels":{…}}`,
   * with the labels of the score's turn while the journal holds it.
   * Replaces the file. Returns how many. Each score's reason (`explanation`) can quote the conversation, so it is left out
   * unless `includeReasons: true`.
   */
  async exportScores(path:string,q:ScoreFilter&{since:Date|number;until?:Date|number;includeReasons?:boolean}):Promise<number> {
    const {open,rename,rm}=await import("node:fs/promises");
    const since=msOf(q.since,"since"), until=msOf(q.until,"until");
    const beside=`${path}.part`;
    const file=await open(beside,"w");
    let written=0;
    try {
      let after:unknown=null;
      for(;;){
        const page=refusedInWords(await this.request("observability/score-export",{since_ms:since,...(until!==undefined?{until_ms:until}:{}),...(after!==null?{after}:{}),...(q.includeReasons?{include_reasons:true}:{}),...scoreFilterWire(q)})) as {scores:unknown[];next_after:unknown};
        if(page.scores.length)await file.write(page.scores.map(s=>JSON.stringify(s)+"\n").join(""));
        written+=page.scores.length;
        if(page.next_after===null||page.next_after===undefined)break;
        after=page.next_after;
      }
      await file.close();
      await rename(beside,path);
      return written;
    } catch(e) {
      await file.close().catch(()=>{});
      await rm(beside,{force:true}).catch(()=>{});
      throw e;
    }
  }
  /**
   * Asks for drops every `everyMinutes` (default 60; the first time now) and calls `onDrop` once for each check
   * that starts to drop; it is called again only after the check recovered. A failed ask goes to `onError`.
   */
  onDrop(onDrop:(fall:ScoreFall)=>void,q:ScoreFilter&DropRule&{everyMinutes?:number;onError?:(error:unknown)=>void}={}):{stop():void} {
    const every=(q.everyMinutes??60)*60_000;
    if(!Number.isFinite(every)||every<1000)throw new HarnessError("InvalidInput","Drops are asked for at most once a second");
    let dropping=new Set<string>();
    let timer:ReturnType<typeof setTimeout>|undefined;
    let stopped=false;
    const ask=async()=>{
      try {
        const found=await this.scoreDrops(q);
        const now=new Set<string>();
        for(const fall of found.drops){
          const key=JSON.stringify([fall.name,fall.experiment]);
          now.add(key);
          if(!dropping.has(key)){try{onDrop(fall);}catch(e){q.onError?.(e);}}
        }
        dropping=now;
      } catch(e) { q.onError?.(e); }
      if(!stopped){timer=setTimeout(()=>void ask(),every);timer.unref?.();}
    };
    void ask();
    return {stop(){stopped=true;if(timer)clearTimeout(timer);}};
  }
  /**
   * Deletes one session's journal: its messages, replies, tool results and attachments, and, with recording on, its
   * recorded steps and saved scores (a score's reason can quote the conversation). Not undone. The helpers (sub-agents)
   * the session started go with it, with their team's record; `sessions` lists every session deleted. Kept, and the
   * error says why: while the session or a helper is running, a helper alone (delete the conversation that started
   * it), a member of a team, and under compliance capture. `recordingKept` says why the recording's part could not be
   * deleted, when it could not; the journal's part is gone either way.
   */
  async deleteSession(sessionId:string):Promise<{sessions:string[];entries:number;recordedSteps?:number;scores?:number;recordingKept?:string}> {
    const answer=refusedInWords(await this.request("observability/journal-delete",{session_id:sessionId})) as {sessions?:string[];entries:number;recorded_steps?:number;scores?:number;recording_kept?:string};
    return {sessions:answer.sessions??[sessionId],entries:answer.entries,...(answer.recorded_steps!==undefined?{recordedSteps:answer.recorded_steps}:{}),...(answer.scores!==undefined?{scores:answer.scores}:{}),...(answer.recording_kept!==undefined?{recordingKept:answer.recording_kept}:{})};
  }
  /**
   * Adds an ended turn to a dataset file as a case: its request as `input`, the checks (default `finished`),
   * and `source` naming the turn. Creates the file when there is none; refuses an ID it already has. Returns the
   * case's ID. The starting folder is not saved: add `workspace` to the line when the turn depended on files.
   *
   * A turn later in a conversation is saved with the user's messages before it, as `messages`, so a replay gives the
   * agent what the user said earlier; the case's checks then score the whole conversation. `onlyThisTurn: true` saves
   * the turn's request alone.
   */
  async saveCase(turn:{sessionId:string;turnId:string},file:string,options:{id?:string;checks?:Scorer[];tags?:string[];expected?:string;onlyThisTurn?:boolean}={}):Promise<string> {
    const checks=(options.checks??[]).map(s=>{
      if(!s.spec)throw new HarnessError("InvalidInput","a check written as code has no form in a dataset file; name it there with a registered `type` instead");
      return {...s.spec,...(s.renamed?{name:s.criterion}:{}),...(s.optional?{optional:true}:{})};
    });
    const answer=refusedInWords(await this.request("observability/case-from-turn",{session_id:turn.sessionId,turn_id:turn.turnId,tags:options.tags??[],
      ...(checks.length?{checks}:{}),...(options.id!==undefined?{id:options.id}:{}),...(options.expected!==undefined?{expected:options.expected}:{}),...(options.onlyThisTurn?{only_this_turn:true}:{})})) as {line:string};
    const id=(JSON.parse(answer.line) as {id:string}).id;
    let existing="";
    try { existing=await readFile(file,"utf8"); } catch(e) { if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e; }
    existing.split("\n").forEach((text,n)=>{
      if(!text.trim())return;
      let found:unknown;
      try { found=JSON.parse(text); } catch { throw new HarnessError("InvalidInput",`${file}: line ${n+1} is not a case, so the file was left as it is`); }
      if((found as {id?:unknown}|null)?.id===id)throw new HarnessError("InvalidInput",`${file} already has a case \`${id}\`; give another \`id\``);
    });
    await appendFile(file,`${existing&&!existing.endsWith("\n")?"\n":""}${answer.line}\n`);
    return id;
  }
  /**
   * Scores past turns with these checks, one after another, and returns a verdict (or why there is none)
   * for each. Nothing is saved. Turns come from a list, or from a filter: ended turns, newest first, at most
   * `limit` (default 100, up to 1000). File checks need folder listings from before a turn, so they are refused.
   */
  async scoreTurns(turns:{sessionId:string;turnId:string}[]|(RunFilter&{limit?:number}),list:Scorer[]):Promise<{sessionId:string;turnId:string;verdict?:RunVerdict;error?:string}[]> {
    if(!list.length)throw new HarnessError("InvalidInput","Give at least one check");
    if(list.some(s=>s.spec&&FILE_CHECKS.has(s.spec.type)))throw new HarnessError("InvalidInput","a file check needs folder listings from before the turn, which a past turn does not have");
    let picked:{sessionId:string;turnId:string}[];
    if(Array.isArray(turns)){
      if(turns.length>1000)throw new HarnessError("InvalidInput","At most 1000 turns at once");
      picked=turns;
    } else {
      const limit=turns.limit??100;
      if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw new HarnessError("InvalidInput","`limit` is 1 to 1000");
      const {limit:_,...filter}=turns;
      picked=[];
      let before:number|undefined;
      while(picked.length<limit){
        const page=await this.listRuns({...filter,limit:500,...(before!==undefined?{before}:{})});
        picked.push(...page.runs.filter(r=>r.status!=="running").map(r=>({sessionId:r.session_id,turnId:r.turn_id})));
        if(page.next_before===null)break;
        before=page.next_before;
      }
      picked=picked.slice(0,limit);
    }
    const out:{sessionId:string;turnId:string;verdict?:RunVerdict;error?:string}[]=[];
    for(const turn of picked){
      try { out.push({...turn,verdict:await this.runScorers({record:await this.runRecord(turn)},list)}); }
      catch(e) { out.push({...turn,error:e instanceof Error?e.message:String(e)}); }
    }
    return out;
  }
  /**
   * Scores a stretch of a session's ended turns as one conversation (default: all of them, at most 200), with
   * ready-made checks and judges as `evaluate`'s `conversation` runs them. Nothing is saved.
   */
  async scoreConversation(sessionId:string,list:Scorer[],options:{fromTurnId?:string;toTurnId?:string;maxPieces?:number}={}):Promise<{verdict:RunVerdict;turns:string[]}> {
    if(!Array.isArray(list)||!list.length)throw new HarnessError("InvalidInput","Give at least one check");
    const items=list.map(s=>engineItem(s,"scoreConversation"));
    const answer=refusedInWords(await this.request("observability/score-conversation",{session_id:sessionId,items,
      ...(options.fromTurnId!==undefined?{from_turn_id:options.fromTurnId}:{}),...(options.toTurnId!==undefined?{to_turn_id:options.toTurnId}:{}),
      ...(options.maxPieces!==undefined?{max_pieces:options.maxPieces}:{})})) as {verdict:unknown;turns:string[]};
    return {verdict:verdictFromWire(answer.verdict),turns:answer.turns};
  }
  /**
   * How a session is cut into conversations: by the ends the app gave (`endConversation`), idle time (default 30
   * minutes) and a turn cap (default 50). The last one has `endedBy: null` while it goes on.
   */
  async conversations(sessionId:string,options:{idleMinutes?:number;maxTurns?:number}={}):Promise<{turns:string[];background:string[];endedBy:"app"|"idle"|"turn_cap"|null;endedMs:number|null;ready:boolean}[]> {
    const answer=refusedInWords(await this.request("observability/conversations",{session_id:sessionId,
      ...(options.idleMinutes!==undefined?{idle_minutes:options.idleMinutes}:{}),...(options.maxTurns!==undefined?{max_turns:options.maxTurns}:{})})) as {conversations:{turns:string[];background:string[];ended_by:string|null;ended_ms:number|null;ready:boolean}[]};
    return answer.conversations.map(c=>({turns:c.turns,background:c.background,endedBy:c.ended_by as "app"|"idle"|"turn_cap"|null,endedMs:c.ended_ms,ready:c.ready}));
  }
  /**
   * Adds labels to a past turn (a name given again gets the new value) and returns all its labels. Rules that
   * already scored the turn are not run again; `scoreTurns` does that. Names must be declared on the agent.
   */
  async labelTurn(turn:{sessionId:string;turnId:string},labels:Record<string,string>):Promise<Record<string,string>> {
    return (refusedInWords(await this.request("observability/label-turn",{session_id:turn.sessionId,turn_id:turn.turnId,labels})) as {labels:Record<string,string>}).labels;
  }
  /** The labels a turn carries: the agent's, the session's and its own as they were when it was sent, and any added since. */
  async turnLabels(turn:{sessionId:string;turnId:string}):Promise<Record<string,string>> {
    return (refusedInWords(await this.request("observability/label-turn",{session_id:turn.sessionId,turn_id:turn.turnId})) as {labels:Record<string,string>}).labels;
  }
  /** Past turns added up: runs, durations, tokens and failures, by agent, model and tool. */
  async runSummary(q:RunFilter={}):Promise<RunSummary> {
    return refusedInWords(await this.request("observability/run-summary",runFilterWire(q))) as RunSummary;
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
