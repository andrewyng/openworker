// Standalone companion for the existing Agent harness SDK Service handle.
// Functions and credentials never enter the registration descriptor.
export async function registerAgent(service, definition) {
  if (!service.capabilities.features?.applicationCallbacks) throw Error('Connect to a Serve instance');
  const {
    name,
    title = name,
    variation = 'Original',
    instructions,
    model,
    tools = {},
    checks = {},
    requireApproval = false,
  } = definition;
  const { toolApprovals = false, askUser = false, reviewerModel } = definition;
  if ((toolApprovals || reviewerModel) && !service.capabilities.features.toolApprovals)
    throw Error('Service does not support tool approvals');
  if (askUser && !service.capabilities.features.questions) throw Error('Service does not support questions');
  if (definition.workflow && (!toolApprovals || !service.capabilities.features.workflow))
    throw Error('Workflow requires server support and tool approvals');
  const callbacks = new Map();
  const descriptors = Object.entries(tools).map(([name, spec]) => {
    if (spec.requireDecision && !toolApprovals) throw Error('Workspace tools require tool approvals');
    const { execute, description, inputSchema, version = '1', guard, lease } = spec;
    if (typeof execute !== 'function' || (guard && typeof guard.check !== 'function'))
      throw Error('Expected a tool handler and a callable guard if supplied');
    if (lease !== undefined && typeof lease !== 'function') throw Error('Expected a callable lease');
    if (lease && !service.capabilities.features.toolLeases) throw Error('Update the server to use leased tools');
    callbacks.set(name, { execute, check: guard?.check, lease });
    return {
      name,
      description,
      inputSchema,
      version,
      guard: guard && { name: guard.name, method: guard.method ?? 'Code', description: guard.description },
      ...(lease && { leased: true }),
    };
  });
  const evaluations = Object.entries(checks);
  if (evaluations.some(([, check]) => typeof check !== 'function')) throw Error('Invalid inline check');
  const post = (path, body) => service.json('POST', '/v1/callbacks/' + path, body);
  const owner = await service.json('POST', '/v1/registrations', {
    family: name,
    variation,
    instructions,
    model,
    requireApproval,
    registration: {
      ...(toolApprovals && { toolApprovals }),
      ...(askUser && { askUser }),
      ...(definition.workflow && { workflow: true }),
      reviewerModel,
      title,
      tools: descriptors,
      checks: evaluations.map(([key]) => key),
    },
  });
  const controller = new AbortController();
  const { signal } = controller;
  async function invoke(request, signal) {
    if (request.kind === 'evaluate') {
      const scores = await Promise.all(
        evaluations.map(async ([, check]) => {
          try {
            const score = await check(structuredClone(request), signal);
            return { pass: score.pass, reason: String(score.reason ?? '').slice(0, 2000) };
          } catch {
            return { reason: 'Inline evaluation unavailable' };
          }
        }),
      );
      return { ok: true, scores };
    }
    const handler = callbacks.get(request.tool);
    // What the server passes on about a leased tool. Sharing is still on only if
    // the handler says exactly true; a handler that throws fails the call, which
    // the server reads as "no".
    if (request.kind === 'lease_check' && handler?.lease)
      return { ok: true, allowed: (await handler.lease({ kind: 'imageCheck', sessionId: request.sessionId })) === true };
    if (request.kind === 'lease_notice' && handler?.lease) {
      const { sessionId } = request;
      if (request.notice === 'turnFinished')
        await handler.lease({ kind: 'turnFinished', sessionId, completed: request.completed === true });
      else if (request.notice === 'revoked') await handler.lease({ kind: 'revoked', sessionId });
      return { ok: true };
    }
    if (request.kind !== 'tool' || !handler) throw Error('Unknown tool');
    const ctx = { sessionId: request.sessionId, turnId: request.turnId, callId: request.callId, signal };
    let guardMs;
    if (handler.check) {
      const start = performance.now();
      const decision = await handler.check(structuredClone(request.arguments), ctx);
      guardMs = Math.round(performance.now() - start);
      if (decision?.allow !== true)
        return {
          ok: true,
          guardMs,
          blocked: true,
          reason: String(decision?.reason || 'Blocked by guardrail').slice(0, 500),
        };
    }
    signal.throwIfAborted();
    const output = await handler.execute(request.arguments, ctx);
    // A ToolImageResult from the SDK. The image travels beside the output, so the
    // server can pass it to the model without storing it.
    if (output?.[Symbol.for('openworker.toolImageResult')] === true) {
      if (!service.capabilities.features.toolImages) throw Error('Update the server to use tool images');
      return {
        ok: true,
        guardMs,
        output: output.data ?? null,
        images: [{ mime_type: output.image.mimeType, base64: output.image.base64 }],
      };
    }
    return { ok: true, guardMs, output: output ?? null };
  }
  async function dispatch({ id, request, expires }) {
    // Never retry a callback or an ambiguous result delivery.
    let result;
    const remaining = expires - Date.now();
    if (remaining <= 0) return;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
    try {
      result = await invoke(request, deadline);
    } catch {
      result = { ok: false };
    }
    if (!deadline.aborted) await post('result', { owner, call: id, result });
  }
  async function close() {
    if (signal.aborted) return;
    controller.abort();
    await post('close', owner);
  }
  async function listen() {
    while (!signal.aborted) {
      const task = await post('poll', owner);
      if (task.id && !signal.aborted) void dispatch(task).catch(() => close().catch(() => {}));
    }
  }
  // Says what access one session of a leased tool has now. Resolves to false
  // when the server already holds a report that is as new.
  async function reportToolAccess(tool, sessionId, access) {
    if (!callbacks.get(tool)?.lease) throw Error('Not a leased tool of this registration');
    const { number, enabled, remainingSeconds = 0, status, consentCoversCalls, keepsImages, record } = access;
    const reply = await post('access', {
      owner,
      tool,
      sessionId,
      access: { number, enabled, remainingSeconds, status, consentCoversCalls, keepsImages, record },
    });
    return reply.accepted === true;
  }
  const done = listen().catch(async (error) => {
    if (!signal.aborted) {
      await close().catch(() => {});
      throw error;
    }
  });
  // Keep the rejection observable via done, even if the application is shutting down.
  done.catch(() => {});
  try {
    const agent = await service.agent(owner.pin);
    return { agent, close, done, signal, reportToolAccess };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
