//! Scoring one run: a list of checks in, one verdict out.
//!
//! Three kinds of check go into one list:
//! - a ready-made check on the run record, which the engine runs;
//! - a ready-made check on two listings of a folder, which the engine runs too. The listings
//!   are taken here, where the folder is, and sent with the checks;
//! - a check written as code, which runs here.
//!
//! The engine combines all of them into the verdict, so the rules and the pattern engine are
//! in one place for every SDK. The ready-made rules themselves are in
//! `openworker-observability`; this file only carries the list and the listings to them.
use crate::{Error, Result};
use openworker_observability::{
    file_scorers::{FileCheck, Files},
    run_record::{Part, RunRecord},
    scorers::{Check, Given, Item, ScoreOutcome, ScoredBy, Verdict},
};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

/// What a check written as code answers.
#[derive(Clone, Debug, PartialEq)]
pub struct Answer {
    pub outcome: ScoreOutcome,
    pub reason: String,
    /// IDs of the steps, replies or approvals in the record that show it. IDs that are not
    /// in the record are removed, and the result says so.
    pub evidence_ids: Vec<String>,
    pub value: Option<f64>,
}
impl Answer {
    fn new(outcome: ScoreOutcome, reason: impl Into<String>) -> Self {
        Self {
            outcome,
            reason: reason.into(),
            evidence_ids: vec![],
            value: None,
        }
    }
    pub fn pass(reason: impl Into<String>) -> Self {
        Self::new(ScoreOutcome::Pass, reason)
    }
    pub fn fail(reason: impl Into<String>) -> Self {
        Self::new(ScoreOutcome::Fail, reason)
    }
    /// The record does not hold what the check needs to decide.
    pub fn insufficient_evidence(reason: impl Into<String>) -> Self {
        Self::new(ScoreOutcome::InsufficientEvidence, reason)
    }
    pub fn evidence(mut self, ids: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.evidence_ids = ids.into_iter().map(Into::into).collect();
        self
    }
    pub fn value(mut self, value: f64) -> Self {
        self.value = Some(value);
        self
    }
}

type Failure = Box<dyn std::error::Error + Send + Sync>;
type Code =
    dyn Fn(&RunRecord, Option<&Files>) -> std::result::Result<Answer, Failure> + Send + Sync;
