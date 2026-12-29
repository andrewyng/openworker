import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { serve } from './serve.mjs';
import { withBoard } from './board.mjs';

import { checkTrace } from './observe.mjs';

const monitor = process.argv.includes('--monitor');
await serve(
  async (context) => {
    const receipt = await withBoard(context, async ({ post, until }) => {
      const marker = randomUUID().slice(0, 10);
      await post('cards', {
        requestId: randomUUID(),
        route: 'lead',
        title: 'Record the test receipt on this ticket',
        description:
          'Read this ticket and post one comment containing the exact receipt ' +
          marker +
          '. This is a Board-only test. Do not delegate or change files. Stop after posting the comment.',
        criteria: 'The receipt must appear in a comment on the ticket.',
        note: 'Lead, handle this comment personally. Use work.get then work.comment with expected_ticket_revision and leave the ticket open. No assignment or staffing changes.',
      });
      const final = await until((view, turn) => turn?.status === 'completed');
      const ticket = final.workBoard.items[0];
      assert.ok(
        JSON.stringify(ticket.discussion ?? []).includes(marker),
        JSON.stringify({ keys: Object.keys(ticket), turn: final.sessionTrace.turns.at(-1) }).slice(-1100),
      );
      assert.equal(ticket.assignee, undefined);
      console.log('PASS headless Board ticket', ticket.id, marker);
      return marker;
    });
    if (monitor) await checkTrace(context, receipt);
    else {
      assert.equal(context.endpoints.Serve, undefined);
      assert.equal(context.endpoints.OTLP, undefined);
    }
  },
  { monitor },
);
