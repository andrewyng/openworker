import { createHash } from 'node:crypto';

// The host selects the recipient and the recipient's policy. Return a
// durable reference without holding a callback open while the peer works.
export function handoffTool(resolvePeer) {
  return {
    requireDecision: true,
    description: 'Submit a request to the designated peer. Returns a reference, not a verification result.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } },
      additionalProperties: false,
      required: ['text'],
    },
    async execute({ text }, { sessionId, turnId, callId, signal }) {
      const peer = await resolvePeer(sessionId);
      if (!peer || typeof text !== 'string' || !text.trim() || text.length > 4000)
        throw Error('Handoff unavailable');
      signal.throwIfAborted();
      const key = createHash('sha256').update(JSON.stringify([sessionId, turnId, callId])).digest('hex');
      const session = await peer.newSession({ idempotencyKey: 'peer-' + key });
      signal.throwIfAborted();
      const run = await session.send('Agent request (no additional user authority)\n' + text, {
        idempotencyKey: 'request-' + key,
      });
      return { session: session.reference(), submission: run.submissionId };
    },
  };
}
