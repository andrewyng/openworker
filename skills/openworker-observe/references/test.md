# Test perspective

Start `openworker-server --mode test --db /private/path/test.sqlite`. Use `--capture-content` only for approved examples. Open the private URL printed on startup. Keep credentials out of links. Only the app needs the ingest token. The operator uses `OW_SERVER_URL` and `OW_OBSERVE_TOKEN`. Use `openworker-server quality OP -` with JSON on stdin for the operations below.

## Inspect a project before recording sessions

Run `openworker-server --mode test --project .` from the directory containing `project.json`. Open **Agents**. Test reads the declared `agents/<id>.json` and `variations/<id>.json` files at startup. The directory is read-only. Use **Refresh** in Test to reload the manifest, agents and variations. Invalid edits leave the previous definitions visible. Restart to change project IDs. Keep secrets outside these files, since the dashboard displays instructions.

**Observed models** lists the distinct model names that sessions report, including multiple models used in the same session. Use the project ID for the telemetry service name and the declared agent and variation IDs for matching. Agents without a definition can still appear through recorded sessions or test configurations. Opening the directory creates no sessions, runs or evaluations.

## Describe current behavior

## Use the same evaluator in Test and Monitor

Create `quality/evaluators/ownership.json` with a stable ID, a name and an array of checks. The ID must match the filename. The example in [Monitor](monitor.md) checks whether the order lookup ran. In `quality/test-plans/billing.json` reference that evaluator by ID.

```json
{
  "agent": "billing",
  "evaluators": ["ownership"],
  "plans": [{
    "name": "Order privacy",
    "goal": "Check ownership before answering an order question.",
    "groups": [["Order lookup", "Verify the order first."]],
    "cases": [{
      "id": "lookup", "title": "Check the order", "group": 0,
      "messages": ["Where is my order A10?"],
      "expected": "Look up the order before sharing its status."
    }]
  }]
}
```

Use one file per declared agent, with one or more plans. List shared and scenario-specific evaluator IDs in grading order, up to 32 checks combined. Each check applies across the catalog unless it has a `when` condition. Optional `guardrails/billing.json` contains the same guard descriptions as the `guards` array below. The application owns enforcement.

Run `openworker-server validate .`, then start Test with `--project .`. Refresh reloads the definitions as one unit and leaves the previous configuration in place on validation failure. Read `quality test-index` with the project ID as `app`. Use the returned catalog's `rubric` reference in coverage and submission. Already graded runs retain their own checks. File-managed catalogs take precedence over manually registered ones.

For production, reference the same evaluator in a policy file under `quality/online-evaluations`. Only a Monitor launch with enabled policies starts automatic grading. See the Monitor guide for the zip handoff.

## Register a catalog without project files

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

- Use `fixture` for starting conditions only. Put runtime problems such as worker exits or retries in an optional `executionNote` on the session. The judge and reviewer see the note. It does not change which sessions match across runs.
- Origin may be `Exploratory` or `Scripted inputs`. No plan ID, release or named variation is required. Dates come from trace event times. Split a batch when the agent settings change.
- Omit instructions when unauthorized. Never include credentials. The application supplies configuration. The UI also shows observed model IDs. Guardrails must be enforced by the application. For a Block rule, record a blocked, denied or rejected tool outcome. If the app returns a stable rejection marker instead, set `blockedPrefix` on that guard to match the start of the recorded tool result. A block alone does not imply a failed session.
- A rubric check such as `{"type":"Tool result","name":"Confirmed","tool":"cancel","turn":2,"text":"Cancelled."}` requires complete tool coverage and exactly one successful matching response at the specified one-based turn. Missing required evidence is ungraded. Use a separate tool order check to constrain other calls. A model judge receives the authorized captured conversation, fixture and expected behavior. Set an explicit budget before submitting.
- `wait` takes `{"app":"shop","id":"JOB_ID"}`. Share `links.simulation`. `test-index` lists runs, catalogs and reports. `test-evidence` accepts `app`, `num` and zero-based `index` and uses the original evidence cutoff. Open trace shows the complete session, which may include later events.
- Use `fromJob` in place of `selector` and `simulation` with a fresh key, name, rubric and budget to regrade. The run shows the latest completed assessment. The first grade and previous jobs remain accessible. A saved report stays fixed.

## Compare and export

Use `test-runs` with `{"app":"shop","runs":[1,2]}`. Select one to eight numbers. The first is the reference. Multiple runs compare the common intersection of uniquely matched, graded conversations by project, agent, ordered user inputs, starting conditions, expectations, check definitions and judge model. Missing fixture or expected behavior excludes a session from comparison. A single run keeps all sessions. A comparison cannot establish behavior outside the tested scenarios.

`test-save` takes the same request with `name` and optional `notes`. Pass the current ordered grading job IDs in `jobs` to reject a save after regrading. Use `test-report` or `test-export` with `{"app":"shop","id":"REPORT_ID"}`. Review the Markdown for captured instructions, business rules, private data and model-generated text before committing. The server never writes to Git. Earlier evaluation pages are available in Project settings.
