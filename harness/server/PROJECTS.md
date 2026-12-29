# OpenWorker projects v1

This spec covers the Agent harness SDK, standalone server and Observe workspace. The model is explicit file loading, followed by separate optional registration and quality operations. Scope is a single trusted operator on a local host.

## M9 · Runtime contract

- TypeScript `await loadProject(path, bindings)` and Rust `load_project(path, &bindings)` read `project.json` and only the listed `agents/<id>.json` and `variations/<id>.json`. The v1 format is `openworker/v1`. Resource IDs are lowercase ASCII slugs. A named variation has one base, a hypothesis, appended instructions and explicitly added tools. No inheritance chains, expressions, executable configuration, implicit network access or hot reload.
- `project.agent(id, variation)` defaults to `original`. It returns a new definition for the existing create-agent API. Binding names resolve to host models and approved tools. Approval remains required for embedded tools. The caller registers callbacks and owns runtime state. Code-only definitions remain valid alongside loaded ones. Duplicate identities fail within a project. The caller must check collisions across separately assembled projects and code before registration.
- An immutable runtime identity includes the project, agent, variation, effective definition and host binding revision. Formatting, test case changes and schedules cannot change that identity. Model aliases alone do not attest to provider weights.

## M10 · Quality plane

`quality/index.json` uses `openworker.quality/v1`. Every evaluation includes a durable ID, human-readable purpose and rationale, owner, agent and variation, dataset and evaluator IDs, minimum pass percentage, optional UTC schedule and reason. Each dataset manifest references an adjacent JSONL file with stable case IDs, requests and expectations. Evaluators contain named checks. Reject missing references, unknown bindings, unsupported fields and invalid thresholds. The standalone adapter accepts only its own reviewed test tools. An imported project cannot upload callbacks, unlock local capabilities or execute via an OTLP service name.

Apply creates immutable dataset, evaluator and evaluation revisions. Each run pins the evaluation, agent, dataset and rubric. Results use the existing worker, evidence and replay isolation. No model calls or automatic scheduling on import. Enable a schedule or authorize a run explicitly. Old schedules retain their original snapshots until paused or removed. Omission never deletes history.

## M11 · Human review

Evaluations opens on named definitions, with status filters, target, trend, latest result and plain-language purpose. Detail links failures to case evidence, scoring criteria, source paths and ownership. Preserve access to ad hoc runs and schedules. Unknown evidence must remain visible. Repository changes go through reviewed plans. Workspace-created evaluations have independent identities.

## M12 · Operator contract

Use `openworker-server project` with JSON output. Local validation precedes a remote plan. Apply requires the reviewed plan digest and a separate operator token. Include the target installation, prior revisions, model binding and proposed change in optimistic checks. Reject changed plans and resource drift. Reapplying unchanged definitions is a no-op. Record immutable source snapshots rather than relying on a mutable file name. Keep application and ingestion tokens out of this interface.

## M13 · Distribution and rollback

Sign runtime-only releases. Verify an independently trusted key, artifact format, compatible runtime and host bindings before activation. Write into a fresh staging directory and change the active pointer only after validation. Retain previous content for rollback. Never extract arbitrary archive members. New app starts explicitly read the active snapshot. Existing session references stay on the previous identity. Running hosts, readiness probes and draining existing traffic remain app responsibilities. Keep the writable state, credentials, quality data and signing key outside release directories.

## Acceptance

Check matching SDK fingerprints and real registration, no SDK-side quality reads, invalid projects, credential separation, dry run, conflict, repeat apply, immutable evidence, changes in source, scheduling consent, browser parity and keyboard navigation. Exercise signed bundle integrity, interrupted activation and rollback separately from server storage recovery. Keep product changes local until reviewed.

## v1 implementation notes

Start with the [HTML walkthrough](docs/index.html) or [coding agent workflow](../../skills/openworker-harness-builder/references/projects.md). Both include the same minimal complete project. Run `openworker-server project help` for exact command names. Command failures write a JSON error with the command, code and diagnostic message to stderr and return a nonzero exit code.

| Boundary | Contract |
| --- | --- |
| Source | UTF-8 JSON and JSONL. Lowercase slugs start with a letter and use up to 40 ASCII letters, digits and hyphens. Each file is at most 1 MiB. Up to 128 agents and 128 variations. The SDK reads a trusted immutable directory. |
| Standalone | The app ID is `local.<project>--<agent>`. The two IDs total at most 54 characters. The delimiter is reserved. Only the server's `support-model` alias and three reviewed synthetic billing tools are bound for project import. |
| Quality | Up to 100 named evaluations. Each dataset has 1–500 distinct cases with up to 32 user turns. Serialized input limit is 3.8 MB. Checks name the registered tool, or specify a supported deterministic check or model judge. A tool presence check does not enforce call counts. |
| Review | `plan` computes a digest over server identity, proposed inputs and resolved changes inside a rolled-back transaction. `apply` recomputes it before committing. A digest binds the proposed change. Review the source diff as well. Editing managed definitions in Observe is disabled. |
| Scheduling | Daily and Monday UTC proposals. Explicit execution permission for each activation. History summary covers the latest 2,000 named jobs for a service. A new revision starts with no run data. Past runs remain accessible in Run history. |
| Activation | Ed25519 signature over a runtime manifest that includes the build version and resolved fingerprints. Verify with a trusted public key and host bindings. Activate and rollback use an exclusive lock and atomic pointer replacement. No key distribution, continuous signature enforcement, automated readiness check or traffic switch. |

### Local verification

