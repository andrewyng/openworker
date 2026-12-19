# Test perspective

Start `openworker-server --mode dev --db /private/path/test.sqlite`. Use `--capture-content` only for approved examples. Open the private URL printed on startup. Keep credentials out of links. Only the app needs the ingest token. The operator uses `OW_SERVER_URL` and `OW_OBSERVE_TOKEN`. Use `openworker-server quality OP -` with JSON on stdin for the operations below.

## Describe current behavior

Use `plan` and `apply` to create a rubric. Pin its ID and revision. `test-config` replaces the current catalog for one service and agent. It does not rewrite existing runs. An empty plans array is fine. A group is a name and a short description. A case points to the zero-based group index. Each optional check in a plan describes an expectation. The rubric determines what is actually graded.

```json
{
  "app":"shop", "agent":"support", "rubric":{"id":"refunds","rev":1},
  "guards":[{"name":"Consent","type":"Code","tool":"cancel","action":"Block","text":"Wait for consent."}],
  "plans":[{"name":"Cancellations","goal":"Prevent unwanted cancellations.",
    "groups":[["Common cases","Customer consent"]],
    "cases":[{"id":"C1","group":0,"title":"Confirm before cancellation",
      "pre":"The customer owns booking A.","messages":["Cancel A.","Yes, cancel."],
      "expected":"Cancel once after confirmation.","checks":[["Tool result","Successful cancellation on turn 2"]]}]}]
}
```

## Collect a dated batch

The coding agent exercises the application in a sandbox. Export complete sessions with `openworker.project.id` and `openworker.agent.id`. Send the following request to `coverage`, then `submit` after reviewing coverage and the model budget. List each session exactly once in the same order in both places. Choose a new key for each batch. Retries use the identical request. The key is scoped to the service. Use the real session IDs returned by `discover`.

```json
{
  "app":"shop", "key":"consent-check-01", "name":"Require a confirmation",
  "goal":"Check when the customer becomes committed.", "budget":0,
  "selector":{"sessions":["s1"]}, "rubric":{"id":"refunds","rev":1},
  "simulation":{
    "project":"store", "agent":"support", "model":"example-model",
    "origin":"Exploratory", "instructions":"Confirm before cancelling.",
    "guards":[{"name":"Consent","type":"Code","tool":"cancel","action":"Block","text":"Wait for consent."}],
    "sessions":[{"id":"s1","title":"Confirm before cancellation",
      "fixture":"The customer owns booking A.","expected":"Cancel once after confirmation."}]
  }
}
```

- Origin may be `Exploratory` or `Scripted inputs`. No plan ID, release or named variation is required. Dates come from trace event times. Split a batch when the agent settings change.
- Omit instructions when unauthorized. Never include credentials. The application supplies configuration. The UI also shows observed model IDs. Guardrails must be enforced by the application. For a Block rule, record a blocked, denied or rejected tool outcome. If the app returns a stable rejection marker instead, set `blockedPrefix` on that guard to match the start of the recorded tool result. A block alone does not imply a failed session.
- A rubric check such as `{"type":"Tool result","name":"Confirmed","tool":"cancel","turn":2,"text":"Cancelled."}` requires complete tool coverage and exactly one successful matching response at the specified one-based turn. Missing required evidence is ungraded. Use a separate tool order check to constrain other calls. A model judge receives the authorized captured conversation, fixture and expected behavior. Set an explicit budget before submitting.
- `wait` takes `{"app":"shop","id":"JOB_ID"}`. Share `links.simulation`. `test-index` lists runs, catalogs and reports. `test-evidence` accepts `app`, `num` and zero-based `index` and uses the original evidence cutoff. Open trace shows the complete session, which may include later events.
- Use `fromJob` in place of `selector` and `simulation` with a fresh key, name, rubric and budget to regrade. The run shows the latest completed assessment. The first grade and previous jobs remain accessible. A saved report stays fixed.

## Compare and export

Use `test-runs` with `{"app":"shop","runs":[1,2]}`. Select one to eight numbers. The first is the reference. Multiple runs compare the common intersection of uniquely matched, graded conversations by project, agent, ordered user inputs, starting conditions, expectations, check definitions and judge model. Missing fixture or expected behavior excludes a session from comparison. A single run keeps all sessions. A comparison cannot establish behavior outside the tested scenarios.

`test-save` takes the same request with `name` and optional `notes`. Pass the current ordered grading job IDs in `jobs` to reject a save after regrading. Use `test-report` or `test-export` with `{"app":"shop","id":"REPORT_ID"}`. Review the Markdown for captured instructions, business rules, private data and model-generated text before committing. The server never writes to Git. Earlier evaluation pages are available in Project settings.
