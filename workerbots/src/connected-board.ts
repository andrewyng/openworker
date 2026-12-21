// Application-owned Board tools stay in the CLI. The connected service
// owns model turns and stores the corresponding decision and event stream.
import { checkoutTools } from './connected-checkout.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  Harness,
  type AgentDefinition,
  type ApplicationTools,
  type ConnectedTool,
  type Json,
  type ServiceSessionRef,
} from '@openworkerai/harness-sdk';
import { readJson, writeJsonAtomic, UsageError } from './config.js';
import type { TurnHandlers } from './engine.js';
import type { SessionTrace } from './trace.js';

type Turn = {
  session: string;
  member: string;
  turn: string;
  model: string;
  submission?: string;
  text: string;
  workspace: string;
  checkout?: 'edit' | 'read';
  definition: AgentDefinition;
  trace: SessionTrace;
  signal: AbortSignal;
  handlers: TurnHandlers;
  ready(): void;
};
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
// A registration is pinned to the original descriptor for its whole session.
// Preserve pre-label registrations when reopening their saved service references.
export function boardIdentity(key: string, member: string, previous?: string) {
  const suffix = key.slice(0, 32);
  const legacy = 'board-' + suffix;
  if (previous === legacy || previous?.startsWith(legacy + '@')) {
    return { name: legacy, title: legacy };
  }
  // Serve family IDs are limited to 56 bytes. The title retains the full name.
  const name = member.toLowerCase().slice(0, 23) + '-' + suffix;
  return { name, title: member };
}

