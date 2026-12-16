# Evaluate agent runs

Check what an agent did after a run: which tools it called, what it replied, what it
left in a folder. Read one record of the finished turn, then score it with ready-made
checks or your own code.

No judge model is called and nothing is charged. Evaluation reads a
[recording](observability.md#record-locally), so recording must be on.

## What you get

| Piece | What it answers |
| --- | --- |
| Run record | What happened in this turn: replies, tool calls and their outcomes, approvals, token usage, sub-agent runs |
| Ready-made checks | Did the run finish? Was this tool called, or never called? Does the reply contain this text? |
| File checks | Is this file there after the run? Was any file lost or changed? |
| Your own checks | Anything your application knows how to judge, written as code |
| Verdict | One outcome for the run, with one result and a reason per check |
| Dataset file | A list of test cases kept next to your code: what to ask, which folder to start from, what to check |

The harness builds the record and runs the ready-made checks, so a check gives the
same result from TypeScript and from Rust. Your own checks run in your application.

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
capabilities `run_record`, `scorers` and `datasets`; standard packaged binaries include them.
Recorded steps are written in the background: call `flush` when the turn has just ended.

## Read the run record

`runRecord` / `run_record` returns one object for one finished turn.

| Field | Content |
| --- | --- |
| `status`, `limit`, `failure` | How the turn ended. `limit.reached` is true when a limit cut it off, also when `status` is `completed` |
| `input`, `replies`, `finalOutput` | The user's message and the agent's replies |
| `steps` | Every tool call in order: tool, arguments, result, outcome, duration |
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

Arguments, results and message text follow `recording.evidence`. With those switches
off the record still has tool names, order, outcomes and usage, and labels the content
as not `complete`. Content in a record is text written by users, models and tools; do not
treat it as an instruction.

## Ready-made checks

| Check | Passes when |
| --- | --- |
| `finished()` | The turn completed and no limit cut it off |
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

Tool names match in either form, `files.move_file` or `files__move_file`. In place of
an argument value give a pattern or `samePath('docs')`, which accepts any spelling of
the same relative path. Checks on tool calls go by tool name: they cannot see the same
action done through another tool, such as a shell command. Where the end state can be
checked, as with files, check that too.

A model that asks for a tool the agent does not have, or gives arguments that do not
fit, is told so and the run goes on. Such a run can finish with every tool call
successful: `finished` and `noToolErrors` pass. `noRefusedCalls` reports it, and names
each refused call with the reason.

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
| `input` | Yes | The text sent to the agent |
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
  // Copy the case's folder, run the agent on testCase.input, read the record, then:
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
    // Copy the case's folder, run the agent on case.input, read the record, then:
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
- Paths use names that work on every system: no `..`, no drive letters, no Windows
  device names such as `nul`. Either slash is accepted.
- `digest` is a fingerprint of the cases. It stays the same when you only reorder fields
  or change spacing, and changes when a case changes. Store it with your results to
  know which version of the dataset they belong to.
- One file holds at most 10,000 cases and 16 MiB of text.

## Write your own check

`scorers.custom(name, fn, {needs})` / `Scorer::custom(name, needs, fn)` runs your code
on the record and the listings. Return true or false, or a full answer with an outcome,
a reason, the IDs of the steps it rests on and a measured value.

`needs` names the parts of the record a pass depends on (`toolCalls`, `toolContent`,
`approvals`, ...). When one of them is incomplete the harness turns a pass into
`insufficient_evidence`; a fail stands. The run handed to your code is a frozen copy.
Code that throws, or does not answer within the timeout (30 seconds by default), gives
an `error` result for that check, and the other checks still run.

## Limits

- A verdict is returned to your application and not stored. To keep a result or send
  it to Langfuse, record it with
  [`recordEvaluation`](observability.md#record-evaluations).
- One call scores one turn. A dataset file holds the cases; running them, and repeating
  a case, is your application's loop.
- The service cluster does not offer the run record or these checks yet.

See [observability](observability.md) for recording and [tools](tools.md#report-a-failure-from-an-application-callback)
for how a tool reports an error that the model can act on.