#[derive(Clone)]
enum Kind {
    Check(Check),
    File(FileCheck),
    Judge(openworker_observability::judge::Judge),
    Custom {
        criterion: String,
        needs: Vec<Part>,
        code: Arc<Code>,
        version: Option<String>,
    },
}
/// One check in a list.
#[derive(Clone)]
pub struct Scorer {
    kind: Kind,
    name: Option<String>,
    optional: bool,
}
impl Scorer {
    /// A ready-made check on the run record.
    pub fn check(check: Check) -> Self {
        Self::of(Kind::Check(check))
    }
    /// A ready-made check on the folder listings given to
    /// [`crate::recording::Observability::run_scorers`]. The engine makes it.
    pub fn file(check: FileCheck) -> Self {
        Self::of(Kind::File(check))
    }
    /// A ready-made check written as data, such as
    /// `json!({"type": "tool_not_called", "tool": "files.delete_directory"})`. The same data
    /// works in every SDK, so a list of checks can be kept in a file and shared. As in a
    /// dataset file, `name` names the result and `optional: true` reports it without
    /// counting it.
    pub fn parse(value: Value) -> Result<Self> {
        let invalid = |e: serde_json::Error| Error::InvalidInput(e.to_string());
        let mut value = value;
        let (name, optional) = match value.as_object_mut() {
            Some(fields) => {
                let name = match fields.remove("name") {
                    None => None,
                    Some(Value::String(name)) => Some(name),
                    Some(_) => {
                        return Err(Error::InvalidInput(
                            "a check's `name` must be a text".into(),
                        ))
                    }
                };
                let optional = match fields.remove("optional") {
                    None => false,
                    Some(Value::Bool(optional)) => optional,
                    Some(_) => {
                        return Err(Error::InvalidInput(
                            "a check's `optional` must be true or false".into(),
                        ))
                    }
                };
                (name, optional)
            }
            None => (None, false),
        };
        let mut scorer = if value["type"] == "judge" {
            if let Some(object) = value.as_object_mut() {
                object.remove("type");
            }
            Self::judge(serde_json::from_value(value).map_err(invalid)?)?
        } else {
            match value["type"].as_str() {
                Some(kind) if openworker_observability::file_scorers::is_file_check(kind) => {
                    Self::file(serde_json::from_value(value).map_err(invalid)?)
                }
                _ => Self::check(serde_json::from_value(value).map_err(invalid)?),
            }
        };
        if let Some(name) = name {
            scorer = scorer.named(name);
        }
        if optional {
            scorer = scorer.optional();
        }
        Ok(scorer)
    }
    /// A check answered by a model: the judge reads the user's message, the replies and,
    /// when asked, the tool calls, and says whether the run meets `judge.rule`. The engine
    /// calls the model named in the check, or the harness's judge model
    /// ([`crate::JudgeConfig`]), within its daily limits.
    ///
    /// A judge's score is an estimate. A judge that fails, times out or answers in a way
    /// that cannot be read twice is `error`, never `fail`. The run's evidence is sent to the
    /// judge model's provider.
    pub fn judge(judge: openworker_observability::judge::Judge) -> Result<Self> {
        openworker_observability::judge::validate(&judge).map_err(|e| Error::InvalidInput(e.0))?;
        Ok(Self::of(Kind::Judge(judge)))
    }
    /// A check written as code. It is given the record and, when there are any, the folder
    /// listings.
    ///
    /// `needs` names the parts of the record the check reads. When one of them is incomplete,
    /// a `pass` becomes `insufficient_evidence`: the code found nothing wrong, but it could
    /// not see everything. A `fail` stands, because something found is found.
    pub fn custom<F, E>(criterion: impl Into<String>, needs: &[Part], code: F) -> Self
    where
        F: Fn(&RunRecord, Option<&Files>) -> std::result::Result<Answer, E> + Send + Sync + 'static,
        E: Into<Failure>,
    {
        Self::of(Kind::Custom {
            criterion: criterion.into(),
            needs: needs.to_vec(),
            code: Arc::new(move |record, files| code(record, files).map_err(Into::into)),
            version: None,
        })
    }
    /// The ready-made checks of one dataset case (see [`crate::dataset`]), to put in the
    /// list for [`crate::recording::Observability::run_scorers`] next to your own.
    pub fn of_case(case: &crate::dataset::Case) -> Vec<Self> {
        case.checks
            .iter()
            .filter_map(|item| {
                let kind = match (&item.check, &item.file_check, &item.judge) {
                    (Some(check), _, _) => Kind::Check(check.clone()),
                    (_, Some(check), _) => Kind::File(check.clone()),
                    (_, _, Some(judge)) => Kind::Judge(judge.clone()),
                    _ => return None,
                };
                Some(Self {
                    kind,
                    name: item.name.clone(),
                    optional: item.optional,
                })
            })
            .collect()
    }
    /// As a check of a live rule: the data the engine runs, or `None` for a check written as
    /// code, which the app runs. A file check cannot be one: live turns have no listings.
    pub(crate) fn live_item(&self) -> Result<Option<Value>> {
        let item = match &self.kind {
            Kind::Check(check) => Item {
                check: Some(check.clone()),
                ..Item::default()
            },
            Kind::Judge(judge) => Item {
                judge: Some(judge.clone()),
                ..Item::default()
            },
            Kind::File(_) => {
                return Err(Error::InvalidInput(
                    "a file check needs folder listings from before the turn, which a live turn does not have".into(),
                ))
            }
            Kind::Custom { .. } => return Ok(None),
        };
        let item = Item {
            name: self.name.clone(),
            optional: self.optional,
            ..item
        };
        serde_json::to_value(item)
            .map(Some)
            .map_err(|e| Error::InvalidInput(e.to_string()))
    }
    /// The name of a check written as code.
    /// The check as a dataset file writes it. A check written as code has no such form.
    pub(crate) fn is_file_check(&self) -> bool {
        matches!(self.kind, Kind::File(_))
    }
    /// The name a message gives the check: the one it was given, or its type.
    pub(crate) fn label(&self) -> String {
        self.name.clone().unwrap_or_else(|| match &self.kind {
            Kind::Check(check) => kind_name(serde_json::to_value(check)),
            Kind::File(check) => kind_name(serde_json::to_value(check)),
            Kind::Judge(_) => "judge".into(),
            Kind::Custom { .. } => "custom".into(),
        })
    }
    pub(crate) fn dataset_value(&self) -> Result<Value> {
        let mut value = match &self.kind {
            Kind::Check(check) => serde_json::to_value(check),
            Kind::File(check) => serde_json::to_value(check),
            Kind::Judge(judge) => serde_json::to_value(judge).map(|mut v| {
                v["type"] = "judge".into();
                v
            }),
            Kind::Custom { .. } => {
                return Err(Error::InvalidInput(
                    "a check written as code has no form in a dataset file; name it there with a registered `type` instead".into(),
                ))
            }
        }
        .map_err(|e| Error::InvalidInput(e.to_string()))?;
        if let Some(name) = &self.name {
            value["name"] = name.clone().into();
        }
        if self.optional {
            value["optional"] = true.into();
        }
        Ok(value)
    }
    pub(crate) fn code_name(&self) -> String {
        match (&self.name, &self.kind) {
            (Some(name), _) => name.clone(),
            (None, Kind::Custom { criterion, .. }) => criterion.clone(),
            _ => String::new(),
        }
    }
    fn of(kind: Kind) -> Self {
        Self {
            kind,
            name: None,
            optional: false,
        }
    }
    /// Another name for the result. Two checks in one list cannot share a name.
    pub fn named(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }
    /// The result is reported, and does not count for the overall outcome.
    pub fn optional(mut self) -> Self {
        self.optional = true;
        self
    }
    /// The version of a check written as code, such as `"2"` or a commit. It is saved with
    /// each of its scores, so a change of the code shows in them; without it they say
    /// `unversioned`. 1 to 128 letters, digits, `_`, `-`, `.`, `/` or `:`. A ready-made
    /// check's version is the engine's, so this is refused for one.
    pub fn version(mut self, version: impl Into<String>) -> Result<Self> {
        let given = version.into();
        let fits = !given.is_empty()
            && given.len() <= 128
            && given.bytes().all(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/' | b':')
            });
        match &mut self.kind {
            Kind::Custom { version, .. } if fits => *version = Some(given),
            Kind::Custom { .. } => {
                return Err(Error::InvalidInput(
                    "a check's version is 1 to 128 letters, digits, `_`, `-`, `.`, `/` or `:`"
                        .into(),
                ))
            }
            _ => {
                return Err(Error::InvalidInput(
                    "only a check written as code has a version of its own".into(),
                ))
            }
        }
        Ok(self)
    }
}

