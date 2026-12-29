---
name: openworker-observe-compare
description: Compare two to eight application-produced agent variations or models on matched scripted inputs in OpenWorker Observe, verify coverage and share evidence links. Use for regression or release decisions.
---

# Compare recorded variations

For simulated runs, call quality test-index, then test-runs with app and a runs array of two to eight distinct numeric run IDs. Read pairs as per-run session indices. The first run is the reference. Report the number of unique graded matches, per-run exclusions and unknowns. Never pair different customers from monitoring traffic. Share the returned link. The instructions below cover older test-set reports.

Use `openworker-server quality OP -` with JSON on stdin. The operator supplies `OW_SERVER_URL` and `OW_OBSERVE_TOKEN`. Discover the app and current test set and rubric revisions before collecting anything. If the intended recordings already exist, skip fresh inference.

When eval runs exist, compare their frozen grades using `compare` with `{"app":"shop","runs":["RUN_A","RUN_B"],"name":"Refund policy compliance","goal":"Check that booking verification precedes the policy lookup."}`. Keep the reference first. Return the saved link. Use the report skill for a requested narrative.

For new collections, grade one variation per submission to make each selectable on Eval runs. Add a clear `goal` and an optional `variationDetails` map keyed by variation ID with safe descriptions, model, temperature, tool names and only authorized instructions. Keep all credentials out. Use the steps below when recording is needed.

1. Use `export` with `{"app":"shop","test_set":{"id":"refunds","rev":1}}`. Pass that input-only file to the app. Keep the operator token, grading criteria and expected answers out of the producer. Check authorized model usage and synthetic tools before executing.
2. For Python, initialize `from openworker import observe` once with project, service, capture policy and framework when applicable. Collect through the actual application. Use a unique run ID per new attempt and stable variation labels. The scoped turn sets IDs automatically. The application supplies history and executes its own tools.

```python
with observe.test_run(test_set="inputs.json", agent="support",
                      variation="verified", run="batch-01") as batch:
    for case in batch.cases():
        app = fresh_conversation(case.session_id)
        for _ in case.inputs:
            with case.turn() as message:
                app.send(message)
```

3. Submit a `coverage` request with the same project, agent, test set revision and evaluator. First side is the reference. Use two through eight distinct run and variation pairs. Use one side for an individual report.

```json
{"app":"shop","name":"Verify refund handling","key":"refunds-batch-01","selector":{"project":"shop","agent":"support","test_set":{"id":"refunds","rev":1},"sides":[{"run":"batch-01","variation":"original"},{"run":"batch-01","variation":"verified"}]},"rubric":{"id":"verify","rev":1}}
```

4. Inspect input gaps, duplicate and missing recordings, tool coverage and excluded revisions. Avoid choosing a favorable retry. Resolve mismatches or report the limitation. For paid grading check `maxJudgeCalls` before including an authorized `budget`. Use `submit` and `wait` with `{"app":"shop","id":"<id>"}`. Poll an existing job after a timeout. Reuse the same request key for transport retries.
5. Compare only common gradable cases. Read `result.summary.sides` for three or more variations. The compatibility change counts refer to the first and last sides. Use the per-variation pair links for individual changes. Mention sample size, skipped or unknown outcomes and missing cost data. A stronger average can hide a critical regression.

Share `links.report`, the relevant `variations[i].links.failed` or `regressed`, and a specific grade's `links.failedCheck` or `trace`. Use links returned by the server CLI. Only open credential-free links on the configured local origin. Browser authorization may be required in a new tab.
