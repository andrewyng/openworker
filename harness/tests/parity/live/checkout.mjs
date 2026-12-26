import assert from 'node:assert/strict';
import { cp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { workspaceTools } from '../../../server/client/workspace.mjs';
import { serve } from './serve.mjs';

const exec = promisify(execFile);
await serve(async ({ owner, model, root, connect }) => {
  const dir = join(root, 'checkout');
  await cp(new URL('../checkout/', import.meta.url), dir, { recursive: true });
  const path = join(dir, 'shipping.py');
  const read = () => readFile(path, 'utf8');
  const before = await read();
  const tests = await readFile(join(dir, 'test_shipping.py'), 'utf8');
  const wanted = before.replace('if subtotal_cents >=', 'if discounted_cents >=');
  const git = (...args) => exec('git', args, { cwd: dir });
  await git('init', '-q');
  await git('add', 'shipping.py', 'test_shipping.py');
  await git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'Checkout before fix',
  );
  const exits = [];
  async function check(_, ctx) {
    const content = await read();
    assert.ok(content === before || content === wanted);
    const { exit, stderr } = await exec('python3', ['-B', '-m', 'unittest', '-v'], {
      cwd: dir,
      signal: ctx.signal,
      timeout: 10000,
      env: { PATH: process.env.PATH },
    }).then(
      (x) => ({ ...x, exit: 0 }),
      (e) => {
        if (e.code !== 1) throw e;
        return { ...e, exit: 1 };
      },
    );
    exits.push(exit);
    return { exit, stderr: stderr.slice(-900) };
  }
  const sessions = new Map();
  const tools = workspaceTools({
    resolveSession: (id) => sessions.get(id),
    checks: new Map([['test', check]]),
  });
  delete tools.read_attachment;
  const allowed = {
    root: await realpath(dir),
    files: new Map([
      ['shipping.py', 'edit'],
      ['test_shipping.py', 'read'],
    ]),
    checks: new Set(['test']),
  };
  const binding = await owner.registerAgent({
    name: 'checkout',
    model,
    toolApprovals: true,
    tools,
    instructions:
      'Use the supplied tools to inspect and fix the Python checkout. Use read_file to obtain revision, copy the exact revision string to edit_file. Replace one unique passage only. Run the named check test before and after the fix. Never modify tests.',
  });
  try {
    const session = await binding.agent.newSession();
    sessions.set(session.id, allowed);
    const client = await connect();
    const attached = await client.resume(session.reference());
    const run = await attached.send(
      'Read shipping.py and test_shipping.py. A customer with $54 of goods and a $6 coupon should pay $54.95 including the shipping fee. Reproduce with run_check, fix only the shipping eligibility condition and rerun the tests. Report the result.',
    );
    let result = await run.result();
    const decisions = [];
    while (result.status === 'interrupted' && decisions.length < 16) {
      const [item] = result.interruptions;
      assert.equal(item.kind, 'approval');
      const name = item.call.tool.replace(/^app(__|\.)/, '');
      const args = item.call.arguments;
      let ok =
        (name === 'read_file' && allowed.files.has(args.name)) ||
        (name === 'run_check' && args.name === 'test');
      if (
        name === 'edit_file' &&
        args.name === 'shipping.py' &&
        typeof args.before === 'string' &&
        args.before &&
        typeof args.after === 'string' &&
        exits[0] === 1
      ) {
        const current = await tools.read_file.execute(
          { name: args.name },
          { sessionId: session.id, signal: AbortSignal.timeout(2000) },
        );
        ok =
          current.revision === args.revision &&
          current.content === before &&
          before.replace(args.before, () => args.after) === wanted;
      }
      const decision = ok ? 'once' : 'deny';
      console.log(name, args.name, decision);
      decisions.push({ name, decision });
      await attached.respond(item, { decision });
      result = await run.result();
    }
    const evidence = {
      session: session.id,
      run: run.id,
      decisions,
      exits,
      status: result.status,
      reply: result.finalOutput,
    };
    await writeFile(join(root, 'checkout.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify(evidence));
    assert.equal(result.status, 'completed', result.failure);
    assert.equal(await read(), wanted);
    assert.equal(await readFile(join(dir, 'test_shipping.py'), 'utf8'), tests);
    assert.equal(exits[0], 1);
    assert.equal(exits.at(-1), 0);
    assert.equal(decisions.filter((d) => d.name === 'edit_file' && d.decision === 'once').length, 1);
    const events = [];
    for await (const { event } of run.events()) events.push(event);
    assert.deepEqual(
      events
        .filter((e) => e.type === 'tool_finished' && e.data.name === 'run_check')
        .map((e) => e.data.exit_code),
      exits,
    );
    await git('diff', '--check');
    const { stdout } = await exec(
      'python3',
      [
        '-B',
        '-c',
        `
from shipping import checkout_total
count=0
for price in (0,1,4999,5000,5001,5400,7000,12000):
    for coupon in range(price+1):
        due=price-coupon
        assert checkout_total(price,coupon)==due+(695 if due<5000 else 0)
        count+=1
print(count)
`,
      ],
      { cwd: dir, env: { PATH: process.env.PATH } },
    );
    assert.equal(Number(stdout), 39409);
    console.log('PASS independent checks', stdout.trim());
    const negative = await binding.agent.newSession();
    sessions.set(negative.id, allowed);
    const blocked = await negative.send(
      'Use run_check with name test once. If declined, stop and acknowledge the refusal. Do not retry.',
    );
    const pending = await blocked.result();
    assert.equal(pending.status, 'interrupted');
    assert.match(pending.interruptions[0].call.tool, /run_check$/);
    const count = exits.length;
    await negative.respond(pending.interruptions[0], { decision: 'deny' });
    const stopped = await blocked.result();
    assert.ok(['completed', 'cancelled'].includes(stopped.status));
    assert.equal(exits.length, count);
    assert.equal(await read(), wanted);
    console.log('PASS denied command did not execute', blocked.id);
  } finally {
    await binding.close();
  }
});
