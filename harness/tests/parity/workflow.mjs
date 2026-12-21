import { handoffTool } from '../../server/client/handoff.mjs';
import assert from 'node:assert/strict';
import { fixture, tool, response } from './fixture.mjs';
import { registerAgent } from '../../server/client/serve.mjs';
let phase = 'first';
let steered = false,
  remembered = false,
  isolated = true,
  handoff;
const first = [
  tool('update_plan', {
    expected_revision: 0,
    explanation: 'Check shipment',
    steps: [{ id: 'check', description: 'Verify delivery', status: 'in_progress' }],
  }),
  tool('memory_remember', { summary: 'Preferred color', content: 'ocean-blue-47' }),
  tool('app__handoff', { text: 'Verify checkout independently.' }),
];
const seen = [];
await fixture(
  ({ model, messages, tools }) => {
    const last = messages.at(-1);
    if (model === 'worker') return { content: 'Worker verified.' };
    const raw = JSON.stringify(messages);
    if (raw.includes('Check the receipt')) steered = true;
    if (phase === 'first') {
      if (first.length) {
        const next = first.shift();
        assert.ok(
          tools.some((t) => t.function.name === next.tool_calls[0].function.name),
          JSON.stringify(tools.map((t) => t.function.name)),
        );
        return next;
      }
      return { content: 'Saved and delegated.' };
    }
    if (!tools?.length || raw.includes('You are compacting'))
      return {
        content: [
          'Primary request: remember the preferred color and ask the worker for an independent check.',
          'Key concepts: service sessions, steering and durable memory scope. Keep the original receipt for correlation.',
          'Artifacts and files: the application owns the workspace. No files were changed in this turn.',
          'Errors and fixes: none. User messages: begin the assignment and check the receipt.',
          'Pending tasks: retrieve the saved preference. Current work: waiting for the next message.',
          'Next step: use the memory search tool to look up the preference, then report the result.',
        ].join('\n'),
      };
    if (last.role === 'user') {
      if (phase === 'second') {
        const recalled = messages.filter(m => JSON.stringify(m).includes('Saved memory · relevant context'));
        assert.equal(recalled.length, 1);
        assert.match(JSON.stringify(recalled[0]), /ocean-blue-47/);
        assert.match(JSON.stringify(last), /Preferred color/);
      }
      return tool('memory_search', { query: 'Preferred color' });
    }
    const found = JSON.stringify(last).includes('ocean-blue-47');
    if (phase === 'second') remembered = found;
    if (phase === 'isolated') isolated = !found;
    return { content: 'Finished.' };
  },
  async ({ owner, connect }) => {
    const worker = await registerAgent(owner, { name: 'peer', instructions: 'Verify.', model: 'worker' });
    let allowed;
    const lead = await registerAgent(owner, {
      name: 'lead',
      instructions: 'Plan, remember and hand off the check.',
      model: 'planner',
      workflow: true,
      toolApprovals: true,
      tools: {
        handoff: handoffTool((id) => (id === allowed ? worker.agent : undefined)),
      },
    });
    try {
      await assert.rejects(lead.agent.newSession({ memory: { autoRecall: {limit:0} } }));
      const session = await lead.agent.newSession({ memory: { autoRecall: {} } });
      allowed = session.id;
      const ref = session.reference();
      let client = await connect();
      let attached = await client.resume(ref);
      const run = await attached.send('Begin the assignment.');
      const initial = await run.result();
      assert.equal(initial.status, 'interrupted', JSON.stringify(initial));
      const notice = await attached.steer(run.id, 'Check the receipt', 'notice');
      assert.deepEqual(await attached.steer(run.id, 'Check the receipt', 'notice'), notice);
      client.disconnect();
      client = await connect();
      attached = await client.resume(ref);
      const resumed = await attached.resumeRun(run.submissionId);
      async function finish(job, handle) {
        let end = await job.result();
        while (end.status === 'interrupted') {
          assert.ok(seen.length < 10);
          const item = end.interruptions[0];
          seen.push(item.call.tool);
          await handle.control(job.id, response(item, 'once'));
          end = await job.result();
        }
        assert.equal(end.status, 'completed', JSON.stringify(end));
        const events = [];
        for await (const row of job.events()) events.push(row.event);
        return events;
      }
      const rows = await finish(resumed, attached);
      assert.ok(
        rows.some((e) => e.type === 'plan_updated'),
        JSON.stringify(rows.map((e) => e.type)),
      );
      assert.ok(rows.some((e) => e.type === 'steering_result' && e.data.accepted));
      assert.ok(steered);
      const completed = await resumed.snapshot();
      handoff = completed.effects.find((entry) => entry.tool === 'handoff').output;
      assert.ok(handoff);
      const peer = await client.resume(handoff.session);
      const check = await peer.resumeRun(handoff.submission);
      assert.equal((await check.result()).finalOutput, 'Worker verified.');
      await assert.rejects(attached.steer(run.id, 'late notice'));
      phase = 'second';
      const pendingWake = await attached.send('Cancel this wake-up.', { runAt: Date.now() + 60000 });
      await attached.control(pendingWake.id, { kind: 'cancel' });
      assert.equal((await pendingWake.result()).status, 'cancelled');
      const runAt = Date.now() + 1200;
      const scheduled = await attached.send('Preferred color?', { runAt, compactBefore: true });
      client.disconnect();
      client = await connect();
      attached = await client.resume(ref);
      const wake = await attached.resumeRun(scheduled.submissionId);
      const early = [];
      for await (const { event } of wake.events()) early.push(event.type);
      assert.ok(Date.now() >= runAt);
      assert.ok(early.includes('model_requested'));
      const events = await finish(wake, attached);
      assert.ok(Date.now() >= runAt);
      assert.ok(events.some((e) => e.type === 'turn_scheduled'));
      assert.ok(
        events.some((e) => e.type === 'context_compaction' && e.data.compacted),
        JSON.stringify(events.map((e) => e.type)),
      );
      assert.ok(remembered, 'memory was not recovered');
      phase = 'isolated';
      const other = await lead.agent.newSession();
      await finish(await other.send('Find my preference.'), other);
      assert.ok(isolated);
      console.log('PASS reconnect, plan, steering, peer, schedule, compaction, memory and isolation', seen);
    } finally {
      await lead.close();
      await worker.close();
    }
  },
);
