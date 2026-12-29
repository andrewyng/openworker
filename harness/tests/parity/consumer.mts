// Compile against the unpacked npm tarball, outside the monorepo.
import {
  Harness,
  type ConnectedAgentDefinition,
  type Session,
  type ServiceSession,
  type Interruption,
  type ServiceInteraction,
} from '@openworkerai/harness-sdk';

interface Interactive<I> {
  send(
    text: string,
  ): Promise<{ result(): Promise<{ status: string; interruptions: I[]; finalOutput: string | null }> }>;
  respond(item: I, response: { decision: 'once' | 'deny' }): Promise<void>;
}

async function exercise<I extends { kind: string }>(session: Interactive<I>) {
  const run = await session.send('Check delivery');
  const result = await run.result();
  const item = result.interruptions[0];
  if (item?.kind === 'approval') await session.respond(item, { decision: 'deny' });
  return (await run.result()).finalOutput;
}

export function compatible(local: Session, connected: ServiceSession) {
  return [exercise<Interruption>(local), exercise<ServiceInteraction>(connected)];
}
export async function register(
  server: Awaited<ReturnType<typeof Harness.connect>>,
  definition: ConnectedAgentDefinition,
) {
  const binding = await server.registerAgent(definition);
  const session = await binding.agent.newSession();
  return binding.agent.resumeSession(session.reference());
}
