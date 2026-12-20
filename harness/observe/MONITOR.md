# Monitor a deployed agent or rehearse locally

Run the checks against the same evidence you would expect from deployment. Send only synthetic or approved data. The application enforces guardrails, runs tools and makes model calls. Observe collects events, grades conversations and records decisions.

## Pick a launch configuration

- `openworker-server` opens Test. Project discovery alone does not start monitoring.
- `openworker-server --monitor --project ./openworker --state-dir "$PRIVATE_DIR"` enables Test and Monitor on the same development database. Use the switcher at the top right. Changing views never turns on a policy. Use fresh traffic with a dedicated tag to rehearse.
- `openworker-server --mode monitor --project ./openworker --state-dir "$PROD_DIR"` starts a headless server. Add `--dashboard` for the operator UI on loopback. Production uses separate storage and exposes Monitor. Keep tokens private and separate. Development data is never copied to this database on startup.

Enable `--capture-content` only for authorized conversation data. Without content, checks that require text or tool outputs can be ungraded. Set the same policy in the producer. Use opaque project, service, session and agent IDs.

## Define the checks

Create these files under the project directory. Validate with `openworker-server validate ./openworker`. Set `enabled` to true only after reviewing the project, coverage, data handling and cost. Start or restart the server with the explicit project.

**project.json**

```json
{"format":"openworker/v1","id":"shop","name":"Shop","agents":["billing"]}
```

**quality/evaluators/ownership.json**

```json
{"id":"ownership","name":"Verify orders","checks":[{"name":"Order lookup","type":"Tool called","text":"lookup_order"}]}
```

**quality/online-evaluations/refunds.json**

```json
{
  "id":"refunds","service":"shop-support","agent":"billing",
  "evaluator":"ownership","owner":"Support","name":"Verify the order",
  "description":"Check the order before discussing a refund.",
  "tag":"refunds","scope":"session","reviewOnFailure":true,"enabled":false,
  "sampling":{"percentage":100},"scanMinutes":1,"lookbackHours":24,
  "inactivityTimeoutMinutes":10
}
```

**Continuous** uses `scanMinutes` to check for newly closed conversations. **Scheduled** uses `scheduleMinutes` instead, for example 60 for an hourly batch. Never set both. The first scheduled scan waits one interval. Use a lookback at least as long as the interval. The interval is relative to a scan, with no wall-clock or cron alignment. Download a disabled draft from Evaluators to get started. Revisions apply to new sessions. On-demand lets you select existing recordings, preview coverage and explicitly approve any judge calls. A manual assessment is separate from review routing.

Use `observe.session("unique-id",agent="billing",variation="candidate",tag="refunds",complete=True)` on the final turn. Keep the same ID across turns. The first completion or qualifying inactivity gap closes a session. Late data remains visible in the trace and does not change that grade. A customer returning after the timeout needs a new ID. See [policy details](ONLINE-EVALS.md) for budgets and matching.

## Inspect what happened

Record an actual intervention inside an active session with `observe.guardrail("Require consent",action="block",tool="cancel_booking")`. The helper logs an event. Your application must perform the block. Use `block`, `redact` or `flag`. Never put customer content in labels. Native OTLP producers may set `observe.guardrail.name`, `observe.guardrail.action` and `observe.guardrail.tool`. Use one event per intervention. Tool call attempts and guardrail events are distinct. The Guardrails view links to evidence and caps the list at the newest 5,000 events.

In Evaluators, choose a policy and reporting period. Compare variations on the same policy revision. These groups handled different traffic. Pass rates exclude unknowns. A higher rate does not prove that a change caused improvement. Save findings, export the Markdown snapshot and review the file before sharing.

In Review queue, confirm a real failure or dismiss an incorrect grade. A confirmed issue can export only the user messages and an identifier. Check messages for private data locally first. Strip customer identifiers and write an expected behavior before turning it into a regression test.


## Hand a project to operations

Run this from the harness source directory with a current server on PATH, or set SERVER_BIN to its location. The packager uses Python 3 and its standard library. Give the output a new name for each handoff.

```sh
python3 observe/monitor_bundle.py /path/to/project monitor.zip
unzip -l monitor.zip
```

The archive contains a minimal project manifest, policies and only referenced evaluator definitions. It excludes agent code, tools, prompts from the agent definition, unreferenced Test evaluators, plans, recordings, state and environment files. Review the policy and evaluator text for sensitive data, especially judge instructions. The packager checks both the source and staged project. Distribute the approved archive through your existing deployment process.

Extract into a fresh directory on the receiving machine. Configure operator and ingestion credentials, judge connection and budget separately. Validate the extracted project before starting Monitor.

```sh
unzip monitor.zip -d ./monitor-project
openworker-server validate ./monitor-project
openworker-server --mode monitor --project ./monitor-project --state-dir "$PRIVATE_DIR" --dashboard
```

Add `--capture-content` only with authorization on both ends when an evaluator requires the text. Match project, service, agent, optional tag and completion metadata in the producer. Policies keep their enabled state, sample percentage and intervals. A changed policy requires restart. Test refresh never changes active production policies.

## Interpret activity

With metadata capture enabled the embedded Agent harness SDK reports versioned rule IDs on execution spans and decisions on safety spans. The TypeScript `exportObserveTurn` path includes both on the recorded turn. Custom streaming producers can use `observeGuardrails` on the turn's journal events. Choose one path per recording. The metadata excludes detector text, handler bodies, arguments and matched content. A request rejected before an agent turn exists cannot appear as a completed turn. The configured count is unknown on older or uninstrumented data.

Sessions shows distinct rules triggered out of the rules recorded for the session. Repeated interventions appear on the Guardrails chart. An allowed check and a rule with no observed decision have different meanings. Post-run counts reflect applicable automatic checks. On-demand grades remain separate. Default groups traffic without an explicit variation label and leaves the source traces unchanged. The charts use the latest 5,000 sessions and Guardrails uses the latest 5,000 interventions in the selected period. Rates use sessions ending in each interval. Select a segment to inspect matching conversations.
