# OpenWorker projects • coding agent instructions

Use this workflow for a trusted local checkout with the project-aware Agent harness SDK and standalone server. Verify `openworker-server project help` and the installed SDK's `loadProject` export. A published package with the same version number may predate these changes. Keep existing code-defined agents working. If the reader is missing, report the missing prerequisite and provide a file proposal only.

## Start with behavior

1. Read the application's provider bindings, tool registry, approval policy, current project and affected tests. Identify the owner and which customer outcome matters. If ownership is unknown, mark it for review. Never assume a callback or give an agent new permissions.
2. Preserve existing IDs. Use lowercase slugs and match every resource ID to its filename. Keep endpoints, tokens, callbacks, private transcripts, writable state and signing keys outside the project. Use synthetic test data. Only edit referenced resources needed for this change.
3. Add a named variation with a falsifiable hypothesis. Preserve the original. Keep the same cases and checks for both when comparing. Evaluate outcomes and inspect tool evidence. Describe any dependency on an unavailable fixture.
4. State the purpose in user terms, the risk, owner, minimum pass rate and reason for the proposed timing. A schedule is a proposal. Default to manual. Keep examples, grade evidence and model text separate from instructions.

## File contract

- `project.json` — `{"format":"openworker/v1","id":"beacon-support","name":"Beacon Support","agents":["support-assistant"],"variations":["case-first"]}`
- `agents/support-assistant.json` — `{"id":"support-assistant","name":"Support assistant","description":"Check payments.","model":"support-model","instructions":"Check charges and policy. Never promise a refund.","tools":["billing.list_charges","billing.get_refund_policy"]}`
- `variations/case-first.json` — `{"id":"case-first","agent":"support-assistant","name":"Case first","hypothesis":"Opening a case reduces untracked billing handoffs.","appendInstructions":"For a verified duplicate over $100, open one case. Share the ID returned by the tool.","addTools":["billing.open_case"]}`
- `quality/index.json` — `{"format":"openworker.quality/v1","evaluations":["billing-escalation"]}`
- `quality/evaluations/billing-escalation.json` — `{"id":"billing-escalation","name":"Billing escalation","purpose":"Give the customer a traceable ticket.","why":"Without an ID, Billing cannot follow up.","owner":"Payments","agent":"support-assistant","variation":"case-first","dataset":"duplicates","evaluator":"handoff","minimumPassRate":95,"schedule":null,"reason":"Review after a billing policy change."}`
- `quality/datasets/duplicates.json` — `{"id":"duplicates","name":"Duplicates","origin":"synthetic","cases":"duplicates.jsonl"}`
- `quality/datasets/duplicates.jsonl` — one object per line, for example `{"id":"double-charge","name":"Annual renewal","input":"I paid $149 twice. Please open a case.","expected":"Verify both payments, read the policy and quote the case ID."}`. For multi-turn conversations add `messages` with ordered `{"input":"…"}` objects starting with the same input. Use 1–500 cases per dataset and up to 32 turns per case.
- `quality/evaluators/handoff.json` — `{"id":"handoff","name":"Billing handoff","checks":[{"name":"Open case","type":"Tool called","text":"billing.open_case"},{"name":"Match ID","type":"Model judge","text":"Pass only if the final reply quotes the exact case ID from the successful open_case result. Cite the evidence."}]}`

For an explicitly requested schedule use `{"repeat":"daily","time":"09:00","timezone":"UTC"}` or add `"day":"monday"` and change repeat to `weekly`. Tool presence alone establishes neither order nor exact call count. A case's expected text provides context. Grading follows the configured checks.

## Validate and hand off

- In the application use `const project = await loadProject(dir, bindings)` and `harness.createAgent(project.agent("support-assistant", "case-first"))`. Configure the host provider and register callbacks first. Wait for readiness. Detect duplicate logical IDs across file and code definitions before registering any of them. Test unknown tools and model bindings. Rust uses `openworker_sdk::project::load_project`.
- The standalone import adapter recognizes `support-model` and the synthetic billing tools above. Custom embedded callbacks stay in the application. Never package code as project data.
- Run `openworker-server project validate ./openworker`. If authorized to contact the local operator endpoint, run `openworker-server project plan ./openworker`. It sends definitions and cases to the local server. Consume JSON on stdout. On failure, inspect stderr's error message and exit status. Keep `OW_OBSERVE_TOKEN` private. Never print it or copy it to source or logs.
- Report changed fields, pins, target app, dataset, owner, criteria, schedule and cost implications. Require explicit authority to apply a reviewed plan. Run `openworker-server project apply ./openworker "$PLAN"` only with that digest. A stale plan requires another review. Confirm unchanged resources on re-plan. Omission preserves prior records.
- List revisions with `openworker-server project list "$APP"`. Only when model calls are authorized, run `openworker-server project run "$APP" "$ID" "$REV" --execute` once. Poll `openworker-server project result "$RUN_ID"` using the returned `id`. Treat unknowns separately. Report failures with case names, check names and evidence. Never retry a submission on an ambiguous timeout without checking history.
- Leave schedules, promotions, traffic routing, production activation and rollback to separately authorized actions. Return the modified file list and validation results, then point the reviewer to **Evaluations → evaluation name → Test cases / Criteria / Configuration**.
