import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { serve } from './serve.mjs';

await serve(async ({ owner, connect, model }) => {
  const marker = 'spark-' + randomUUID().slice(0, 8);
  const binding = await owner.registerAgent({
    name: 'probe',
    model,
    instructions: 'Return the exact marker requested, without punctuation or commentary.',
  });
  try {
    const session = await binding.agent.newSession();
    const ref = session.reference();
    const client = await connect();
    const run = await (await client.resume(ref)).send('Reply with only ' + marker);
    const result = await run.result();
    assert.equal(result.status, 'completed', result.failure);
    assert.equal(result.finalOutput.trim(), marker);
    client.disconnect();
    const recovered = await (await owner.resume(ref)).resumeRun(run.submissionId);
    assert.equal((await recovered.result()).finalOutput, result.finalOutput);
    console.log(JSON.stringify({ session: session.id, run: run.id, output: marker, recovered: true }));
  } finally {
    await binding.close();
  }
});
