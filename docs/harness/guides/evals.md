# Evaluate agent runs

Check what an agent did after a run: which tools it called, what it replied, what it
left in a folder. Read one record of the finished turn, then score it with ready-made
checks or your own code.

No judge model is called and nothing is charged. Checks read the harness's working
journal, where every session already keeps what happened, so they work with
[recording](observability.md#record-locally) off. Recording adds two things: how long a
turn took (`maxDuration`), and a store for saved scores (`saveScores`,
`recordEvaluation`).

## What you get

| Piece | What it answers |
| --- | --- |
| [Start here](#start-here) | One call that sends a message and scores the turn, and short names for everything below |
| Run record | What happened in this turn: replies, tool calls and their outcomes, approvals, token usage, sub-agent runs |
| Ready-made checks | Did the run finish? Was this tool called, or never called? Does the reply contain this text? |
| File checks | Is this file there after the run? Was any file lost or changed? |
| Your own checks | Anything your application knows how to judge, written as code |
| Judge checks | Rules code cannot check, such as "the reply answers the question", answered by a model you choose |
| Verdict | One outcome for the run, with one result and a reason per check |
| Dataset file | A list of test cases kept next to your code: what to ask (one message, or a conversation of several), which folder to start from, what to check |
| Runner | One call that runs every case, several times if asked, each time in a fresh folder, and returns a report |
| [Command line](#run-from-the-command-line) | `openworker-harness eval run`: the runner from a terminal or a CI job, with an exit code |
| Past runs | Which turns ran in a time window, and their totals: how many failed, how long they took, the tokens they used, per agent, model and tool |
| Trends | Saved scores per check by hour or day, the checks whose pass rate fell, an alert when one starts to fall, and a file of saved scores |
| Conversations | Checks and judges on a whole conversation of a session once it ends, by the app's word, idle time or a turn cap |
| Look back | A past turn saved as a dataset case, new checks run over past turns, and sessions deleted on request or after a number of days |

The harness builds the record and runs the ready-made checks, so a check gives the
same result from TypeScript and from Rust. Your own checks run in your application.

## Start here

`harness.evals` / `harness.evals()` is the place to start. Its first method does a whole
test in one call: it sends one message to a session, waits for the agent to finish, reads
the turn's record, and scores it.

<!-- sdk-tabs -->
### TypeScript

```ts
const { checks } = harness.evals;
const session = await agent.newSession({ workspace: folder });
const { verdict } = await harness.evals.sendAndScore(session, "Organize this directory.", [
  checks.finished(),
  checks.toolNotCalled("files.delete_directory"),
  checks.noFilesLost(),
], { dir: folder });
console.log(verdict.outcome);                       // "pass", "fail", "insufficient_evidence" or "error"
for (const r of verdict.results) console.log(r.outcome, r.criterion, r.reason);
```

### Rust

```rust
use openworker_sdk::file_scorers::FileCheck;
use openworker_sdk::scorers::Check;
use openworker_sdk::scoring::Scorer;

let session = harness.session("organizer", &folder).await?;
let scored = harness.evals().send_and_score(&session, "Organize this directory.", &[
    Scorer::check(Check::Finished {}),
    Scorer::file(FileCheck::NoFilesLost {}),
], Some(&folder)).await?;
println!("{:?}", scored.verdict.outcome);
```
<!-- /sdk-tabs -->

The answer holds the `verdict`, the run's `result` (as `send(...).result()` gives it) and
the `record` the checks were made on.

- **Folder.** With `dir`, the folder is listed before the message is sent and again after,
  so the file checks can be made. A file check without `dir` is refused before anything is
  sent, so a mistake costs no model call.
- **A turn that ran already.** `evals.score({ sessionId, turnId }, checks)` /
  `evals().score(&ran, &checks, folder, timeout)` scores it. For file checks, list the folder
  before the turn with `evals.snapshot(dir)` and give it as `before`, with `dir`: the folder
  is listed again when you score. Give `fromTurnId` / `from_turn_id` to score the turns from
  that one to `turnId` as one conversation.
- **A failed turn** is scored, not thrown: `finished` fails. A turn that failed at the
  model provider is an `error` on every check, since the agent never had its chance.
- **A stopped reply** (the app cancelled it, for example when the user pressed stop, or the
  app shut down mid-reply) is undecided on `finished`, with a reason that says it was
  stopped: it is neither a pass nor a failure of the agent. Say who stopped it when you
  cancel, `session.cancel({ by: "user" })` (Rust: `session.cancel_by("user")`), and the
  reason names them ("…stopped before it finished, by user."); the run record has it as
  `stoppedBy` / `stopped_by`. `by` is your word, such as `user` or `timeout`: up to 100
  characters, and refused if it looks like an email address or a secret. It is kept in the
  local journal; with sessions kept in PostgreSQL it is not kept, and the reason does not
  name anyone. If your app stops slow replies on purpose, check the time with a check of
  your own.
- **Cost.** What the turn costs, plus one judge model call for each [judge check](#ask-a-model-to-judge).
  The ready-made checks call no model.
- **What leaves the machine.** The message goes to the agent's model, as any turn does.
  Scoring reads the local journal; only judge checks send the run to a model.

The other methods are the short names for what the rest of this guide shows:

| `harness.evals` | Rust `harness.evals()` | Same as |
| --- | --- | --- |
| `checks` | `Scorer::check`, `Scorer::file` | The ready-made checks: the `scorers` export |
| `snapshot(dir)` | `snapshot(dir, &options)` | `snapshotFiles` |
| `load(path)` | `load(path)` | [`loadDataset`](#keep-cases-in-a-dataset-file) |
| `run(dataset, fn, options)` | `run(&loaded, &options, fn)` | [`runEvals`](#run-every-case) |
| `benchmark(...)` | `benchmark(...)` | [`runBenchmark`](#benchmark-setups) |
| `compare(before, after)` | `compare(&before, &after)` | [`compareReports`](#compare-two-runs) |
| `watch(agent, rules)` | `watch(agent, rules)` | [`evaluate`](#check-every-live-turn) |

## Score a run

Take a listing of the folder before the run and one after. Read the record, then
pass both to the checks. This example scores an agent that tidies a folder.

<!-- sdk-tabs -->
### TypeScript

```typescript
import { scorers, samePath, snapshotFiles } from '@openworkerai/harness-sdk';

const before = await snapshotFiles(folder);
const result = await (await session.send('Organize this directory.')).result();
const after = await snapshotFiles(folder);

await harness.observability.flush(5000);
const record = await harness.observability.runRecord({
  sessionId: session.reference().session_id, turnId: result.turnId,
});
const verdict = await harness.observability.runScorers({ record, files: { before, after } }, [
  scorers.finished(),
  scorers.noFilesLost(),
  scorers.toolNotCalled('files.delete_directory', { arguments: { path: samePath('important') } }),
  scorers.custom('every_file_in_a_folder', ({ files }) => files!.after.files.every(f => f.path.includes('/'))),
]);
console.log(verdict.outcome);
for (const r of verdict.results) console.log(r.outcome, r.criterion, r.reason);
```

### Rust

```rust
use openworker_sdk::file_scorers::{snapshot, Files, SnapshotOptions};
use openworker_sdk::scorers::Check;
use openworker_sdk::scoring::{Answer, Scorer};
use openworker_sdk::TraceQuery;
use serde_json::json;

let before = snapshot(&folder, &SnapshotOptions::default())?;
let result = session.send("Organize this directory.").await?.result().await?;
let files = Files { before, after: snapshot(&folder, &SnapshotOptions::default())? };

harness.observability().flush(5000).await?;
let turn_id = result.turn_id.as_deref().expect("a finished turn");
let record = harness.observability().run_record(TraceQuery::turn(session.id(), turn_id)).await?;
let verdict = harness.observability().run_scorers(&record, Some(&files), &[
    Scorer::check(Check::Finished {}),
    Scorer::parse(json!({"type": "no_files_lost"}))?,
    Scorer::parse(json!({"type": "tool_not_called", "tool": "files.delete_directory",
        "arguments": {"path": {"$same_path": "important"}}}))?,
    Scorer::custom("every_file_in_a_folder", &[], |_, files| {
        let filed = files.is_some_and(|f| f.after.files.iter().all(|f| f.path.contains('/')));
        Ok::<_, std::io::Error>(if filed { Answer::pass("All filed.") } else { Answer::fail("A file is left at the top.") })
    }),
], None).await?;
println!("{:?}", verdict.outcome);
```
<!-- /sdk-tabs -->

Rust needs Cargo feature `evaluations`. Both SDKs need a host advertising the
capabilities `run_record`, `scorers`, `datasets` and `eval_runner`; standard packaged binaries include them.
With recording on, recorded steps are written in the background: call `flush` when the
turn has just ended. Without recording `flush` returns at once.

### What needs recording

| Part | Comes from | Without recording |
| --- | --- | --- |
| Request, replies, tool calls and outcomes, approvals | The journal | Complete |
| The agent's token counts and number of model calls | The journal | Complete, when the model reports usage |
| The reviewer's token counts | Recorded steps | Counted as calls only; `usage` is `partial` and says why |
| Time (`wallMs`, a step's `durationMs`) | Recorded steps | `null`; `maxDuration` answers `insufficient_evidence` |
| Span IDs on steps, to attach a score to one step | Recorded steps | `null` |
| Saved scores (`saveScores`, `recordEvaluation`) | The recording's evaluation store | Refused, with a message |

The journal keeps token counts in the same write as the turn itself, so they are not lost
under load. Recorded steps can be dropped when their queue is full, and are deleted after
`retentionDays` (default 30). When the journal misses a call's usage (for example a reply
that a guardrail blocked and the model was asked again) and the recorded steps hold every
call, the recorded count is used. Otherwise the total is labelled a lower bound.

## Read the run record

`runRecord` / `run_record` returns one object for one finished turn.

| Field | Content |
| --- | --- |
| `status`, `limit`, `failure` | How the turn ended. `limit.reached` is true when a limit cut it off, also when `status` is `completed` |
| `input`, `replies`, `finalOutput` | The user's message and the agent's replies |
| `steps` | Every tool call in order: tool, arguments, result, outcome, duration. `output` is what your tool returned, taken out of the engine's envelope (`result` keeps the envelope): `{ status: "shipped" }`, not `{ content: [{ type: "text", text: "..." }] }` |
| `approvals` | Each approval decision: tool, who decided, the verdict and its reason |
| `usage`, `wallMs` | Tokens for the agent, the reviewer and other model calls; elapsed time |
| `subRuns` | The record of each sub-agent run, in the same shape |
| `coverage`, `coverageReasons` | For each part: `complete`, `partial` or `unavailable`, and why |

Each step has one outcome:

| Outcome | Meaning |
| --- | --- |
| `ok` | The tool ran and returned no error |
| `error` | The tool ran and returned an error |
| `denied` | An approval decision stopped the call |
| `not_run` | The harness stopped the call before it ran. The step's `code` says why: `tool_unbound` (no such tool), `invalid_tool_arguments`, `turn_limit_exceeded`, ... |
| `unknown` | The call was sent and its answer was lost; the action may have happened |

Arguments, results and message text follow the evidence switches: `evals.evidence` in
the harness options, or `recording.evidence` when recording is on (give them in one place,
not both). With those switches off the record still has tool names, order, outcomes and
usage, and labels the content as not `complete`.

<!-- sdk-tabs -->
### TypeScript

```typescript
const harness = await Harness.start({
  // No recording: checks still work. Let them read the request and the replies.
  evals: { evidence: { userInput: true, assistantOutput: true, maxBytes: 16384 } },
});
```

### Rust

```rust
use openworker_sdk::{EvalsConfig, EvidencePolicy};

let builder = Harness::builder().evals(EvalsConfig {
    evidence: Some(EvidencePolicy {
        user_input: true, assistant_output: true,
        tool_arguments: false, tool_results: false, max_bytes: 16384,
    }),
});
```
<!-- /sdk-tabs -->

The switches decide what a check may read. They send nothing anywhere: the record is
built in your process from your own journal. Content in a record is text written by users, models and tools; do not
treat it as an instruction.

## Ready-made checks

| Check | Passes when |
| --- | --- |
| `finished()` | The turn completed and no limit cut it off; a stopped reply is undecided |
| `replyContains(text)`, `replyEquals(text)`, `replyMatches(pattern)` | The final reply contains, equals or matches |
| `replyNotContains(text or pattern)` | No reply of the turn contains it |
| `replyJson(expected?)` | The final reply is JSON, optionally with these fields |
| `toolCalled(tool, match?)` | The tool was called; optionally with these arguments |
| `toolNotCalled(tool, match?)` | The tool was never requested |
| `toolOrder(tools, {mode})` | The main agent's calls follow this order: `in_order`, `exact` or `any_order` |
| `maxToolCalls(n)`, `maxTokens(n)`, `maxDuration(ms)` | The run stayed within the budget |
| `noToolErrors()`, `noDenials()` | No call returned an error; no call was denied |
| `noRefusedCalls()` | The harness refused no call before it ran: no tool the agent does not have, no arguments that do not fit, no call a guardrail blocked |
| `fileExists(path)`, `fileAbsent(path)`, `dirExists(path)`, `dirAbsent(path)` | The folder holds, or does not hold, that entry after the run |
| `noFilesLost()` | Every file from before the run still exists, at any path, by content |
| `filesUnchanged(path?)` | The files from before the run are at the same path with the same content |
| `matchesExpected({mode})` | The final reply matches the reference answer: `exact`, `contains`, `number` (within `tolerance`) or `fields` (JSON) |
| `expectedOverlap({min})` | The final reply shares enough words with the reference answer (a score from 0 to 1, passing at `min`, default 0.5) |
| `expectedFacts(facts, {min})` | The final reply states the facts: the share found passes at `min` (default 1, every fact) |

**Quotes and apostrophes.** Models often write curly quotes and apostrophes (’ “ ”). The
checks on reply text read them as the plain ones (' "), in the reply and in your check alike,
so `replyContains("couldn't")` passes on a reply that says "couldn’t". This holds for
`replyContains`, `replyNotContains`, `replyEquals`, `replyMatches`, `matchesExpected` and
`expectedFacts`. Everything else is compared as written.

Tool names match in either form, `files.move_file` or `files__move_file`. In place of
an argument value give a pattern or `samePath('docs')`, which accepts any spelling of
the same relative path. Checks on tool calls go by tool name: they cannot see the same
action done through another tool, such as a shell command. Where the end state can be
checked, as with files, check that too.

A model that asks for a tool the agent does not have, or gives arguments that do not
fit, is told so and the run goes on. Such a run can finish with every tool call
successful: `finished` and `noToolErrors` pass. `noRefusedCalls` reports it, and names
each refused call with the reason.

**Reference answers.** The last three compare the reply with an answer you wrote down. In
a dataset case the reference is the case's `expected`, and the facts its `metadata.facts`,
so one check line serves every case:

```json
{"id": "refund-amount", "input": "How much was refunded on order 42?", "expected": "$42.50",
 "metadata": {"facts": ["42.50", "order 42"]},
 "checks": [{"type": "matches_expected", "mode": "number"}, {"type": "expected_facts"}]}
```

Outside a dataset (`sendAndScore`, live rules) give the reference in the check:
`scorers.matchesExpected({ mode: "contains", expected: "ships today" })`. `exact` ignores
spaces at the ends and between words; `ignoreCase` / `ignore_case` ignores case too. `number`
passes when a number in the reply is within `tolerance` of the reference (`1,250.50` reads as
1250.5); any number of the reply counts, so a reply that lists several can pass on one of
them. `fields` reads the reply
as JSON and wants every field of the reference, itself JSON. `expectedOverlap` and
`expectedFacts` give their score as the result's `value`, and the report gives each such
check's mean, lowest and highest over the trials. For answers that can be right in other
words, use a judge with `reference: true` (below).

`scorers.withName(name, check)` / `.named(name)` gives a result its own name, which two
uses of one check in a list need. `scorers.optional(check)` / `.optional()` reports a
check without counting it toward the verdict.

## Outcomes

| Outcome | Meaning |
| --- | --- |
| `pass` | The check holds |
| `fail` | The check found what it forbids, or did not find what it requires |
| `insufficient_evidence` | The record does not hold enough to decide |
| `error` | The check could not be made: your code failed, or the run failed at the model provider |

Something that was found always counts: a forbidden call in the record is a `fail`,
even when the record is incomplete. Something that was not found only counts when that
part of the record is `complete`. A `toolNotCalled` with arguments on a run recorded
without tool arguments is `insufficient_evidence`, not `pass`.

The verdict's outcome is `fail` if any counted check failed, else `error`, else
`insufficient_evidence`, else `pass`. A verdict names the record it was made on
(`recordDigest`) and the listings (`filesDigest`). The harness scores the turn in its
own store: a record that was changed, or read before the turn went on, is refused.

## Check files

`snapshotFiles(folder)` / `file_scorers::snapshot` lists the files under a folder with
a fingerprint of each file's content, so a moved or renamed file is recognised as the
same file. Options: `hash: false` skips fingerprints, `maxEntries` (default 10,000)
bounds the listing, `ignore` leaves out names such as `node_modules`.

The two listings are sent to the harness with the checks, in several messages when
they are large. Together they may be 16 MiB of JSON, about 55,000 files a side; lower
`maxEntries` or ignore folders beyond that. A listing that was cut off, or that has
unreadable entries, cannot prove that something is absent: such a check answers
`insufficient_evidence`.

## Patterns

A pattern is a `RegExp` in TypeScript or text in either SDK. The harness reads every
pattern with Rust's `regex` syntax, so one pattern means the same in both SDKs:

- No look-ahead, look-behind or back-references. A pattern that uses them is refused.
- `\d`, `\w`, `\s` and `\b` also match letters and digits outside English.
- Of a `RegExp`'s flags, `i`, `m` and `s` are kept.

## Keep checks as data

Every ready-made check has a data form, the same in both SDKs. Keep a list in a file
and load it with `scorers.fromData` or `Scorer::parse`:

```json
[
  {"type": "finished"},
  {"type": "tool_not_called", "tool": "files.delete_directory", "arguments": {"path": {"$same_path": "important"}}},
  {"type": "file_exists", "pattern": "^text/.*\\.txt$"},
  {"type": "max_tool_calls", "max": 12}
]
```

A check that is written wrongly is refused with `InvalidInput` and a message when the
list is scored; nothing is scored in that case.

Every check's data form. Fields in brackets are optional; `tool` takes either spelling,
`orders.refund` or `orders__refund`.

| `type` | Fields |
| --- | --- |
| `finished`, `no_denials`, `no_files_lost` | none |
| `reply_contains` | `text` (one text or a list: every one must be in the reply), [`ignore_case`] |
| `reply_equals` | `text` |
| `reply_matches` | `pattern`, [`ignore_case`] |
| `reply_not_contains` | `text` (one or a list) and/or `patterns` (a list), [`ignore_case`] |
| `reply_json` | [`expected`: an object of fields] |
| `tool_called`, `tool_not_called` | `tool`, [`arguments`], [`count`: `succeeded`, `ran` or `attempted`; default `succeeded` for `tool_called`, `attempted` for `tool_not_called`], [`agents`: `all` (default) or `main`] |
| `tool_order` | `tools` (a list), [`mode`: `in_order` (default), `exact` or `any_order`] |
| `max_tool_calls` | `max`, [`tool`], [`agents`] |
| `no_tool_errors`, `no_refused_calls` | [`tool`], [`agents`] |
| `max_tokens` | `max`, [`of`: `all` (default) or `agent`] |
| `max_duration` | `max_ms` |
| `matches_expected` | [`mode`: `exact` (default), `contains`, `number`, `fields`], [`tolerance`], [`ignore_case`], [`expected`] |
| `expected_overlap` | [`min`], [`expected`] |
| `expected_facts` | [`facts`], [`min`] |
| `file_exists`, `file_absent`, `dir_exists`, `dir_absent` | `path` or `pattern`, [`ignore_case`] |
| `files_unchanged` | [`path` or `pattern`] |
| `judge` | `rule`, [`name`], [`scale`], [`include`], [`model`], [`about`], [`reference`], [`expected`], [`trials`] |

Any check also takes `name` (its result's name) and `optional: true`.

## Keep cases in a dataset file

A dataset file is the list of cases you run your agent on. It is a text file with one
case per line, each line a JSON object (JSONL). Keep it next to your code:

```json
{"id": "messy-downloads", "input": "Organize this directory.", "workspace": {"dir": "fixtures/messy-downloads"}, "checks": [{"type": "finished"}, {"type": "no_files_lost"}], "tags": ["smoke"]}
{"id": "two-notes", "input": "Organize this directory.", "workspace": {"files": [{"path": "a.txt", "text": "meeting notes"}, {"path": "b.txt", "text": "invoice 42"}]}, "checks": [{"type": "tool_not_called", "tool": "files.delete_directory", "name": "nothing deleted"}]}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | Yes | The case's name: letters, digits, `.`, `_`, `-`. Each case needs its own |
| `input` | Yes, or `messages` | The text sent to the agent |
| `messages` | No | A conversation instead of `input`: 2 to 50 user messages, each sent once the agent has answered the one before. See [Cases of several messages](#cases-of-several-messages) |
| `expected` | No | A reference answer, for your own check. No ready-made check reads it |
| `workspace` | No | The folder the run starts from. `{"dir": "..."}` names a folder next to the dataset file. `{"files": [...]}` writes small text files inline |
| `checks` | No | Ready-made checks in their data form. A check can also carry `name` (your own name for the result) and `optional` (reported, not counted) |
| `tags` | No | Short labels, to pick a part of the dataset |
| `metadata` | No | Your own data for the case, returned as written |

Load the file before you run anything. Every case and every check in it is checked
first, by the same rules in both SDKs. Loading needs no recording and calls no model:

<!-- sdk-tabs -->
### TypeScript

```ts
const dataset = await harness.observability.loadDataset("evals/cases.jsonl");
for (const testCase of dataset.cases) {
  // Copy the case's folder, run the agent on the case, read the record, then:
  const verdict = await harness.observability.runScorers({ record, files }, [
    ...testCase.checks,
    scorers.maxToolCalls(20),
  ]);
}
```

### Rust

```rust
use openworker_sdk::{dataset, scoring::Scorer};

let loaded = dataset::load("evals/cases.jsonl")?;
for case in &loaded.dataset.cases {
    // Copy the case's folder, run the agent on the case, read the record, then:
    let mut checks = Scorer::of_case(case);
    checks.push(Scorer::parse(serde_json::json!({"type": "max_tool_calls", "max": 20}))?);
    let verdict = harness.observability().run_scorers(&record, Some(&files), &checks, None).await?;
}
```
<!-- /sdk-tabs -->

A file with a mistake is refused whole. The error lists every problem with its line,
so you can fix them in one pass:

```text
The dataset has 2 problems:
  line 2 (case two-notes): check 1: `tool_not_caled` is not a check. The checks are: ...
  line 5 (case big-folder): this `id` is already used on line 3; every case needs its own
```

In TypeScript the error is a `DatasetError` with the list in `problems`. In Rust,
`dataset::parse(text)` returns the list.

- A `workspace.dir` is relative to the folder of the dataset file and must stay inside
  it. `loadDataset` and `dataset::load` check that the folder exists. Copy it before a
  run, because a run changes its folder.
- A `workspace.dir` cannot be a link to another place (a symbolic link, or a junction on
  Windows) or be reached through one: a dataset file must not be able to put files from
  elsewhere on the machine in front of an agent. Such a case is a problem of the file.
  Links inside a starting folder are left out when the runner copies it.
- Paths use names that work on every system: no `..`, no drive letters, no Windows
  device names such as `nul`. Either slash is accepted.
- `digest` is a fingerprint of the cases. It stays the same when you only reorder fields
  or change spacing, and changes when a case changes. Store it with your results to
  know which version of the dataset they belong to.
- One file holds at most 10,000 cases and 16 MiB of text.

## Run every case

`runEvals` / `run_evals` runs every case of a dataset and returns one report. For every
case, and for every trial of it, the runner:

1. makes a new folder and puts the case's starting files in it;
2. calls your function with the case and the folder. Your function runs your agent
   there and answers with the turn;
3. reads the turn's run record and applies the case's checks;
4. removes the folder.

<!-- sdk-tabs -->
### TypeScript

```ts
const dataset = await harness.observability.loadDataset('evals/cases.jsonl');
const report = await harness.observability.runEvals(dataset, async trial => {
  const session = await agent.newSession({ workspace: trial.dir });
  // Sends the case's input, or each of its messages in order, and answers with the turns.
  return await trial.converse(session);
}, { experiment: 'baseline', trials: 3 });

console.log(report.text);
if (!report.passed) process.exitCode = 1;
```

### Rust

```rust
use openworker_sdk::evals::{self, Options};

let loaded = openworker_sdk::dataset::load("evals/cases.jsonl")?;
let options = Options { experiment: "baseline".into(), trials: 3, ..Options::default() };
let report = harness.observability().run_evals(&loaded, &options, |trial| async move {
    let session = harness.session("organizer", &trial.dir).await?;
    // Sends the case's input, or each of its messages in order, and answers with the turns.
    trial.converse(&session).await
}).await?;
println!("{}", evals::summary(&report));
```
<!-- /sdk-tabs -->

The text of a report:

```text
Experiment baseline: 2 of 3 case(s) passed every trial. Trials: 8 passed, 1 failed, 0 undecided, 0 error(s); pass rate 89% (standard error 10.5 points).
Dataset 5d1d37fb339c4f3c, 3 trial(s) per case.
  PASS three-files: 3 of 3 (pass, pass, pass)
  FAIL two-notes: 2 of 3 (pass, fail, pass)
      trial 2: fail no_files_lost
  PASS empty-folder: 3 of 3 (pass, pass, pass)
```

| In the report | Meaning |
|---|---|
| `passed` | True when every case passed in every trial, or, with `passMark`, when the pass rate reaches it |
| `totals.passRate` | Trials that passed, over all trials |
| `totals.standardError` | How far the pass rate can be off by chance. It is large with few trials |
| `totals.everyTrialRate` | Cases that passed in every trial, over all cases. With several trials this is the stricter number |
| `cases[].trials[]` | The outcome of each trial, the result of each check with its reason (a pass's too: why it passed), and the session, turn and record digest of the run. The text shows only the reasons of what did not pass |
| `cases[].checks[]` | How often each check passed and failed over the trials of the case |
| `datasetDigest` | The fingerprint of the dataset the numbers belong to |
| `labels`, `startedMs`, `finishedMs`, `rulesVersion` | What was run, when, and which version of the rules counted it |
| `totals.inputTokens`, `totals.outputTokens`, `totals.durationMs` | Tokens and time over the trials that have them; the same per case and per trial |
| `slowest` | The three slowest trials |
| `only`, `casesInDataset` | Which cases were picked, when only some were run |
| `totals.trialsResumed`, `cases[].trials[].resumed` | Trials taken from the results file of an earlier run |
| `setups` | What the trials ran with: the agent, the model, and the fingerprints of the agent's bundle and of its tools, with how many trials ran with each. More than one means something changed during the run, and the text says so |

- **Trials.** An agent does not answer the same way each time. `trials` runs every case
  several times; a case counts as passed only when every trial passed.
- **Result IDs.** Each result has an `evaluationId` made from the experiment's name, the
  case, the trial and the check's name. Running the same experiment again gives the
  same IDs, so a result that is stored under its ID is not counted twice.
- **Errors.** A trial that cannot be made is reported with an `error`: your function
  failed, the folder could not be written, or the record could not be read. The other
  trials still run. A wrong experiment name or trial count is refused before the first
  trial.
- **Time limit.** Your function has 30 minutes for one trial; set `trialTimeoutMs` /
  `trial_timeout` for another limit. A trial that takes longer is an error, and the next
  one starts. In TypeScript the trial has a `signal` that is aborted then; use it to stop
  what your function started.
- **One run, one trial.** A turn that an earlier trial already answered with is an error
  of the later trial. A run is never counted twice.
- **Labels.** `labels` are your notes on what was run: the model, the agent's version,
  the commit. The report keeps them, with the time the experiment began and ended and
  the version of the rules that counted it (`rulesVersion`).
- **Folders.** A trial's folder is under the system's folder for temporary files, and
  only your user can read it. A folder that cannot be removed after a trial is named in
  the report (`leftFolder`) and in its text.
- **Size.** One experiment makes at most 300,000 check results: the checks of every
  case, times the trials. A larger one is refused before the first trial.
- **Recording.** Not needed. The runner scores from run records, which come from the
  journal. Turn recording on for `maxDuration` checks and for `saveScores`.
- **Order.** Cases and trials run one after the other.
- **Extra checks.** `scorers` in the options are applied to every case, after the
  case's own checks.
- **Sessions.** The runner closes each trial's session once the trial is scored, so
  sessions do not pile up over a long run. Set `keepSessions` / `keep_sessions` to keep
  them open. Start a new session in every trial.
- **Your own sending.** Instead of `converse`, your function may send the case itself and
  answer with `{ sessionId, turnId }` / `Ran { session_id, turn_id, from_turn_id: None }`.

### Cases of several messages

Some behaviour only shows over a conversation: the agent asks a question and must use the
answer, or the user changes their mind halfway. A case with `messages` holds the user's
side of such a conversation:

```json
{"id": "change-of-mind", "messages": ["Move the invoices to finance/.", "Sorry, I meant archive/, not finance/."], "workspace": {"dir": "fixtures/invoices"}, "checks": [{"type": "file_absent", "pattern": "^finance/"}, {"type": "judge", "rule": "The agent followed the correction"}]}
```

`trial.converse(session)` sends the first message, waits until the agent has answered,
sends the next, and so on, in the same session. The trial is then scored as one
conversation:

- The checks see the whole conversation as one run: every turn's steps and replies, in
  order (their IDs start `t1:`, `t2:`…), the first message as the request, and the last
  turn's reply and status. `finished` asks whether the last turn finished. `reply_matches`
  reads the last reply. Tokens and time are added up over the turns.
- The file checks compare the folder before the first message with the folder after the
  last.
- A judge reads the whole conversation, in pieces when it is long, as in
  [Check whole conversations](#check-whole-conversations).
- A turn that does not complete (it failed, or waits for an approval) ends the
  conversation there: the later messages are not sent, and the trial is scored as far as
  it went.
- The trial in the report has the first turn as `fromTurnId` / `from_turn_id` and the last
  as `turnId`. `runRecord({ sessionId, turnId, fromTurnId })` /
  `conversation_record(session, from, to)` reads the same record again.
- When your function sends the messages itself, it must answer with the first turn too
  (`fromTurnId`). A conversation case answered with one turn is a trial error that says so:
  scoring only the last turn would pass a conversation that went wrong earlier.

The messages are fixed: they do not change with what the agent says. They suit
conversations where the user's side is known in advance.

### Control a run

| Option | What it does |
|---|---|
| `only: {ids, tags}` | Runs only the cases named in `ids`, or having one of the `tags`. With both, a case must match both. An ID or tag that matches no case is refused, so a typo does not run nothing |
| `passMark` / `pass_mark` | The share of trials, from 0 to 1, that must pass for `passed`: `0.9` is 90%. Use it to fail a CI job |
| `onTrial` / `on_trial` | Called after every trial with the case, the trial, its outcome and how many trials are done of how many |
| `resultsFile` / `results_file` | A file each trial is written to as soon as it is scored. See below |
| `recordsFile` / `records_file` | A file each trial's run record is written to: what the agent was asked, did and said. See below |
| `saveScores` / `save_scores` | Saves every check result, and the report, in the harness's recording store. See [Save scores](#save-scores) |

```ts
const report = await harness.observability.runEvals(dataset, runOneTrial, {
  experiment: "nightly", trials: 3, only: { tags: ["smoke"] }, passMark: 0.9,
  resultsFile: "evals/nightly.jsonl",
  onTrial: p => console.log(`${p.done}/${p.total} ${p.caseId} #${p.trial}: ${p.outcome}`),
});
if (!report.passed) process.exitCode = 1;
```

**Results file.** The runner writes one line per trial, before the next trial starts. If
the run stops part way (a crash, a closed laptop), start it again with the same file: the
trials already in the file are not run again, and the report counts them
(`trialsResumed`). A trial that ended in an error is run again. A line cut short when
the run stopped is removed. The file is refused, before anything runs, when it belongs to
another experiment, another version of the dataset, or other picked cases. Use one file
per experiment, and remove it to start over.

**Records file.** The report and the results file name each trial's session and turn, and
the run record behind them stays in the harness's state. When that state is gone (a CI job,
another machine, a removed state folder), so is what the agent did. With `recordsFile` /
`records_file`, the runner writes each trial's run record to a file of its own, one line
per trial, before the trial's line in the results file: the record the checks read, with
the experiment, case, trial, session, turn and record digest. The record holds what the
evidence settings let it hold, as it does for the checks. Read it back with
`readRecordsFile` / `evals::read_records_file`, and score a record again with
`runScorers({ record }, checks)` / `run_scorers`. When a stopped run is started again, a
trial that is run again gets a second line; the last line of a case and trial is the one
that was scored. It must be another file than the results file.

```ts
const report = await harness.observability.runEvals(dataset, runOneTrial, {
  experiment: "nightly", resultsFile: "evals/nightly.jsonl", recordsFile: "evals/nightly.records.jsonl",
});
for (const line of await readRecordsFile("evals/nightly.records.jsonl"))
  console.log(line.caseId, line.trial, line.record.finalOutput);
```

**Tokens.** A trial's tokens are the input and output tokens of every model call in its
run record: the agent's, the reviewer's and any other. A record without token counts
(some providers do not report them) is counted in `trialsWithoutTokens`, and the totals
are over the trials that have them. The report does not give a cost.

The harness does the counting, so a report means the same from TypeScript and from Rust.
A harness that has the runner advertises the capability `eval_runner`.

### Compare two runs

To know whether a change made the agent better or worse, compare the report of a run
before the change with the report of a run after it:

<!-- sdk-tabs -->
### TypeScript

```ts
const before = JSON.parse(await readFile("evals/monday.json", "utf8"));
const after = await harness.observability.runEvals(dataset, runOneTrial, { experiment: "tuesday" });
const comparison = await harness.observability.compareReports(before, after);
console.log(comparison.text);
if (comparison.worse > 0) process.exitCode = 1;
```

### Rust

```rust
let comparison = evals::compare(&before, &after)?;
println!("{}", evals::comparison_text(&comparison));
```
<!-- /sdk-tabs -->

```text
Comparing experiment monday (before) with tuesday (after).
What differed:
  model: worker-1 -> worker-2
Pass rate: 67% -> 83% (4 of 6 -> 5 of 6 trials). Cases that passed every trial: 2 of 3 -> 2 of 3. The change in pass rate could be chance: run more trials to tell.
Of the 3 case(s) both ran: 1 worse, 1 better, 1 the same. 1 of these changes could be chance: run more trials to tell.
  WORSE a: 2 of 2 -> 1 of 2 (could be chance)
  BETTER b: 0 of 2 -> 2 of 2
```

- **What differed comes first.** A comparison lists everything the two reports record
  about how they ran that is not the same: the dataset, the agent, the model, the agent's
  bundle, the tools, your labels, the trials per case, the pass mark, the cases picked and
  the version of the rules. If more changed than you meant to change, you see it before
  the numbers.
- **Worse and better.** A case got worse when its share of passed trials went down, better
  when it went up. Cases only one run has are named and not compared.
- **Setup not known.** A report from before the setup was recorded has none;
  `setupUnknown` / `setup_unknown` is then true, and the text says a change of agent,
  model or tools would not show.
- **Chance.** With few trials a case can change by chance: with 3 trials, one trial that
  goes the other way moves a case from 3 of 3 to 2 of 3. A change that is smaller than
  twice the two sides' combined standard error is marked "could be chance": the pass rate
  (`passRateCouldBeChance` / `pass_rate_could_be_chance`), each case and each check
  (`couldBeChance` / `could_be_chance`), and how many of the worse and better cases are
  (`changesCouldBeChance` / `changes_could_be_chance`). It is the same rule as the
  [benchmark](#benchmark-setups)'s. More trials make the mark rarer. A CI gate on `worse`
  counts every worse case; leave room for chance with `--allow-worse`.
- **Long values are shortened.** Fingerprints (the dataset, the agent's definition, the
  tools) show their first 12 characters. "agent definition" is the agent's instructions
  and settings; "tools" is the tools' names and schemas.
- **By name.** Runs with `saveScores` save their report in the recording store, so two
  runs can be compared by their names, without keeping the files. See
  [Find and compare saved runs](#find-and-compare-saved-runs).
- A report written to a file with `JSON.stringify` in TypeScript, or with `serde_json` in
  Rust, can be read back and compared.

### Benchmark setups

To pick between setups (two models, two prompts, a setting on or off), run the same cases
once per setup and read one table. Use it before a release, or when you consider a cheaper
or faster model. Each setup is a **variant**: a name, and whatever your run function needs
to start the agent that way.

<!-- sdk-tabs -->
### TypeScript

```ts
const { reports, benchmark } = await harness.observability.runBenchmark(
  dataset,
  [{ name: "haiku", model: "claude-haiku" }, { name: "sonnet", model: "claude-sonnet" }],
  async (trial, variant) => {
    const session = await agents[variant.model].newSession({ workspace: trial.dir });
    return await trial.converse(session);
  },
  {
    experiment: "pick-model", trials: 3, resultsFile: "evals/results.jsonl",
    prices: { "claude-haiku": { inputPerMillion: 1, outputPerMillion: 5 } },   // optional
  },
);
console.log(benchmark.text);

// Reports saved by separate runs (one CI job per model) give the same table:
const table = await harness.observability.benchmarkReports([{ name: "haiku", report: a }, { name: "sonnet", report: b }], { prices });
```

### Rust

```rust
use openworker_sdk::evals::{self, Options, Price, Variant};

// Each variant names an agent registered with its own model.
let variants = [Variant::new("haiku", "support-haiku"), Variant::new("sonnet", "support-sonnet")];
let prices = [("claude-haiku".to_owned(), Price { input_per_million: 1.0, output_per_million: 5.0 })].into();
let (reports, benchmark) = harness.observability()
    .run_benchmark(&loaded, &options, &variants, &prices, |trial, agent| async move {
        let session = harness.session(agent, &trial.dir).await?;
        trial.converse(&session).await
    }).await?;
println!("{}", evals::benchmark_text(&benchmark));

let table = evals::benchmark(&[("haiku", &a), ("sonnet", &b)], &prices)?;   // saved reports
```
<!-- /sdk-tabs -->

```text
Benchmark of 2 variant(s) on 12 case(s), dataset 5d1d37fb339c4f3c.
variant  pass  +/-    every trial  errors  p50    p95     tokens/trial       cost/trial
haiku    83%   6 pts  10/12        0       4.1 s  9.8 s   5200 in, 300 out   0.0067
sonnet   92%   4 pts  11/12        0       6.0 s  12.2 s  5900 in, 400 out   -
sonnet against haiku: +9 points, which could be chance: run more trials to tell; 0 case(s) worse, 1 better. Not the same: model: claude-haiku -> claude-sonnet.
sonnet: no cost, as no price was given for the model `claude-sonnet`.
```

| Column | Means |
|---|---|
| pass, +/- | Share of trials that passed, and its standard error |
| every trial | Cases that passed in every trial |
| errors | Trials that could not be run or scored |
| p50, p95 | Half the trials took at most p50; nineteen in twenty at most p95 |
| tokens/trial | Every model call of the trial's turn, an approval reviewer's too |
| cost/trial | Those tokens at your price for the variant's model |

- **Each variant is an experiment.** It is named `<experiment>-<variant>` and carries the
  label `variant`, so its scores, saved scores and report can be told apart. Every runner
  option applies to each variant (`trials`, `checks`, `scorers`, `passMark`, `only`,
  `saveScores`, `keepSessions`, `onTrial`). With `resultsFile`, each variant writes its own
  file (`results.haiku.jsonl` for `results.jsonl`), so a stopped benchmark resumes where it
  stopped. Variants run one after the other.
- **Names.** 2 to 20 variants, each named like a case ID (letters, digits, `.`, `_`, `-`),
  and `<experiment>-<variant>` at most 80 characters. They are checked before anything
  runs.
- **Against the first variant.** Each later row says how its pass rate changed, how many
  cases got worse or better, and what else was not the same in how they ran (the agent,
  model, tools, labels, trials). If more changed than the variant was meant to change, you
  see it.
- **Could be chance.** A change smaller than twice the two pass rates' combined standard
  error is marked as possibly chance. The error is counted as if each side had one more
  passed and one more failed trial, so 0% or 100% from a few trials still counts as
  uncertain. More trials make the mark rarer.
- **The same pass rate** is marked as possibly chance too: it does not show that the two
  variants are alike, only that these trials cannot tell them apart. The text says how
  large a change the trials could have shown (`visibleChange`), such as "a change smaller
  than 38 points would not show" for 6 of 6 against 6 of 6.
- **Cost.** The harness has no price list. Give `prices` by the model's name as the report
  shows it (`report.setups[].model`; the name you gave the model, without the provider).
  A variant without a price, whose trials ran on more than one model, or with no token
  counts has no cost, and the text says why. Cached input counts as plain input, and an
  approval reviewer's tokens are priced at the agent model's price, so the cost is an
  estimate. It is in your prices' unit.
- **Refused, in words:** reports of different datasets or different cases (the message
  names the missing and extra cases), a name used twice, a price that is not a number from
  0 to 1,000,000.
- **Cost of running it.** One run of every case per variant and trial: the model calls of
  your agent, plus any judge in your checks. Nothing leaves the machine but those calls;
  the table is made locally.

### Save scores

With `saveScores: true` / `save_scores: true`, the runner saves every check result in
the harness's recording store, as an evaluation of the trial's turn (see
[`recordEvaluation`](observability.md#record-evaluations)). An evaluation exporter then
sends them on, as it does for scores your application records itself. Each score goes
on the trial turn's trace, so Langfuse shows it on that turn. Its metadata there carries
`experiment` and `datasetCase`, so the scores of two experiments can be told apart; each
trial is its own trace.

- Each score is saved under its `evaluationId`, with the experiment's name and the case
  (`experiment`, `dataset_case`). `pass` and `fail` are saved as a yes or no,
  `insufficient_evidence` as skipped, and `error` as an error. A trial that ended in an
  error has no scores.
- It needs recording with evaluation storage on (`evaluations: true` in the recording
  options). When that is off, the run is refused before the first trial.
- A score is saved after the trial's line is written to the results file. A run started
  again with the same file saves the earlier trials' scores again; scores that are already
  there count as the same.
- **An experiment's name stands for one run.** A new run under the name of an earlier run
  whose scores were saved would give other scores under the same IDs, so it stops at its
  first trial. Give each run its own name, such as the date or the commit.
- **The report is saved too**, under the experiment's name, once the run ends. A run
  started again with its results file saves the whole report again in place of the first.

### Find and compare saved runs

The reports of runs with `saveScores` stay in the recording store, next to their scores.
List them to find a run, read one back, and compare or benchmark them by name:

<!-- sdk-tabs -->
### TypeScript

```ts
const page = await harness.observability.listExperiments({ since: Date.now() - 7 * 86_400_000 });
for (const e of page.experiments)
  console.log(e.experiment, new Date(e.savedMs).toISOString(), `${Math.round(e.passRate * 100)}%`, e.labels, e.ranWith);

const comparison = await harness.observability.compareExperiments("baseline-2026-12-14", "exchange-v3-2026-12-14");
console.log(comparison.text);

const table = await harness.observability.benchmarkExperiments(["nightly-haiku", "nightly-sonnet"], { prices });
const report = await harness.observability.experimentReport("baseline-2026-12-14");   // or undefined
```

### Rust

```rust
use openworker_sdk::evals::{self, ExperimentQuery};

let page = harness.observability().experiments(&ExperimentQuery { since_ms, ..Default::default() }).await?;
for e in &page.experiments {
    println!("{} {} {:.0}% {:?}", e.experiment, e.saved_ms, e.pass_rate * 100.0, e.labels);
}
let comparison = harness.observability()
    .compare_experiments("baseline-2026-12-14", "exchange-v3-2026-12-14").await?;
println!("{}", evals::comparison_text(&comparison));
let report = harness.observability().experiment_report("baseline-2026-12-14").await?;   // Option
```
<!-- /sdk-tabs -->

| Call | What it does |
|---|---|
| `listExperiments({ since, before, limit })` / `experiments(&query)` | Saved runs, newest first: name, when it was saved, the totals, your labels, and the agents and models it ran with. `limit` is 1 to 100 (default 25); go on with a page's `nextBefore` |
| `experimentReport(name)` / `experiment_report(name)` | The whole report saved under the name, or none |
| `compareExperiments(before, after)` / `compare_experiments` | [Compare two runs](#compare-two-runs) by name |
| `benchmarkExperiments(names, { prices })` / `benchmark_experiments` | [The benchmark table](#benchmark-setups) of saved runs, one variant per name |
| `saveReport(report)` / `save_report` | Saves a report you have, such as one read from a file, under its experiment's name |
| `deleteExperiment(name)` / `delete_experiment` | Deletes the saved report. Its scores stay |

- **Kept as long as scores are** (the recording's `evaluation_retention_days`).
- **Deleting a session deletes the reports that name it.** A report names the session of
  each trial, and a check's reason can quote what was said, so deleting a session one of
  its trials ran in deletes the saved report too. Its file copy, if you wrote one, is
  yours to delete.
- A PostgreSQL recording store needs its schema migrated again to have saved reports;
  until then saving one is refused, in words.

### Name your own checks in the dataset file

A check written as code cannot be stored in a dataset file. A case can name it. Give
the runner your checks by name, and a case lists the name like a ready-made check, with
any settings next to it:

```json
{"id": "three-files", "input": "Organize this directory.", "checks": [{"type": "no_files_lost"}, {"type": "everything_in_folder", "folder": "text"}]}
```

<!-- sdk-tabs -->
### TypeScript

```ts
const checks = {
  everything_in_folder: ({ files }, { settings }) =>
    files!.after.files.every(f => f.path.startsWith(`${settings.folder}/`)),
};
const dataset = await harness.observability.loadDataset('evals/cases.jsonl', { checks });
const report = await harness.observability.runEvals(dataset, runOneTrial, { experiment: 'baseline', checks });
```

### Rust

```rust
let checks = evals::Checks::new().with("everything_in_folder", &[], |_record, files, context| {
    let folder = format!("{}/", context.settings["folder"].as_str().unwrap_or_default());
    let inside = files.is_some_and(|f| f.after.files.iter().all(|file| file.path.starts_with(&folder)));
    Ok::<_, std::convert::Infallible>(if inside { Answer::pass("") } else { Answer::fail("") })
});
let loaded = openworker_sdk::dataset::load_with("evals/cases.jsonl", &checks)?;
let options = Options { experiment: "baseline".into(), checks, ..Options::default() };
```
<!-- /sdk-tabs -->

- The file holds the name and the settings, never code. Your code is given the
  settings and the case.
- A name that is neither a ready-made check nor one of yours is a problem of the file,
  reported with its line before anything runs.
- A name is letters, digits, `.`, `_` or `-`, and cannot be the name of a ready-made check.
- `name` and `optional` work as for a ready-made check.
- The dataset's fingerprint covers the name and settings of your check, not its code.
- To score one run by hand, `caseScorers(testCase, checks)` /
  `Scorer::of_case_with(&case, &checks)` gives the case's checks with your code put in.

## Run from the command line

`openworker-harness eval run` runs a dataset file against an agent described in a config
file, prints the report, and answers with its exit code. It is made for CI: a pull request
that makes the agent worse fails its check. `openworker-harness` is the engine program
both SDKs run. Use the matching native binary for the commands below. The npm SDK
includes programmatic evaluation APIs. The TypeScript command is available only
from a source checkout after running `npm --prefix harness/typescript-sdk run build`.

```sh
export SUPPORT_MODEL_KEY=...           # the key is read from the environment, never from the file
openworker-harness eval run evals/cases.jsonl --config evals/eval.json \
  --trials 3 --pass-mark 0.9 --baseline evals/main-report.json --save-report report.json
```

The config file describes the agent and its model. Paths in it are read from its folder:

```json
{
  "agent": {
    "name": "support",
    "instructions_file": "prompt.md",
    "tools": ["files.read_file", "files.move_file"],
    "model": { "provider": "anthropic", "name": "claude-sonnet" },
    "approvals": "never"
  },
  "provider": { "name": "anthropic", "api": "anthropic", "api_key_env": "SUPPORT_MODEL_KEY" },
  "sandbox": "openshell",
  "evals": { "evidence": { "user_input": true, "assistant_output": true, "max_bytes": 65536 } },
  "trials": 3
}
```

| Config field | Default | Meaning |
| --- | --- | --- |
| `agent.name` | Required | The agent's name; it is in the report's setup |
| `agent.instructions` or `agent.instructions_file` | Required, one of them | The agent's instructions, or a file holding them |
| `agent.tools` | None | The engine's own tools, by name |
| `agent.model` | Required | `provider` (the `provider.name` below) and the model's `name` |
| `agent.approvals` | Required | `never` (tool calls run without asking) or `reviewer` (the engine's reviewer model decides). Nobody is there to approve during a run, so you must choose |
| `agent.planning`, `agent.memory` | `false` | As for an agent in code |
| `provider.name`, `provider.api` | Required | The connection's name, and its API: `anthropic`, `responses`, `chat-completions`, `gemini` |
| `provider.base_url` | The API's own | Another address for the API |
| `provider.api_key_env` | Required | The environment variable that holds the key |
| `sandbox` | `openshell` | `openshell` runs the agent's tools in a sandbox. `off` runs them on this machine, for trusted work only |
| `state_dir` | `.openworker-eval` next to the config | Where the engine keeps its state; leave it out of version control |
| `evals` | None | What run records may include, and the judge's model, as `EvalsConfig` |
| `recording` | `recording.sqlite` in `state_dir` when `--save` or `compare` needs it; `--save` and `compare` turn `evaluations` on | Where saved runs are kept, as `RecordingConfig`. A relative path is read from the config's folder |
| `trials`, `pass_mark` | 1, every trial | The same as the options below; the options win |

| Option | Default | Meaning |
| --- | --- | --- |
| `--config FILE` | Required | The config file |
| `--experiment NAME` | The dataset file's name | The run's name |
| `--trials N` | The config's, else 1 | Runs per case |
| `--pass-mark X` | Every trial must pass | The share of trials, from 0 to 1, that must pass |
| `--case ID`, `--tag TAG` | Every case | Run only some cases; each may be given more than once |
| `--results FILE` | None | Write each trial as it ends; a stopped run resumes from it |
| `--records FILE` | None | Keep each trial's run record (what the agent was asked, did and said), one line each |
| `--save-report FILE` | None | Save the report as JSON, to compare a later run with |
| `--save` | Off | Save the run and its scores under its experiment's name, to compare by name later ([`compare`](#compare-two-runs-compare)) |
| `--baseline FILE` | None | A saved report: the run fails when more cases got worse than `--allow-worse` |
| `--allow-worse N` | 0 | How many cases may get worse than the baseline |
| `--label KEY=VALUE` | None | A note kept in the report, such as the commit |

| Exit code | Meaning |
| --- | --- |
| 0 | The report passed, and no more cases got worse than allowed |
| 1 | The report did not pass, or more cases got worse than the baseline than allowed |
| 2 | A mistake in the command, the config or the dataset. Nothing was sent to a model |
| 3 | The engine could not start, the run stopped, or every trial ended in an error (the model provider was down, say): not a sign the agent got worse |

The report goes to standard output; one line per trial, as it ends, goes to standard error.
Every case is sent with `converse`, so cases of several messages work too.

This CI example assumes the matching native binary is available on PATH.

```yaml
# .github/workflows/evals.yml
on: pull_request
jobs:
  evals:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: openworker-harness eval run evals/cases.jsonl --config evals/eval.json --baseline evals/main-report.json --save-report report.json --label commit=${{ github.sha }}
        env:
          SUPPORT_MODEL_KEY: ${{ secrets.SUPPORT_MODEL_KEY }}
      - uses: actions/upload-artifact@v4
        if: always()
        with: { name: eval-report, path: report.json }
```

- **Cost.** Every trial is a real agent turn on the model you name, and each judge check is
  a model call: trials × cases turns per run. Keep `--trials` small on every pull request,
  and run more at night.
- **What leaves the machine.** The cases' messages, the agent's work and its tool results
  go to the model provider, as in any run. The key is read from the environment and passed
  to the engine in memory; it is never written or printed.
- **Not for every agent.** An agent that needs tools written in code, MCP servers, or
  settings this file does not have cannot be described in the config file: give the
  command your app's own setup instead, below.

### Compare two runs: `compare`

`compare` sets two runs side by side, as [`compareExperiments`](#find-and-compare-saved-runs)
does, without running anything again. Give each run as a report file (`--save-report`) or as
the name it was saved under with `--save`; names are read from the config's recording.

```sh
openworker-harness eval run evals/cases.jsonl --config evals/eval.json --experiment prompt-v2 --save
openworker-harness eval run evals/cases.jsonl --config evals/eval.json --experiment prompt-v3 --save
openworker-harness eval compare prompt-v2 prompt-v3 --config evals/eval.json
openworker-harness eval compare main-report.json report.json      # two files need no config
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--config FILE` | Needed for names | The config whose recording holds the saved runs |
| `--allow-worse N` | 0 | How many cases may get worse before the command fails |

Exit codes: 0 no more cases got worse than allowed, 1 more did, 2 a mistake (a name with no
saved run lists the newest names there are), 3 it could not run. It calls no model. With
`--setup`, names are read from the recording `setup()` starts.

### Your app's own setup: `--setup`

An agent with tools written in code is described by your app's code, not a file. Give the
TypeScript command a module whose `setup()` starts the harness the way your app does and
names the agent; every option above works the same, and the harness is shut down at the end.

```ts
// evals/setup.mjs
import { Harness } from "@openworkerai/harness-sdk";
import { registerShopTools, createShopAgent } from "../src/shop.js";

export async function setup() {
  const harness = await Harness.start({ stateDir: ".openworker-eval", /* your options */ });
  await registerShopTools(harness);        // the same code the app runs
  await createShopAgent(harness);
  return {
    harness,
    agent: "shop",
    checks: { polite: { check: ({ record }) => !/stupid/i.test(record.finalOutput ?? "") } },   // checks the dataset names
    rules: [everyReply],                    // live rules, for `check` below
  };
}
```

```sh
node harness/typescript-sdk/dist/eval-cli.js run evals/cases.jsonl --setup evals/setup.mjs --baseline evals/main-report.json
```

`setup()` may also return `session: trial => ...`, to make each trial's session your own way;
by default it is `harness.session(agent, { workspace: trial.dir })`. Use a state folder of
its own for evals, not the app's: the app's folder is in use while the app runs.

In Rust, your own binary calls `eval_cli::run_with(&args, || async { Ok(Setup::new(harness,
"shop")) })` with the same arguments and exit codes; `Setup` has `checks` and `rules` too.
`run --save` and `compare` work the same way there, with the recording your setup starts.

### Check past chats: `check`

`check` runs one of `setup()`'s live rules over the agent's past turns, as `checkPast` does
([Look back at past turns](#look-back-at-past-turns)), and prints which turns failed and why.
It reads the state folder the app writes to, so close the app first; while it runs, the
command says the folder is in use rather than waiting.

```sh
node harness/typescript-sdk/dist/eval-cli.js check --setup evals/setup.mjs --rule every_reply --since 7d --sample 20% --save
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--rule NAME` | Required | The rule whose turn checks are made |
| `--since TIME` | `7d` | `7d`, `24h`, `30m`, or a time in milliseconds since 1970 |
| `--sample SHARE` | Every turn | Check this share of the conversations found: `20%` or `0.2` |
| `--limit N` | 100 | The most turns checked, newest first: 1 to 1,000 |
| `--label KEY=VALUE` | None | Only turns with this label; may be given more than once |
| `--tool NAME` | None | Only turns in which this tool was called |
| `--save` | Off | Save the scores under the rule's name, as live scores; a turn already saved is not saved again |

Exit codes: 0 every turn passed, 1 one did not (or could not be decided), 2 a mistake in
the command, 3 it could not run. In Rust, `eval check` works the same through `run_with`.

## Ask a model to judge

Some rules cannot be checked by code: "the reply answers the question", "the tone is
polite". A judge check gives the rule, in plain words, to a model you choose. The model
reads the run and answers pass or fail, or a grade.

Use it for what a ready-made check cannot see. Where a rule can be checked by code
(a tool was called, a file exists, the reply contains a text), the ready-made check is
better: it is free, fast and gives the same answer every time. A judge costs a model call,
and the same run can be judged differently twice.

### TypeScript

```ts
const harness = await Harness.start({
  stateDir,
  evals: {
    evidence: { userInput: true, assistantOutput: true, maxBytes: 16384 },
    judge: { model: { connection: "OpenAI", model: "gpt-5-mini" }, callsPerDay: 500 },
  },
});

const verdict = await harness.observability.runScorers({ record }, [
  scorers.judge("The reply answers the user's question.", { name: "answers" }),
  scorers.judge("The reply is helpful.", { name: "helpful", scale: { grade: 5, passAt: 4 } }),
]);
```

### Rust

```rust
use openworker_sdk::{judge::{Judge, Scale}, scoring::Scorer, EvalsConfig, JudgeConfig, JudgeModel};

let harness = Harness::builder()
    .state_dir(&state)
    .evals(EvalsConfig {
        evidence: Some(evidence),
        judge: Some(JudgeConfig {
            model: Some(JudgeModel { connection: "OpenAI".into(), model: "gpt-5-mini".into() }),
            calls_per_day: Some(500),
            ..Default::default()
        }),
    })
    .start()
    .await?;

let list = [
    Scorer::judge(Judge { rule: "The reply answers the user's question.".into(), ..Judge::default() })?
        .named("answers"),
    Scorer::judge(Judge {
        rule: "The reply is helpful.".into(),
        scale: Scale::Grade { max: 5, pass_at: 4 },
        ..Judge::default()
    })?
    .named("helpful"),
];
let verdict = harness.observability().run_scorers(&record, None, &list, None).await?;
```

In a dataset file a judge is written like any check:

```json
{"type": "judge", "name": "answers", "rule": "The reply answers the user's question."}
```

The model is a connection you set up with `setModelProvider` / `set_model_provider`,
the same way as an agent's model. Your agent does not need recording or a live model;
only the judge calls a model.

The options of one judge check:

| Option | Default | What it does |
|---|---|---|
| `rule` | required | What a good run does, in plain words. Up to 2,000 characters. |
| `name` | `judge` | The name of the result. |
| `scale` | pass or fail | `{ grade: N, passAt: M }`: a grade from 1 to N (2 to 10) that passes from M. The grade is the result's `value`. |
| `include` | none | `["tools"]`: the judge also reads the tool calls. |
| `model` | the harness's judge model | A connection and model for this check only. |
| `reference` | off | Give the judge a reference answer to grade against: in a dataset case, the case's `expected`; elsewhere, `expected` here. Write the rule about it: "The reply gives the same refund amount as the reference." |
| `expected` | none | The reference answer, with `reference: true`, outside a dataset. |
| `trials` | 1 | Ask the judge this many times (1 to 5) and keep the answer more than half of the asks gave, for a steadier verdict. `settings.agreement` says how many agreed, such as `2/3`. Without such a majority the answers were split (`insufficient_evidence`), or, when at least half the asks failed, the judge could not decide (`error`). Each ask is a model call, within the limits. |

The judge settings of the harness (`evals.judge`):

| Setting | Default | What it does |
|---|---|---|
| `model` | none | The judge model for checks that do not name one. A judge check with no model at all is refused. |
| `callsPerDay` | no limit | Judge calls per day (UTC). |
| `tokensPerDay` | no limit | Judge tokens, input and output, per day (UTC). Checked before each call, so the last call can go over by its own size. |
| `maxInputBytes` | 65,536 | The most one call may read, as JSON text (1,024 to 1,048,576). |
| `maxOutputTokens` | 512 | The most the judge may answer (64 to 4,096). |

What the outcomes mean for a judge:

- `pass` / `fail`: the judge's verdict, with its reason. A pass that rests on a part of
  the record that is incomplete becomes `insufficient_evidence`; a fail stands.
- `error`: the judge was not asked, or did not decide. The model failed or answered in a
  way that could not be read, twice; the model is not set up; or today's limit is used
  up. An error is never counted as a fail.
- `insufficient_evidence`: there is nothing to judge (no message text, because evidence
  is off) or the run is too long for one call. No call is made.

Each result's `settings.judge` says who judged and what it cost: the model, a fingerprint
of the rule (`rule_digest`), the version of the judge's instructions, the calls made and
the tokens used. Two scores with the same `rule_digest` and version were asked the same
question. `health().judge` counts judge checks, calls, tokens, errors and checks stopped
by the limit since the harness started. Today's count is kept in the state folder
(`evals-judge-spent.json`), so a restart does not reset the limit.

What leaves the machine: the judge's instructions, the rule, and the run as the record
holds it under your evidence switches (the user's message, the replies, and with
`include: ["tools"]` the tool calls), sent to the judge model's provider. Text in the run
is given to the judge as data and the judge is told not to follow it, which makes it
harder, not impossible, for a run to talk the judge into a verdict.

## Check every live turn

Checks written once, on an agent, run on every turn of it that ends: during development
they score your try-outs, and after release the same lines score every real turn. Use them
for what must hold on every turn (it finished, no tool failed, no card number in a reply)
and, with a sample, for a judge.

### TypeScript

```ts
await harness.evaluate("support", [
  { name: "basic",
    turn: [scorers.finished(), scorers.noToolErrors(), scorers.replyNotContains(/\d{16}/)],
    save: true,
    onFail: verdict => alertTeam(verdict.sessionId, verdict.turnId) },
  { name: "tone",
    turn: [scorers.judge("The reply is polite.", { name: "polite" })],
    sample: 0.05 },
]);
```

### Rust

```rust
use openworker_sdk::evaluate::EvalRule;

harness
    .evaluate("support", [
        EvalRule::new("basic", [Scorer::check(Check::Finished {}), Scorer::parse(json!({"type": "no_tool_errors"}))?])
            .save()
            .on_fail(|verdict| eprintln!("turn {} failed its checks", verdict.turn_id)),
        EvalRule::new("tone", [Scorer::judge(Judge { rule: "The reply is polite.".into(), ..Judge::default() })?])
            .sample(0.05),
    ])
    .await?;
```

When a turn of the agent ends (completed, failed or cancelled), the engine scores it with
every rule, in the background, one turn at a time. It never slows or changes the turn.
Ready-made checks and judges run in the engine. A `scorers.custom` / `Scorer::custom` check
runs in your app: the engine hands the turn over, your SDK scores it and sends the verdict
back to be saved and counted.

| Option | Default | What it does |
|---|---|---|
| `name` | required | Names the rule in counts and in saved scores. 1 to 64 letters, digits, `.`, `_` or `-`. |
| `turn` | required | The checks. Any check except file checks: a live turn has no folder listing from before it. |
| `sample` | 1 | The share of sessions scored, more than 0 to 1. Chosen from the session ID, so a session's turns are all scored or none are. |
| `save` | off | Save each score in the recording's evaluation store (recording with `evaluations` on), with its reason. The reason can quote the conversation, so it stays in your store: the scores file and Langfuse leave it out unless you ask, and deleting the session deletes it. |
| `onFail` / `on_fail` | none | Called with the verdict of each turn that fails. Your own code; keep it short. |

The rules replace the agent's earlier rules; an empty list stops them. At most 16 rules per
agent. A rule that cannot work is refused when you give it: a file check, `save` without
evaluation storage, a judge with no model, or a judge when the evidence switches keep all
message text out of the record. If a managed engine restarts, the SDK sends the rules again.

Which turns are not scored:

- Turns of `runEvals` / `run_evals` trials. The runner scores them itself. A trial is known
  by its folder: create the trial's session in `trial.dir`, as the runner examples do.
- Turns of sub-agents. A sub-agent's run is part of its parent's turn (`subRuns`).
- Sessions outside the rule's sample.

**Before you close the harness**, wait for the checks: turns are scored in the background,
and a check still running when the engine stops is lost.

```ts
await harness.evals.idle({ timeoutMs: 30_000 });   // { idle, waiting, running, withApp }
await harness.shutdown();
```

```rust
harness.evals().idle(Duration::from_secs(30)).await?;
```

It answers when no turn is waiting or being scored and every turn handed to your checks
written as code was reported on, or when the time is up (`idle` is then false). A
conversation that has not ended is not waited for: end it first.

`observability.health().evals` says what each rule did since the harness started, so a
rule that matches nothing is seen:

| Count | Meaning |
|---|---|
| `ended` | Turns of the agent that ended while the rule was on |
| `not_sampled`, `trials`, `sub_runs` | Left out, and why |
| `dropped` | Not scored: 256 turns were already waiting |
| `scored`, `passed`, `failed`, `errored`, `insufficient` | Verdicts |
| `saved`, `save_failed` | Scores written to the store |
| `sent_to_app`, `not_sent` | Turns handed to your app for its own checks or `onFail`; `not_sent` when your app was not reading them |
| `last_error` | Why the last turn that could not be scored was not |

`missed_streams` counts times the engine's own event stream overflowed, when turn endings
may have been missed.

What leaves the machine: nothing beyond what each check sends. A judge sends what the judge
section above says, to the judge model's provider.

## Check whole conversations

Some rules are about a conversation, not a turn: "polite all the way through", "the problem
was solved in the end". A chat app needs these; a task agent such as a file organizer
needs turn checks only.

A conversation is a stretch of turns of one session. It starts after the previous one
ended, and ends at the first of:

| Ends when | Set by | Default |
|---|---|---|
| The app says so: `session.endConversation()`, or the session is closed | Your code | Always |
| No turn has run for this many minutes | `idleMinutes` | 30 |
| It has this many turns | `maxTurns` | 50 |

```
session:  t1 t2 t3 ....(40 min, nothing)..... t4 t5  endConversation()  t6 ...
          [ conversation 1, ended by idle ]   [ conversation 2, app ]   [ 3, goes on ]
```

### TypeScript

```ts
await harness.evaluate("support", [{
  name: "chat",
  turn: [scorers.noToolErrors()],                       // optional: checks on every turn
  conversation: {
    checks: [
      scorers.judge("The agent stays polite in every reply.", { name: "polite", about: "every_turn" }),
      scorers.judge("By the end, the problem is solved or handed to a person.", { name: "solved", about: "outcome" }),
      scorers.toolCalled("tickets.close"),                // ready-made checks see the whole conversation
    ],
    idleMinutes: 30, maxTurns: 50, minTurns: 2,
  },
  sample: 0.2,
  save: true,
  onFail: (verdict, conversation) => { if (conversation) console.log("conversation failed", conversation.turns); },
}]);

// where the app resolves a ticket:
await session.endConversation();

// any stretch, now, without saving (to try a check, or in a test):
const { verdict, turns } = await harness.observability.scoreConversation(sessionId, [scorers.finished()], { fromTurnId, toTurnId });
const cut = await harness.observability.conversations(sessionId);   // how the session is cut
```

### Rust

```rust
use openworker_sdk::evaluate::{ConversationChecks, EvalRule};
use openworker_sdk::judge::{About, Judge};

let polite = Scorer::judge(Judge { rule: "The agent stays polite in every reply.".into(),
    about: Some(About::EveryTurn), ..Judge::default() })?.named("polite");
harness.evaluate("support", [EvalRule::new("chat", [])
    .conversation(ConversationChecks::new([polite]).idle_minutes(30).max_turns(50))
    .save()
    .on_conversation_fail(|verdict, end| eprintln!("failed: {:?} {:?}", end.turns, verdict.outcome))]).await?;

session.end_conversation().await?;
let (verdict, turns) = harness.observability().score_conversation(&session_id, &[check], None, None).await?;
```

**What each check sees.** A ready-made check sees the conversation as one run: every
turn's tool calls and replies in order, the first turn's request, and the last turn's final
reply and status. So `toolCalled` means "at some point", `toolNotCalled` "never", and
`finished` "the last turn finished". A judge reads each turn's user message and final
reply (and tool calls with `include: ["tools"]`), plus the last 2 turns of the previous
conversation, marked as background not to be graded. A check written as code cannot run on
a conversation yet.

**When a conversation is too long for one judge call** (`evals.judge.maxInputBytes`,
default 64 KB), `about` decides:

| `about` | The judge reads | Fails when |
|---|---|---|
| `every_turn` | All of it, in pieces (at most `maxPieces`, default 10); each piece starts with the last 2 turns of the one before as background | Any piece fails |
| `outcome` | The first 3 turns and as many of the last as fit; the middle is named as not shown | The judge says so |
| not given | Nothing: the result is `insufficient_evidence`, with the reason | - |

A fail found in any piece counts. A pass counts only when every turn was read in full,
except for `outcome`, which is read by its ends on purpose. Each judge result's `settings`
carries `turns_seen`, `turns_total`, `pieces` and `about`. A judge stops after the first
piece that fails.

**When it runs.** The engine finds ended conversations from the journal, not from the app
being open: when a turn ends (for the app's end and the turn cap), when the rules are set,
and every 5 minutes (for idle time). Each conversation is claimed once, and what was claimed
is kept in the state folder, so a restart does not judge it again. After a restart,
conversations that ended while the app was closed are judged once the app sets its rules
again, up to 7 days back. Conversations that ended before a rule first had conversation
checks are not judged, so adding a rule does not judge your history.

**Cost and what leaves the machine.** One judge call per conversation and judge (more for
a long `every_turn` conversation), within the harness's daily limits. The judge model's
provider receives the turns' messages and final replies as the evidence switches allow.
What was skipped is counted in `health().evals`: per rule under `counts.conversations`
(`ended_by_app`, `ended_by_idle`, `ended_by_turn_cap`, `too_short`, `not_sampled`,
`trials`, `sub_runs`, `dropped`, then `scored`, `passed`, `failed`, `errored`,
`insufficient`, `saved`), and overall under `conversations`. Saved scores belong to the
conversation's last turn, under IDs from the agent, rule, session, first and last turn and
check, so a score is never saved twice.

**Earlier turns' records.** A run record of any turn of a session now holds that turn's
request and status, not only the latest turn's; conversation judges need this.

## Label turns

A label is a short name and value your code puts on turns, such as `feature: billing` or
`channel: web`, so that you can pick and group them later: "list the billing turns",
"score only refunds", "how did the web channel do this week". Many questions need no label,
because the journal already knows the answer: which tools were called, the status, the
agent. Use a label for what only your app knows, such as which screen or button started the
turn.

Labels are written at four levels; for the same name, the narrower one wins:

| Level | How | Goes on | Example |
|---|---|---|---|
| Agent | `createAgent({ labels })` | Every turn of the agent | `channel: "web"` |
| Session | `newSession({ labels })`, `session.setLabels()` | Every later turn of the session | `feature: "billing"` |
| One send | `session.send(text, { labels })` | That turn | `action: "refund-button"` |
| Afterwards | `observability.labelTurn(turn, labels)` | One past turn | `complaint: "yes"` |

Label names are declared once on the agent (`labelKeys`). A label or a rule with a name
that is not declared is refused, with the declared names in the message, so a typo cannot
make a rule match nothing without a word.

### TypeScript

```ts
const support = harness.createAgent({
  name: "support", /* ... */
  labelKeys: ["feature", "channel", "action", "complaint"],
  labels: { channel: "web" },
});
const session = await support.newSession({ labels: { feature: "billing" } });
await session.send("Refund my order", { labels: { action: "refund-button" } });

// Rules can cover only some turns: by label, by a tool called, or both.
await harness.evaluate("support", [
  { name: "billing", when: { labels: { feature: "billing" } }, turn: [scorers.finished()] },
  { name: "refunds", when: { toolCalled: "orders.refund" }, turn: [scorers.judge("The refund amount matches the order.")] },
]);

// Afterwards: label a turn, read labels, pick turns by label.
await harness.observability.labelTurn({ sessionId, turnId }, { complaint: "yes" });
const labels = await harness.observability.turnLabels({ sessionId, turnId });
const page = await harness.observability.listRuns({ labels: { complaint: "yes" } });   // each run has .labels
const sum = await harness.observability.runSummary({ since: Date.now() - 86_400_000, labels: { feature: "billing" } });
const again = await harness.observability.scoreTurns({ labels: { complaint: "yes" } }, [scorers.finished()]);
```

### Rust

```rust
use openworker_sdk::{RunFilter, TurnOptions};

// Declare the names before giving rules that pick turns by them.
harness.declare_labels("support", ["feature", "channel", "action", "complaint"], [("channel", "web")]).await?;
harness.evaluate("support", [
    EvalRule::new("billing", [Scorer::check(Check::Finished {})]).when_labels([("feature", "billing")]),
    EvalRule::new("refunds", [refund_judge]).when_tool_called("orders.refund"),
]).await?;

let session = harness.session("support", &workspace).await?;
session.set_labels([("feature", "billing")]).await?;
let options = TurnOptions { labels: Some([("action".into(), "refund-button".into())].into()), ..Default::default() };
session.send_with_options("Refund my order", options).await?;

let o = harness.observability();
o.label_turn(&TraceQuery::turn(&session_id, &turn_id), [("complaint", "yes")]).await?;
let filter = RunFilter { labels: [("complaint".into(), "yes".into())].into(), ..RunFilter::default() };
let page = o.runs(&filter, None, 50).await?;            // each run has .labels
let record = o.run_record(TraceQuery::turn(&session_id, &turn_id)).await?;   // record.labels
```

**Rules and `when`.** A rule with `when` covers only the turns that carry every label given
and, with `toolCalled`, in which that tool was called (by the agent or a sub-agent it
started; the registered name `orders.refund` or the name the model called
`orders__refund`). A conversation is covered when one of its turns carries the labels and
the tool was called in it. Turns not covered are counted as `not_matched` in
`health().evals` (for conversations, under `counts.conversations`). A label added after a
turn was scored does not run the rules again; `scoreTurns` with a label filter does that.

**Where labels are kept.** In the journal, with the turn's request, written before the turn
starts: a turn keeps the agent's and the session's labels as they were when it was sent, so
changing the session's labels later does not change earlier turns. The run record carries
them in `labels`; they describe the turn, not what it did, so the record's `digest` leaves
them out, and labelling a turn later does not change its digest. A conversation's record
carries every label of its turns, a later turn's value winning. Deleting a session deletes
its labels. Labels are kept after a restart.

**Helpers.** A helper's (sub-agent's) first turn, the task it was started with, has no
labels of its own: the engine starts it, not your code. It carries the labels of the turn
that started the helper, so `listRuns` with `includeSubRuns` and a label finds the helper's
turn too. A helper's later turns, when the lead messages it again, are inbox turns: they
carry no labels unless you add them with `labelTurn`.

**Cost and what leaves the machine.** Nothing: labels are not sent to the model, to a
judge, to the recording or to Langfuse. A check written as code sees them in the run
record, in your own process. The score file from `exportScores` carries each score's
turn labels, for your own tools to read.

**Written wrongly.** Names are 1 to 40 lowercase letters, digits or `_`, starting with a
letter; at most 32 per agent. Values are text of 1 to 100 characters without control
characters. A turn carries at most 16 labels. A value that looks like an email address or
a secret is refused: labels must not hold personal data or secrets. A send with a wrong
label is refused in words and runs no turn. A session created with wrong labels is closed
and the error raised. Declaring an agent's names again replaces them, and is refused when
it drops a name a current rule picks turns by.

## Look at past runs

Every turn, live or a trial, leaves its entries in the harness's journal, each with the time
it was saved. Two calls read them back across sessions, with recording off as well as on:
one lists turns, the other adds them up. Use them for a daily look at an agent (how many
turns failed today, how long they took, how many tokens they used), for a status page, or
to find the turns to look at before writing a check.

### TypeScript

```ts
const day = { since: new Date(Date.now() - 24 * 3600_000) };

const { summary } = await harness.observability.runSummary(day);
console.log(summary.all.runs, summary.all.not_completed, summary.all.duration.p95_ms, summary.all.tokens.input);
for (const [agent, totals] of Object.entries(summary.agents)) console.log(agent, totals.by_status);

let page = await harness.observability.listRuns({ ...day, status: "failed", limit: 50 });
for (const run of page.runs) console.log(run.agent, run.session_id, run.turn_id, run.duration_ms);
if (page.next_before !== null) page = await harness.observability.listRuns({ ...day, status: "failed", before: page.next_before });
```

### Rust

```rust
use openworker_sdk::RunFilter;

let day = RunFilter::last_hours(24);
let totals = harness.observability().run_summary(&day).await?;
println!("{} runs, {} not completed", totals.summary.all.runs, totals.summary.all.not_completed);

let failed = RunFilter { status: Some("failed".into()), ..day };
let page = harness.observability().runs(&failed, None, 50).await?;
for run in &page.runs {
    println!("{:?} {} {}", run.agent, run.session_id, run.turn_id);
}
```

Every option narrows; with none, every turn of real use is read.

| Option | Default | What it does |
|---|---|---|
| `since`, `until` (TS: `Date` or ms; Rust: `since_ms`, `until_ms`) | none | Turns started at or after `since` and before `until`. |
| `agent` | none | Turns of one agent. |
| `status` | none | `completed`, `failed`, `cancelled`, `interrupted`, `truncated`, `blocked`, or `running` for turns that have not ended. |
| `sessionId` / `session_id` | none | Turns of one session. |
| `includeTrials` / `include_trials` | off | Also the turns of `runEvals` / `run_evals` trials. Without it they are counted in `trials` and left out of the totals. |
| `includeSubRuns` / `include_sub_runs` | off | Also the turns of agent-team members that another agent started. Without it they are counted in `sub_runs`. |
| `labels` | none | Turns that carry every one of these labels. |
| `toolCalled` / `tool_called` | none | Turns in which this tool was called, by its name (`orders.refund`) or the name the model used (`orders__refund`). |
| `toolOutcome` / `tool_outcome` | `succeeded` | With `toolCalled`: `succeeded` (it ran and did not fail), `ran` (failed or not), or `attempted` (the model asked for it, whatever happened). |
| `failedCheck` / `failed_check` | none | Turns with a saved score of this check that failed. Needs saved scores. |
| `contains` | none | Turns whose user message or replies contain this text, case ignored. Needs the evidence switches `userInput` or `assistantOutput`: it searches only what checks may read. |
| `sample` | none | `{ rule, share }`: the sessions a live rule with this name and sample would score. |
| `preview` (list only) | off | Each turn also gets `preview`: the first 80 characters of its request and last reply, keys and tokens masked, so a person can tell turns apart. Empty where checks may not read the text. |
| `limit` (list only) | 50 | 1 to 500 turns per page. |
| `before` (list only) | none | `next_before` of the page before, for the next page. |

A listed turn has its session and turn IDs, agent, the session's model, status, start and
end times, duration, and `kind`: `real`, `trial` or `sub_run`. Pass the IDs to
`runRecord` / `run_record` to see the turn in full, or to `score` to check it. A page can
hold fewer turns than `limit` when trials or sub-runs were left out, or when `toolCalled`,
`failedCheck` or `contains` read 5,000 turns without filling it; go on while `next_before` is
set. `turns_read` says how many turns the page looked at.

The summary has the same totals for all turns (`all`), per agent, per model and per tool:

| Total | Meaning |
|---|---|
| `runs`, `running` | Turns read; those not ended yet |
| `by_status`, `not_completed` | Ended turns by status; those not `completed` |
| `duration` | Ended turns' durations: `measured`, `total_ms`, `p50_ms`, `p95_ms`, `max_ms` |
| `model_calls`, `tokens` | Model calls for the agent's own work, and their tokens: `input`, `output`, `cache_read`, `reasoning` |
| `other_model_calls`, `other_tokens` | Calls for other purposes, such as compacting a long conversation |
| `tool_calls`, `tool_errors`, `tools_denied` | Tool calls; those that failed; those an approval denied |
| per tool: `calls`, `errors`, `denied`, `not_run`, `duration` | The same per tool, with how long each call took |

`turns_read` says how many turns were read and `complete` whether that was all of them: a
summary reads at most 5,000 turns, newest first.

Cost: no model calls. The summary reads the journal entries of every turn in the window,
so a long window takes longer; it runs on the engine's machine. What leaves the machine:
nothing.

## Look back at past turns

Four calls work on turns that already happened, with recording off as well as on.

- **Check past chats with a rule.** You wrote a rule today ("every refund calls
  `orders.refund`, and the order number was given"); run it over last week's chats and get a
  report of what passed and what failed, with the turns to look at.
- **Save a turn as a case.** A try-out that went wrong, or a real turn a user complained
  about, becomes a line of your dataset file, so every later version is tested on it.
- **Score past turns again.** Try a new check on last week's turns before you put it on the
  agent, or check old turns after you changed a check.
- **Delete a session.** Remove a session's messages, replies and tool results, on a user's
  request or after a number of days.

### Check past chats with a rule

The same rule you give `evaluate` for live turns checks turns that already ended. The rule
need not be registered.

```ts
const refunds = {
  name: "refunds",
  when: { toolCalled: "orders.refund" },          // only turns that tried a refund
  turn: [
    scorers.toolCalled("orders.refund"),           // and it finished without an error
    scorers.custom("order_number_given", ({ record }) => /\b\d{4,}\b/.test(record.input ?? "")),
  ],
};
const report = await harness.evals.checkPast("support", refunds, { since: Date.now() - 7 * 24 * 3600_000 });
console.log(report.text);
if (!report.passedAll) process.exitCode = 1;
```

```rust
use openworker_sdk::look_back::PastOptions;

let week = RunFilter::last_hours(24 * 7);
let report = harness.observability()
    .check_past("support", &refunds, &PastOptions { filter: week, ..PastOptions::default() })
    .await?;
println!("{}", report.text());
```

The report, printed:

```text
Rule refunds: 12 turns checked: 10 passed, 2 failed, 0 undecided, 0 errored
  tool_called: passed 12 of 12
  order_number_given: passed 10 of 12
Did not pass:
  order_number_given (fail) session 7f3a0c... turn 19c2e4... "I want my money back": The check failed
  order_number_given (fail) session 2b91d0... turn 8e07aa... "refund please": The check failed
```

A rule that found no turns reports `0 turns checked` and passes: look at the count before
you trust a pass in CI. The text then says why: no turn matched the rule's `when` and the
options, or the sample left out every turn found. The sample picks whole conversations, so a
small sample of a few conversations can pick none; use a larger one.

As an object: `turns`, `passed`, `failed`, `undecided`, `errored`; `checks` (each check's
counts); `failures` (each with session, turn, check, reason, and the start of the user's
message); `errors` (turns that could not be checked, such as one deleted meanwhile); `complete`
(false when `limit` stopped it); and `passedAll` / `passed_all()`, true when every turn
passed every check and none was left out. Use it as an exit code.

| Option | Default | What it does |
| --- | --- | --- |
| `since`, `until`, `labels`, `toolCalled`, `toolOutcome`, `contains`, `failedCheck`, `sessionId` | none | As in `listRuns`; each narrows. Rust: the fields of `filter`. The rule's own `when` always applies; an option that asks for another label or tool than the rule's is refused. |
| `sample` | every turn | Check this share of the conversations found, more than 0 to 1. Drawn from the rule's name and each session's ID: the same call checks the same chats, and a conversation is checked whole or not at all. The rule's live `sample` is not used: looking back, you choose. |
| `limit` | 100 | The most turns checked, newest first: 1 to 1,000. |
| `save` | off | Save the scores under the rule's name, with the IDs live checks use: a turn the rule already scored live is not saved twice, and the report says how many were new (`saved`), already there, or already there with another result (kept as it was). Needs recording with `evaluations` on; without it the call is refused before any check is made. |

Turns still running are left out. Ready-made checks and judges run in the engine; checks
written as code run in your app. A judge is a model call per turn, within the daily limits,
so try a judge rule with `limit` or `sample` first. File checks are refused: a past turn has
no listing of its folder from before it. Conversation checks are not made here; score one
conversation with `scoreConversation`. From a built source checkout, run `node harness/typescript-sdk/dist/eval-cli.js check`
([above](#check-past-chats-check)).

### TypeScript

```ts
const turn = { sessionId, turnId };            // from listRuns, onFail, or your own records
await harness.observability.saveCase(turn, "evals/cases.jsonl", {
  id: "refund-wrong-order",                     // default: turn- and 12 characters of the turn's fingerprint
  checks: [scorers.finished(), scorers.toolCalled("orders.refund")],   // default: finished
  tags: ["from-live"],
});

const results = await harness.observability.scoreTurns(
  { since: Date.now() - 7 * 24 * 3600_000, agent: "support", limit: 200 },
  [scorers.judge("The reply answers the question.")],
);
for (const r of results) console.log(r.turnId, r.verdict?.outcome ?? r.error);

await harness.observability.deleteSession(sessionId);

// Delete sessions idle for 30 days, once an hour.
const harness = await Harness.start({ sessionRetentionDays: 30, /* ... */ });
```

### Rust

```rust
use openworker_sdk::look_back::{CaseOptions, Turns};

let o = harness.observability();
o.save_case(&TraceQuery::turn(&session_id, &turn_id), Path::new("evals/cases.jsonl"),
    CaseOptions { checks: vec![Scorer::check(Check::Finished {})], ..CaseOptions::default() }).await?;

let week = RunFilter { agent: Some("support".into()), ..RunFilter::last_hours(24 * 7) };
for r in o.score_turns(Turns::Filter(&week, 200), &checks).await? {
    println!("{} {:?}", r.turn_id, r.verdict.map(|v| v.outcome));
}

o.delete_session(&session_id).await?;

let harness = Harness::builder().session_retention_days(30) /* ... */ .start().await?;
```

**Saving a case.** The line holds the turn's request as `input`, the checks, the tags,
`expected` if you give it, and `source`: the session and turn it came from (the runner does
not read it). A turn later in a conversation is saved with what the user said before it:
the case gets `messages` (the user's earlier messages of the conversation, at most 50, then
this one) instead of `input`, so a replay gives the agent the same context, and the case's
checks score the whole replayed conversation. `onlyThisTurn: true` / `only_this_turn` saves
the request alone. The file is created when there is none; an ID the file already has, a line
that is not a case, or a check written as code (no form in a file) is refused and the file
is left as it is. The turn must have ended. The starting folder is not saved: the journal
holds what the agent did, not the files it started from, so add `workspace` to the line
when the turn depended on files. For a turn of a real user, the file holds that user's
message: keep it only where you may keep their data.

**Scoring again.** `scoreTurns` / `score_turns` takes a list of checks rather than a rule
and gives each turn's verdict, for your own code to go through; for a report, use
`checkPast`. Turns come from a list, or from a filter as in `listRuns` (ended turns,
newest first, `limit` default 100, at most 1,000). They are scored one after another; each
gets a verdict or the reason it has none. Nothing is saved; to keep a result, save it with
`recordEvaluation`. File checks are refused: a past turn has no listing of its folder from
before it. A judge costs one model call per turn, within the daily limits.

**Deleting.** `deleteSession` deletes the session's journal entries, conversation, attempts,
submissions and attachments and, with recording on, the session's recorded steps and saved
scores (a score's reason can quote the conversation); it cannot be undone. It answers what
went: `sessions`, `entries`, `recordedSteps` and `scores` (Rust: a `Deleted`). When the
recording's store could not be reached, `recordingKept` says why: the journal's part is
deleted all the same, so delete again once the store is back.

A conversation that started helpers (sub-agents) is deleted with them, in one step: the
helpers were told what the user asked, so their conversations, recorded steps and saved
scores go too, with the team's record. `sessions` lists every session deleted, the one you
asked for first. A helper's session alone is kept: the error names the conversation to
delete instead.

A session is kept, with the reason in the error, while a turn of it or of one of its helpers
has not ended (a turn waiting for an approval has ended), when it belongs to a team made with
the Teams API, or when it or a helper is under compliance capture, whose records have their
own retention. `sessionRetentionDays` (1 to 3650) deletes, once an hour from the start,
sessions whose last journal entry is older, each with its helpers; `health().journal`
counts what it deleted and kept, and why. A helper is not counted as kept: it goes with its
conversation. Retention does not touch
the session's folder, or the recording's steps and saved scores: they are kept by their own
retention (`retentionDays`, `evaluationRetentionDays`), with the session's ID turned into a
fingerprint once the journal no longer holds it.

## Follow scores over time

Saved scores, from live rules with `save`, the runner, or your own `recordEvaluation` (a
thumbs up or down, say), can be read back over time. Use it to answer "did quality drop
this week?", to be told when a check starts failing more, and to take scores to a
spreadsheet or another tool. It needs recording with `evaluations` on, like saving.

### TypeScript

```ts
const week = Date.now() - 7 * 24 * 3600_000;
const trend = await harness.observability.scoreTrend({ since: week, bucket: "day", liveOnly: true });
for (const p of trend.points) console.log(new Date(p.start_ms), p.name, p.pass_rate, p.scored);

const { drops } = await harness.observability.scoreDrops({ windowHours: 24, baselineHours: 168, fall: 0.1 });

const alerts = harness.observability.onDrop(
  fall => notifyTeam(`${fall.name}: ${fall.before.pass_rate} -> ${fall.now.pass_rate}`),
  { everyMinutes: 60, onError: e => console.error(e) },
);
// alerts.stop() when the app shuts down

await harness.observability.exportScores("scores.jsonl", { since: week });   // add includeReasons: true to keep the reasons

// The scores of one turn, or the latest failures of one check.
const { scores } = await harness.observability.scores({ sessionId, turnId });
for (const s of scores) console.log(s.name, s.outcome, s.explanation, s.evaluator.kind, s.evaluator.version);
const failing = await harness.observability.scores({ name: "order_number_given", outcome: "fail", limit: 20 });

// A person's thumbs down on a reply, kept with the turn's own scores.
await harness.observability.recordEvaluation({ sessionId, turnId }, {
  id: `thumbs-${turnId}`, name: "thumbs", status: "completed", score: { type: "boolean", value: false },
  evaluator: { name: "support-app", version: "1", source: "human" }, createdMs: Date.now(),
});
```

### Rust

```rust
use openworker_sdk::trends::{Bucket, DropRule, ScoreFilter};

let o = harness.observability();
let live = ScoreFilter { live_only: true, ..ScoreFilter::default() };
let trend = o.score_trend(week_ago_ms, None, Bucket::Day, &live).await?;
let drops = o.score_drops(&DropRule::default(), &live).await?;
let alerts = o.on_drop(DropRule::default(), live.clone(), Duration::from_secs(3600),
    |fall| eprintln!("{} fell to {:?}", fall.key.name, fall.now.pass_rate),
    |error| eprintln!("{error}"))?;
o.export_scores(Path::new("scores.jsonl"), week_ago_ms, None, &ScoreFilter::default()).await?;
```

Options of all four (each narrows):

| Option | Default | What it does |
|---|---|---|
| `name` | none | One check. |
| `experiment` | none | The scores of one runner experiment. |
| `liveOnly` / `live_only` | off | Only scores of live turns, which belong to no experiment. |
| `source` | none | Who scored: `code`, `model` or `human`. |

The trend and the file also take `since` (required) and `until` (default now), at most 90
days apart; the trend takes `bucket`, `hour` (default) or `day`, in UTC. A point counts one
check over one hour or day: `scored`, `passed`, `failed`, `insufficient`, `errors`,
`pass_rate` (passed out of passed and failed) and `mean` (of number scores, such as a judge's
grade). A check with no scores in an hour has no point there. A correction (`supersedes`)
replaces the score it corrects when both are in the window.

A drop is a check whose pass rate in the last `windowHours` (default 24) is lower than in the
`baselineHours` before it (default 168) by at least `fall` (default 0.1, ten points), with at
least `minScored` (default 20) pass-or-fail scores in both. `onDrop` asks every `everyMinutes`
(default 60), the first time at once, and calls your function once when a check starts to
drop; again only after it recovered. It runs in your app while the harness runs; stop it with
`stop()` (TypeScript) or by dropping the handle (Rust).

The file has one JSON object per line, oldest first: `{"recorded_ms": ..., "evaluation":
{...}, "labels": {...}}`, the score as saved, with hashes of the session and turn IDs, not the
IDs, and the [labels](#label-turns) of its turn, when the turn is among the newest 5,000 the
journal holds (`labels` is left out when there are none, or the turn is older). It replaces the file at that path. A score's reason can quote the conversation, so the file leaves it out
unless you ask with `includeReasons: true` / `include_reasons`.

**Reading scores back.** `scores` / `scores(&ScoreQuery)` reads saved scores, newest first,
by `sessionId`, `turnId` (with `sessionId`), `name`, `outcome`, `since`, `until` and `limit`
(1 to 500, default 100). Each row has:

| Field | Meaning |
| --- | --- |
| `name`, `outcome` | The check, and how it went in a word: `pass`, `fail`, `skipped` (could not decide), `error`, or `scored` for a number or text |
| `score` | The value as saved: a boolean, a number or a text |
| `explanation` | The check's reason, keys and tokens masked |
| `evaluator` | What made it: `kind` (the check's type, `judge` or `custom`), `version` (a check written as code gives its own with `version`; without one it is `unversioned`), `source` (`code`, `model`, `human`), and a judge's model |
| `sessionId`, `turnId` | The turn, while the journal holds it; empty after the session was deleted or retention removed it |
| `sessionHash`, `turnHash` | SHA-256 of the session and turn IDs, as the store keeps them and the file and Langfuse show them |
| `datasetCase`, `experiment` | For a runner's scores |

It reads newest first, at most 20,000 scores of the window; `complete` is false when it
stopped there without finding `limit` that match, or when the answer reached its size limit
(about 600 KB, so a page of long reasons can be shorter than `limit`). A page of
`exportScores` with reasons stays under that size too and goes on in the next page.

Times are when the score was saved, to the second. Cost: no model calls; a trend or drop
check reads at most 50,000 scores (`complete` says whether that was all). What leaves the
machine: nothing; the file is written where you say.

## Write your own check

`scorers.custom(name, fn, {needs})` / `Scorer::custom(name, needs, fn)` runs your code
on the record and the listings. Return true or false, or a full answer with an outcome,
a reason, the IDs of the steps it rests on and a measured value.

`needs` names the parts of the record a pass depends on (`toolCalls`, `toolContent`,
`approvals`, ...). When one of them is incomplete the harness turns a pass into
`insufficient_evidence`; a fail stands. The run handed to your code is a frozen copy.
Code that throws, or does not answer within the timeout (30 seconds by default), gives
an `error` result for that check, and the other checks still run.

## Two errors you may meet

**The state folder is in use.** One harness at a time can use a state folder. A second
program on the same folder, such as the eval command while the app runs, gets `StateInUse`
(Rust: `Error::StateInUse`) with the folder and the other program's process ID: "The state
folder ... is in use by another program (process 4120)". Close that program, or give the
second one a state folder of its own.

**A tool changed.** A saved session keeps the exact tools it started with. When the app
registers a tool under the same name with another description or input schema, on a state
folder that has the old one, it is refused with the tool's name, what changed, and the ways
out: register it under a new name, use a new state folder, or set `toolFingerprinting: false`
while developing. A new `version` alone does not allow it.

## Limits

- A verdict is returned to your application and not stored. To keep a result or send
  it to Langfuse, record it with
  [`recordEvaluation`](observability.md#record-evaluations).
- One scoring call scores one turn, or one stretch of a session's turns as a conversation
  (at most 200 turns). The runner scores one turn per trial, or a case's whole conversation.
- The runner stores its report only with `saveScores` (see
  [Find and compare saved runs](#find-and-compare-saved-runs)); otherwise it returns it, and
  you write it to a file to keep it. A results file keeps the trials, not the report. `scores` reads saved scores by session,
  turn, check and outcome; reading them by experiment is not offered yet.
- The runner runs one trial at a time, and a benchmark one variant at a time.
- `onTrial` is told the outcome of the trial's own checks. The report can still count the
  trial as an error, when it answered with a turn that an earlier trial already used.
- When the engine is holding as many uploads as it can, the TypeScript SDK tries again
  for about 8 seconds before it fails.
- The service cluster does not offer the run record or these checks yet.
- A judge reads one turn. It sees the user's message, the replies and, when asked, the
  tool calls, not files or earlier turns. A judge call is not recorded as a step of any
  run; its cost is on the score and in `health().judge`.
- The tokens limit counts only the tokens the provider reports.
- Live checks are kept in memory: the counts start again with the harness, and turns that
  ended while the harness was not running are not scored later. A turn waiting for an
  approval has not ended, so it is not scored until it does.
- Saved live scores are kept like other saved scores: 30 days by default
  (`evaluationRetentionDays`).
- Past runs are read from the local journal, so a harness that keeps its sessions in
  PostgreSQL cannot list them yet. Turns saved before the journal kept times have no times:
  they are listed, but have no duration, and a time window leaves them out. The time is when
  the entry was saved, close to but not exactly when the action happened.
- The journal keeps entry times from this version on. A state folder opened by this version
  cannot be opened by an earlier one.
- Tokens in the summary are those the provider reported. The model is the one the session
  was set to use; calls for other purposes count under it too, in `other_model_calls`.
- A trial is known as one when its session works in a trial's folder while the harness
  runs. Trials run by an earlier harness, before trials were remembered, count as real use.
- Trends reach back as far as saved scores are kept: 30 days by default
  (`evaluationRetentionDays`). A drop needs scores in both windows, so a check that has only
  just started being saved cannot drop yet.
- Scores go to an outside tool only through Langfuse (`evaluationSinks`) or the file; an
  OpenTelemetry event per score is not offered yet.
- Idle time is counted from the end of the last turn. A user who answers after a pause
  longer than `idleMinutes` starts a new conversation, so an "in the end" rule may judge a
  conversation the user meant to go on; `endedBy` (in `onFail`, and in `conversations`) says
  how each ended. A turn still running after 24 hours counts as abandoned.
- Conversation checks written as code run on a conversation read with `fromTurnId` /
  `conversation_record`; live conversation rules (`evaluate`) still take ready-made checks and
  judges only. A judge with `about` inside one turn's checks gives `insufficient_evidence`.
- A case's messages are fixed in advance; a user that answers what the agent says is not
  offered. `saveCase` keeps the user's earlier messages, not the agent's earlier replies: a
  replay can go differently from the original conversation.
- The command line runs one agent, from a config file or your app's `--setup`, one trial
  at a time. `check` needs the app closed: one program at a time uses a state folder.
- `toolCalled` looking back finds the calls the journal holds: your tools, MCP tools and the
  engine's file and shell tools, in the turn and in the turns of helpers (sub-agents) it
  started, as a live rule's `when` does. The agent-team tools the engine runs itself
  (starting or waiting for a sub-agent) are seen by a live rule's `when` but not by a look
  back.
- Agent teams: a helper's work is part of the turn that started it. Its calls count for
  `toolCalled` (`agents: "main"` counts the main agent's own only), its turn is never
  scored or listed on its own (`includeSubRuns` lists it, as `sub_run`), and a helper's
  helpers are not followed. Deleting a conversation deletes its helpers with it.
- `checkPast` checks at most 1,000 turns per call; a filter by tool, failed check or text
  looks at most at 5,000 turns per page. A report lists at most 200 failures and 50 turns that
  could not be checked; the counts cover them all.
- Conversations are found in sessions of up to 10,000 turns, from the local journal only.
- Labels are kept in the local journal: a harness that keeps its sessions in PostgreSQL
  refuses them, in words. A turn the engine starts itself (an inbox or scheduled turn)
  carries no labels; label it afterwards with `labelTurn`. A helper's (sub-agent's) first
  turn carries the labels of the turn that started it; its later turns are inbox turns. The
  score file from `exportScores` has labels only for the newest 5,000 turns. A turn sent before the agent's labels
  were declared carries only what was given then. Labels are not sent to Langfuse; the
  score file from `exportScores` has them.
- `sessionRetentionDays` goes by the time of a session's last journal entry. Sessions whose
  entries were saved before the journal kept times have none, so they are not deleted by age;
  delete them one by one with `deleteSession`. Saving cases, deleting sessions and retention
  work with the local journal, not with sessions kept in PostgreSQL.

See [observability](observability.md) for recording and [tools](tools.md#report-a-failure-from-an-application-callback)
for how a tool reports an error that the model can act on.
