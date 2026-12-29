import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from './serve.mjs';
import { withBoard } from './board.mjs';
const edits = {
  'dawn.json': ['amber', 'gold'],
  'dusk.json': ['blue', 'indigo'],
};
const content = (value) => JSON.stringify({ theme: value }) + '\n';
await serve((context) =>
  withBoard(
    {
      ...context,
      async seed(cwd, git) {
        for (const [name, [before]] of Object.entries(edits)) {
          await writeFile(join(cwd, name), content(before));
          git('add', name);
        }
      },
    },
    async ({ post, until, git, snapshot }) => {
      const base = git('rev-parse', 'HEAD').trim();
      const answered = new Set();
      const approvedHeads = new Map();
      let index = 0;
      for (const [file, [before, after]] of Object.entries(edits)) {
        const worker = 'implementer-' + ++index;
        await post('cards', {
          requestId: randomUUID(),
          route: 'lead',
          title: 'Change ' + file + ' theme from ' + before + ' to ' + after,
          description:
            'Assign this ticket to ' +
            worker +
            '. Read ' +
            file +
            ' with checkout_read. Replace only ' +
            before +
            ' with ' +
            after +
            ' using checkout_replace_and_commit, submit via workspace.submit, read the ticket and report ready_for_review. A different verifier must check the exact submitted file before integration.',
          criteria: file + ' must contain exactly ' + content(after).trim() + '. No other files changed.',
          note:
            'Lead: prepare the workspace and assign this existing ticket to ' +
            worker +
            '. Do not split it. Wait for submission, create a linked verifier via work.verify and assign it. Once it passes, accept the verification, integrate and accept the original ticket.',
        });
      }
      const final = await until(async (view, turn) => {
        const items = view.workBoard.items;
        await writeFile(
          join(context.root, 'progress.json'),
          JSON.stringify({ items, turn, approvals: view.approvals }, null, 2),
        );
        for (const a of view.approvals) {
          if (answered.has(a.requestKey)) continue;
          const args = a.arguments;
          const change = Object.hasOwn(edits, args?.file) && edits[args.file];
          // A serial assignment may begin at the first integrated commit.
          // Require an exact known tree and verify the other change independently.
          const prior = items.find(
            (i) => i.integrated?.commit === args?.head && i.integrated && i.status === 'done',
          );
          const other = Object.keys(edits).find((name) => name !== args?.file);
          const expectedBase =
            args?.head === base ||
            (prior &&
              prior.title.includes(other) &&
              git('diff', '--name-only', base, prior.integrated.commit).trim() === other &&
              git('show', prior.integrated.commit + ':' + other) === content(edits[other][1]));
          const ok =
            !!change &&
            (a.tool === 'checkout.read' ||
              (a.tool === 'checkout.replace_and_commit' &&
                typeof args.before === 'string' &&
                !!args.before &&
                typeof args.after === 'string' &&
                content(change[0]).replace(args.before, () => args.after) === content(change[1]) &&
                expectedBase));
          console.log('operator', a.agent, a.tool, args?.file, ok ? 'allow once' : 'deny');
          await post('approval-decisions', { key: a.requestKey, decision: ok ? 'once' : 'deny' });
          if (ok && a.tool === 'checkout.replace_and_commit') approvedHeads.set(args.file, args.head);
          answered.add(a.requestKey);
        }
        return (
          items.length >= 4 &&
          items.filter((i) => !i.verifies).every((i) => i.status === 'done') &&
          turn?.status === 'completed'
        );
      });
      const items = final.workBoard.items;
      // Reopen the operator view after completion without replaying decisions.
      const reopened = await snapshot();
      assert.deepEqual(
        reopened.workBoard.items.map((i) => [i.id, i.status, i.integrated?.commit]),
        items.map((i) => [i.id, i.status, i.integrated?.commit]),
      );
      assert.equal(reopened.approvals.length, 0);
      const sources = items.filter((i) => !i.verifies && !i.parentId);
      assert.equal(sources.length, 2);
      const agents = new Set();
      for (const source of sources) {
        const name = Object.keys(edits).find((n) => source.title.includes(n));
        const submission = source.submission.commit;
        assert.ok(source.integrated?.commit);
        assert.equal(git('show', submission + ':' + name), content(edits[name][1]));
        const parent = git('rev-parse', submission + '^').trim();
        assert.equal(parent, approvedHeads.get(name));
        assert.equal(git('diff', '--name-only', parent, submission).trim(), name);
        const review = items.find(
          (i) =>
            i.verifies === source.id &&
            i.verification?.commit === submission &&
            i.report?.verdict === 'verification_passed' &&
            i.report.commit === submission &&
            i.status === 'done',
        );
        assert.ok(review);
        assert.notEqual(review.assignee, source.assignee);
        agents.add(source.assignee);
        console.log('verified', name, submission, source.assignee, review.assignee);
      }
      assert.equal(agents.size, 2);
      for (const [name, [, after]] of Object.entries(edits))
        assert.equal(git('show', sources[0].integrated.branch + ':' + name), content(after));
      console.log('PASS connected multi-agent assignment');
    },
  ),
);
