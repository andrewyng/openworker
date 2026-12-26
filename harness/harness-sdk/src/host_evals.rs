//! Run record for evals. The host loads one turn from its own stores, applies the app's
//! evidence policy, and hands plain data to the shared builder in `openworker-observability`.
//! The rules live there; nothing here decides what a tool call's outcome was.
//!
//! Trusted host query boundary, like the other observability reads: no model tool can call it.
use super::Host;
use anyhow::{ensure, Result};
use openworker_observability::{
    file_scorers::Files,
    run_record::{self, Approval, Config, Entry, Input, Policy, RunRecord, SubRuns, TurnData},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// One answer stays far below the 1 MiB frame limit, also after JSON escaping doubles it.
const CHUNK_BYTES: usize = 256 * 1024;
/// A turn whose kept journal entries are larger than this is read up to here and labelled.
const MAX_JOURNAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_SUB_RUNS: usize = 64;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    session_id: String,
    turn_id: String,
    #[serde(default)]
    offset: usize,
    /// The digest the first answer carried. Required after the first read. When the record
    /// has changed since, the answer is `changed: true` and the client starts again, so two
    /// versions are never glued together.
    #[serde(default)]
    digest: Option<String>,
    /// Read the turns from this one to `turn_id` as one conversation.
    #[serde(default)]
    from_turn_id: Option<String>,
}

/// One scoring call: the turn to judge and the checks, as data.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Score {
    session_id: String,
    turn_id: String,
    /// Score the turns from this one to `turn_id` as one conversation.
    #[serde(default)]
    from_turn_id: Option<String>,
    /// Checked one by one, so a wrong check is answered with its position and its message.
    items: Vec<Value>,
    /// Two listings of a folder, one taken before the run and one after. The file checks are
    /// made on them, and the verdict carries their fingerprint.
    #[serde(default)]
    files: Option<Value>,
    /// The same listings, sent before in pieces because they are too large for one message:
    /// the name the pieces were sent under. Used once.
    #[serde(default)]
    files_upload: Option<String>,
    /// The digest of the record the caller's own results were made on. When the turn has
    /// changed since, the answer is `changed: true`: results for two versions of a turn are
    /// never combined into one verdict.
    #[serde(default)]
    record_digest: Option<String>,
}
/// A verdict is one answer, so it stays below the 1 MiB frame limit.
const MAX_VERDICT_BYTES: usize = 512 * 1024;

/// One piece of two folder listings that are too large for one message.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Piece {
    /// A name the caller chose for this upload.
    upload: String,
    /// Pieces are numbered from 0 and arrive in order. Piece 0 starts the upload again.
    index: usize,
    /// The next part of the listings' JSON text.
    chunk: String,
    #[serde(default)]
    last: bool,
    /// With the last piece: SHA-256 of the whole text, in hex. The pieces must add up to it.
    #[serde(default)]
    sha256: Option<String>,
    /// With the last piece of a dataset text: the names the app registered its own checks
    /// under. A case may list them next to the ready-made checks.
    #[serde(default)]
    checks: Vec<String>,
}
/// Both listings together, as JSON text. About 55,000 files in each.
const MAX_FILES_BYTES: usize = 16 * 1024 * 1024;
/// An experiment's results, as JSON text. Larger than the other uploads: a long experiment
/// has one line of text for every check of every trial.
const MAX_TRIALS_BYTES: usize = 128 * 1024 * 1024;
/// Uploads held at one time. One more pushes out the one that was touched longest ago,
/// when nobody has touched that one for [`UPLOAD_IDLE`]; otherwise the new one is refused,
/// so callers that work at the same time do not lose each other's uploads.
const MAX_UPLOADS: usize = 8;
const UPLOAD_IDLE: Duration = Duration::from_secs(5);
/// Listings that no scoring call asked for are dropped after this long.
const UPLOAD_KEPT: Duration = Duration::from_secs(600);

enum Listings {
    Arriving {
        text: String,
        pieces: usize,
    },
    Whole(Box<Files>),
    /// The text of a dataset file, read: the answer, as JSON text, waiting to be fetched.
    Dataset(String),
    /// An experiment's results, counted: the report, as JSON text, waiting to be fetched.
    Report(String),
    /// Two reports, compared: the comparison, as JSON text, waiting to be fetched.
    Comparison(String),
    /// Variants' reports, set side by side: the benchmark, as JSON text.
    Benchmark(String),
    /// A report to save in the recording store, read: waiting for `eval-experiment-save`.
    Saving(Box<openworker_observability::experiment::Report>),
}
/// What the pieces of one upload add up to.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Sent {
    /// Two folder listings, for the file checks of a scoring call.
    Listings,
    /// The text of a dataset file.
    Dataset,
    /// What a runner collected in one experiment, as JSON text.
    Trials,
    /// Two reports to compare, as JSON text: `{"before": ..., "after": ...}`.
    Reports,
    /// Variants' reports for a benchmark, as JSON text: `{"variants": [...], "prices": {}}`.
    Variants,
    /// One experiment's report, to save in the recording store.
    Saved,
}

