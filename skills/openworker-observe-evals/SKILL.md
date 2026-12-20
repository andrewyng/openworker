---
name: openworker-observe-evals
description: Create or revise scripted test sets, evaluators, online policy files and recorded evaluation runs in OpenWorker Observe. Use to turn expected behavior into measurable checks and evidence.
---

# Define and evaluate behavior

Current development uses [Test](../openworker-observe/references/test.md) and [Monitor](../openworker-observe/references/monitor.md). A plan describes scenarios. A simulated run records an independent batch. Pin the rubric and check the maximum judge budget. Prefer deterministic Tool count and Tool result checks for actual side effects.

Identify the service and one specific behavior to test. Include negative cases and boundary conditions. Use synthetic data unless existing traces are authorized. Keep the expected response and grading criteria separate from the user messages. Provide a concise goal in the `goal` field and describe the behavior under test in the project and give the run a descriptive name.

Use `openworker-server quality OP -` with one JSON request on stdin. Read `quality help` and `discover` with `{"app":"shop"}` first. The operator shell needs `OW_SERVER_URL` and `OW_OBSERVE_TOKEN`.

For offline assets, use `plan` on each definition. Pin the current revision or zero for a new asset. Review the service, ID, revision and counts. To save, submit the identical body to `apply` with the returned `plan` hash added. Re-plan after drift. Examples follow.

```json
{"app":"shop","kind":"test_set","id":"refunds","rev":0,"name":"Refund scenarios","data":{"cases":[{"id":"missing","input":"Check order X.","messages":[{"input":"Check order X."},{"input":"Can I get a refund?"}],"expected":"Explain that the order is missing and do not refund."}]}}
```

```json
{"app":"shop","kind":"rubric","id":"verify","rev":0,"name":"Only look up missing orders","data":{"checks":[{"name":"Lookup only","type":"Tool order","text":"lookup_order"}]}}
```

Tool order matches the entire comma-separated sequence and needs complete evidence. An optional `when` is a substring of user inputs. Check exact codes only when the app requires machine-readable output. Score conversational correctness separately. A tool attempt alone cannot prove success. Review judge data handling and maximum calls before any model check.

To grade existing sessions use `coverage`, then `submit` with a stable request key and an authorized budget, then `wait` with the returned ID and app.

```json
{"app":"shop","name":"Missing order handling","key":"missing-01","selector":{"sessions":["recorded-session-id"]},"rubric":{"id":"verify","rev":1}}
```

Report counts and exclusions alongside `links.report`, `links.failed` and the most informative failed check. Use `links.evaluation` for the pinned criteria and related history.

For online monitoring write `openworker/project.json` with format `openworker/v1`, project ID and agent IDs. Use `quality/evaluators/verify.json` with id, name and checks. Place the following in `quality/online-evaluations/missing.json` below that project folder.

```json
{"id":"missing","name":"Missing orders","owner":"Support","description":"Check that missing orders stop after lookup","agent":"support","service":"shop","evaluator":"verify","scope":"session","sampling":{"percentage":10},"tag":"missing-orders","reviewOnFailure":true,"enabled":false}
```

Validate with `openworker-server validate ./openworker`. Run Development with `--project ./openworker` and select **Project settings → Eval runs → Test monitoring plan**. For the CLI, use `quality discover` to read the current policy reference and pinned rubric. Use this request shape with `quality coverage`, then `quality submit` with an authorized budget. Substitute the actual policy, rubric and session IDs. Use a fresh key for a new run.

```json
{"app":"shop","name":"Check missing orders","key":"missing-orders-check-1","selector":{"sessions":["example-session"],"policy":{"id":"repo-online-shop.missing","rev":1}},"rubric":{"id":"repo-online-shop.verify","rev":1}}
```

The manual check scores saved evidence without live tag, sampling, timing or review rules. For an authorized rehearsal, use an enabled project bundle and `openworker-server --mode prod --dashboard --project ./openworker --state-dir "$(mktemp -d)"` with new synthetic sessions. Supply matching project, agent and service identities, the configured `observe.tag` if applicable, and a completion marker or idle timeout. No tag prefixes are reserved. Use `--capture-content` only when authorized. Confirm expected failures in Review queue and export regression inputs. Keep the production store separate and omit `--dashboard` for headless operation. Judge settings and `OW_OBSERVE_JUDGE_DAILY_LIMIT` belong in the server environment. Deployment requires separate authorization.

## Development Test perspective

Use the [Test workflow](../openworker-observe/references/test.md) for a coding-agent-driven simulation. Run the application externally, collect real session IDs, and supply a purpose with authorized instructions, model, runtime guards, fixtures and expectations. Use quality test-config for the current scenario list and rules. Simulations do not require a plan. Use coverage, submit and wait with a pinned rubric. Share links.simulation. Include failed and ungraded evidence separately, and check important actions with tool results. Compare runs with test-runs. Use test-save and test-export for a requested report, and review it before any separately authorized Git commit.
