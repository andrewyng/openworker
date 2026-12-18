# Online evals from project files

Use an online evaluation to check incoming traffic. For example, when a customer has agreed to a billing dispute, did the agent call the dispute tool and return a reference? Observe grades the recorded conversation. The application runs the agent. This path requires neither an agent executable nor a test test set.

## Prepare the files

Create these three files in a trusted project checkout. The manifest lists the agent IDs. A deployment can omit the actual agent definitions. If `agents/billing.json` is present, the validator checks the agent ID and tool names against its declared tools.

`openworker/project.json`

```json
{"format":"openworker/v1","id":"spacesol","name":"SpaceSol Energy","agents":["billing"]}
```

`openworker/quality/evaluators/trial.json`

```json
{
  "id": "trial",
  "name": "Dispute follow-through",
  "checks": [
    {"name":"Dispute tool invoked","type":"Tool called","text":"energy.create_dispute"},
    {"name":"Customer received a dispute ID","type":"Regex","text":"DSP-[A-F0-9]{6}"}
  ]
}
```

`openworker/quality/online-evaluations/dispute-handling.json`

```json
{
  "id": "dispute-handling",
  "name": "Did we open a dispute after consent?",
  "description": "Check whether customers who agreed to a dispute received a reference.",
  "owner": "SpaceSol Customer Care",
  "service": "spacesol-energy",
  "agent": "billing",
  "evaluator": "trial",
  "scope": "session",
  "tag": "billing-disputes",
  "trialTag": "trial-spacesol",
  "sampling": {"percentage": 100},
  "scanMinutes": 1,
  "inactivityTimeoutMinutes": 10,
  "reviewOnFailure": true,
  "enabled": true
}
```

The example assumes all tagged conversations include consent. The checks establish a tool attempt and a matching string. Inspect the tool result and customer response to verify success, authorization and the exact reference. SDK tool checks accept both the declared `energy.create_dispute` and the legacy SDK wire name `energy__create_dispute`. Other producers use exact tool names. Tool order checks take a comma-separated sequence. Missing evidence can produce an unknown grade.

## Validate and run

```sh
openworker-server validate ./openworker
openworker-server --mode dev --project ./openworker --capture-content
```

Validation reads files offline. Check the returned service, agent, evaluator, enabled flag and judge count before deployment. In Development, running from a repo with `openworker/quality/online-evaluations/` automatically selects that project. Open **Production trial → Online Evals** to inspect the revision and pause or resume grading. To move an authored trial rule into Git, open the saved rule, select **Export saved policy**, supply the project metadata and copy both files. Exports start disabled. The operator reviews and enables them in source control.

For production, deploy the reviewed directory read-only and pass its path explicitly. Choose a private state directory separate from development. Only enable content capture for authorized data. Text checks and judges require the relevant messages in both the exporter and the server.

```sh
openworker-server --mode prod --project ./openworker --state-dir "$PRIVATE_STATE" --capture-content
```

Production starts headless. Add `--dashboard` for the local operator UI. Production runs file-managed online policies only. The server binds to loopback. A local collector or application sends OTLP/HTTP traces to `/v1/traces` using the ingest credential. Keep operator credentials separate. No production write API is needed to provision policies.

## Match incoming evidence

- Set the OTLP service name to `spacesol-energy`. Set `openworker.project.id` and `openworker.agent.id` to `spacesol` and `billing` on spans or resources. Use one stable conversation ID across turns. Use one tag per session via the span attribute `observe.tag`. The Agent harness SDK accepts `correlation: { project: 'spacesol', agent: 'billing' }` and `tag` in `exportObserveTurn`. A paired comparison additionally needs variation, run, test set, revision and case ID.
- Development matches `trialTag` (default `trial-<project>`). Production excludes tags starting with `trial-` or `trial:` and optionally requires an exact `tag`. Service defaults to the project ID. Use a distinct session ID for each conversation. Avoid mixing identities.
- For sessions, send `observe.complete=true` at completion or wait for the first idle timeout, 10 minutes by default (1–43,200). Late arrivals remain visible without a new grade. For `scope: "turn"`, omit the timeout and send a completion marker for each turn. Use `observe.tools.complete` only for a complete record of tool usage.
- Sampling is deterministic per service, policy and session. Set an integer percentage from 1 to 100. The demo uses 100 for a small synthetic sample. Set `scanMinutes` from 1 to 10,080 (default 5) and `lookbackHours` from 1 to 720 (default 24). Failed grades enter the review queue when enabled.
- For enabled model checks configure the Chat Completions endpoint `OW_OBSERVE_JUDGE_URL`, model `OW_OBSERVE_JUDGE_MODEL`, optional `OW_OBSERVE_JUDGE_TOKEN` and `OW_OBSERVE_JUDGE_DAILY_LIMIT` on the server. The limit applies **per service and policy per UTC day**, shared across revisions. Reserve enough for all judge checks on one item. Code-only rules consume no judge budget. Enabling a judge can send captured evidence to its provider.

## Operate and roll back

Use lowercase IDs beginning with a letter and containing letters, digits and hyphens, up to 40 characters. Policy and evaluator IDs must match their filenames. Use up to 100 policy files per project. Keep credentials and endpoint settings outside the files. Validate before restarting. Startup checks the entire set and commits revisions together. A malformed configuration stops startup. Restoring a known-good bundle and restarting with the same state restores service.

An unchanged restart preserves eligibility and grades. A new or changed definition starts with sessions first received after activation. Disabling or removing a policy in the loaded project stops new work and retains earlier evidence. Operator pause survives restarts and config changes. A resumed policy can pick up eligible sessions still within the lookback window. Previously dispatched provider calls may finish. An unavailable project does not authorize new grading. UI-authored trial revisions remain separate and can recheck the selected window.

To turn a failure into a regression test, confirm it with a note and save the whole session to a test set. Export the ordered user messages and IDs. Run each variation through the app with the same inputs and compare the new recordings. Scripted cases have fixed user turns. Adaptive scenario generation is deferred.
