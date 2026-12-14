//! `harness.evals()`: one place to start testing an agent. Every method here is a short way
//! to an [`Observability`](crate::recording::Observability) method or a helper; the rules
//! stay in the engine.
//!
//! ```ignore
//! use openworker_sdk::scoring::Scorer;
//! use openworker_sdk::scorers::Check;
//! let session = harness.session("organizer", &dir).await?;
//! let scored = harness
//!     .evals()
//!     .send_and_score(&session, "Sort my downloads", &[Scorer::check(Check::Finished {})], None)
//!     .await?;
//! println!("{:?}: {}", scored.verdict.outcome, scored.verdict.results[0].reason);
//! ```
use crate::{
    agents::{Harness, RunResult, Session},
    dataset::Loaded,
    evals::{Benchmark, Comparison, Options, Price, Ran, Report, Trial, Variant},
    evaluate::EvalRule,
    scoring::Scorer,
    Error, Result,
};
use openworker_observability::{
    file_scorers::{self, FileSnapshot, Files, SnapshotOptions},
    run_record::RunRecord,
    scorers::Verdict,
};
use std::{collections::BTreeMap, future::Future, path::Path, time::Duration};

/// What [`Evals::send_and_score`] answers.
#[derive(Clone, Debug)]
pub struct Scored {
    pub verdict: Verdict,
    /// The run's result, as `session.send(..).result()` gave it.
    pub result: RunResult,
    /// The run record the checks were made on.
    pub record: RunRecord,
}

/// The folder a turn worked in, for file checks: its listing from before the turn, and the
/// folder itself, listed again when the turn is scored.
pub struct Folder<'a> {
    pub dir: &'a Path,
    pub before: FileSnapshot,
    pub options: SnapshotOptions,
}

/// See [`Harness::evals`].
pub struct Evals<'a> {
    harness: &'a Harness,
}

impl Harness {
    /// Where to start testing an agent: send a message and score it, score a turn that ran,
    /// read a dataset, run it, benchmark setups, compare reports, and score turns as they end.
    pub fn evals(&self) -> Evals<'_> {
        Evals { harness: self }
    }
}

