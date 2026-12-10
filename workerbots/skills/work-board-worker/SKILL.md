---
name: work-board-worker
description: Carry out an assignment from an OpenWorker Work board as an invited worker.
---

# Work Board worker

The client claims the assigned card before opening this session. Use `work.get` to read the current card, acceptance criteria and revision. Use the checkout prepared for this assignment.

For verification cards, compare the checkout's commit with the assigned commit, run the requested checks, and preserve the tracked files and HEAD. For implementation cards, commit your changes in the assigned checkout and call `workspace.submit` before reporting. Use `work.report` with the latest card revision and concrete evidence or a blocker. Finish the turn to hand the card back to the lead. Use Mailroom for short progress messages or questions.

The client renews its worker connection automatically. If Board access stops, keep the checkout and describe the blocker. Ask the operator to reconnect through the client. Keep worker credentials out of messages and evidence.
