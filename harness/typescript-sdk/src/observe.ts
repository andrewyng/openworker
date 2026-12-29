import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import type { RecordingOptions } from './types.js';
import type { GuardrailEvidence, RunRecord } from './run-record.js';

/** For apps assembling one customer turn from multiple execution attempts.
 * Feed only the journal events of this turn. Never serialize callback inputs. */
export function observeGuardrails(
  events: Iterable<Pick<import('./types.js').JournalEvent, 'type' | 'data'>>,
): GuardrailEvidence | undefined {
  const decisions: GuardrailEvidence['decisions'] = [];
  const configured = new Map<string, [string, string]>();
  let known = false;
  for (const { type, data } of events) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    if (type === 'turn_started' && Array.isArray(data.guardrails)) {
      known = true;
      for (const pair of data.guardrails) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string')
          configured.set(JSON.stringify(pair), [pair[0], pair[1]]);
      }
    }
    if (type === 'safety_evaluation' && data.phase !== 'event') {
      const { check, version, phase, outcome, tool } = data;
      if (
        typeof check === 'string' &&
        typeof version === 'string' &&
        typeof phase === 'string' &&
        typeof outcome === 'string'
      )
        decisions.push({ check, version, phase, outcome, tool: typeof tool === 'string' ? tool : null });
    }
  }
  return known ? { configured: [...configured.values()], decisions } : undefined;
}

export interface BuiltInObserve {
  /** Private loopback URL. Its fragment authorizes reads. */
  readonly url: string;
  /** Publish a policy-filtered run record to this viewer's memory only. */
  show(record: RunRecord): Promise<void>;
  close(): Promise<void>;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** Start a separate read-only Observe process after Harness.start has opened its recording. */
export async function startObserve(
  recording: RecordingOptions,
  options: { executable?: string } = {},
): Promise<BuiltInObserve> {
  if (recording.database.type !== 'sqlite' || !isAbsolute(recording.database.path)) {
    throw new Error('Built-in Observe requires the absolute path to a SQLite recording.');
  }
  const child = spawn(
    options.executable ?? 'openworker-observe',
    ['--sdk', '--recording', recording.database.path, '--deployment', recording.deployment ?? 'sdk'],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    },
  );
  let closed = false;
  const stopped = new Promise<void>((resolve) =>
    child.once('close', () => {
      closed = true;
      resolve();
    }),
  );
  child.stdin.on('error', () => {
    child.kill();
  });
  const lines = createInterface({ input: child.stdout });
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Observe startup timed out'));
    }, 10000);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    void stopped.then(() => {
      clearTimeout(timer);
      reject(new Error('Observe exited before startup. Check the recording and binary.'));
    });
    lines.once('line', (line) => {
      clearTimeout(timer);
      try {
        const value: unknown = JSON.parse(line).url;
        if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/#\w+$/.test(value))
          throw new Error('Invalid Observe URL');
        resolve(value);
      } catch (err) {
        child.kill();
        reject(err);
      }
    });
  });
  return {
    url,
    async show(record) {
      if (closed || !child.stdin.writable) throw new Error('Observe is closed');
      const message =
        JSON.stringify({
          session: hash(record.sessionId),
          turn: hash(record.turnId),
          input: record.input,
          output: record.finalOutput,
          steps: record.steps,
          approvals: record.approvals,
          coverage: record.coverage,
        }) + '\n';
      if (Buffer.byteLength(message) > 262144) throw new Error('Observe evidence exceeds 256 KiB');
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(message, (err) => (err ? reject(err) : resolve())),
      );
    },
    async close() {
      if (!closed) child.stdin.end();
      await stopped;
    },
  };
}

export interface ObserveExport {
  /** Full OTLP/HTTP traces URL. HTTP is allowed only on loopback. */
  endpoint: string;
  /** Ingestion credential only. Do not send Observe's dashboard token. */
  token: string;
  service: string;
  version?: string;
  /** Online policies need project and agent. Add the full run identity for paired comparisons. */
  correlation?: {
    project: string;
    agent: string;
  } & (
    | { variation?: string; run?: never; testSet?: never; revision?: never; caseId?: never }
    | { variation: string; run: string; testSet: string; revision: string; caseId: string }
  );
  tag?: string;
  /** Mark the final turn of a completed session. */
  complete?: boolean;
  /** Include only the messages and tool evidence available in this run record. */
  includeContent?: boolean;
  /** Optional recorded completion time, in milliseconds since the epoch. */
  endedMs?: number;
  /** An existing score to display. Does not itself enqueue a judge. */
  inline?: { name: string; passed: boolean };
}

