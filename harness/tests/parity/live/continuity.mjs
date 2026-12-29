import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { serve } from './serve.mjs';

await serve(async ({ owner, connect, model }) => {
  const marker = 'QA-' + randomUUID().slice(0, 8);
  const binding = await owner.registerAgent({
    name: 'continuity',
    model,
    workflow: true,
    toolApprovals: true,
    instructions:
      'Maintain the implementation checklist for one shipping release. Use only the requested tools. When asked for memory, call memory_search. Never invent a release marker.',
  });
  try {
    const session = await binding.agent.newSession();
    const ref = session.reference();
    let client = await connect();
    let attached = await client.resume(ref);
    let run = await attached.send(
      'Step 1. Use memory_remember once with summary "Release marker" and content "' +
        marker +
        '". Then describe the regression case for a $54 order, $6 discount and $6.95 fee for discounted orders under $50. Include the exact expected total. Do not run other tools.',
    );
    const first = await run.result();
    assert.equal(first.status, 'interrupted', first.failure);
    const [proposal] = first.interruptions;
    assert.match(proposal.call.tool, /memory_remember$/);
    assert.ok(JSON.stringify(proposal.call.arguments).includes(marker));
    client.disconnect();
    const start = Date.now();
    console.log('Disconnected with pending memory decision', run.id);
    await wait(61000);
    client = await connect();
    attached = await client.resume(ref);
    run = await attached.resumeRun(run.submissionId);
    assert.deepEqual((await run.snapshot()).interruptions, first.interruptions);
    console.log('Recovered pending decision after', Date.now() - start, 'ms');
    await attached.respond(proposal, { decision: 'once' });
    const done = await run.result();
    assert.equal(done.status, 'completed', done.failure);
    assert.match(done.finalOutput, /54\.95/);
    const wake = await attached.send(
      'Step 2. Use memory_search exactly once with query "Release marker". Report the saved marker and the expected checkout total from the first step. Do not ask me or use other tools.',
      { compactBefore: true, runAt: Date.now() + 2000 },
    );
    client.disconnect();
    client = await connect();
    attached = await client.resume(ref);
    const resumed = await attached.resumeRun(wake.submissionId);
    let result = await resumed.result();
    let searches = 0;
    while (result.status === 'interrupted' && searches < 2) {
      const [item] = result.interruptions;
      assert.match(item.call.tool, /memory_search$/);
      await attached.respond(item, { decision: 'once' });
      searches++;
      result = await resumed.result();
    }
    assert.equal(result.status, 'completed', result.failure);
    const events = [];
    for await (const { event } of resumed.events()) events.push(event);
    assert.ok(events.some((e) => e.type === 'context_compaction' && e.data.compacted));
    assert.ok(events.some((e) => e.type === 'turn_scheduled'));
    assert.ok(searches > 0);
    assert.ok(result.finalOutput.includes(marker), result.finalOutput);
    assert.match(result.finalOutput, /54\.95/);
    console.log(
      JSON.stringify({
        session: ref.sessionId,
        first: run.id,
        second: wake.id,
        searches,
        compacted: true,
        output: result.finalOutput,
      }),
    );
    client.disconnect();
  } finally {
    await binding.close();
  }
});
