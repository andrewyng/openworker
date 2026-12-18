---
name: openworker-observe-evals
description: Create or revise scripted test sets, evaluators, online policy files and recorded evaluation runs in OpenWorker Observe. Use to turn expected behavior into measurable checks and evidence.
---

# Define and evaluate behavior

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
{"id":"missing","name":"Missing orders","owner":"Support","description":"Check that missing orders stop after lookup","agent":"support","service":"shop","evaluator":"verify","scope":"session","sampling":{"percentage":10},"tag":"missing-orders","trialTag":"trial-missing","reviewOnFailure":true,"enabled":false}
```

Validate with `openworker-server validate ./openworker`. For an authorized local trial enable in the test bundle, start with `--project ./openworker` and send fresh appropriately tagged traffic. Leave production activation to deployment. Judge endpoint, credentials and `OW_OBSERVE_JUDGE_DAILY_LIMIT` belong in the server environment. Never assume a deployment is authorized.