/// How long one check written as code may take before its result is `error`.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// Listings up to this size, as JSON text, travel inside the scoring call. Larger ones are
/// sent first, in pieces of this size, so every message stays far below the 1 MiB limit.
const FILES_PIECE_BYTES: usize = 256 * 1024;

impl crate::recording::Observability {
    /// Runs the checks on one run and returns one verdict.
    ///
    /// `record` comes from [`Self::run_record`]. `files` are two listings of a folder, one
    /// taken before the run and one after (see [`crate::file_scorers::snapshot`]); without them a
    /// file check answers `insufficient_evidence`. The listings are sent to the engine, in
    /// pieces when they are large; together they may be 16 MiB of JSON at most.
    ///
    /// A check written as code that returns an error, panics, or does not answer within
    /// `timeout` (default 30 seconds) gives an `error` result; the others still run. Its
    /// thread is not stopped when the time is up, so it should not wait forever.
    ///
    /// Fails with `InvalidInput` when a check is written wrongly, and with `Remote` when the
    /// record is not the turn's current record.
    pub async fn run_scorers(
        &self,
        record: &RunRecord,
        files: Option<&Files>,
        scorers: &[Scorer],
        timeout: Option<Duration>,
    ) -> Result<Verdict> {
        let timeout = timeout.unwrap_or(DEFAULT_TIMEOUT);
        // Code runs on another thread so that it can be given up on; it needs its own copy.
        let shared = scorers
            .iter()
            .any(|s| matches!(s.kind, Kind::Custom { .. }))
            .then(|| (Arc::new(record.clone()), Arc::new(files.cloned())));
        let mut items = Vec::with_capacity(scorers.len());
        for scorer in scorers {
            let item = match &scorer.kind {
                Kind::Check(check) => Item {
                    check: Some(check.clone()),
                    name: scorer.name.clone(),
                    ..Item::default()
                },
                Kind::File(check) => Item {
                    file_check: Some(check.clone()),
                    name: scorer.name.clone(),
                    ..Item::default()
                },
                Kind::Judge(judge) => Item {
                    judge: Some(judge.clone()),
                    name: scorer.name.clone(),
                    ..Item::default()
                },
                Kind::Custom {
                    criterion,
                    needs,
                    code,
                    version,
                } => {
                    let (record, files) = shared.clone().expect("copied above");
                    let code = code.clone();
                    let ran = tokio::time::timeout(
                        timeout,
                        tokio::task::spawn_blocking(move || code(&record, files.as_ref().as_ref())),
                    )
                    .await;
                    let answer = match ran {
                        Ok(Ok(Ok(answer))) => answer,
                        Ok(Ok(Err(error))) => failed(&error.to_string()),
                        Ok(Err(_)) => failed("it panicked"),
                        Err(_) => failed(&format!(
                            "it did not answer within {} ms",
                            timeout.as_millis()
                        )),
                    };
                    Item {
                        result: Some(Given {
                            criterion: scorer.name.clone().unwrap_or_else(|| criterion.clone()),
                            scored_by: ScoredBy::Rule,
                            outcome: answer.outcome,
                            reason: answer.reason,
                            evidence_ids: answer.evidence_ids,
                            value: answer.value.filter(|v| v.is_finite()),
                            settings: None,
                            needs: needs.clone(),
                            kind: Some("custom".into()),
                            version: version.clone(),
                        }),
                        ..Item::default()
                    }
                }
            };
            items.push(Item {
                optional: scorer.optional,
                ..item
            });
        }
        let mut call = json!({
            "session_id": record.session_id, "turn_id": record.turn_id, "items": items,
            "record_digest": record.digest,
        });
        // A conversation read as one run is scored as one again.
        if let Some(from) = &record.from_turn_id {
            call["from_turn_id"] = json!(from);
        }
        if let Some(files) = files {
            let text = serde_json::to_string(files)
                .map_err(|e| Error::InvalidInput(format!("files: {e}")))?;
            if text.len() <= FILES_PIECE_BYTES {
                call["files"] = serde_json::to_value(files)
                    .map_err(|e| Error::InvalidInput(format!("files: {e}")))?;
            } else {
                call["files_upload"] = json!(self.send_files(&text).await?);
            }
        }
        let answer = self.client.request("observability/score", call).await?;
        if let Some(message) = answer["invalid"].as_str() {
            return Err(Error::InvalidInput(message.to_owned()));
        }
        if answer["changed"] == true {
            return Err(Error::Remote(
                "The run record is not the turn's current record: the turn went on after it was read, or the record was altered. Read it again and score that.".into(),
            ));
        }
        let verdict: Verdict = serde_json::from_value(answer["verdict"].clone())
            .map_err(|e| Error::Remote(format!("Malformed verdict: {e}")))?;
        if verdict.record_digest != record.digest {
            return Err(Error::Remote(
                "The verdict is for another run record".into(),
            ));
        }
        Ok(verdict)
    }