impl Evals<'_> {
    /// Sends one message to a session, waits for the agent to finish, and scores the turn.
    ///
    /// With `dir`, the folder is listed before the message is sent and again after, so file
    /// checks can be made; a file check without `dir` is refused before anything is sent.
    /// Costs what the turn costs, plus a judge's model call for each judge check.
    pub async fn send_and_score(
        &self,
        session: &Session,
        message: &str,
        checks: &[Scorer],
        dir: Option<&Path>,
    ) -> Result<Scored> {
        if message.trim().is_empty() {
            return Err(Error::InvalidInput(
                "send_and_score needs a message to send".into(),
            ));
        }
        need_checks(checks, dir.is_some(), "send_and_score")?;
        let before = match dir {
            Some(dir) => Some(self.snapshot(dir, &SnapshotOptions::default()).await?),
            None => None,
        };
        let result = session.send(message).await?.result().await?;
        let turn_id = result.turn_id.clone().ok_or_else(|| {
            Error::Remote("The engine did not say which turn ran; update the engine".into())
        })?;
        let ran = Ran {
            session_id: session.id().to_owned(),
            turn_id,
            from_turn_id: None,
        };
        let folder = dir.zip(before).map(|(dir, before)| Folder {
            dir,
            before,
            options: SnapshotOptions::default(),
        });
        let (verdict, record) = self.score_with(&ran, checks, folder, None).await?;
        Ok(Scored {
            verdict,
            result,
            record,
        })
    }

    /// Scores a turn that already ran; with `from_turn_id`, the turns from that one to
    /// `turn_id` as one conversation. For file checks, list the folder before the turn with
    /// [`snapshot`](Self::snapshot) and give it with the folder in `folder`.
    pub async fn score(
        &self,
        turn: &Ran,
        checks: &[Scorer],
        folder: Option<Folder<'_>>,
        timeout: Option<Duration>,
    ) -> Result<(Verdict, RunRecord)> {
        need_checks(checks, folder.is_some(), "score")?;
        self.score_with(turn, checks, folder, timeout).await
    }

    /// Lists a folder, for [`score`](Self::score) and for checks of your own.
    pub async fn snapshot(&self, dir: &Path, options: &SnapshotOptions) -> Result<FileSnapshot> {
        let (dir, options) = (dir.to_path_buf(), options.clone());
        tokio::task::spawn_blocking(move || file_scorers::snapshot(&dir, &options))
            .await
            .map_err(|_| Error::Remote("Listing the folder stopped unexpectedly".into()))?
            .map_err(|e| Error::InvalidInput(e.0))
    }
    /// Reads a dataset file (JSONL, one case per line). Same as [`crate::dataset::load`].
    pub fn load(&self, path: impl AsRef<Path>) -> Result<Loaded> {
        crate::dataset::load(path)
    }
    /// Runs every case of a dataset and scores it into one report. Same as
    /// `observability().run_evals`.
    pub async fn run<F, Fut, E>(&self, loaded: &Loaded, options: &Options, run: F) -> Result<Report>
    where
        F: FnMut(Trial) -> Fut,
        Fut: Future<Output = std::result::Result<Ran, E>>,
        E: std::fmt::Display,
    {
        self.harness
            .observability()
            .run_evals(loaded, options, run)
            .await
    }
    /// Runs the same cases once per variant and sets them side by side. Same as
    /// `observability().run_benchmark`.
    pub async fn benchmark<V, F, Fut, E>(
        &self,
        loaded: &Loaded,
        options: &Options,
        variants: &[Variant<V>],
        prices: &BTreeMap<String, Price>,
        run: F,
    ) -> Result<(Vec<(String, Report)>, Benchmark)>
    where
        V: Clone,
        F: FnMut(Trial, V) -> Fut,
        Fut: Future<Output = std::result::Result<Ran, E>>,
        E: std::fmt::Display,
    {
        self.harness
            .observability()
            .run_benchmark(loaded, options, variants, prices, run)
            .await
    }
    /// What changed between two reports of the same dataset. Same as [`crate::evals::compare`].
    pub fn compare(&self, before: &Report, after: &Report) -> Result<Comparison> {
        crate::evals::compare(before, after)
    }
    /// Waits until live checks have no work left, at most `timeout` (at most an hour): no turn waiting to be
    /// scored, none being scored, and every turn handed to your checks written as code
    /// reported on. Call it before shutting down, after the last turn and after ending the
    /// last conversation: checks still running when the engine stops are lost.
    ///
    /// Returns where the checks stand; `idle` is false when the time ran out. Turns that
    /// end while it waits are waited for too. Idle means the same answer twice, 100 ms
    /// apart, so a turn that has just ended is seen first.
    pub async fn idle(&self, timeout: Duration) -> Result<crate::recording::LiveChecks> {
        let observability = self.harness.observability();
        // A wait longer than an hour is an hour, as in the TypeScript SDK (and no overflow).
        let until = tokio::time::Instant::now() + timeout.min(Duration::from_secs(3600));
        let mut quiet = 0;
        loop {
            let status = observability.evals_status().await?;
            quiet = if status.idle { quiet + 1 } else { 0 };
            if quiet >= 2 || tokio::time::Instant::now() >= until {
                return Ok(status);
            }
            tokio::time::sleep(Duration::from_millis(100).min(until - tokio::time::Instant::now()))
                .await;
        }
    }
    /// Scores an agent's turns as they end, with the rules given. Same as `harness.evaluate`.
    pub async fn watch(
        &self,
        agent: &str,
        rules: impl IntoIterator<Item = EvalRule>,
    ) -> Result<()> {
        self.harness.evaluate(agent, rules).await
    }

    async fn score_with(
        &self,
        turn: &Ran,
        checks: &[Scorer],
        folder: Option<Folder<'_>>,
        timeout: Option<Duration>,
    ) -> Result<(Verdict, RunRecord)> {
        let observability = self.harness.observability();
        // Recorded steps are written in the background; the record is read after them.
        observability.flush(5000).await?;
        let record = match &turn.from_turn_id {
            Some(from) if *from != turn.turn_id => {
                observability
                    .conversation_record(&turn.session_id, from, &turn.turn_id)
                    .await?
            }
            _ => {
                observability
                    .run_record(crate::recording::TraceQuery::turn(
                        &turn.session_id,
                        &turn.turn_id,
                    ))
                    .await?
            }
        };
        let files = match folder {
            Some(folder) => Some(Files {
                after: self.snapshot(folder.dir, &folder.options).await?,
                before: folder.before,
            }),
            None => None,
        };
        let verdict = observability
            .run_scorers(&record, files.as_ref(), checks, timeout)
            .await?;
        Ok((verdict, record))
    }
}

fn need_checks(checks: &[Scorer], have_folder: bool, name: &str) -> Result<()> {
    if checks.is_empty() {
        return Err(Error::InvalidInput(format!(
            "{name} needs at least one check, such as Check::Finished"
        )));
    }
    let on_files: Vec<String> = checks
        .iter()
        .filter(|c| c.is_file_check())
        .map(Scorer::label)
        .collect();
    if !on_files.is_empty() && !have_folder {
        return Err(Error::InvalidInput(format!(
            "{} {}: give the folder the agent works in, so it is listed before the turn and after",
            on_files.join(", "),
            if on_files.len() == 1 {
                "is a file check"
            } else {
                "are file checks"
            }
        )));
    }
    Ok(())
}
