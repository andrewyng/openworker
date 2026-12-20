import { Harness, guard, startObserve, exportObserveTurn } from '../../typescript-sdk/dist/index.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const root = await mkdtemp(join(tmpdir(), 'observe-sdk-'));
const binary = resolve('../target/debug/openworker-observe');
const server = createServer(async (req, res) => {
  for await (const _ of req) {
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(
    `data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { content: 'Please contact billing.' }, finish_reason: 'stop' }] })}\n\ndata: ${JSON.stringify({ id: 'fixture', choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}\n\ndata: [DONE]\n\n`,
  );
});
const recording = {
  database: { type: 'sqlite', path: join(root, 'observation.sqlite') },
  evaluations: true,
  evidence: { userInput: true, assistantOutput: true, maxBytes: 4096 },
};
const token = 'observe-sdk-integration-ingest-token';
const host = spawn(binary, ['--db', join(root, 'full.sqlite'), '--capture-content'], {
  env: { ...process.env, OW_OBSERVE_INGEST_TOKEN: token },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let h, viewer;
async function get(url, path) {
  const u = new URL(url);
  const response = await fetch(u.origin + '/api/' + path, {
    headers: { authorization: 'Bearer ' + u.hash.slice(1) },
  });
  assert.equal(
    response.status,
    200,
    await response
      .clone()
      .text()
      .then((x) => x.slice(0, 140)),
  );
  return response.json();
}
try {
  const lines = createInterface({ input: host.stdout });
  const [_, full] = await new Promise((resolve, reject) => {
    lines.once('line', (s) => resolve(s.split(' ')));
    host.once('exit', () => reject(new Error('Standalone startup failed')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.OBSERVE_FIXTURE_TOKEN = 'Bearer ' + token;
  h = await Harness.start({
    executable: resolve(process.env.OBSERVE_HARNESS || '../target/debug/openworker-harness'),
    stateDir: join(root, 'state'),
    sandbox: 'off',
    recording,
    telemetry: {
      endpoint: new URL(full).origin,
      signals: ['traces'],
      headers: [{ name: 'authorization', value_env: 'OBSERVE_FIXTURE_TOKEN' }],
      content: { capture: 'full', max_bytes: 4096, redact_secrets: true },
    },
  });
  viewer = await startObserve(recording, { executable: binary });
  await h.setModelProvider({
    name: 'Fixture',
    api: 'chat-completions',
    baseUrl: process.env.OBSERVE_TEST_MODEL_URL || `http://127.0.0.1:${server.address().port}/v1`,
    credentials: { apiKey: process.env.OBSERVE_TEST_MODEL_KEY || 'synthetic-fixture-key', storage: 'memory' },
  });
  const agent = h.createAgent({
    name: 'support',
    instructions: 'Answer concisely. Ask the user to contact billing.',
    defaultModel: { provider: 'Fixture', name: process.env.OBSERVE_TEST_MODEL || 'quick' },
    tools: [],
    planning: false,
    memory: false,
    scheduling: false,
    builtinTools: { askUser: false, readHistory: false },
    approvals: { mode: 'never' },
  });
  await mkdir(join(root, 'work'));
  const session = await agent.newSession({ workspace: join(root, 'work'), scratch: false });
  const result = await (await session.send('I was charged twice. What should I do?', {
    guardrails: { modelOutput: [guard.regex({name:'limit',pattern:'NEVER_MATCH'}), guard.regex({name:'support',pattern:'billing',action:'redact'})] }
  })).result();
  const q = { sessionId: session.reference().session_id, turnId: result.turnId };
  const record = await h.observability.runRecord(q);
  assert.ok(record.finalOutput);
  assert.equal(record.guardrails.configured.length, 2);
  assert.ok(record.guardrails.decisions.some(d => d.outcome === 'redacted'));
  assert.ok(record.guardrails.decisions.some(d => d.outcome === 'allow'));
  await viewer.show(record);
  for (let i = 0; i < 2; i++)
    await exportObserveTurn(record, {
      endpoint: new URL(full).origin + '/v1/traces',
      service: 'support-agent',
      correlation: { project: 'demo', agent: 'support', variation: 'original', run: 'sdk-test', test_set: 'billing', revision: '1', caseId: 'duplicate' },
      version: 'v3',
      token,
      tag: 'billing',
      includeContent: true,
      complete: true,
    });
  const exported = await get(full, 'sessions?app=support-agent');
  assert.equal(exported.sessions.length, 1);
  assert.equal(exported.sdk, true);
  const saved = await get(full, 'session?app=support-agent&sid=' + exported.sessions[0].id);
  assert.equal(saved.steps[0].attributes['openworker.case.id'], 'duplicate');
  assert.equal(saved.steps[0].attributes['openworker.run.id'], 'sdk-test');
  assert.equal(saved.case.reply, record.finalOutput);
  assert.equal(saved.case.messages.length, 1);
  assert.equal(saved.steps[0].closed, true);
  assert.deepEqual(saved.steps[0].guardrails, record.guardrails);
  await h.observability.recordEvaluation(q, {
    id: 'escalation-check',
    name: 'escalation',
    evaluator: { name: 'billing', version: '1', source: 'code' },
    status: 'completed',
    score: { type: 'boolean', value: record.finalOutput.includes('case #') },
    createdMs: Date.now(),
  });
  await h.shutdown();
  h = null;
  await sleep(300);
  const list = await get(viewer.url, 'sessions');
  const sid = list.sessions[0]?.id;
  assert.ok(sid);
  const path = 'session?app=sdk&sid=' + sid;
  const data = await get(viewer.url, path);
  console.log(
    'Recorder',
    list.sessions.length,
    data.steps.map((s) => [s.operation, s.outcome, s.turn_hash?.slice(0, 7)]),
    data.evidence.length,
    data.scores.length,
  );
  assert.equal(data.evidence[0]?.output, record.finalOutput);
  assert.equal(data.scores[0]?.name, 'escalation');
  assert.equal(
    (
      await fetch(new URL(viewer.url).origin + '/api/save', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + new URL(viewer.url).hash.slice(1) },
      })
    ).status,
    404,
  );
  await viewer.close();
  viewer = await startObserve(recording, { executable: binary });
  const reopened = await get(viewer.url, path);
  assert.equal(reopened.evidence.length, 0);
  assert.equal(reopened.steps.length, data.steps.length);
  const other = await get(full, 'sessions');
  console.log('SDK OTLP', other.services, other.sessions.length);
  assert.ok(other.services.includes('openworker'));
  const native = await get(full,'sessions?app=openworker');
  const snapshots = await Promise.all(native.sessions.map(s=>get(full,'session?app=openworker&sid='+s.id)));
  const snapshotsOnly = snapshots.flatMap(x=>x.steps).map(s=>s.guardrails).filter(Boolean);
  assert.ok(snapshotsOnly.some(g=>g.configured.length===2));
  assert.ok(snapshotsOnly.some(g=>g.decisions.some(d=>d.outcome==='redacted')));
} finally {
  if (h) await h.shutdown().catch(() => {});
  if (viewer) await viewer.close();
  host.kill();
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
