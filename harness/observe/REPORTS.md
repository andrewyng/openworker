# From saved runs to a report

A comparison answers a question about runs you have already graded. A saved report preserves the evidence and your interpretation so another developer can read it later without a running server.

## In Observe

1. Open **Agents → Variations**. Select the session count to inspect the filtered conversations or the eval count to review past grades. Copy the link to preserve the current filters.
2. Open **Eval runs**. Select two to eight completed single runs. The first selection is the reference. Choose runs for the same application, agent, project, test set revision, evaluator revision and judge. Each selection must represent a distinct collection and variation pair. Directly graded sessions without matched cases can have an individual report.
3. Choose **Compare selected runs**. Give the comparison a goal. Review shared case coverage first. Unknown grades, missing recordings and duplicate attempts stay out of the shared pass rate. A pair may have different coverage from the full set. No agent or judge runs when you compare stored grades.
4. Select **Create report**. Choose a human form, a prompt for a coding agent or results only. Preview and save. **Reports** lists the latest revision of each report. Select an earlier revision from the dropdown. A new revision retains the same underlying job.
5. Download Markdown for code review, standalone HTML for reading offline or JSON for tools. The YAML template contains the authoring instructions and source ID. Change the app and comparison fields to reuse it with another result.

Development keeps search on Sessions. **Eval runs → Test monitoring plan** checks selected historical evidence. Schedules, continuous evaluation and review belong to Production. Start Production with `--dashboard` for a local operator view.

## From a coding agent

Use the [report skill](../../skills/openworker-observe-report/SKILL.md). Set `OW_SERVER_URL` to the server origin and supply the operator credential separately via `OW_OBSERVE_TOKEN`. The application uses a distinct ingestion credential. Never put either secret in a report or shared URL. These examples use a fresh working directory. Review the output paths before writing.

```sh
printf '%s' '{"app":"shop"}' | openworker-server quality discover - | jq '.jobs'
printf '%s' '{"app":"shop","runs":["FIRST_ID","SECOND_ID"],"name":"Refund policy compliance","goal":"Check policy lookup before answering."}' |
  openworker-server quality compare - > comparison.json
jq '{app,comparison:.id}' comparison.json | openworker-server quality report-template - > report.yaml
```

Edit the YAML. Use measured results from `quality result` to support any claims. Keep a limitation or counterexample in the narrative. Preview and save after reviewing private content.

```sh
openworker-server quality report-preview report.yaml | jq '.context,.sections'
openworker-server quality report-save report.yaml > receipt.json
jq '{app,id,rev,link}' receipt.json
jq '{app,id,rev,format:"markdown"}' receipt.json | openworker-server quality report-export - > report.md
jq '{app,id,rev,format:"html"}' receipt.json | openworker-server quality report-export - > report.html
jq '{app,id,rev,format:"json"}' receipt.json | openworker-server quality report-export - > report.json
```

Use `quality reports` with `{"app":"shop"}` to find saved revisions. Use `quality report` with the app, id and rev to retrieve one. Supply those same fields to `report-template` to edit a saved definition. Include `revisionOf: {id: REPORT_ID, rev: 1}` with the actual latest revision when saving an edit. If omitted, saving creates a new report. A stale revision is rejected. Every operation is also an authenticated POST at `/api/v1/quality/OP` using JSON. The CLI accepts YAML for report operations. API links are relative and the CLI makes them absolute for the running instance.

## Section contract

A definition contains `app`, `comparison` (a comparison or individual job ID), `title`, `author` and an ordered `sections` array. See [example YAML](../../skills/openworker-observe-report/assets/comparison.yaml). Include at least one evidence section.

| Section | Content |
| --- | --- |
| `text` | Authored `heading` and Markdown `content`. Supports paragraphs, lists, emphasis and code. No raw HTML, links, embeds or executable logic. |
| `variation_changes` | Labels, models and descriptions. |
| `performance_summary` | Shared pass rates, counts and means for available timing, token and cost measurements. |
| `test_results` | Case grades and failed check names. Filter with `all`, `failed` (any variation), `passed` (all) or `unknown`. |
| `changes` | Improvements and regressions against the first selection. |
| `evaluation_criteria` | Pinned check definitions and conditions. |
| `configuration_snapshots` | Supplied instructions, tools, temperature and model. |
| `test_cases` | Scripted user inputs and expectations, when a test set is pinned. |
| `transcripts` and `tool_calls` | Raw conversation content and tool inputs and outputs at the original cutoffs. |

The last three rows are opt-in. Review all narrative, labels, check rules and included content before sharing. Source traces may contain later events. Each saved document contains its selected evidence, so reading or exporting a revision requires no current application or model. Store the reusable template and any reviewed exports in Git explicitly. Observe never writes to the project automatically.

## Collection metadata

Use `test_set` in JSON selectors, asset kinds, input exports and Python calls. Use `testSet` in TypeScript correlation objects and `openworker.test_set.id` and `openworker.test_set.revision` in telemetry. Keep example files in `openworker/quality/test-sets/`. This pre-release change has no name aliases. Use matching collectors and a fresh workspace for the new contract. Keep earlier stores intact for the corresponding earlier build.

On a new `submit` request include a concise `goal` and, when appropriate, `variationDetails` keyed by variation label. Values may contain `description`, `instructions`, `model`, `temperature` and `tools` (an array of tool names). The operator supplies this metadata explicitly. Never include credentials or provider headers. Observe does not inspect application source to reconstruct unavailable configuration.