From `harness/` build the three components as described in the guide. Run `cargo test -p openworker-sdk --test project`, `node --test typescript-sdk/test/project.test.mjs` and `node server/tests/projects.mjs`. Set `OBSERVE_BROWSER=chrome` and `OBSERVE_PLAYWRIGHT` to the Playwright module path for browser checks. Run `node server/tests/guide.mjs`. After importing the complete Beacon example into a disposable local server, set the two operator variables and run `node server/tests/evaluations.mjs`. Use `--create` only on disposable sample data.

## Workspaces in the local preview

Use the source-built `openworker-server` from your repo root to detect `./openworker/project.json`. Use `openworker-server --workspace ~/dev/workspace.json` for multiple projects. Explicit selection wins, then the current directory, then `~/.openworker/workspace.json`. The existing `--config` is for a seed agent. The private state directory defaults to `~/.openworker/server` and must have one writer.

```json
{
  "projects": [
    {
      "path": "shop/openworker",
      "sessions": {
        "support-assistant": {"type":"openworker","path":"recordings/support"},
        "order-assistant": {"type":"otlp","service":"beacon-orders"}
      },
      "datasets": {
        "billing": {"agent":"support-assistant","path":"data/billing.jsonl"}
      }
    },
    {"path":"tools/openworker"}
  ]
}
```

Use trusted project folders and keep credentials outside the files. Resolve relative paths against the workspace file. Use `~/` for home. A project can contain multiple agents. A session binding can be an array of source objects. Use `jsonl` for session files. New project directories are registered on first startup. No automatic model calls are made by registration. Existing schedules or policies can still run. A previously registered project keeps its old snapshot until **Overview → Check for changes → Review project → Apply changes**. Review model IDs, capability changes and file diffs before applying. Omission of a managed variation archives it. Pick another default before removing the current default. Prior evaluation records and existing scheduled snapshots stay pinned.

Opening another checkout with the same project ID requires **Project settings → Review project** and explicit relinking. Use another `--state-dir` for independent history. Authorize additional trusted folders with repeated `--allow-dir DIR` at server start. Choose narrow paths. An operator can read supported files and explicitly export to project directories within these grants. A prior registration alone grants no new file access. Keep the server and state local to one trusted user. Backups can contain absolute paths and private evidence.

### Variations

Create a private variation or use **Edit locally** on a project version. **Review changes** can reconcile equivalent definitions and conflicting edits. Saving a draft keeps the project unchanged. Export previews the resolved configuration, the new or changed variation file and any manifest update. Review or download before confirming. A new file is installed before publishing the manifest pointer. Replacement requires an unchanged source. Verification precedes archival. An interruption may leave an unreferenced file or a project awaiting synchronization. Filesystem and SQLite changes are separate commits. Inspect both before retrying. Nothing stages or commits Git changes.

The v1 additive form remains valid. A full export has empty `appendInstructions` and `addTools` plus a `snapshot` with instructions, tools, model, skills and rules. A null model inherits the base binding. A named model must resolve against a host binding. Server rules and skills require the standalone runtime. TypeScript and Rust preserve shared fingerprints and refuse to instantiate those variations without that runtime. Do not use an older package for projects with snapshots.

### Data sources

Open **Data sources** and review a configured binding or **Add source**. A file path or a directory of up to 100 matching files is supported. Select a private import, in-memory inspection or normalized JSONL download. Imports of recorded session content need `--capture-content`. Inspect before enabling persistence. Default masking covers common patterns, with no guarantee of anonymization. A provider might have omitted content altogether. Only use recordings you are authorized to process. Do not treat a recording as executable code.

- **OpenWorker** reads checkpointed v1 `.sqlite` recording snapshots, scoped by deployment and session. The immutable reader avoids creating SQLite sidecars. If the writer has an active journal, use a closed snapshot or OTLP for live traces. Tool metadata and timing are available even if the producer omitted message bodies.
- **Session JSONL** accepts `{"id":"s1","input":"Check my order","output":"Please provide an order number.","tools":[]}`. For multi-turn inputs replace the message fields with a `messages` array of the same user and assistant pairs. An omitted tools array indicates unknown coverage. Explicit steps can be imported from normalized JSONL.
- **Dataset JSONL** accepts `{"id":"case-1","input":"Check my order","expected":"Ask for an order number."}`. Use one stable ID per test. The optional `messages` array holds user inputs only. Revisions are attached to the selected agent and available to existing evaluations and comparisons.
- **OTLP** links an external service name to the selected agent for browsing. It uses the existing OTLP ingestion endpoint and separate ingest credential. This action starts no exporter. External evidence can be inspected or graded. It cannot register a runnable variation.

The preview accepts up to 500 records, 8 MiB of normalized content and 2,000 spans per session. Invalid sessions are reported and skipped. Dataset import requires valid cases. Matching records are skipped. Changed session content creates a distinct historical snapshot. Optional watching rechecks persistent files every 30 seconds. Use the browser’s download settings to select a conversion destination. Refresh or **End inspection** to clear temporary inspection. The All agents list shows the latest 100 sessions per source with full browsing available on the source page.

### Verification

After building the debug server and TypeScript SDK, run `node server/tests/workspace-projects.mjs` from `harness/`. Set `TEST_WATCH=1` to exercise the timed watcher. Set `TEST_RECORDING` to a synthetic one-session SDK recording with tool evidence to test the recording reader. The browser driver `server/tests/projects-ui.mjs` targets the disposable two-project fixture used for design review. Its explicit write flags create test data and `--qwen` sends requests to the configured model. Use isolated credentials and disposable test paths.
