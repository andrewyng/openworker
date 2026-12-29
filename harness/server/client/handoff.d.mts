import type { Tool } from './serve.mjs';
interface Peer {
  newSession(options: { idempotencyKey: string }): Promise<{
    reference(): unknown;
    send(text: string, options: { idempotencyKey: string }): Promise<{ submissionId: string }>;
  }>;
}
export function handoffTool(
  resolvePeer: (sessionId: string) => Peer | undefined | Promise<Peer | undefined>,
): Tool;
