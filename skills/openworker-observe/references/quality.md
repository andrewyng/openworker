# Quality v1

Use an authenticated server origin in `OW_SERVER_URL` (loopback HTTP or HTTPS, no path or token) and operator secret in `OW_OBSERVE_TOKEN`. Run `openworker-server quality OP request.json`, or pass `-` for JSON on stdin. The source build also accepts `openworker-observe quality`. Each operation except local polling maps to `POST /api/v1/quality/OP` with JSON and a Bearer operator credential. API links are relative to the authorized origin. CLI links open in an authenticated Observe tab. Commands describe the local candidate, not an npm release.

## Discover and prepare

Use `discover` with `{}` to list applications and `{"app":"billing"}` to list that service's recent sessions, jobs, capture setting, judge model and latest asset revisions. Use the OTLP service name for app.

Send each proposed asset separately to `plan`. Use 0 for new IDs, otherwise the latest revision. Inspect the returned scope and counts. Pass the same object plus the returned `plan` digest to `apply`. An unchanged retry returns the same revision. Re-plan on drift.

```json
{"app":"billing","kind":"test_set","id":"checks","rev":0,"name":"Duplicate charges","data":{"cases":[{"id":"duplicate","input":"I was charged twice","expected":"Give me a ticket reference"}]}}
```

```json
{"app":"billing","kind":"rubric","id":"ticket","rev":0,"name":"Ticket issued","data":{"checks":[{"name":"Returns a reference","type":"Text contains","text":"B-"}]}}
```

For multiple turns supply ordered `messages` with a string `input` per turn and the first input as the case input. Use stable, distinct IDs. A rubric may check Tool called, Tool order, Text contains, Text excludes, Regex, Max tokens, Max duration (s) or Model judge. Match tool names exactly. Supply thresholds as strings. Model judges require configuration and an explicit call budget.

## Collect through the application

`export` with `{"app":"billing","test_set":{"id":"checks","rev":1}}` yields the pinned test set reference and `cases` with only `id` and ordered `inputs`. Do not give expected answers or rubric text to the tested app.

Use one ingress path per conversation. Send OTLP/HTTP to `/v1/traces` with the ingestion credential. Enable content capture only for authorized evidence. Use a fresh session per variation and case. For OpenInference use `session.id`, a stable service resource and a root conversation span per turn. Stamp the participating spans with the same non-sensitive string attributes.

```json
{"openworker.project.id":"shop","openworker.agent.id":"support","openworker.variation.id":"original","openworker.run.id":"round-1","openworker.test_set.id":"checks","openworker.test_set.revision":"1","openworker.case.id":"duplicate"}
```

The local TypeScript SDK's `exportObserveTurn` accepts those seven values as `correlation` fields `project, agent, variation, run, testSet, revision, caseId`. Keep one session ID across turns. For LangChain instrument with OpenInference, scope each conversation with `using_session`, and stamp spans via a processor. Include `observe.tools.complete=true` only when the full tool sequence is captured. Wait for export flush before checking coverage.

## Grade or compare

For a stored session use the following request with `coverage` then `submit`.

```json
{"app":"billing","name":"Ticket check","key":"single-01","selector":{"sessions":["recorded-session-id"]},"rubric":{"id":"ticket","rev":1}}
```

For matching recorded cases use one side for grading or two to eight distinct run and variation pairs for a comparison.

```json
{"app":"billing","name":"Compare handoffs","key":"compare-01","selector":{"project":"shop","agent":"support","test_set":{"id":"checks","rev":1},"sides":[{"run":"round-1","variation":"original"},{"run":"round-1","variation":"case-first"}]},"rubric":{"id":"ticket","rev":1}}
```

Review per-case coverage and excluded revisions. For judge checks supply `budget` at least equal to `maxJudgeCalls` only when authorized. Poll `result` with `{"app":"billing","id":"JOB_ID"}` or use CLI `wait` on the submit receipt. Check `state` before interpreting `result.summary`. Rates are fractions or null with no gradable cases. Use `result.rows` for evidence. Regrade a frozen snapshot using a new key and `fromJob` instead of a selector.

```json
{"app":"billing","name":"Regrade","key":"compare-02","fromJob":"JOB_ID","rubric":{"id":"ticket","rev":2}}
```

## Provision online checks

For continuous monitoring, write reviewed JSON files under `openworker/quality/online-evaluations/` with references to `quality/evaluators/`. Use the [policy format and SpaceSol example](../../../harness/observe/ONLINE-EVALS.md). Run `openworker-server validate ./openworker` offline. Verify owner, target, tag, sample, judge cost and review routing. Provide deployment instructions for `openworker-server --mode prod --project ./openworker`. Keep credentials and daily judge limits in the deployment environment. A coding agent needs no production operator credential to prepare a policy. Online grading needs session identity and evidence. Scripted test sets supply ordered user messages for repeatable comparisons. Do not generate adaptive follow-up turns.

## Share a finding

The CLI resolves the API's relative links against the configured server origin. Share `links.report`, a variation's `links.failed` and the affected grade's `links.failedCheck` when available. The trace and transcript show the recorded session. A tool link identifies the first observed tool, which may differ from the decisive evidence. Multi-variation reports expose `result.summary.sides` and matched rows. Overall change counts refer to the first and last variations. Inspect individual pairs before making a recommendation. Keep private bootstrap addresses out of chat.
