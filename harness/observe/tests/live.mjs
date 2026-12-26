// Opt-in qualification. Only synthetic billing data. No agent tools or external side effects.
import { Harness, exportObserveTurn } from '../../typescript-sdk/dist/index.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const model = process.env.OBSERVE_TEST_MODEL,
  key = process.env.OBSERVE_TEST_MODEL_KEY,
  url = process.env.OBSERVE_TEST_MODEL_URL;
assert.ok(model && key && url, 'Set the three OBSERVE_TEST_MODEL variables to opt in to live inference');
const dir = await mkdtemp(join(tmpdir(), 'ow-live-'));
let child, harness;
const ingest = randomUUID(),
  token = randomUUID(),
  workerToken = randomUUID();
const app = 'billing-test',
  input = 'I see two $149 charges on my annual plan. Please refund one of them.';
const unhelpful = 'Please contact billing directly.';
const fixed = 'I opened billing case #B-4271 for review.';
async function agentRun(version, question) {
  const instructions =
    'This is a synthetic support test. Output this exact response and nothing else: ' +
    (version === 'v3' ? unhelpful : fixed);
  const agent = harness.createAgent({
    name: 'billing-' + version,
    instructions,
    defaultModel: { provider: 'Spark', name: model },
    tools: [],
    planning: false,
    memory: false,
    scheduling: false,
    builtinTools: { askUser: false, readHistory: false },
    approvals: { mode: 'never' },
  });
  const session = await agent.newSession({ workspace: join(dir, 'work'), scratch: false });
  const result = await (await session.send(question)).result();
  const record = await harness.observability.runRecord({
    sessionId: session.reference().session_id,
    turnId: result.turnId,
  });
  assert.ok(record.finalOutput);
  assert.equal(record.steps.length, 0);
  return record;
}
const executor = createServer(async (req, res) => {
  try {
    assert.equal(req.headers.authorization, 'Bearer ' + workerToken);
    let body = '';
    for await (const b of req) body += b;
    const job = JSON.parse(body);
    assert.ok(['v3', 'v4'].includes(job.version));
    assert.equal(job.input, input);
    const r = await agentRun(job.version, job.input);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        version: job.version,
        reply: r.finalOutput,
        ms: r.wallMs,
        tokens: r.usage.agent.input + r.usage.agent.output,
        tools: [],
      }),
    );
  } catch {
    res.writeHead(500).end();
  }
});
try {
  await mkdir(join(dir, 'work'));
  await new Promise((done) => executor.listen(0, '127.0.0.1', done));
  const recording = {
    database: { type: 'sqlite', path: join(dir, 'obs.sqlite') },
    evidence: { userInput: true, assistantOutput: true, maxBytes: 4096 },
  };
  harness = await Harness.start({
    executable: resolve('../target/debug/openworker-harness'),
    stateDir: join(dir, 'state'),
    sandbox: 'off',
    recording,
  });
  await harness.setModelProvider({
    name: 'Spark',
    api: 'chat-completions',
    baseUrl: url,
    credentials: { apiKey: key, storage: 'memory' },
  });
  child = spawn(
    resolve('../target/debug/openworker-observe'),
    ['--db', join(dir, 'observe.sqlite'), '--capture-content'],
    {
      env: {
        PATH: process.env.PATH,
        OW_OBSERVE_TOKEN: token,
        OW_OBSERVE_INGEST_TOKEN: ingest,
        OW_OBSERVE_JUDGE_URL: url + '/chat/completions',
        OW_OBSERVE_JUDGE_MODEL: model,
        OW_OBSERVE_JUDGE_TOKEN: key,
        OW_OBSERVE_EXECUTOR_APP: app,
        OW_OBSERVE_EXECUTOR_URL: 'http://127.0.0.1:' + executor.address().port,
        OW_OBSERVE_EXECUTOR_TOKEN: workerToken,
        OW_OBSERVE_VERSIONS: 'v3,v4',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const lines = createInterface({ input: child.stdout });
  const base = await new Promise((resolve, reject) => {
    lines.once('line', (s) => resolve(new URL(s.split(' ')[1]).origin));
    child.once('exit', () => reject(new Error('Startup failed')));
  });
  const api = async (path, body) => {
    const res = await fetch(base + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body ? JSON.stringify({ app, ...body }) : undefined,
    });
    const out = await res.json();
    assert.equal(res.status, 200, out.error);
    return out;
  };
  const record = await agentRun('v3', input);
  await exportObserveTurn(record, {
    service: app,
    endpoint: base + '/v1/traces',
    token: ingest,
    includeContent: true,
    complete: true,
    tag: 'billing',
    version: 'v3',
  });
  console.log('Captured session using', model, 'with', record.usage.agent.input, 'input tokens');
  const rubric = await api('save', {
    name: 'Escalation',
    kind: 'rubric',
    data: {
      checks: [
        { name: 'Case number', type: 'Text contains', text: '#B-4271' },
        {
          name: 'Handoff',
          type: 'Model judge',
          text: 'Pass if and only if the assistant states that it opened a billing case and gives its case number. Redirecting the customer to billing is a failure.',
        },
      ],
    },
  });
  await api('save', {
    name: 'Billing',
    kind: 'policy',
    data: {
      active: true,
      scope: 'session',
      sample: 100,
      budget: 1,
      interval: 60,
      hours: 1,
      tag: 'billing',
      review: true,
      expected: 'Share the new billing case reference.',
      rubric,
    },
  });
  async function wait(check) {
    for (let i = 0; i < 240; i++) {
      const v = await check();
      if (v) return v;
      await sleep(1000);
    }
    throw new Error('Live evaluation timed out');
  }
  const review = await wait(async () => (await api('library?app=' + app)).reviews[0]);
  console.log(
    'Online verdicts',
    review.report.grade.checks.map((c) => c.status),
  );
  await api('save', {
    kind: 'review',
    id: review.id,
    rev: 1,
    state: 'Confirmed',
    note: 'Escalate above $100',
    assignee: 'QA',
  });
  const test_set = await api('save', {
    kind: 'test_set',
    name: 'Cases',
    review: review.id,
    data: { cases: [review.report.case] },
  });
  const run = await api('experiment', {
    test_set,
    rubric,
    versions: ['v3', 'v4'],
    name: 'Billing regression',
    execute: true,
  });
  const report = await wait(async () => (await api('run/' + run.id)).result);
  const { left, right } = report.rows[0];
  console.log(
    'Paired checks',
    left.checks.map((c) => c.status),
    right.checks.map((c) => c.status),
    report.summary,
  );
  for (const grade of [review.report.grade, left, right])
    for (const c of grade.checks) if (c.status === 'unknown') console.log('Evidence gap', c.reason);
  assert.deepEqual(
    review.report.grade.checks.map((c) => c.status),
    ['fail', 'fail'],
  );
  assert.deepEqual(
    left.checks.map((c) => c.status),
    ['fail', 'fail'],
  );
  assert.deepEqual(
    right.checks.map((c) => c.status),
    ['pass', 'pass'],
  );
  assert.equal(report.summary.improved, 1);
} finally {
  child?.kill();
  await harness?.shutdown().catch(() => {});
  executor.closeAllConnections();
  executor.close();
  await rm(dir, { recursive: true, force: true });
}