export class ConnectedBoard {
  registrations: ApplicationTools[] = [];
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly dir: string,
  ) {}
  private async connect() {
    if (
      !URL.canParse(this.url) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(this.url).hostname)
    ) {
      throw new UsageError('Use a loopback Standalone Serve URL for this local Board.');
    }
    const service = await Harness.connect({
      url: this.url,
      namespace: 'default',
      credentials: { getToken: async () => this.token },
    });
    const features = service.capabilities.features;
    if (
      !features?.standalone ||
      !features.applicationCallbacks ||
      !features.toolApprovals ||
      !features.workflow
    ) {
      service.disconnect();
      throw new UsageError('This Board needs Standalone Serve with tool approvals and workflow support.');
    }
    return service;
  }
  async check() {
    (await this.connect()).disconnect();
  }
  async run(input: Turn): Promise<string> {
    const service = await this.connect();
    const { session, turn, model, workspace, signal, trace, handlers, definition } = input;
    let remoteId: string | undefined;
    const tools: Record<string, ConnectedTool> = {};
    const names = new Map<string, string>();
    const visible = new Set(definition.tools);
    const activity = (label: string, callId: string, detail: string) => {
      trace.managedActivity(turn, { kind: 'tool', label, callId, detail, time: new Date().toISOString() });
    };
    const groups = [...this.registrations];
    if (input.checkout) {
      const files = checkoutTools(input.checkout === 'read');
      groups.push(files);
      for (const name of Object.keys(files.tools)) visible.add('checkout.' + name);
    }
    for (const group of groups) {
      if (!['team', 'work', 'workspace', 'mailroom', 'checkout'].includes(group.namespace)) continue;
      for (const [name, tool] of Object.entries(group.tools)) {
        const qualified = group.namespace + '.' + name;
        if (!visible.has(qualified) || qualified === 'mailroom.wait') continue;
        const alias = group.namespace + '_' + name;
        names.set('app__' + alias, qualified);
        const schema = tool.inputSchema as ConnectedTool['inputSchema'];
        const comment = qualified === 'work.comment';
        const report = qualified === 'work.report';
        const verifying = report && input.checkout === 'read';
        // Connected triage can carry a revision without the ticket body.
        // A conditional read could then hide the user's entire request.
        const read = qualified === 'work.get';
        tools[alias] = {
          description:
            report && input.checkout === 'edit'
              ? 'Report the local handoff using id, expected_ticket_revision, outcome and short summary. Use commit for the submitted SHA. Omit git.'
              : verifying
                ? 'Report your verdict. Set commit to the full SHA returned as head by checkout_read. Summary alone cannot identify the revision.'
                : comment
                  ? 'Comment on the ticket. Supply id, expected_ticket_revision from work.get and text.'
                  : read
                    ? 'Read the full ticket and its current revision.'
                    : tool.description,
          inputSchema: report
            ? {
                ...schema,
                required: [
                  'id',
                  'expected_ticket_revision',
                  'outcome',
                  'summary',
                  ...(verifying ? ['commit'] : []),
                ],
              }
            : read
              ? {
                  type: 'object',
                  properties: { id: { type: 'string' } },
                  required: ['id'],
                  additionalProperties: false,
                }
              : comment
                ? { ...schema, required: ['id', 'expected_ticket_revision', 'text'] }
                : schema,
          async execute(args, ctx) {
            const active = AbortSignal.any([signal, ctx.signal]);
            active.throwIfAborted();
            if (!remoteId || ctx.sessionId !== remoteId) throw Error('Unbound session');
            const callId = ctx.callId;
            activity(qualified, callId, 'Started');
            try {
              const output = await tool.execute(args as Record<string, Json>, {
                sessionId: session,
                turnId: turn,
                qualifiedName: qualified,
                workspace,
                callId,
                signal: active,
                progress: async () => {},
              });
              activity(qualified, callId, 'Finished');
              return output;
            } catch (e) {
              activity(qualified, callId, 'Failed');
              throw e;
            }
          },
        };
      }
    }
    const instructions =
      definition.instructions.replace(/\b(work|workspace|team|mailroom)\.([a-z_]+)/g, 'app__$1_$2') +
      '\nUse the exposed functions for Board actions. Never claim an action succeeded without its receipt. If a user asks only for a comment or status, do exactly that yourself. Never assign, spawn, or modify files for that request. Pass the current revision as expected_ticket_revision when commenting. For coding work check app__work_list before creating roles. Return after dispatch. Board updates will resume you.' +
      (input.checkout
        ? ' You are a worker. Use app__checkout_read to inspect your own tracked file and get head. ' +
          (input.checkout === 'edit'
            ? 'Use app__checkout_replace_and_commit once to make your change. Then call app__workspace_submit, read the latest ticket revision and finish with app__work_report outcome ready_for_review.'
            : 'Read the submitted file and verify the acceptance criteria. Call app__work_report with outcome verification_passed or implementation_changes_required, and pass the exact full head SHA as the separate commit argument. Confirm the report succeeded before finishing.') +
          ' Every report needs id, expected_ticket_revision and summary. Omit the git object for local worktrees.'
        : ' For each submitted change requiring verification, call app__work_verify, then assign the new ticket to a verifier. Accept the passing verification ticket with app__work_review before app__workspace_integrate on the original, then read and accept the original. Never repeat a rejected call without correcting the arguments.');
    const key = digest(session);
    const file = join(this.dir, 'serve-' + key + '.json');
    let binding: Awaited<ReturnType<typeof service.registerAgent>> | undefined;
    try {
      const saved = readJson<ServiceSessionRef | null>(file, null);
      const identity = boardIdentity(key, input.member, saved?.agent);
      binding = await service.registerAgent({
        name: identity.name,
        title: identity.title,
        model,
        instructions,
        tools,
        toolApprovals: true,
        workflow: true,
        askUser: true,
      });
      const remote = saved
        ? await binding.agent.resumeSession(saved)
        : await binding.agent.newSession({ idempotencyKey: 'board-' + key });
      remoteId = remote.id;
      if (!saved) writeJsonAtomic(file, remote.reference());
      signal.throwIfAborted();
      const run = await remote.send(input.text, { idempotencyKey: digest(input.submission ?? turn) });
      input.ready();
      const cancel = () => {
        void remote.control(run.id, { kind: 'cancel' }).catch(() => {});
      };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (signal.aborted) cancel();
        let result = await run.result();
        while (result.status === 'interrupted') {
          signal.throwIfAborted();
          const item = result.interruptions[0];
          if (!item) throw new UsageError('Serve interrupted the turn without a pending decision.');
          const call = item.call as Record<string, Json>;
          if (item.kind === 'question') {
            const answer = await handlers.onQuestion({
              kind: 'question',
              id: item.id,
              session_id: session,
              agent: definition.name,
              question: String(call.question),
              options: Array.isArray(call.options) ? call.options.map(String) : [],
            });
            if (typeof answer !== 'string' && !('customAnswer' in answer)) {
              cancel();
              throw new UsageError('Question unanswered');
            }
            await remote.respond(
              item,
              { answer: typeof answer === 'string' ? answer : answer.customAnswer },
              { signal },
            );
          } else if (item.kind === 'approval') {
            const qualified = names.get(String(call.tool));
            if (!qualified) {
              await remote.respond(item, { decision: 'deny' }, { signal });
            } else {
              // Only the same Board-owned operations as the native local policy.
              const routine =
                (qualified.startsWith('work.') && qualified !== 'work.report_usage') ||
                [
                  'team.personas',
                  'team.spawn',
                  'mailroom.inbox',
                  'mailroom.send',
                  'mailroom.send_to',
                  'workspace.prepare',
                  'workspace.checkout',
                  'workspace.lead_stage',
                  'workspace.integrate',
                  'workspace.submit',
                  'workspace.finish_merge',
                ].includes(qualified);
              const verdict = routine
                ? 'once'
                : await handlers.onApproval(
                    {
                      kind: 'approval',
                      id: item.id,
                      session_id: session,
                      agent: definition.name,
                      tool: qualified,
                      arguments: call.arguments ?? {},
                    },
                    undefined,
                    undefined,
                    { signal, onceOnly: true },
                  );
              if (verdict === 'cancel') {
                cancel();
                throw new UsageError('Action cancelled');
              }
              await remote.respond(item, { decision: verdict === 'once' ? 'once' : 'deny' }, { signal });
            }
          } else throw new UsageError('Unsupported connected interaction');
          result = await run.result();
        }
        if (result.status !== 'completed')
          throw new UsageError(result.failure || 'Connected turn ' + result.status);
        return result.finalOutput ?? '';
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    } finally {
      await binding?.close().catch(() => {});
      service.disconnect();
    }
  }
}
