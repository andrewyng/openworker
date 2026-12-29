import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

// Match the CLI's saved remote session, the private Serve journal and
// the separate OTLP collector. No prompt or completion capture is needed.
export async function checkTrace({ root, endpoints, viewer, model, connect }, marker) {
  const projects = join(root, 'home', 'cli', 'projects');
  const refs = (await readdir(projects, { recursive: true })).filter((name) =>
    /serve-[0-9a-f]{64}\.json$/.test(name),
  );
  assert.equal(refs.length, 1);
  const ref = JSON.parse(await readFile(join(projects, refs[0]), 'utf8'));
  const client = await connect();
  const sid = (await client.resume(ref)).id;
  client.disconnect();
  const read = async (path) => {
    const response = await fetch(new URL(path, endpoints.Serve), {
      headers: { authorization: 'Bearer ' + viewer },
    });
    assert.equal(response.status, 200, path);
    const data = await response.json();
    assert.ok(!JSON.stringify(data).includes(marker), 'Ticket content leaked into metadata');
    return data;
  };
  const query = 'sid=' + encodeURIComponent(sid);
  const local = await read('/api/serve/session?' + query);
  assert.equal(local.meta.status, 'completed');
  assert.equal(local.meta.model, model);
  assert.equal(local.evidence.length, 0);
  const turn = local.steps.find((x) => x.operation === 'observe.turn');
  const tools = (steps) =>
    steps
      .filter((x) => x.tool)
      .map((x) => x.tool)
      .sort();
  const expected = tools(local.steps);
  assert.ok(expected.includes('work_get') && expected.includes('work_comment'));
  for (let i = 0; i < 80; i++) {
    const overview = await read('/api/v1/overview?app=serve');
    assert.equal(overview.runtimeService, 'serve');
    const observation = overview.sessions.find((x) => x.id === sid);
    if (observation) {
      assert.equal(observation.agent, local.meta.agent);
      assert.equal(observation.revision, local.meta.pin);
      const observed = await read('/api/session?app=serve&' + query);
      if (tools(observed.steps).length >= expected.length) {
        assert.deepEqual(tools(observed.steps), expected);
        assert.equal(observed.evidence.length, 0);
        const span = observed.steps.find((x) => x.operation === 'agent.turn');
        assert.equal(span.trace_id, turn.trace_id);
        assert.equal(span.model, model);
        for (const step of observed.steps.filter((x) => x.tool)) {
          assert.equal(step.trace_id, span.trace_id);
          assert.equal(step.parent_span_id, span.span_id);
        }
        console.log('PASS Serve and Observe', sid, span.trace_id, expected);
        return;
      }
    }
    await pause(250);
  }
  assert.fail('Observe did not receive the matching session and tool spans');
}