    /// Sends listings that are too large for one message, piece by piece, and returns the
    /// name the scoring call refers to them by.
    async fn send_files(&self, text: &str) -> Result<String> {
        self.send_pieces("observability/score-files", "files", text)
            .await
    }

    /// Sends a text that may be larger than one message, piece by piece, under a new name,
    /// and returns the name.
    pub(crate) async fn send_pieces(
        &self,
        method: &str,
        prefix: &str,
        text: &str,
    ) -> Result<String> {
        static SENT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let upload = format!(
            "{prefix}-{}-{now:x}-{}",
            std::process::id(),
            SENT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let whole = openworker_observability::file_scorers::fingerprint(&mut text.as_bytes())
            .map_err(|e| Error::InvalidInput(format!("files: {e}")))?;
        let (mut start, mut index) = (0, 0);
        while start < text.len() {
            let mut end = (start + FILES_PIECE_BYTES).min(text.len());
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            let answer = self
                .client
                .request(
                    method,
                    json!({
                        "upload": upload, "index": index, "chunk": &text[start..end],
                        "last": end == text.len(),
                        "sha256": (end == text.len()).then_some(&whole),
                    }),
                )
                .await?;
            if let Some(message) = answer["invalid"].as_str() {
                return Err(Error::InvalidInput(message.to_owned()));
            }
            start = end;
            index += 1;
        }
        Ok(upload)
    }
}
fn failed(why: &str) -> Answer {
    Answer::new(ScoreOutcome::Error, format!("The scorer failed: {why}"))
}

fn kind_name(value: serde_json::Result<Value>) -> String {
    value
        .ok()
        .and_then(|v| v["type"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "check".into())
}
