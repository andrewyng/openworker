import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, readFile, writeFile, symlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { workspaceTools } from '../../server/client/workspace.mjs';
import { registerAgent } from '../../server/client/serve.mjs';
import { fixture, tool, response } from './fixture.mjs';

const name = 'shipping.py';
const sessions = new Map();
const exits = [];
const check = async ({ root }, { signal }) => {
  const result = await promisify(execFile)('python3', ['-B', '-m', 'unittest', '-v'], {
    cwd: root,
    timeout: 10000,
    signal,
    env: { PATH: process.env.PATH },
  }).then(
    (r) => ({ ...r, exit: 0 }),
    (e) => {
      if (e.code !== 1) throw e;
      return { ...e, exit: 1 };
    },
  );
  exits.push(result.exit);
  return { exit: result.exit, summary: result.stderr.slice(-500) };
};
const tools = workspaceTools({
  resolveSession: (id) => sessions.get(id),
  checks: new Map([['test', check]]),
  mcp: [
    {
      name: 'policy',
      description: 'Get checkout policy',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ],
});
let plan = [];
await fixture(
  () => plan.shift() ?? { content: 'Finished.' },
  async ({ owner, root }) => {
    const reg = await registerAgent(owner, {
      name: 'coder',
      instructions: 'Fix checkout and verify.',
      model: 'fixture',
      tools,
      toolApprovals: true,
    });
    try {
      const session = await reg.agent.newSession();
      const checkout = join(root, 'checkout');
      await cp(new URL('./checkout/', import.meta.url), checkout, { recursive: true });
      const path = join(checkout, name);
      const initial = await readFile(path, 'utf8');
      const tests = await readFile(join(checkout, 'test_shipping.py'), 'utf8');
      const calls = [];
      const scope = {
        root: await realpath(checkout),
        files: new Map([
          [name, 'edit'],
          ['test_shipping.py', 'read'],
          ['alias', 'edit'],
        ]),
        checks: new Set(['test']),
        attachments: new Map([['request', 'Use the discounted price']]),
        mcpTools: new Set(['policy']),
        mcp: {
          async callTool(request) {
            calls.push(request.name);
            return { content: [{ type: 'text', text: 'Free at $50' }] };
          },
        },
      };
      sessions.set(session.id, scope);
      const ctx = { sessionId: session.id, signal: new AbortController().signal };
      await symlink(path, join(checkout, 'alias'));
      await assert.rejects(tools.read_file.execute({ name: 'alias' }, ctx));
      await assert.rejects(tools.read_file.execute({ name: '../shipping.py' }, ctx));
      await assert.rejects(tools.run_check.execute({ name: 'sh' }, ctx));
      await assert.rejects(
        tools.read_attachment.execute({ id: 'request' }, { ...ctx, sessionId: 'foreign' }),
      );
      await assert.rejects(tools.mcp_policy.execute({}, { ...ctx, sessionId: 'foreign' }));
      const { revision } = await tools.read_file.execute({ name }, ctx);
      const edit = { name, revision, before: 'if subtotal_cents >=', after: 'if discounted_cents >=' };
      await writeFile(path, initial + '# changed\n');
      await assert.rejects(tools.edit_file.execute(edit, ctx));
      assert.equal(await readFile(path, 'utf8'), initial + '# changed\n');
      await writeFile(path, initial);
      const change = () => tool('app__edit_file', edit);
      const runTests = () => tool('app__run_check', { name: 'test' });
      plan = [change()];
      async function run(decision) {
        const job = await session.send('Fix shipping after discount.');
        let result = await job.result();
        const seen = [];
        while (result.status === 'interrupted') {
          const [item] = result.interruptions;
          seen.push(item.call.tool);
          assert.ok(seen.length <= 8);
          await session.control(job.id, response(item, decision));
          result = await job.result();
        }
        assert.equal(result.status, 'completed', result.failure);
        assert.equal(plan.length, 0);
        const events = [];
        for await (const { event } of job.events()) events.push(event);
        return { seen, events };
      }
      await run('deny');
      assert.equal(await readFile(path, 'utf8'), initial);
      plan = [
        tool('app__read_attachment', { id: 'request' }),
        tool('app__mcp_policy', {}),
        tool('app__read_file', { name }),
        tool('app__read_file', { name: 'test_shipping.py' }),
        runTests(),
        change(),
        runTests(),
      ];
      const { seen, events } = await run('once');
      assert.equal(seen.length, 7);
      assert.deepEqual(exits, [1, 0]);
      assert.deepEqual(calls, ['policy']);
      assert.deepEqual(
        events
          .filter((e) => e.type === 'tool_finished' && e.data.name === 'run_check')
          .map((e) => e.data.outcome),
        ['nonzero_exit', 'ok'],
      );
      assert.equal(await readFile(path, 'utf8'), initial.replace(edit.before, edit.after));
      assert.equal(await readFile(join(checkout, 'test_shipping.py'), 'utf8'), tests);
      console.log('PASS checkout, seven calls, tests 1 -> 0, stale revision, scope and denial');
    } finally {
      await reg.close();
    }
  },
);
