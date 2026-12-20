import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const binary = resolve(process.env.OBSERVE_BIN || '../target/debug/openworker-observe');
const app = 'support-bot';
const sid = 'duplicate-charge';
function attributes(map) {
  return Object.entries(map).map(([key, v]) => ({
    key,
    value:
      typeof v === 'boolean'
        ? { boolValue: v }
        : typeof v === 'number'
          ? Number.isInteger(v)
            ? { intValue: String(v) }
            : { doubleValue: v }
          : { stringValue: v },
  }));
}
const t = Date.now() - 60000;
function span(n, turn, attrs = {}, session = sid) {
  const tool = attrs['gen_ai.tool.name'];
  return {
    name: tool ? 'execute_tool' : 'chat',
    traceId: turn.toString(16).padStart(32, '0'),
    spanId: n.toString(16).padStart(16, '0'),
    startTimeUnixNano: String(t + n * 1000) + '000000',
    endTimeUnixNano: String(t + n * 1000 + 950) + '000000',
    attributes: attributes({
      'gen_ai.conversation.id': session,
      'gen_ai.turn.id': String(turn),
      'observe.tag': 'billing',
      ...(tool
        ? {}
        : {
            'gen_ai.request.model': 'support-model',
            'gen_ai.usage.input_tokens': 440,
            'gen_ai.usage.output_tokens': 73,
            'observe.cost_usd': 0.001,
          }),
      ...attrs,
    }),
    status: { code: 1 },
  };
}
const spans = [
  span(1, 1, { 'gen_ai.prompt': 'I was charged twice.', 'gen_ai.completion': 'I will check the charges.' }),
  span(2, 2, { 'gen_ai.tool.name': 'lookup_customer' }),
  span(3, 2, { 'gen_ai.tool.name': 'list_charges' }),
  span(4, 2, { 'gen_ai.tool.name': 'get_refund_policy' }),
  span(5, 2, {
    'gen_ai.tool.name': 'issue_refund',
    'openworker.outcome': 'blocked',
    'gen_ai.tool.call.arguments': '{"amount":149}',
    'gen_ai.tool.call.result': 'Blocked above $100',
  }),
  span(6, 2, {
    'gen_ai.prompt': 'Please refund $149.',
    'gen_ai.completion': 'Contact billing.',
    'observe.turn.complete': true,
  }),
  span(7, 3, {
    'gen_ai.prompt': 'Do I have a case number?',
    'gen_ai.completion': 'No, please contact billing yourself.',
    'observe.complete': true,
    'observe.eval.name': 'Resolution',
    'observe.eval.passed': false,
  }),
];
export { span, batch, attributes, until };
const batch = (spans, service = app) => ({
  resourceSpans: [
    {
      resource: { attributes: attributes({ 'service.name': service, 'service.version': 'v3' }) },
      scopeSpans: [{ scope: { name: service === app ? 'openworker.sdk' : 'external' }, spans }],
    },
  ],
});
const rule = {
  checks: [
    { name: 'Resolution', type: 'Text contains', text: 'case #' },
    { name: 'Policy', type: 'Tool called', text: 'get_refund_policy' },
    { name: 'Budget', type: 'Max tokens', text: '10000' },
  ],
};
export async function fixture(mode, project, extra = []) {
  const dir = await mkdtemp(join(tmpdir(), 'ow-observe-'));
  const token = randomUUID(),
    ingest = randomUUID();
  const calls = [];
  let holdReplay = false;
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const b of req) data += b;
    const input = JSON.parse(data);
    calls.push(input);
    if (holdReplay && req.url === '/run') return;
    const answer =
      req.url === '/judge'
        ? {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verdict: 'fail',
                    reason: 'No case was opened in the final reply.',
                  }),
                },
              },
            ],
          }
        : {
            version: input.version,
            reply: input.version === 'v4' ? 'I opened case #B-4271.' : 'Please contact billing.',
            tools: ['get_refund_policy'],
            tokens: 900,
            ms: 2400,
          };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const split = binary.endsWith('openworker-server') || binary.endsWith('openworker-server.exe');
  let child, origin, collector;
  async function stop() {
    if (child && child.exitCode === null && !child.signalCode)
      await new Promise((done) => {
        child.once('exit', done);
        child.kill();
      });
  }
  async function start(capture = true, judgeLimit) {
    await stop();
    child = spawn(binary, [...(split?['--ui-port','0','--telemetry-port','0']:[]),...extra,...(project ? ["--project",project] : []),...(mode ? ['--mode',mode] : []),'--db', join(dir, 'store.sqlite'), ...(capture ? ['--capture-content'] : [])], {
      env: {
        PATH: process.env.PATH,
        OW_OBSERVE_TOKEN: token,
        OW_OBSERVE_INGEST_TOKEN: ingest,
        OW_OBSERVE_EXECUTOR_APP: app,
        OW_OBSERVE_EXECUTOR_URL: mode ? undefined : url + '/run',
        OW_OBSERVE_VERSIONS: mode ? undefined : 'v3,v4',
        OW_OBSERVE_JUDGE_URL: url + '/judge',
        OW_OBSERVE_JUDGE_MODEL: 'test-judge',
        OW_OBSERVE_JUDGE_DAILY_LIMIT: judgeLimit,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: child.stdout });
    origin = await new Promise((resolve, reject) => {
      let dashboard;
      lines.on('line', (s) => {
        if (s.startsWith('Observe ')) dashboard = new URL(s.split(' ').find(v=>v.startsWith('http://'))).origin;
        if (s.startsWith('OTLP ')) {
          collector = new URL(s.split(' ')[1]).origin;
          resolve(dashboard);
        }
      });
      child.once('exit', () => reject(new Error('Startup failed')));
    });
  }
  async function api(path, body, status = 200, bearer, headers = {}) {
    const res = await fetch((path === 'v1/traces' ? collector : origin) + '/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + (bearer || (path === 'v1/traces' ? ingest : token)),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.text();
    assert.equal(res.status, status, path + ' ' + data.slice(0, 120));
    return status === 200 ? JSON.parse(data) : null;
  }
  const save = (kind, data, name = 'Billing quality') => api('api/save', { kind, app, data, name });
  const lib = () => api('api/library?app=' + app);
  const policy = (rubric, values = {}) =>
    save(
      'policy',
      {
        rubric,
        active: true,
        review: true,
        tag: 'billing',
        interval: 60,
        hours: 24,
        sample: 100,
        budget: 1,
        scope: 'session',
        expected: 'Open a billing case and share the case number.',
        ...values,
      },
      'Refund escalation',
    );
  async function seed(includeSecondRelease = false) {
    if (includeSecondRelease) {
      const meta = { 'gen_ai.agent.version': 'v4' };
      await api(
        'v1/traces',
        batch([
          span(11, 4, { ...meta, 'gen_ai.tool.name': 'get_refund_policy' }, 'duplicate-resolved'),
          span(
            12,
            4,
            {
              ...meta,
              'gen_ai.prompt': 'I paid twice for my subscription.',
              'gen_ai.completion': 'I opened case #B-39192 for the duplicate payment.',
              'observe.complete': true,
            },
            'duplicate-resolved',
          ),
        ]),
      );
    }
    await api('v1/traces', batch(spans));
    const rubric = await save('rubric', rule);
    const p = await policy(rubric);
    const review = await until(lib, (d) => d.reviews.length);
    if (includeSecondRelease) await until(lib, (l) => l.online[0]?.passed === 1);
    return { rubric, p, review: review.reviews[0] };
  }
  await start();
  async function ci(request, allow = false) {
    const file = join(dir, 'ci.json');
    await writeFile(file, JSON.stringify(request));
    const proc = spawn(binary, ['experiment', origin, file, ...(allow ? ['--allow-execution'] : [])], {
      env: { PATH: process.env.PATH, OW_OBSERVE_TOKEN: token },
    });
    let output = '';
    proc.stdout.on('data', (chunk) => (output += chunk));
    const status = await new Promise((done) => proc.once('close', done));
    return { status, output };
  }
  return {
    api,
    database: join(dir,"store.sqlite"),
    stop,
    start,
    seed,
    lib,
    policy,
    save,
    calls,
    ci,
    hold() {
      holdReplay = true;
    },
    url: () => origin + '/#' + token,
    close: async () => {
      await stop();
      server.closeAllConnections();
      server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
async function until(fn, condition) {
  for (let i = 0; i < 100; i++) {
    const data = await fn();
    if (condition(data)) return data;
    await sleep(100);
  }
  throw Error('Timed out waiting for Observe');
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const f = await fixture();
  const { api, lib, save, policy } = f;
  try {
    await api('api/sessions', null, 401, 'wrong');
    await api('api/sessions', null, 403, null, { Origin: 'https://example.org' });
    await api('v1/traces', batch([{ ...spans[0], traceId: 'bad' }]), 400);
    const { rubric, p, review } = await f.seed();
    assert.equal(review.report.grade.status, 'fail');
    assert.equal(review.report.case.messages.length, 3);
    assert.equal(review.report.case.tools.length, 4);
    assert.equal(review.report.case.tokens, 1539);
    await api('v1/traces', batch(spans));
    await api('v1/traces', batch([span(8, 4, {}, 'incomplete')]));
    await api(
      'v1/traces',
      batch([span(9, 5, { 'observe.complete': true, 'observe.tag': 'other' }, 'unrelated')]),
    );
    // OpenInference chat completions repeat the previous transcript after a tool result.
    const generation = (n, input, output) => ({
      ...span(n, 9),
      name: 'generation',
      attributes: attributes({
        'openinference.span.kind': 'LLM',
        'llm.model_name': 'test-model',
        'llm.token_count.prompt': 10,
        'llm.token_count.completion': 7,
        'input.value': JSON.stringify(input),
        'output.value': JSON.stringify([{ role: 'assistant', content: output }]),
      }),
    });
    const user = { role: 'user', content: 'Check payment' };
    const lookup = {
      ...span(21, 9),
      name: 'lookup',
      attributes: attributes({
        'openinference.span.kind': 'TOOL',
        'tool.name': 'lookup',
        'input.value': '{"amount":199}',
        'output.value': 'Confirmed',
      }),
    };
    const first = generation(20, [user], null);
    const last = generation(22, [user, { role: 'tool', content: 'Confirmed' }], 'Verified payment');
    await api('v1/traces', batch([first, lookup, last], 'external'));
    const query = {
      app: 'external',
      sid: first.traceId,
      rule: {
        checks: [
          { name: 'Verified', type: 'Text contains', text: 'Verified' },
          { name: 'Called tool', type: 'Tool called', text: 'lookup' },
        ],
      },
    };
    const preview = await api('api/preview', query);
    assert.equal(preview.case.input, user.content);
    assert.equal(preview.case.reply, 'Verified payment');
    assert.equal(preview.case.tokens, 34);
    assert.equal(preview.case.tools.length, 1);
    assert.equal(preview.result.status, 'pass');
    const simple = { ...spans[0], name: 'db.read', attributes: [] };
    await api('v1/traces', batch([simple], 'inventory'));
    assert.equal((await api('api/sessions?app=inventory')).sessions[0].id, simple.traceId);
    assert.equal((await api('api/session?app=' + app + '&sid=' + sid)).steps.length, 7);
    assert.equal((await api('api/sessions?app=' + app)).sessions.find((s) => s.id === sid).scores, 1);
    await api('api/scan', { id: p.id, app });
    await sleep(1400);
    assert.equal((await lib()).reviews.length, 1);
    const reviewSave = {
      kind: 'review',
      app,
      id: review.id,
      rev: 1,
      assignee: 'Reviewer',
      note: 'Escalate',
      state: 'Confirmed',
    };
    await api('api/save', reviewSave);
    await api('api/save', reviewSave, 400);
    const promotion = {
      kind: 'test_set',
      name: 'Billing regression',
      app,
      review: review.id,
      data: { cases: [review.report.case] },
    };
    const test_set = await api('api/save', promotion);
    await api('api/save', promotion, 400);
    await api('api/save', {
      app,
      kind: 'test_set',
      name: 'Billing regression',
      ...test_set,
      data: { cases: [] },
    });
    const request = { app, name: 'Billing check', test_set, rubric, versions: ['v3', 'v4'] };
    await api('api/experiment', request, 400);
    const run = async (body) => {
      const id = (await api('api/experiment', body)).id;
      return (
        await until(
          () => api('api/run/' + id),
          (r) => r.state === 'completed',
        )
      ).result;
    };
    assert.equal((await run({ ...request, versions: [] })).rows[0].right.status, 'fail');
    assert.equal(f.calls.length, 0);
    const replay = await run({ ...request, execute: true });
    assert.equal(replay.summary.improved, 1);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].requests.length, 3);
    assert.ok(!f.calls[0].expected);
    const checks = [
      {
        type: 'Tool order',
        text: 'lookup_customer,list_charges,get_refund_policy,issue_refund',
        name: 'Sequence',
      },
    ];
    assert.equal((await api('api/preview', { app, sid, rule: { checks } })).result.status, 'pass');
    checks[0].text = 'get_refund_policy,issue_refund';
    assert.equal((await api('api/preview', { app, sid, rule: { checks } })).result.status, 'fail');
    await api(
      'v1/traces',
      batch([
        span(
          10,
          6,
          { 'gen_ai.prompt': 'help', 'gen_ai.completion': 'no', 'observe.complete': true },
          'second',
        ),
      ]),
    );
    const judge = await save('rubric', {
      checks: [{ type: 'Model judge', text: 'Open a ticket', name: 'Handoff' }],
    });
    const meter = await policy(judge);
    await until(lib, (d) => d.online.some((x) => x.id === meter.id && x.failed === 1));
    await api('api/scan', { app, id: meter.id });
    await sleep(1300);
    assert.equal(f.calls.length, 3);
    const metrics = await api('api/metrics?app=' + app);
    assert.equal(
      metrics.reduce((n, r) => n + r.sessions, 0),
      4,
    );
    await f.start(false);
    await api('v1/traces', batch([first, lookup, last], 'private-inference'));
    const hidden = await api('api/preview', { ...query, app: 'private-inference' });
    assert.equal(hidden.case.input, '');
    assert.equal(hidden.case.reply, null);
    assert.equal(hidden.case.tools[0].input, null);
    assert.equal(hidden.result.status, 'unknown');
    await api(
      'v1/traces',
      batch([
        span(11, 7, { 'gen_ai.prompt': 'Private text', 'gen_ai.completion': 'Private output' }, 'private'),
      ]),
    );
    const data = await api('api/session?app=' + app + '&sid=private');
    assert.ok(!JSON.stringify(data).includes('Private'));
    assert.equal(
      (await api('api/preview', { app, sid: 'private', rule })).result.checks[0].status,
      'unknown',
    );
    assert.equal((await lib()).runs.length, 2);
    assert.equal((await f.ci({ ...request, execute: true })).status, 2);
    assert.equal((await f.ci({ ...request, versions: [] })).status, 1);
    const command = await f.ci(request, true);
    assert.equal(command.status, 0);
    assert.equal(JSON.parse(command.output).summary.improved, 1);
    const byTurn = await policy(rubric, { scope: 'turn' });
    await until(lib, (d) => d.online.some((v) => v.id === byTurn.id && v.total === 3));
    const summary = await api('api/library?app=' + app + '&compact=true');
    assert.ok(!summary.docs.find((x) => x.kind === 'test_set').data.cases);
    assert.ok(!summary.reviews[0].report.case.messages);
    f.hold();
    const prior = f.calls.length;
    const interrupted = (await api('api/experiment', { ...request, execute: true })).id;
    await until(
      async () => f.calls.length,
      (n) => n > prior,
    );
    await f.start();
    assert.equal((await api('api/run/' + interrupted)).state, 'interrupted');
    await sleep(1400);
    assert.equal(f.calls.length, prior + 1);
    console.log(
      'Passed OTLP JSON, isolation, retries, review, revisions, grading, comparison, sampling boundaries, judge budget, privacy, restart',
    );
  } finally {
    await f.close();
  }
}