/** Export one finished turn as OTLP JSON. Use in place of the raw OTLP exporter
 * for the same service when recorded user messages are the desired evidence.
 * Retrying the same turn reuses the same trace and span IDs.
 */
export async function exportObserveTurn(record: RunRecord, options: ObserveExport): Promise<void> {
  const url = new URL(options.endpoint);
  if (
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  ) {
    throw new Error('Observe requires HTTPS or loopback HTTP.');
  }
  if (!options.service.trim() || !options.token || record.fromTurnId)
    throw new Error('Provide one turn, a service and an ingest credential');
  const attrs = (map: Record<string, unknown>) =>
    Object.entries(map)
      .filter(([, v]) => v != null)
      .map(([key, v]) => ({
        key,
        value:
          typeof v === 'boolean'
            ? { boolValue: v }
            : typeof v === 'number'
              ? { intValue: String(v) }
              : { stringValue: typeof v === 'string' ? v : JSON.stringify(v) },
      }));
  const turn = hash(record.turnId),
    session = hash(record.sessionId);
  const traceId = hash(session + turn).slice(0, 32);
  const spanId = (key: string) => hash(traceId + key).slice(0, 16);
  const end = options.endedMs ?? Date.now(),
    start = end - (record.wallMs ?? 0);
  const nanos = (ms: number) => String(BigInt(Math.trunc(ms)) * 1000000n);
  const ids = options.correlation;
  const shared = {
    'gen_ai.conversation.id': session,
    'gen_ai.turn.id': turn,
    'observe.tag': options.tag,
    'openworker.project.id': ids?.project,
    'openworker.agent.id': ids?.agent,
    'openworker.variation.id': ids?.variation,
    'openworker.run.id': ids?.run,
    'openworker.test_set.id': ids?.testSet,
    'openworker.test_set.revision': ids?.revision,
    'openworker.case.id': ids?.caseId,
  };
  const content = options.includeContent;
  const root = {
    traceId,
    spanId: spanId('turn'),
    name: 'agent.turn',
    startTimeUnixNano: nanos(start),
    endTimeUnixNano: nanos(end),
    attributes: attrs({
      ...shared,
      'observe.complete': options.complete,
      'observe.guardrails': record.guardrails,
      'observe.turn.complete': true,
      'observe.tools.complete': record.coverage.toolCalls === 'complete',
      'gen_ai.agent.name': record.config?.agent,
      'gen_ai.request.model': record.config?.model,
      'gen_ai.usage.input_tokens': record.usage.agent.input,
      'gen_ai.usage.output_tokens': record.usage.agent.output,
      'gen_ai.prompt': content ? record.input : null,
      'gen_ai.completion': content ? record.finalOutput : null,
      'openworker.outcome': record.status,
      'observe.eval.name': options.inline?.name,
      'observe.eval.passed': options.inline?.passed,
    }),
  };
  // Tool offsets are unavailable on journal records. Preserve their order without inventing timings.
  const tools = record.steps.map((step, i) => ({
    traceId,
    parentSpanId: root.spanId,
    spanId: spanId('tool-' + i),
    name: 'execute_tool',
    startTimeUnixNano: nanos(end),
    endTimeUnixNano: nanos(end),
    attributes: attrs({
      ...shared,
      'gen_ai.tool.name': step.tool ?? step.qualifiedTool ?? 'unknown',
      'openworker.tool.qualified_name': step.qualifiedTool,
      'openworker.outcome': step.outcome,
      'gen_ai.tool.call.arguments': content ? step.arguments : null,
      'gen_ai.tool.call.result': content ? step.result : null,
      'openworker.timing.known': false,
    }),
  }));
  const body = JSON.stringify({
    resourceSpans: [
      {
        resource: {
          attributes: attrs({ 'service.name': options.service, 'service.version': options.version }),
        },
        scopeSpans: [{ scope: { name: 'openworker.sdk' }, spans: [root, ...tools] }],
      },
    ],
  });
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + options.token },
    body,
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Observe export failed (' + response.status + ')');
  const receipt = (await response.json()) as { partialSuccess?: { rejectedSpans?: number | string } };
  if (Number(receipt.partialSuccess?.rejectedSpans ?? 0) > 0) throw new Error('Observe rejected spans');
}