/// One read of a dataset answer that was made from uploaded text.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DatasetQuery {
    /// The name the text was sent under.
    upload: String,
    #[serde(default)]
    offset: usize,
}
fn upload_name_ok(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
pub(super) struct Upload {
    listings: Listings,
    touched: Instant,
}
/// Uploads by the name their caller gave them.
pub(super) type Uploads = std::collections::BTreeMap<String, Upload>;

/// The entry kinds the builder reads. Streaming deltas and progress are left in the store.
fn kept(kind: &str) -> bool {
    kind.starts_with("turn_")
        || matches!(
            kind,
            "tool_started"
                | "tool_finished"
                | "safety_evaluation"
                | "assistant_message"
                // Token counts and the number of model calls, kept durably in the journal.
                | "model_request"
                | "model_usage"
                | "interaction_required"
                | "interaction_resolved"
        )
}

/// Work on the recording store, run off the async threads.
type StoreWork = Box<dyn FnOnce(&mut dyn openworker_observability::Store) -> Result<Value> + Send>;
impl Host {
    pub(super) async fn run_record_dispatch(&self, p: Value) -> Result<Value> {
        let q: Query = serde_json::from_value(p)?;
        crate::TraceQuery::turn(&q.session_id, &q.turn_id).validate()?;
        ensure!(
            q.offset == 0 || q.digest.is_some(),
            "A later read of a run record needs the digest of the first"
        );
        let record = match &q.from_turn_id {
            None => self.run_record(&q.session_id, &q.turn_id).await?,
            Some(from) => {
                crate::TraceQuery::turn(&q.session_id, from).validate()?;
                match self.stretch_records(&q.session_id, from, &q.turn_id).await {
                    Ok(records) => openworker_observability::conversation::merged(&records),
                    Err(message) => return Ok(json!({"version":1,"invalid":message})),
                }
            }
        };
        // A turn that is still running can change between two reads. Say so as an answer,
        // not as an error: clients do not show error texts to apps.
        if q.digest.as_ref().is_some_and(|d| *d != record.digest) {
            return Ok(json!({"version":1,"changed":true,"digest":record.digest}));
        }
        let text = serde_json::to_string(&record)?;
        ensure!(
            q.offset <= text.len() && text.is_char_boundary(q.offset),
            "Invalid run record offset"
        );
        let mut end = (q.offset + CHUNK_BYTES).min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        Ok(
            json!({"version":1,"digest":record.digest,"bytes":text.len(),"offset":q.offset,"next_offset":(end<text.len()).then_some(end),"chunk":&text[q.offset..end]}),
        )
    }

    /// Runs ready-made checks on one turn and combines them, with results the caller
    /// computed itself, into one verdict. The rules are in `openworker-observability`.
    ///
    /// A request the caller wrote wrongly (an unknown check, a bad pattern, a duplicate name)
    /// is answered with `invalid` and a message. It is an answer, not an error: clients do
    /// not show error texts to apps, and this text is for the person who wrote the check.
    pub(super) async fn score_dispatch(&self, p: Value) -> Result<Value> {
        use openworker_observability::scorers;
        let q: Score = serde_json::from_value(p)?;
        crate::TraceQuery::turn(&q.session_id, &q.turn_id).validate()?;
        let invalid = |message: String| Ok(json!({"version":1,"invalid":message}));
        // Listings sent in pieces are taken out first: whatever this call answers, they are
        // not kept.
        let uploaded = q.files_upload.as_ref().map(|name| {
            let mut uploads = self.score_files.lock().unwrap();
            uploads.retain(|_, u| u.touched.elapsed() < UPLOAD_KEPT);
            uploads.remove(name)
        });
        let files: Option<Files> = match (q.files, uploaded) {
            (Some(_), Some(_)) => {
                return invalid("give `files` or `files_upload`, and not both".into())
            }
            (Some(files), None) => match serde_json::from_value(files) {
                Ok(files) => Some(files),
                Err(error) => return invalid(format!("files: {error}")),
            },
            (
                None,
                Some(Some(Upload {
                    listings: Listings::Whole(files),
                    ..
                })),
            ) => Some(*files),
            (None, Some(_)) => {
                return invalid(
                    "the listings named by `files_upload` are not here: their last piece never arrived, they were used by an earlier scoring call, or they were sent more than 10 minutes ago. Send them again".into(),
                )
            }
            (None, None) => None,
        };
        let mut items = Vec::with_capacity(q.items.len().min(scorers::MAX_ITEMS));
        if q.items.len() <= scorers::MAX_ITEMS {
            for (n, item) in q.items.into_iter().enumerate() {
                match serde_json::from_value::<scorers::Item>(item) {
                    Ok(item) => items.push(item),
                    Err(error) => return invalid(format!("check {}: {error}", n + 1)),
                }
            }
        } else {
            return invalid(format!(
                "one scoring call takes at most {} checks, and this one has {}",
                scorers::MAX_ITEMS,
                q.items.len()
            ));
        }
        let records = match &q.from_turn_id {
            None => None,
            Some(from) => {
                crate::TraceQuery::turn(&q.session_id, from).validate()?;
                match self.stretch_records(&q.session_id, from, &q.turn_id).await {
                    Ok(records) => Some(records),
                    Err(message) => return invalid(message),
                }
            }
        };
        let record = match &records {
            None => self.run_record(&q.session_id, &q.turn_id).await?,
            Some(records) => openworker_observability::conversation::merged(records),
        };
        if q.record_digest
            .as_ref()
            .is_some_and(|d| *d != record.digest)
        {
            return Ok(json!({"version":1,"changed":true,"digest":record.digest}));
        }
        // Judge checks are answered by a model here, and then counted like any other result.
        // A conversation's judges read it in pieces when it is long.
        let answered = match &records {
            None => self.answer_judges(&record, items).await,
            Some(records) => self.answer_conversation_judges(records, items).await,
        };
        let items = match answered {
            Ok(items) => items,
            Err(message) => return invalid(message),
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64);
        let verdict = match scorers::run(&record, &items, files.as_ref(), now) {
            Ok(verdict) => verdict,
            Err(scorers::Invalid(message)) => return invalid(message),
        };
        let bytes = serde_json::to_vec(&verdict)?.len();
        if bytes > MAX_VERDICT_BYTES {
            return invalid(format!(
                "the verdict is too large for one answer ({bytes} bytes); score fewer checks in one call"
            ));
        }
        Ok(json!({"version":1,"verdict":verdict}))
    }

    /// Takes one piece of a text that is too large for one message: two folder listings for
    /// a scoring call, or the text of a dataset file. After the last piece the text is read.
    /// A scoring call then names the listings with `files_upload`; a dataset is fetched with
    /// `observability/dataset`.
    ///
    /// Like a wrong check, a wrong piece is answered with `invalid` and a message.
    pub(super) fn pieces_dispatch(&self, p: Value, sent: Sent) -> Result<Value> {
        let piece: Piece = serde_json::from_value(p)?;
        ensure!(upload_name_ok(&piece.upload), "Invalid upload name");
        let say = |listings: &'static str, dataset: &'static str| {
            match sent {
            Sent::Listings => listings.to_owned(),
            Sent::Dataset => dataset.to_owned(),
            // The same texts, about the other thing that was sent.
            Sent::Trials => dataset
                .replace("a dataset text", "an experiment's results")
                .replace("this dataset text", "these results")
                .replace("the dataset text", "the results")
                .replace("the dataset is larger than 16 MiB. Split it into several files, or move inline workspace files into folders (workspace.dir)", "the results are larger than 128 MiB. Run fewer cases or trials in one experiment")
                .replace("Send it again", "Send them again")
                .replace("its first piece", "their first piece")
                .replace("it was dropped", "they were dropped")
                .replace("replace it", "replace them"),
            Sent::Variants => dataset
                .replace("a dataset text", "the variants' reports")
                .replace("this dataset text", "these reports")
                .replace("the dataset text", "the reports")
                .replace("the dataset is larger than 16 MiB. Split it into several files, or move inline workspace files into folders (workspace.dir)", "the variants' reports are larger than 128 MiB together. Benchmark fewer variants, cases or trials")
                .replace("Send it again", "Send them again")
                .replace("its first piece", "their first piece")
                .replace("it was dropped", "they were dropped")
                .replace("replace it", "replace them"),
            Sent::Saved => dataset
                .replace("a dataset text", "a report")
                .replace("this dataset text", "this report")
                .replace("the dataset text", "the report")
                .replace("the dataset is larger than 16 MiB. Split it into several files, or move inline workspace files into folders (workspace.dir)", "the report is larger than 128 MiB. Run fewer cases or trials in one experiment"),
            Sent::Reports => dataset
                .replace("a dataset text", "two reports")
                .replace("this dataset text", "these reports")
                .replace("the dataset text", "the reports")
                .replace("the dataset is larger than 16 MiB. Split it into several files, or move inline workspace files into folders (workspace.dir)", "the two reports are larger than 128 MiB together. Compare experiments with fewer cases or trials")
                .replace("Send it again", "Send them again")
                .replace("its first piece", "their first piece")
                .replace("it was dropped", "they were dropped")
                .replace("replace it", "replace them"),
        }
        };
        let invalid = |message: String| Ok(json!({"version":1,"invalid":message}));
        if !piece.checks.is_empty() && (sent != Sent::Dataset || !piece.last) {
            return invalid(
                "`checks` goes with the last piece of a dataset text, and nowhere else".into(),
            );
        }
        let mut uploads = self.score_files.lock().unwrap();
        uploads.retain(|_, u| u.touched.elapsed() < UPLOAD_KEPT);
        if piece.index == 0 {
            uploads.remove(&piece.upload);
            while uploads.len() >= MAX_UPLOADS {
                let oldest = uploads
                    .iter()
                    .min_by_key(|(_, u)| u.touched)
                    .filter(|(_, u)| u.touched.elapsed() >= UPLOAD_IDLE)
                    .map(|(name, _)| name.clone());
                match oldest {
                    Some(name) => uploads.remove(&name),
                    None => {
                        return invalid(format!(
                            "the engine is holding as many uploads as it can ({MAX_UPLOADS}), all of them in use. Wait for one of the calls that are running to finish, and try again"
                        ))
                    }
                };
            }
            uploads.insert(
                piece.upload.clone(),
                Upload {
                    listings: Listings::Arriving {
                        text: String::new(),
                        pieces: 0,
                    },
                    touched: Instant::now(),
                },
            );
        }
        let Some(upload) = uploads.get_mut(&piece.upload) else {
            return invalid(say(
                "this piece belongs to listings that are not here: their first piece never arrived, or they were dropped. Send them again from the first piece",
                "this piece belongs to a dataset text that is not here: its first piece never arrived, or it was dropped. Send it again from the first piece",
            ));
        };
        let Listings::Arriving { text, pieces } = &mut upload.listings else {
            return invalid(say(
                "these listings are already whole. Start again from the first piece to replace them",
                "this dataset text is already whole. Start again from the first piece to replace it",
            ));
        };
        if piece.index != *pieces {
            uploads.remove(&piece.upload);
            return invalid(say(
                "the pieces of the listings did not arrive in order. Send them again from the first piece",
                "the pieces of the dataset text did not arrive in order. Send them again from the first piece",
            ));
        }
        let most = if matches!(
            sent,
            Sent::Trials | Sent::Reports | Sent::Variants | Sent::Saved
        ) {
            MAX_TRIALS_BYTES
        } else {
            MAX_FILES_BYTES
        };
        if text.len() + piece.chunk.len() > most {
            uploads.remove(&piece.upload);
            return invalid(say(
                "the two listings are larger than 16 MiB together. List fewer files: lower the limit of entries, or leave folders out",
                "the dataset is larger than 16 MiB. Split it into several files, or move inline workspace files into folders (workspace.dir)",
            ));
        }
        text.push_str(&piece.chunk);
        *pieces += 1;
        upload.touched = Instant::now();
        let received = *pieces;
        if piece.last {
            let whole = openworker_observability::file_scorers::fingerprint(&mut text.as_bytes())?;
            if piece.sha256.as_deref() != Some(whole.as_str()) {
                uploads.remove(&piece.upload);
                return invalid(say(
                    "the pieces do not add up to the listings that were sent: the fingerprint of the whole text is missing or differs. Send them again from the first piece",
                    "the pieces do not add up to the dataset text that was sent: the fingerprint of the whole text is missing or differs. Send them again from the first piece",
                ));
            }
            match sent {
                Sent::Listings => match serde_json::from_str::<Files>(text) {
                    Ok(files) => upload.listings = Listings::Whole(Box::new(files)),
                    Err(error) => {
                        uploads.remove(&piece.upload);
                        return Ok(json!({"version":1,"invalid":format!("files: {error}")}));
                    }
                },
                // A dataset with problems is an answer too: the problems are what is fetched.
                Sent::Trials => {
                    use openworker_observability::experiment;
                    let made = serde_json::from_str::<experiment::Input>(text)
                        .map_err(|error| error.to_string())
                        .and_then(|input| experiment::report(input).map_err(|e| e.0));
                    let answer = match made {
                        Ok(report) => {
                            json!({"text":experiment::summary(&report),"report":report})
                        }
                        Err(message) => json!({"invalid":message}),
                    };
                    upload.listings = Listings::Report(serde_json::to_string(&answer)?);
                }
                Sent::Reports => {
                    use openworker_observability::experiment;
                    #[derive(Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct Two {
                        before: experiment::Report,
                        after: experiment::Report,
                    }
                    let made = serde_json::from_str::<Two>(text)
                        .map_err(|error| format!("the reports: {error}"))
                        .and_then(|two| {
                            experiment::compare(&two.before, &two.after).map_err(|e| e.0)
                        });
                    let answer = match made {
                        Ok(comparison) => {
                            json!({"text":experiment::comparison_text(&comparison),"comparison":comparison})
                        }
                        Err(message) => json!({"invalid":message}),
                    };
                    upload.listings = Listings::Comparison(serde_json::to_string(&answer)?);
                }
                Sent::Saved => {
                    match serde_json::from_str::<openworker_observability::experiment::Report>(text)
                    {
                        Ok(report) => upload.listings = Listings::Saving(Box::new(report)),
                        Err(error) => {
                            uploads.remove(&piece.upload);
                            return Ok(
                                json!({"version":1,"invalid":format!("the report: {error}")}),
                            );
                        }
                    }
                }
                Sent::Variants => {
                    use openworker_observability::benchmark;
                    let made = serde_json::from_str::<benchmark::Input>(text)
                        .map_err(|error| format!("the variants: {error}"))
                        .and_then(|input| benchmark::benchmark(input).map_err(|e| e.0));
                    let answer = match made {
                        Ok(made) => json!({"text":benchmark::text(&made),"benchmark":made}),
                        Err(message) => json!({"invalid":message}),
                    };
                    upload.listings = Listings::Benchmark(serde_json::to_string(&answer)?);
                }
                Sent::Dataset => {
                    let answer = match openworker_observability::dataset::parse_with(
                        text,
                        &piece.checks,
                    ) {
                        Ok(dataset) => json!({"dataset":dataset}),
                        Err(problems) => {
                            json!({"text":openworker_observability::dataset::report(&problems),"problems":problems})
                        }
                    };
                    upload.listings = Listings::Dataset(serde_json::to_string(&answer)?);
                }
            }
        }
        Ok(json!({"version":1,"received":received}))
    }

    /// Gives what reading an uploaded dataset text came to: `{"dataset": ...}` with every
    /// case, or `{"problems": [...]}`. The answer is JSON text, given in pieces like a run
    /// record, because it can be larger than one message. After its last piece it is dropped.
    ///
    /// With `Sent::Trials` it gives the report made from an experiment's uploaded results,
    /// in the same way: `{"report": ..., "text": ...}` or `{"invalid": ...}`.
    pub(super) fn dataset_dispatch(&self, p: Value, sent: Sent) -> Result<Value> {
        let q: DatasetQuery = serde_json::from_value(p)?;
        ensure!(upload_name_ok(&q.upload), "Invalid upload name");
        let mut uploads = self.score_files.lock().unwrap();
        uploads.retain(|_, u| u.touched.elapsed() < UPLOAD_KEPT);
        let found =
            uploads
                .get_mut(&q.upload)
                .and_then(|upload| match (&mut upload.listings, sent) {
                    (Listings::Dataset(text), Sent::Dataset)
                    | (Listings::Report(text), Sent::Trials)
                    | (Listings::Comparison(text), Sent::Reports)
                    | (Listings::Benchmark(text), Sent::Variants) => {
                        Some((text, &mut upload.touched))
                    }
                    _ => None,
                });
        if found.is_none() && sent == Sent::Reports {
            return Ok(
                json!({"version":1,"invalid":"the comparison named by `upload` is not here: the last piece of the two reports never arrived, it was already fetched, or they were sent more than 10 minutes ago. Send the reports again"}),
            );
        }
        if found.is_none() && sent == Sent::Variants {
            return Ok(
                json!({"version":1,"invalid":"the benchmark named by `upload` is not here: the last piece of the reports never arrived, it was already fetched, or they were sent more than 10 minutes ago. Send the reports again"}),
            );
        }
        if found.is_none() && sent == Sent::Trials {
            return Ok(
                json!({"version":1,"invalid":"the report named by `upload` is not here: the last piece of its results never arrived, it was already fetched, or they were sent more than 10 minutes ago. Send the results again"}),
            );
        }
        let Some((text, touched)) = found else {
            return Ok(
                json!({"version":1,"invalid":"the dataset named by `upload` is not here: its last piece never arrived, it was already fetched, or it was sent more than 10 minutes ago. Send it again"}),
            );
        };
        ensure!(
            q.offset <= text.len() && text.is_char_boundary(q.offset),
            "Invalid dataset offset"
        );
        let mut end = (q.offset + CHUNK_BYTES).min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        *touched = Instant::now();
        let answer = json!({"version":1,"bytes":text.len(),"offset":q.offset,"next_offset":(end<text.len()).then_some(end),"chunk":&text[q.offset..end]});
        if end == text.len() {
            uploads.remove(&q.upload);
        }
        Ok(answer)
    }

    /// Saved experiment reports: save one that was uploaded (`eval-experiment-save`), list
    /// them (`eval-experiments`), read one by name (`eval-experiment`, fetched like a report
    /// with `eval-report`) and delete one (`eval-experiment-delete`). They live in the
    /// recording store, next to the scores, and are kept as long as scores are.
    ///
    /// What the caller cannot fix by itself is answered with `invalid` and a message.
    pub(super) async fn experiments_dispatch(&self, method: &str, p: Value) -> Result<Value> {
        use openworker_observability::experiment;
        let invalid = |message: &str| Ok(json!({"version":1,"invalid":message}));
        let Some(recorder) = self.recording.clone().filter(|r| r.options.evaluations) else {
            return invalid("saved experiment reports need the engine's recording with evaluation storage switched on (the `evaluations` recording option)");
        };
        let deployment = recorder.options.deployment.clone();
        let retention_days = recorder.options.evaluation_retention_days;
        let permit = self
            .recording_readers
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| anyhow::anyhow!("Recording readers closed"))?;
        let in_store = move |work: StoreWork| {
            let recorder = recorder.clone();
            async move {
                tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    let mut store = recorder.options.open()?;
                    work(&mut *store)
                })
                .await?
            }
        };
        match method {
            "observability/eval-experiment-save" => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Save {
                    upload: String,
                }
                let q: Save = serde_json::from_value(p)?;
                ensure!(upload_name_ok(&q.upload), "Invalid upload name");
                let report = {
                    let mut uploads = self.score_files.lock().unwrap();
                    match uploads.remove(&q.upload).map(|u| u.listings) {
                        Some(Listings::Saving(report)) => report,
                        _ => return invalid("the report named by `upload` is not here: its last piece never arrived, it was already saved, or it was sent more than 10 minutes ago. Send it again"),
                    }
                };
                let text = serde_json::to_string(&report)?;
                if text.len() > experiment::MAX_SAVED_REPORT_BYTES {
                    return invalid("the report is larger than 128 MiB. Run fewer cases or trials in one experiment");
                }
                let now = openworker_runtime::store::now_ms();
                let listed = experiment::listed(&report, now);
                let hashes: Vec<String> = experiment::sessions(&report)
                    .iter()
                    .map(|id| openworker_runtime::bundle::digest(id.as_bytes()))
                    .collect();
                let cutoff = now.saturating_sub(u64::from(retention_days) * 86_400_000);
                in_store(Box::new(move |store| {
                    store.prune_experiments(&deployment, cutoff, 100)?;
                    store.save_experiment(&deployment, &listed, &hashes, &text)?;
                    Ok(json!({"version":1,"saved":true,"listed":listed}))
                }))
                .await
            }
            "observability/eval-experiments" => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Before {
                    saved_ms: u64,
                    experiment: String,
                }
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct List {
                    #[serde(default)]
                    since_ms: u64,
                    #[serde(default)]
                    before: Option<Before>,
                    limit: u16,
                }
                let q: List = match serde_json::from_value(p) {
                    Ok(q) => q,
                    Err(e) => return invalid(&e.to_string()),
                };
                if !(1..=100).contains(&q.limit) {
                    return invalid("`limit` is 1 to 100");
                }
                let before = q.before.map(|b| (b.saved_ms, b.experiment));
                in_store(Box::new(move |store| {
                    // One more than asked says whether there is a next page.
                    let mut rows =
                        store.experiments(&deployment, q.since_ms, before, q.limit + 1)?;
                    let more = rows.len() > usize::from(q.limit);
                    rows.truncate(usize::from(q.limit));
                    let next = rows
                        .last()
                        .filter(|_| more)
                        .map(|l| json!({"saved_ms":l.saved_ms,"experiment":l.experiment}));
                    Ok(json!({"version":1,"experiments":rows,"next_before":next}))
                }))
                .await
            }
            "observability/eval-experiment" => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Get {
                    experiment: String,
                    upload: String,
                }
                let q: Get = serde_json::from_value(p)?;
                ensure!(upload_name_ok(&q.upload), "Invalid upload name");
                let name = q.experiment.clone();
                let found = in_store(Box::new(move |store| {
                    Ok(json!(store.experiment_report(&deployment, &name)?))
                }))
                .await?;
                let Some(text) = found.as_str() else {
                    return Ok(json!({"version":1,"found":false}));
                };
                let report: experiment::Report = serde_json::from_str(text)?;
                let answer =
                    json!({"text":experiment::summary(&report),"report":report}).to_string();
                let mut uploads = self.score_files.lock().unwrap();
                uploads.retain(|_, u| u.touched.elapsed() < UPLOAD_KEPT);
                if uploads.len() >= MAX_UPLOADS && !uploads.contains_key(&q.upload) {
                    return invalid(&format!("the engine is holding as many uploads as it can ({MAX_UPLOADS}), all of them in use. Wait for one of the calls that are running to finish, and try again"));
                }
                uploads.insert(
                    q.upload,
                    Upload {
                        listings: Listings::Report(answer),
                        touched: Instant::now(),
                    },
                );
                Ok(json!({"version":1,"found":true}))
            }
            "observability/eval-experiment-delete" => {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Delete {
                    experiment: String,
                }
                let q: Delete = serde_json::from_value(p)?;
                in_store(Box::new(move |store| {
                    Ok(json!({"version":1,"deleted":store.forget_experiment(&deployment, &q.experiment)?}))
                }))
                .await
            }
            _ => anyhow::bail!("Unknown experiments method"),
        }
    }

    /// What checks may read. Without an evidence policy the app has not opted into
    /// content: names, order, outcomes and cost only. It is given in `evals` or, as before,
    /// in `recording`.
    pub(super) fn evidence_policy(&self) -> Policy {
        self.config
            .evals
            .as_ref()
            .and_then(|e| e.evidence.as_ref())
            .or_else(|| {
                self.config
                    .recording
                    .as_ref()
                    .and_then(|r| r.evidence.as_ref())
            })
            .map_or(Policy::NO_CONTENT, |e| Policy {
                user_input: e.user_input,
                assistant_output: e.assistant_output,
                tool_arguments: e.tool_arguments,
                tool_results: e.tool_results,
            })
    }

    pub(super) async fn run_record(&self, sid: &str, tid: &str) -> Result<RunRecord> {
        let policy = self.evidence_policy();
        let mut turn = self.load_turn(sid, tid, None).await?;
        // A store that cannot list sub-agent runs says so; the builder labels the gap.
        let links = self.store.lock().unwrap().observation_children(sid, tid);
        let mut sub = SubRuns::default();
        if let Ok(links) = links {
            sub.listed = true;
            let mut seen = std::collections::BTreeSet::new();
            for link in links.into_iter().take(MAX_SUB_RUNS) {
                let child_turn = link.child_turn_id.filter(|turn| {
                    self.store
                        .lock()
                        .unwrap()
                        .has_turn(&link.child_session_id, turn)
                        .unwrap_or(false)
                });
                let Some(child_turn) = child_turn else {
                    sub.without_turn.push(link.agent_id);
                    continue;
                };
                if !seen.insert((link.child_session_id.clone(), child_turn.clone())) {
                    continue;
                }
                let mut child = self
                    .load_turn(&link.child_session_id, &child_turn, Some(link.agent_id))
                    .await?;
                // A sub-agent's record is not given sub-runs of its own.
                child.sub_runs.listed = true;
                sub.records.push(run_record::build(child, policy));
            }
        }
        turn.sub_runs = sub;
        let mut record = run_record::build(turn, policy);
        record.labels = self.turn_labels(sid, tid).into_iter().collect();
        record.stopped_by = self
            .store
            .lock()
            .unwrap()
            .turn_stop(sid, tid)
            .ok()
            .flatten();
        Ok(record)
    }

    /// One turn, as it will stay. The engine core reports a turn as finished first and closes
    /// the turn's own recorded step after its cleanup, and the recorder writes on its own
    /// thread. A record read in between has no wall time and changes once more, so a check
    /// that names its digest is refused. When that step is still missing, wait for it and
    /// read once more. The wait is bounded; after it the record is built from what is there.
    async fn load_turn(&self, sid: &str, tid: &str, agent_id: Option<String>) -> Result<TurnData> {
        let (turn, closing_step_missing) = self.read_turn(sid, tid, agent_id.clone()).await?;
        if !closing_step_missing {
            return Ok(turn);
        }
        self.settle(sid).await;
        Ok(self.read_turn(sid, tid, agent_id).await?.0)
    }

    /// The turn as the stores hold it now, and whether a finished turn's closing step has
    /// not reached the recording store yet.
    async fn read_turn(
        &self,
        sid: &str,
        tid: &str,
        agent_id: Option<String>,
    ) -> Result<(TurnData, bool)> {
        let (session, entries, entries_truncated, approvals, ended, earlier) = {
            let store = self.store.lock().unwrap();
            ensure!(
                store.has_turn(sid, tid)?,
                "Run record target turn unavailable"
            );
            let session = store.metadata(sid)?;
            let through = store.cursor(sid)?;
            let mut entries = Vec::new();
            let mut approvals: Vec<Approval> = Vec::new();
            let mut bytes = 0usize;
            let mut truncated = false;
            let mut observed: Option<openworker_runtime::store::TurnObservation> = None;
            let mut ended = false;
            let mut end_status: Option<String> = None;
            let mut after = 0;
            // Journal reads are bounded pages; walk them to the end of the session.
            'pages: while after < through {
                let page = store.events(sid, after)?;
                if page.is_empty() {
                    break;
                }
                for event in page {
                    after = event.event_id;
                    if event.turn_id.as_deref() != Some(tid) {
                        continue;
                    }
                    match event.kind.as_str() {
                        "execution_segment_started" => {
                            observed = serde_json::from_value(event.data["observation"].clone())
                                .ok()
                                .or(observed);
                        }
                        "turn_completed" | "turn_failed" | "turn_cancelled" => {
                            ended = true;
                            end_status = Some(
                                event.data["status"]
                                    .as_str()
                                    .map(str::to_owned)
                                    .unwrap_or_else(|| {
                                        event.kind.trim_start_matches("turn_").to_owned()
                                    }),
                            );
                        }
                        _ => {}
                    }
                    // The engine's own rule for what an approval entry means.
                    if let Some(decision) =
                        openworker_runtime::permissions::approval_decision(&event)
                    {
                        let decision: Approval =
                            serde_json::from_value(serde_json::to_value(decision)?)?;
                        if !approvals.iter().any(|a| {
                            a.interaction_id == decision.interaction_id
                                && a.origin == decision.origin
                                && a.verdict == decision.verdict
                        }) {
                            approvals.push(decision);
                        }
                    }
                    if !kept(&event.kind) {
                        continue;
                    }
                    bytes += serde_json::to_vec(&event.data)?.len();
                    if bytes > MAX_JOURNAL_BYTES {
                        truncated = true;
                        break 'pages;
                    }
                    entries.push(Entry {
                        id: event.event_id,
                        kind: event.kind,
                        data: event.data,
                    });
                }
            }
            let ended = observed.filter(|_| ended && !truncated);
            // An earlier turn: its request is in the journal's submissions, and its status
            // in its last entry.
            let earlier = if session.turn.as_ref().is_some_and(|t| t.id == tid) {
                None
            } else {
                Some((store.turn_request(sid, tid).ok().flatten(), end_status))
            };
            (session, entries, truncated, approvals, ended, earlier)
        };
        let current = session.turn.as_ref().filter(|t| t.id == tid);
        let (input, status) = match (current, earlier) {
            (Some(t), _) => (Input::Text(t.text.clone()), Some(t.status.clone())),
            (None, Some((Some(text), status))) => (Input::Text(text), status),
            (None, Some((None, status))) => (
                Input::Unavailable("The journal does not hold this turn's request text.".into()),
                status,
            ),
            (None, None) => (
                Input::Unavailable("The journal does not hold this turn's request text.".into()),
                None,
            ),
        };
        let mut closing_step_missing = false;
        let (steps, steps_truncated, summary) = match self.recording.clone() {
            None => (None, false, None),
            Some(recording) => {
                use openworker_observability::{
                    query::{Query, Scope, MAX_SUMMARY_STEPS},
                    summary,
                };
                let mut canonical = super::observability::canonical(&session, tid);
                // The session keeps a turn's closing state for its latest turn only. For an
                // earlier turn that has ended, the journal holds the same values.
                if let (None, Some(observed)) = (current, &ended) {
                    canonical.terminal = true;
                    canonical.expected_segments = Some(observed.segments);
                    canonical.first_started_ms = Some(observed.first_started_at_ms);
                    canonical.last_span_id = Some(
                        observed
                            .last_segment
                            .span
                            .iter()
                            .map(|b| format!("{b:02x}"))
                            .collect(),
                    );
                }
                let closing_step = canonical
                    .terminal
                    .then(|| canonical.last_span_id.clone())
                    .flatten();
                let read = Query {
                    deployment: recording.options.deployment.clone(),
                    scopes: vec![Scope {
                        session_hash: openworker_runtime::bundle::digest(sid.as_bytes()),
                        turn_hash: openworker_runtime::bundle::digest(tid.as_bytes()),
                    }],
                    after: 0,
                    through: None,
                    limit: MAX_SUMMARY_STEPS,
                };
                let permit = self
                    .recording_readers
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| anyhow::anyhow!("Recording readers busy"))?;
                let page = tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    recording.options.open()?.timeline(&read)
                })
                .await??;
                let summary = summary::build(&page, canonical);
                let truncated = page.next.is_some();
                closing_step_missing = !truncated
                    && closing_step
                        .is_some_and(|id| !page.steps.iter().any(|s| s.step.span_id == id));
                (
                    Some(page.steps.into_iter().map(|s| s.step).collect()),
                    truncated,
                    Some(summary),
                )
            }
        };
        let turn = TurnData {
            session_id: sid.into(),
            turn_id: tid.into(),
            agent_id,
            status,
            input,
            entries,
            entries_truncated,
            approvals: Some(approvals),
            steps,
            steps_truncated,
            summary,
            config: Some(Config {
                agent: session.coworker.clone(),
                model: session.model.clone(),
                bundle_digest: session.bundle_digest.clone(),
                tool_schema_digest: session.schema_digest.clone().unwrap_or_default(),
            }),
            sub_runs: SubRuns::default(),
        };
        Ok((turn, closing_step_missing))
    }
}
