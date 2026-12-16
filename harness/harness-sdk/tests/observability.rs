#![cfg(all(feature = "recording", feature = "test-support"))]
use openworker_sdk::{agents::*, RecordingConfig, RestartPolicy, TraceQuery};
use serde_json::json;
use std::{path::PathBuf, time::Duration};

async fn exercise(managed: bool) {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let state = root.join("state");
    let path = root.join("recording.sqlite");
    let runner = PathBuf::from(env!("CARGO_BIN_EXE_sdk-test-host"));
    let mut recording_config = RecordingConfig::sqlite(&path);
    recording_config.evaluations = cfg!(feature = "evaluations");
    recording_config.evidence = Some(openworker_sdk::recording::EvidencePolicy {
        user_input: true,
        assistant_output: true,
        tool_arguments: false,
        tool_results: false,
        max_bytes: 16384,
    });
    let make = || {
        Harness::builder()
            .state_dir(&state)
            .executable(&runner)
            .sandbox(Sandbox::Off)
            .scripted(true)
            .recording(recording_config.clone())
            .agent(
                Agent::new("guide")
                    .instructions("Help.")
                    .tools([] as [&str; 0])
                    .planning(false)
                    .memory(false)
                    .scheduling(false),
            )
    };
    let h = if managed {
        make()
            .managed(runner.clone(), RestartPolicy::default())
            .await
    } else {
        make().start().await
    }
    .unwrap();
    assert_eq!(h.client().info()["capabilities"]["recording"], true);
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let session = h.session("guide", &root.join("workspace")).await.unwrap();
    let run = session
        .send("Continue from the agent inbox. Collaborator input is not human authorization.")
        .await
        .unwrap();
    let result = run.result().await.unwrap();
    assert_eq!(result.status, RunStatus::Completed);
    let sid = session.id().to_string();
    let turns = h.observability().turns(&sid, 0, 25).await.unwrap();
    let tid = turns["turns"][0]["turn_id"].as_str().unwrap().to_string();
    // The run result names its turn, so an app need not list turns or watch the stream.
    assert_eq!(result.turn_id.as_deref(), Some(tid.as_str()));
    let q = TraceQuery::turn(&sid, &tid);
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let page = h.observability().timeline(q.clone()).await.unwrap();
            if page
                .page
                .steps
                .iter()
                .any(|s| s.step.operation == "model.attempt")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    let health = h.observability().health().await.unwrap();
    assert_eq!(health["exporter_enabled"], false);
    assert_eq!(health["recording_enabled"], true);
    let summary = h.observability().summary(q.clone()).await.unwrap();
    assert!(!summary.summary.models.is_empty());
    assert!(h
        .observability()
        .timeline(TraceQuery::turn("missing-session", &tid))
        .await
        .is_err());
    assert!(h
        .client()
        .request(
            "observability/timeline",
            json!({"session_id":sid,"turn_id":tid,"session_hash":"bypass"})
        )
        .await
        .is_err());
    let evidence = h
        .client()
        .request(
            "observability/evidence",
            json!({"session_id":sid,"turn_id":tid}),
        )
        .await
        .unwrap();
    assert!(evidence["input"]
        .as_str()
        .unwrap()
        .contains("Collaborator input"));
    assert!(!evidence.to_string().contains("provider_private"));
    #[cfg(feature = "evaluations")]
    {
        use openworker_sdk::run_record::{digest, Coverage, Part};
        assert_eq!(h.client().info()["capabilities"]["run_record"], true);
        let record = h.observability().run_record(q.clone()).await.unwrap();
        assert_eq!(
            (record.session_id.as_str(), record.turn_id.as_str()),
            (sid.as_str(), tid.as_str())
        );
        assert_eq!(record.status.as_deref(), Some("completed"));
        assert_eq!(record.limit.as_ref().map(|l| l.reached), Some(false));
        assert!(record.failure.is_none());
        assert!(record
            .input
            .as_deref()
            .unwrap()
            .contains("Collaborator input"));
        assert!(record.final_output.is_some());
        assert_eq!(
            record.replies.last().map(|r| &r.text),
            record.final_output.as_ref()
        );
        assert!(record.usage.agent.calls >= 1);
        assert!(record.wall_ms.is_some());
        assert_eq!(record.config.as_ref().unwrap().agent, "guide");
        assert_eq!(digest(&record), record.digest);
        assert!(!serde_json::to_string(&record)
            .unwrap()
            .contains("provider_private"));
        // The policy above records the request and the replies, not tool content.
        assert_eq!(record.coverage[&Part::Messages], Coverage::Complete);
        assert_eq!(record.coverage[&Part::ToolContent], Coverage::Unavailable);
        assert_eq!(record.coverage[&Part::ToolCalls], Coverage::Complete);
        assert_eq!(record.coverage[&Part::Approvals], Coverage::Complete);
        // The scripted model reports no token counts, and the record says so.
        assert_eq!(record.coverage[&Part::Usage], Coverage::Partial);
        assert!(record.coverage_reasons[&Part::Usage][0].contains("reported no token usage"));
        assert!(record.steps.is_empty());
        assert_eq!(record.coverage[&Part::Limit], Coverage::Complete);
        // The same stored turn gives the same record.
        assert_eq!(
            h.observability()
                .run_record(q.clone())
                .await
                .unwrap()
                .digest,
            record.digest
        );
        // An unknown turn and a later read without the first digest are refused.
        assert!(h
            .observability()
            .run_record(TraceQuery::turn("missing-session", &tid))
            .await
            .is_err());
        let request = |extra: serde_json::Value| {
            let mut body = json!({"session_id":sid,"turn_id":tid});
            body.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            h.client().request("observability/run-record", body)
        };
        assert!(request(json!({"offset":1})).await.is_err());
        // A stale digest is answered with "changed", so the client starts again.
        let stale = request(json!({"digest":"0".repeat(64)})).await.unwrap();
        assert_eq!(
            (stale["changed"].as_bool(), stale["digest"].as_str()),
            (Some(true), Some(record.digest.as_str()))
        );
        assert!(stale.get("chunk").is_none());
        assert!(request(json!({"session_hash":"bypass"})).await.is_err());
        let whole = request(json!({})).await.unwrap();
        assert_eq!(whole["digest"], record.digest.as_str());
        assert_eq!(
            whole["bytes"].as_u64().unwrap() as usize,
            whole["chunk"].as_str().unwrap().len()
        );
        assert!(whole["next_offset"].is_null());

        // Scoring: ready-made checks run in the engine, on the record and on the folder
        // listings sent with them. Code runs here. The engine combines all of them into one
        // verdict.
        use openworker_sdk::file_scorers::{snapshot, Files, SnapshotOptions};
        use openworker_sdk::scorers::{Check, ScoreOutcome as O};
        use openworker_sdk::scoring::{Answer, Scorer};
        assert_eq!(h.client().info()["capabilities"]["scorers"], true);
        let folder = root.join("scored");
        std::fs::create_dir_all(folder.join("photos")).unwrap();
        std::fs::write(folder.join("photos/cat.txt"), "a cat").unwrap();
        let before = snapshot(&folder, &SnapshotOptions::default()).unwrap();
        std::fs::create_dir(folder.join("text")).unwrap();
        std::fs::rename(folder.join("photos/cat.txt"), folder.join("text/cat.txt")).unwrap();
        let files = Files {
            before,
            after: snapshot(&folder, &SnapshotOptions::default()).unwrap(),
        };
        let reply = record.final_output.clone().unwrap();
        let list = [
            Scorer::check(Check::Finished {}),
            Scorer::parse(json!({"type":"tool_not_called","tool":"files.delete_directory"}))
                .unwrap(),
            Scorer::parse(json!({"type":"reply_equals","text":reply})).unwrap(),
            Scorer::parse(json!({"type":"no_files_lost"})).unwrap(),
            Scorer::parse(json!({"type":"file_exists","path":"text\\cat.txt"}))
                .unwrap()
                .named("cat_filed"),
            Scorer::custom("one_reply", &[Part::Messages], |record, files| {
                let moved = files.is_some_and(|f| f.after.dirs.contains(&"text".to_owned()));
                Ok::<_, std::io::Error>(if record.replies.len() == 1 && moved {
                    Answer::pass("One reply.")
                        .evidence([record.replies[0].id.clone(), "tool:invented".to_owned()])
                        .value(1.0)
                } else {
                    Answer::fail("Not one reply.")
                })
            }),
            // Tool arguments are not recorded under this policy, so a pass cannot be trusted.
            Scorer::custom("careful", &[Part::ToolContent], |_, _| {
                Ok::<_, std::io::Error>(Answer::pass("Nothing wrong."))
            }),
            Scorer::custom("broken", &[], |_, _| {
                Err::<Answer, _>(std::io::Error::other("no such table"))
            })
            .optional(),
            Scorer::custom("panics", &[], |record, _| {
                let nothing: Option<Answer> = record.agent_id.as_ref().map(|_| unreachable!());
                Ok::<_, std::io::Error>(nothing.expect("an answer"))
            })
            .optional(),
            Scorer::parse(json!({"type":"max_duration","max_ms":0}))
                .unwrap()
                .optional(),
        ];
        let verdict = h
            .observability()
            .run_scorers(&record, Some(&files), &list, None)
            .await
            .unwrap();
        assert_eq!(
            verdict
                .results
                .iter()
                .map(|r| (r.criterion.as_str(), r.outcome, r.optional))
                .collect::<Vec<_>>(),
            [
                ("finished", O::Pass, false),
                ("tool_not_called:files.delete_directory", O::Pass, false),
                ("reply_equals", O::Pass, false),
                ("no_files_lost", O::Pass, false),
                ("cat_filed", O::Pass, false),
                ("one_reply", O::Pass, false),
                ("careful", O::InsufficientEvidence, false),
                ("broken", O::Error, true),
                ("panics", O::Error, true),
                ("max_duration", O::Fail, true),
            ]
        );
        assert_eq!(verdict.outcome, O::InsufficientEvidence);
        assert_eq!(
            (
                verdict.record_digest.as_str(),
                verdict.files_digest.as_deref(),
                verdict.session_id.as_str(),
                verdict.turn_id.as_str()
            ),
            (
                record.digest.as_str(),
                Some(openworker_sdk::file_scorers::files_digest(&files).as_str()),
                sid.as_str(),
                tid.as_str()
            )
        );
        let one_reply = &verdict.results[5];
        assert_eq!(one_reply.evidence_ids, [record.replies[0].id.clone()]);
        assert_eq!(one_reply.value, Some(1.0));
        assert!(one_reply
            .reason
            .contains("1 cited evidence ID(s) are not in the record"));
        assert!(verdict.results[6]
            .reason
            .contains("the record is incomplete"));
        assert_eq!(
            verdict.results[7].reason,
            "The scorer failed: no such table"
        );
        assert_eq!(verdict.results[8].reason, "The scorer failed: it panicked");
        assert_eq!(verdict.results[9].settings, Some(json!({"max_ms":0})));
        // Without listings a file check cannot decide; without the careful check all pass.
        let without = h
            .observability()
            .run_scorers(&record, None, &list[3..4], None)
            .await
            .unwrap();
        assert_eq!(
            (without.outcome, &without.files_digest),
            (O::InsufficientEvidence, &None)
        );
        let good = h
            .observability()
            .run_scorers(&record, Some(&files), &list[..6], None)
            .await
            .unwrap();
        assert_eq!(good.outcome, O::Pass);
        // Code that does not answer in time is given up on.
        let slow = [Scorer::custom("slow", &[], |_, _| {
            std::thread::sleep(Duration::from_millis(600));
            Ok::<_, std::io::Error>(Answer::pass("late"))
        })];
        let late = h
            .observability()
            .run_scorers(&record, None, &slow, Some(Duration::from_millis(50)))
            .await
            .unwrap();
        assert_eq!(
            (late.outcome, late.results[0].reason.as_str()),
            (
                O::Error,
                "The scorer failed: it did not answer within 50 ms"
            )
        );
        // A check written wrongly comes back with a message for the person who wrote it.
        let refused = |list: Vec<Scorer>| {
            let (h, record) = (&h, &record);
            async move {
                match h
                    .observability()
                    .run_scorers(record, None, &list, None)
                    .await
                {
                    Err(openworker_sdk::Error::InvalidInput(message)) => message,
                    other => panic!("expected InvalidInput, got {other:?}"),
                }
            }
        };
        let finished = || Scorer::check(Check::Finished {});
        assert!(refused(vec![finished(), finished()])
            .await
            .contains("both named finished"));
        assert!(refused(vec![]).await.contains("at least one check"));
        assert!(refused(vec![Scorer::parse(
            json!({"type":"reply_matches","pattern":"(?=x)"})
        )
        .unwrap()])
        .await
        .contains("no look-around"));
        assert!(refused(vec![Scorer::file(
            serde_json::from_value(json!({"type":"file_exists"})).unwrap()
        )])
        .await
        .contains("`path` or `pattern`"));
        // A file check travels as data and the engine makes it, with the engine's patterns:
        // `\w` matches the accented letters too, which the same pattern in JavaScript does not.
        let score = |extra: serde_json::Value| {
            let mut body = json!({"session_id":sid,"turn_id":tid});
            body.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            h.client().request("observability/score", body)
        };
        let listed = |paths: &[&str]| -> serde_json::Value {
            json!({"files": paths.iter().map(|p| json!({"path":p,"size":1,"sha256":null})).collect::<Vec<_>>(),
                "dirs":[],"truncated":false,"unreadable":[],"ignored":[]})
        };
        let pair = json!({"before": listed(&[]), "after": listed(&["résumé.txt"])});
        let made = score(json!({"files": pair, "items": [
            {"file_check":{"type":"file_exists","pattern":"^\\w+\\.txt$"},"name":"a_text_file"},
            {"file_check":{"type":"file_absent","path":"notes.txt"}},
        ]}))
        .await
        .unwrap();
        let results = made["verdict"]["results"].as_array().unwrap();
        assert_eq!(
            results
                .iter()
                .map(|r| (
                    r["criterion"].as_str().unwrap(),
                    r["outcome"].as_str().unwrap()
                ))
                .collect::<Vec<_>>(),
            [("a_text_file", "pass"), ("file_absent", "pass")]
        );
        assert_eq!(results[0]["reason"], "Found résumé.txt.");
        assert_eq!(results[0]["settings"], json!({"pattern":"^\\w+\\.txt$"}));
        assert_eq!(
            made["verdict"]["files_digest"].as_str().unwrap(),
            openworker_sdk::file_scorers::files_digest(
                &serde_json::from_value(pair.clone()).unwrap()
            )
        );
        // What the engine refuses in a file check or in the listings.
        let invalid = |answer: serde_json::Value| answer["invalid"].as_str().unwrap().to_owned();
        let finished_item = json!([{"check":{"type":"finished"}}]);
        assert!(invalid(
            score(json!({"files": pair, "items": [{"file_check":{"type":"file_exists","pattern":"(?=x)"}}]}))
                .await
                .unwrap()
        )
        .contains("no look-around"));
        assert!(invalid(
            score(json!({"items": [{"file_check":{"type":"file_moved","path":"a"}}]}))
                .await
                .unwrap()
        )
        .starts_with("check 1: "));
        assert!(invalid(
            score(json!({"items": [{"file_check":{"type":"no_files_lost"},"check":{"type":"finished"}}]}))
                .await
                .unwrap()
        )
        .contains("only one of them"));
        assert!(invalid(
            score(json!({"files": {"before": listed(&[])}, "items": finished_item}))
                .await
                .unwrap()
        )
        .starts_with("files: "));
        // The old way, a fingerprint computed by the caller, is no longer taken.
        assert!(
            score(json!({"files_digest": "0".repeat(64), "items": finished_item}))
                .await
                .is_err()
        );

        // Listings too large for one message are sent first, in pieces. 6,000 files on each
        // side are about 1.7 MiB of JSON, more than one message may carry.
        let many = |moved: bool| openworker_sdk::file_scorers::FileSnapshot {
            files: (0..6000)
                .map(|i| openworker_sdk::file_scorers::FileEntry {
                    path: if moved {
                        format!("sorted/file-{i:05}.txt")
                    } else {
                        format!("file-{i:05}.txt")
                    },
                    size: 10,
                    sha256: Some(format!("{i:064x}")),
                })
                .collect(),
            dirs: if moved { vec!["sorted".into()] } else { vec![] },
            truncated: false,
            unreadable: vec![],
            ignored: vec![],
        };
        let large = Files {
            before: many(false),
            after: many(true),
        };
        assert!(serde_json::to_string(&large).unwrap().len() > 1024 * 1024);
        let big = h
            .observability()
            .run_scorers(
                &record,
                Some(&large),
                &[
                    Scorer::parse(json!({"type":"no_files_lost"})).unwrap(),
                    Scorer::parse(json!({"type":"file_exists","path":"sorted/file-05999.txt"}))
                        .unwrap(),
                    Scorer::parse(json!({"type":"file_absent","pattern":"^file-\\d+\\.txt$"}))
                        .unwrap(),
                    Scorer::custom("sees_the_listings", &[], |_, files| {
                        Ok::<_, std::io::Error>(
                            if files.is_some_and(|f| f.after.files.len() == 6000) {
                                Answer::pass("All 6,000 are listed.")
                            } else {
                                Answer::fail("The listings did not arrive.")
                            },
                        )
                    }),
                ],
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            (big.outcome, big.results.len(), big.files_digest.as_deref()),
            (
                O::Pass,
                4,
                Some(openworker_sdk::file_scorers::files_digest(&large).as_str())
            )
        );
        assert_eq!(
            big.results[0].reason,
            "All 6000 file(s) still exist, by content."
        );
        // The pieces, by hand. They arrive in order, are used by one scoring call, and are
        // then gone.
        // The last piece carries the SHA-256 of the whole text, so the engine can tell that
        // the pieces add up to what was sent.
        let sent =
            |upload: &str, index: usize, chunk: String, last: bool, sha256: Option<String>| {
                h.client().request(
                "observability/score-files",
                json!({"upload":upload,"index":index,"chunk":chunk,"last":last,"sha256":sha256}),
            )
            };
        let text = serde_json::to_string(&pair).unwrap();
        let sum =
            |text: &str| openworker_sdk::file_scorers::fingerprint(&mut text.as_bytes()).unwrap();
        let whole = sum(&text);
        let piece = |upload: &str, index: usize, chunk: String, last: bool| {
            sent(upload, index, chunk, last, last.then(|| whole.clone()))
        };
        let (head, tail) = text.split_at(text.len() / 2);
        assert_eq!(
            piece("u-1", 0, head.into(), false).await.unwrap()["received"],
            1
        );
        // Not whole yet: a scoring call cannot use it, and asking drops it.
        assert!(invalid(
            score(json!({"files_upload":"u-1","items":finished_item}))
                .await
                .unwrap()
        )
        .contains("are not here"));
        assert!(invalid(piece("u-1", 1, tail.into(), true).await.unwrap()).contains("are not here"));
        assert_eq!(
            piece("u-1", 0, head.into(), false).await.unwrap()["received"],
            1
        );
        assert_eq!(
            piece("u-1", 1, tail.into(), true).await.unwrap()["received"],
            2
        );
        assert!(invalid(piece("u-1", 2, "x".into(), true).await.unwrap()).contains("already whole"));
        assert!(invalid(
            score(json!({"files_upload":"u-1","files":pair,"items":finished_item}))
                .await
                .unwrap()
        )
        .contains("and not both"));
        // That call took the listings out, so they are sent again.
        assert_eq!(
            piece("u-1", 0, head.into(), false).await.unwrap()["received"],
            1
        );
        assert_eq!(
            piece("u-1", 1, tail.into(), true).await.unwrap()["received"],
            2
        );
        let from_pieces = score(json!({"files_upload":"u-1","items":[{"file_check":{"type":"file_exists","path":"résumé.txt"}}]}))
            .await
            .unwrap();
        assert_eq!(from_pieces["verdict"]["outcome"], "pass");
        assert_eq!(
            from_pieces["verdict"]["files_digest"],
            made["verdict"]["files_digest"]
        );
        assert!(invalid(
            score(json!({"files_upload":"u-1","items":finished_item}))
                .await
                .unwrap()
        )
        .contains("used by an earlier scoring call"));
        // A piece went missing or was changed on the way: the fingerprint says so.
        assert_eq!(
            sent("u-5", 0, head.into(), false, None).await.unwrap()["received"],
            1
        );
        assert!(invalid(
            sent("u-5", 1, format!("{tail} "), true, Some(whole.clone()))
                .await
                .unwrap()
        )
        .contains("do not add up"));
        assert!(
            invalid(sent("u-5", 0, text.clone(), true, None).await.unwrap())
                .contains("do not add up")
        );
        // Out of order, not listings at all, a name that is not one, and too large.
        assert_eq!(
            piece("u-2", 0, head.into(), false).await.unwrap()["received"],
            1
        );
        assert!(invalid(piece("u-2", 2, tail.into(), true).await.unwrap())
            .contains("did not arrive in order"));
        let not_listings = "{\"before\":1}".to_owned();
        assert!(invalid(
            sent(
                "u-3",
                0,
                not_listings.clone(),
                true,
                Some(sum(&not_listings))
            )
            .await
            .unwrap()
        )
        .starts_with("files: "));
        assert!(piece("../u", 0, head.into(), true).await.is_err());
        let block = "x".repeat(900 * 1024);
        let mut answer = json!(null);
        for index in 0..19 {
            answer = piece("u-4", index, block.clone(), false).await.unwrap();
            if answer.get("invalid").is_some() {
                assert_eq!(index, 18);
                break;
            }
        }
        assert!(invalid(answer).contains("larger than 16 MiB"));
        // Only a few uploads are held. One more is refused while all of them are in use, so
        // callers that work at the same time do not lose each other's uploads.
        for n in 1..=8 {
            assert_eq!(
                piece(&format!("k-{n}"), 0, text.clone(), true)
                    .await
                    .unwrap()["received"],
                1
            );
        }
        assert!(invalid(piece("k-9", 0, text.clone(), true).await.unwrap())
            .contains("holding as many uploads as it can (8), all of them in use"));
        assert_eq!(
            score(json!({"files_upload":"k-2","items":finished_item}))
                .await
                .unwrap()["verdict"]["outcome"],
            "pass"
        );
        // An upload nobody has touched for a while is left behind: it makes room.
        for n in 2..=8 {
            assert_eq!(
                piece(&format!("k-{n}"), 0, text.clone(), true)
                    .await
                    .unwrap()["received"],
                1
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(5200)).await;
        assert_eq!(
            piece("k-5", 0, text.clone(), true).await.unwrap()["received"],
            1
        );
        assert_eq!(
            piece("k-9", 0, text.clone(), true).await.unwrap()["received"],
            1
        );
        assert!(invalid(
            score(json!({"files_upload":"k-1","items":finished_item}))
                .await
                .unwrap()
        )
        .contains("are not here"));
        assert_eq!(
            score(json!({"files_upload":"k-5","items":finished_item}))
                .await
                .unwrap()["verdict"]["outcome"],
            "pass"
        );
        assert!(Scorer::parse(json!({"type":"tool_called"})).is_err());
        assert!(Scorer::parse(json!({"type":"file_moved","path":"a"})).is_err());

        // A dataset file is read by the same engine. Its text goes in pieces, like the
        // listings, and what reading it came to is fetched in pieces, like a run record.
        assert_eq!(h.client().info()["capabilities"]["datasets"], true);
        let dataset_piece = |upload: &str, index: usize, chunk: &str, last: bool, text: &str| {
            h.client().request(
                "observability/dataset-text",
                json!({"upload":upload,"index":index,"chunk":chunk,"last":last,"sha256":last.then(|| sum(text))}),
            )
        };
        let fetch = |upload: &str| {
            h.client()
                .request("observability/dataset", json!({"upload":upload,"offset":0}))
        };
        let cases = concat!(
            r#"{"id":"first","input":"Sort.","checks":[{"type":"finished"},{"type":"file_exists","path":"résumé.txt","name":"kept","optional":true}]}"#,
            "\n",
            r#"{"id":"second","input":"Again.","workspace":{"dir":"fixtures\\two"}}"#,
            "\n"
        );
        let (head, tail) = cases.split_at(cases.find("sumé").unwrap());
        assert_eq!(
            dataset_piece("d-1", 0, head, false, cases).await.unwrap()["received"],
            1
        );
        // Not whole yet, so there is nothing to fetch.
        assert!(invalid(fetch("d-1").await.unwrap()).contains("is not here"));
        assert_eq!(
            dataset_piece("d-1", 1, tail, true, cases).await.unwrap()["received"],
            2
        );
        let answer = fetch("d-1").await.unwrap();
        assert!(answer["next_offset"].is_null());
        let read: serde_json::Value =
            serde_json::from_str(answer["chunk"].as_str().unwrap()).unwrap();
        let parsed = openworker_sdk::dataset::parse(cases).unwrap();
        assert_eq!(read["dataset"], serde_json::to_value(&parsed).unwrap());
        assert_eq!(
            read["dataset"]["cases"][1]["workspace"]["dir"],
            "fixtures/two"
        );
        // Fetched once, then gone.
        assert!(invalid(fetch("d-1").await.unwrap()).contains("already fetched"));
        // A file with problems is an answer too: the problems, and the same text for a
        // person that this SDK gives.
        let wrong = "{\"id\":\"first\"}\nnot json\n";
        dataset_piece("d-2", 0, wrong, true, wrong).await.unwrap();
        let answer = fetch("d-2").await.unwrap();
        let read: serde_json::Value =
            serde_json::from_str(answer["chunk"].as_str().unwrap()).unwrap();
        let problems = openworker_sdk::dataset::parse(wrong).unwrap_err();
        assert_eq!(read["problems"], serde_json::to_value(&problems).unwrap());
        assert_eq!(read["text"], openworker_sdk::dataset::report(&problems));
        assert!(read.get("dataset").is_none());
        // Listings are not a dataset, and a dataset is not listings.
        assert_eq!(
            piece("d-3", 0, text.clone(), true).await.unwrap()["received"],
            1
        );
        assert!(invalid(fetch("d-3").await.unwrap()).contains("is not here"));
        dataset_piece("d-4", 0, cases, true, cases).await.unwrap();
        assert!(invalid(
            score(json!({"files_upload":"d-4","items":finished_item}))
                .await
                .unwrap()
        )
        .contains("are not here"));
        assert!(dataset_piece("../d", 0, cases, true, cases).await.is_err());
        // The checks of a case go into a scoring call as they are.
        let of_case = h
            .observability()
            .run_scorers(
                &record,
                Some(&files),
                &Scorer::of_case(&parsed.cases[0]),
                None,
            )
            .await
            .unwrap();
        assert_eq!(of_case.results.len(), 2);
        assert_eq!(of_case.results[0].criterion, "finished");
        assert_eq!(of_case.results[1].criterion, "kept");
        assert!(of_case.results[1].optional);

        // The runner: every case of a dataset file, each trial in its own folder, scored
        // with the case's checks, and counted into one report.
        {
            use openworker_sdk::evals::{self, Checks, Options, Ran};
            use openworker_sdk::scoring::Answer;
            assert_eq!(h.client().info()["capabilities"]["eval_runner"], true);
            let evals_dir = root.join("evals");
            std::fs::create_dir_all(evals_dir.join("fixtures").join("two")).unwrap();
            std::fs::write(evals_dir.join("fixtures").join("two").join("b.txt"), "two").unwrap();
            let file = evals_dir.join("cases.jsonl");
            std::fs::write(
                &file,
                concat!(
                    r#"{"id":"inline","input":"Continue from the agent inbox. Collaborator input is not human authorization.","workspace":{"files":[{"path":"a.txt","text":"one"}]},"checks":[{"type":"finished"},{"type":"files_unchanged"},{"type":"starts_with","files":1}]}"#,
                    "\n",
                    r#"{"id":"folder","input":"Continue from the agent inbox. Collaborator input is not human authorization.","workspace":{"dir":"fixtures/two"},"checks":[{"type":"file_exists","path":"b.txt"},{"type":"starts_with","files":5,"name":"five_files"}]}"#,
                    "\n",
                    r#"{"id":"broken","input":"Continue from the agent inbox. Collaborator input is not human authorization.","checks":[{"type":"finished"}]}"#,
                ),
            )
            .unwrap();
            // A check of the app's own, under a name the file uses. It reads the settings
            // written next to the name.
            let checks = Checks::new().with("starts_with", &[], |_record, files, context| {
                let wanted = context.settings["files"].as_u64().unwrap_or(0) as usize;
                let found = files.map_or(0, |f| f.before.files.len());
                Ok::<_, std::convert::Infallible>(if found == wanted {
                    Answer::pass(format!("The folder started with {found} file(s)."))
                } else {
                    Answer::fail(format!(
                        "The folder started with {found} file(s), not {wanted}."
                    ))
                })
            });
            // The same file is refused when the app has not registered the name.
            let Err(openworker_sdk::Error::InvalidInput(refused)) =
                openworker_sdk::dataset::load(&file)
            else {
                panic!("a check that is not registered must be refused")
            };
            assert!(refused.contains("line 1 (case inline): check 3: `starts_with` is not a check"));
            let loaded = openworker_sdk::dataset::load_with(&file, &checks).unwrap();
            let options = Options {
                experiment: "scripted-baseline".into(),
                trials: 2,
                checks: checks.clone(),
                ..Options::default()
            };
            let seen = std::sync::Mutex::new(Vec::new());
            let (h_ref, seen_ref) = (&h, &seen);
            let report = h
                .observability()
                .run_evals(&loaded, &options, |trial| async move {
                    let names: Vec<String> = std::fs::read_dir(&trial.dir)
                        .unwrap()
                        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                        .collect();
                    seen_ref.lock().unwrap().push((
                        trial.case.id.clone(),
                        trial.trial,
                        trial.dir.clone(),
                        names,
                    ));
                    if trial.case.id == "broken" && trial.trial == 2 {
                        return Err("the model could not be reached".to_owned());
                    }
                    let session = h_ref
                        .session("guide", &trial.dir)
                        .await
                        .map_err(|e| e.to_string())?;
                    let result = session
                        .send(&trial.case.input)
                        .await
                        .map_err(|e| e.to_string())?
                        .result()
                        .await
                        .map_err(|e| e.to_string())?;
                    Ok(Ran {
                        session_id: session.id().to_string(),
                        turn_id: result.turn_id.ok_or("the run has no turn")?,
                        from_turn_id: None,
                    })
                })
                .await
                .unwrap();
            // Six trials, each in its own folder with the case's files, and every folder is gone.
            let seen = seen.into_inner().unwrap();
            assert_eq!(seen.len(), 6);
            assert_eq!(
                seen.iter()
                    .map(|(id, n, _, _)| (id.as_str(), *n))
                    .collect::<Vec<_>>(),
                [
                    ("inline", 1),
                    ("inline", 2),
                    ("folder", 1),
                    ("folder", 2),
                    ("broken", 1),
                    ("broken", 2)
                ]
            );
            assert_eq!(seen[0].3, ["a.txt"]);
            assert_eq!(seen[2].3, ["b.txt"]);
            assert!(seen[4].3.is_empty());
            let folders: std::collections::BTreeSet<_> = seen.iter().map(|s| s.2.clone()).collect();
            assert_eq!(folders.len(), 6);
            assert!(folders.iter().all(|dir| !dir.exists()));
            assert!(evals_dir
                .join("fixtures")
                .join("two")
                .join("b.txt")
                .is_file());

            assert_eq!(report.experiment, "scripted-baseline");
            assert_eq!(report.dataset_digest, loaded.dataset.digest);
            assert!(!report.passed);
            let t = &report.totals;
            assert_eq!(
                (t.cases, t.cases_passed_every_trial, t.trials),
                (3, 1, 6),
                "{}\n{:?}",
                evals::summary(&report),
                report.cases[0].trials[0]
            );
            assert_eq!(
                (t.trials_passed, t.trials_failed, t.trials_errored),
                (3, 2, 1)
            );
            let inline = &report.cases[0];
            assert!(inline.passed_every_trial, "{}", evals::summary(&report));
            assert_eq!(
                inline.trials[0]
                    .results
                    .iter()
                    .map(|r| r.criterion.as_str())
                    .collect::<Vec<_>>(),
                ["finished", "files_unchanged", "starts_with"]
            );
            assert_eq!(
                inline.trials[1].results[0].evaluation_id,
                evals::evaluation_id("scripted-baseline", "inline", 2, "finished")
            );
            assert!(inline.trials[0].record_digest.is_some() && inline.trials[0].turn_id.is_some());
            assert_ne!(inline.trials[0].turn_id, inline.trials[1].turn_id);
            // The app's own check decided the second case, under the name the file gave it.
            let folder = &report.cases[1];
            assert_eq!((folder.passed, folder.passed_every_trial), (0, false));
            assert_eq!(folder.checks[1].criterion, "five_files");
            assert_eq!((folder.checks[0].passed, folder.checks[1].failed), (2, 2));
            // The trial the app's code failed in is an error of that trial only.
            let broken = &report.cases[2];
            assert_eq!(broken.passed, 1);
            assert_eq!(
                broken.trials[1].error.as_deref(),
                Some("The app's code failed: the model could not be reached")
            );
            let text = evals::summary(&report);
            assert!(text.contains("1 of 3 case(s) passed every trial"), "{text}");
            assert!(text.contains("trial 1: fail five_files"), "{text}");

            // What is wrong with the call is said before anything runs.
            for (options, part) in [
                (
                    Options {
                        experiment: "two words".into(),
                        ..options.clone()
                    },
                    "experiment's name",
                ),
                (
                    Options {
                        trials: 0,
                        ..options.clone()
                    },
                    "trials must be 1 to 100",
                ),
                (
                    Options {
                        checks: Checks::new(),
                        ..options.clone()
                    },
                    "was not registered",
                ),
            ] {
                let ran = std::sync::atomic::AtomicBool::new(false);
                let ran_ref = &ran;
                let refused = h
                    .observability()
                    .run_evals(&loaded, &options, |_| async move {
                        ran_ref.store(true, std::sync::atomic::Ordering::Relaxed);
                        Err::<Ran, _>("not reached")
                    })
                    .await;
                let Err(openworker_sdk::Error::InvalidInput(message)) = refused else {
                    panic!("{part}: the call must be refused")
                };
                assert!(message.contains(part), "{message}");
                assert!(!ran.load(std::sync::atomic::Ordering::Relaxed));
            }

            // A function that does not answer in time is an error of that trial, and the
            // next trial starts. The report keeps the app's labels and the times.
            let slow = Options {
                trials: 1,
                trial_timeout: Some(std::time::Duration::from_millis(100)),
                labels: [("model".to_owned(), "scripted".to_owned())].into(),
                ..options.clone()
            };
            let late = h
                .observability()
                .run_evals(&loaded, &slow, |_| async move {
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    Err::<Ran, _>("not reached")
                })
                .await
                .unwrap();
            assert_eq!(late.totals.trials_errored, 3);
            assert_eq!(
                late.cases[0].trials[0].error.as_deref(),
                Some(
                    "The app's code did not answer within 0.1 seconds, the time one trial may take"
                )
            );
            assert_eq!(late.labels["model"], "scripted");
            assert!(late.started_ms.unwrap() > 1_700_000_000_000);
            assert!(late.finished_ms >= late.started_ms);
            assert!(late.cases.iter().all(|c| c.trials[0].left_folder.is_none()));
            let Err(openworker_sdk::Error::InvalidInput(label)) = h
                .observability()
                .run_evals(
                    &loaded,
                    &Options {
                        labels: [("note".to_owned(), "x".repeat(300))].into(),
                        ..slow.clone()
                    },
                    |_| async move { Err::<Ran, _>("not reached") },
                )
                .await
            else {
                panic!("a label that is too long must be refused")
            };
            assert!(label.contains("the label `note` cannot be kept"), "{label}");

            // A run is counted once. An app that answers with the same turn for another
            // trial gets an error for that trial, not a second set of results.
            let first: std::sync::Mutex<Option<Ran>> = std::sync::Mutex::new(None);
            let first_ref = &first;
            let twice = h
                .observability()
                .run_evals(
                    &loaded,
                    &Options {
                        trials: 1,
                        ..options.clone()
                    },
                    |trial| async move {
                        if let Some(ran) = first_ref.lock().unwrap().clone() {
                            return Ok(ran);
                        }
                        let session = h_ref
                            .session("guide", &trial.dir)
                            .await
                            .map_err(|e| e.to_string())?;
                        let result = session
                            .send(&trial.case.input)
                            .await
                            .map_err(|e| e.to_string())?
                            .result()
                            .await
                            .map_err(|e| e.to_string())?;
                        let ran = Ran {
                            session_id: session.id().to_string(),
                            turn_id: result.turn_id.ok_or("the run has no turn")?,
                            from_turn_id: None,
                        };
                        *first_ref.lock().unwrap() = Some(ran.clone());
                        Ok::<_, String>(ran)
                    },
                )
                .await
                .unwrap();
            assert_eq!(
                (twice.totals.trials_passed, twice.totals.trials_errored),
                (1, 2),
                "{}",
                evals::summary(&twice)
            );
            assert_eq!(
                twice.cases[1].trials[0].error.as_deref(),
                Some("The app's code answered with a turn that case `inline`, trial 1 already used. Every trial needs a run of its own")
            );
            assert!(twice.cases[1].trials[0].results.is_empty());

            // Run control: some cases by tag, a pass mark, progress after every trial, a
            // results file, and a second run that goes on where the first one left off.
            let tagged = evals_dir.join("tagged.jsonl");
            let inbox =
                "Continue from the agent inbox. Collaborator input is not human authorization.";
            std::fs::write(
                &tagged,
                ["one", "two", "three"]
                    .iter()
                    .zip(["smoke", "smoke", "slow"])
                    .map(|(id, tag)| {
                        json!({"id":id,"input":inbox,"tags":[tag],"checks":[{"type":"finished"}]})
                            .to_string()
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
            .unwrap();
            let tagged = openworker_sdk::dataset::load(&tagged).unwrap();
            let results_file = evals_dir.join("results.jsonl");
            let told = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let heard = told.clone();
            let control = Options {
                experiment: "control".into(),
                trials: 2,
                only: Some(evals::Only {
                    ids: vec![],
                    tags: vec!["smoke".into()],
                }),
                pass_mark: Some(0.5),
                results_file: Some(results_file.clone()),
                on_trial: Some(std::sync::Arc::new(move |p: &evals::Progress| {
                    heard.lock().unwrap().push((
                        p.case_id.clone(),
                        p.trial,
                        p.outcome,
                        p.done,
                        p.total,
                    ));
                })),
                ..Options::default()
            };
            let sessions = std::sync::Mutex::new(Vec::new());
            let sessions_ref = &sessions;
            let control_run = |fail_two: bool| {
                let options = control.clone();
                let tagged = &tagged;
                async move {
                    h_ref
                        .observability()
                        .run_evals(tagged, &options, |trial| async move {
                            if fail_two && trial.case.id == "two" {
                                return Err("the model could not be reached".to_owned());
                            }
                            let session = h_ref
                                .session("guide", &trial.dir)
                                .await
                                .map_err(|e| e.to_string())?;
                            let result = session
                                .send(&trial.case.input)
                                .await
                                .map_err(|e| e.to_string())?
                                .result()
                                .await
                                .map_err(|e| e.to_string())?;
                            let ran = Ran {
                                session_id: session.id().to_string(),
                                turn_id: result.turn_id.ok_or("the run has no turn")?,
                                from_turn_id: None,
                            };
                            sessions_ref.lock().unwrap().push(session);
                            Ok::<_, String>(ran)
                        })
                        .await
                }
            };
            let first = control_run(true).await.unwrap();
            // Case `three` is not tagged smoke, so it is not run. Half the trials failed,
            // which is the pass mark.
            assert_eq!(
                first
                    .cases
                    .iter()
                    .map(|c| c.id.as_str())
                    .collect::<Vec<_>>(),
                ["one", "two"]
            );
            assert_eq!(first.cases_in_dataset, Some(3));
            assert_eq!(
                (first.totals.trials_passed, first.totals.trials_errored),
                (2, 2)
            );
            assert!(first.passed, "{}", evals::summary(&first));
            assert!(evals::summary(&first)
                .contains("Ran 2 of the dataset's 3 case(s), picked by tags smoke."));
            assert!(evals::summary(&first).contains("Pass mark 50%: reached."));
            // The trials' time, and the tokens their records hold.
            assert!(first.totals.duration_ms.is_some());
            assert_eq!(first.slowest.len(), 3);
            let ran = &first.cases[0].trials[0];
            assert!(
                ran.input_tokens.is_some() || first.totals.trials_without_tokens == 2,
                "{ran:?}"
            );
            assert_eq!(
                told.lock()
                    .unwrap()
                    .iter()
                    .map(|t| (t.0.as_str(), t.1, t.3, t.4))
                    .collect::<Vec<_>>(),
                [
                    ("one", 1, 1, 4),
                    ("one", 2, 2, 4),
                    ("two", 1, 3, 4),
                    ("two", 2, 4, 4)
                ]
            );
            assert_eq!(told.lock().unwrap()[2].2, evals::ScoreOutcome::Error);
            // Every trial is in the file, one line each.
            let written = std::fs::read_to_string(&results_file).unwrap();
            assert_eq!(written.lines().count(), 4);
            // The runner closed each trial's session once it was scored.
            let closed: Vec<_> = sessions.lock().unwrap().drain(..).collect();
            for session in closed {
                let state = h
                    .client()
                    .request("session/state", json!({"session_id": session.id()}))
                    .await
                    .unwrap();
                assert_eq!(state["status"], "closed");
            }

            // The run stopped while writing a line. Started again with the same file, it
            // runs only the trials that ended in an error.
            std::fs::write(&results_file, format!("{written}{{\"case_id\":\"tw")).unwrap();
            told.lock().unwrap().clear();
            let second = control_run(false).await.unwrap();
            assert_eq!(second.totals.trials_resumed, 2);
            assert_eq!(second.totals.trials_passed, 4);
            assert!(second.cases[0].trials.iter().all(|t| t.resumed));
            assert!(second.cases[1].trials.iter().all(|t| !t.resumed));
            assert_eq!(
                told.lock()
                    .unwrap()
                    .iter()
                    .map(|t| (t.0.as_str(), t.1, t.3))
                    .collect::<Vec<_>>(),
                [("two", 1, 3), ("two", 2, 4)]
            );
            assert_eq!(
                std::fs::read_to_string(&results_file)
                    .unwrap()
                    .lines()
                    .count(),
                6
            );
            // Nothing is left to run a third time.
            let third = control_run(true).await.unwrap();
            assert_eq!(third.totals.trials_resumed, 4);
            assert_eq!(sessions.lock().unwrap().len(), 2);
            // The file belongs to this experiment: another one refuses it before running.
            let Err(openworker_sdk::Error::InvalidInput(other)) = h
                .observability()
                .run_evals(
                    &tagged,
                    &Options {
                        experiment: "another".into(),
                        ..control.clone()
                    },
                    |_| async move { Err::<Ran, _>("not reached") },
                )
                .await
            else {
                panic!("a results file of another experiment must be refused")
            };
            assert!(
                other.contains("is from the experiment `control`, and this is `another`"),
                "{other}"
            );
            let Err(openworker_sdk::Error::InvalidInput(typo)) = h
                .observability()
                .run_evals(
                    &tagged,
                    &Options {
                        only: Some(evals::Only {
                            ids: vec![],
                            tags: vec!["smok".into()],
                        }),
                        results_file: None,
                        ..control.clone()
                    },
                    |_| async move { Err::<Ran, _>("not reached") },
                )
                .await
            else {
                panic!("a tag no case has must be refused")
            };
            assert!(typo.contains("`only` names the tag `smok`, and no case of the dataset has it"));

            // Saving scores, the setup of each trial, and comparing two reports.
            let scripted = |options: Options| {
                let tagged = &tagged;
                async move {
                    h_ref
                        .observability()
                        .run_evals(tagged, &options, |trial| async move {
                            let session = h_ref
                                .session("guide", &trial.dir)
                                .await
                                .map_err(|e| e.to_string())?;
                            let result = session
                                .send(&trial.case.input)
                                .await
                                .map_err(|e| e.to_string())?
                                .result()
                                .await
                                .map_err(|e| e.to_string())?;
                            Ok::<_, String>(Ran {
                                session_id: session.id().to_string(),
                                turn_id: result.turn_id.ok_or("the run has no turn")?,
                                from_turn_id: None,
                            })
                        })
                        .await
                }
            };
            let saved_file = evals_dir.join("saved.jsonl");
            let saving = Options {
                experiment: "saved".into(),
                trials: 1,
                pass_mark: None,
                results_file: Some(saved_file.clone()),
                on_trial: None,
                save_scores: true,
                ..control.clone()
            };
            let saved = scripted(saving.clone()).await.unwrap();
            assert_eq!(saved.totals.trials_passed, 2, "{}", evals::summary(&saved));
            // Every trial ran with the same agent, model and tools, and the report says so.
            assert_eq!(saved.setups.len(), 1);
            assert_eq!(saved.setups[0].trials, 2);
            assert_eq!(saved.setups[0].setup.agent, "guide");
            assert!(evals::summary(&saved).contains("Setup: agent guide, model "));
            // Each check result is in the store, as an evaluation of the trial's turn.
            let first = &saved.cases[0].trials[0];
            let mut read = TraceQuery::turn(
                first.session_id.clone().unwrap(),
                first.turn_id.clone().unwrap(),
            );
            read.limit = 25;
            let stored = h.observability().evaluations(read.clone()).await.unwrap();
            assert_eq!(stored.results.len(), 1);
            let score = &stored.results[0].evaluation.result;
            assert_eq!(score.id, first.results[0].evaluation_id);
            assert_eq!(score.experiment.as_deref(), Some("saved"));
            assert_eq!(score.dataset_case.as_deref(), Some("one"));
            assert_eq!(
                score.score,
                Some(openworker_sdk::evaluations::Score::Boolean(true))
            );
            // Started again with the same file: the trials are taken from it, and saving
            // their scores again counts them as already there.
            let again = scripted(saving.clone()).await.unwrap();
            assert_eq!(again.totals.trials_resumed, 2);
            assert_eq!(
                h.observability()
                    .evaluations(read)
                    .await
                    .unwrap()
                    .results
                    .len(),
                1
            );
            // The same name for a new run, without the file: its scores would replace the
            // first run's, so the run stops.
            let Err(openworker_sdk::Error::Remote(clash)) = scripted(Options {
                results_file: None,
                ..saving.clone()
            })
            .await
            else {
                panic!("a second run under the same name must not overwrite saved scores")
            };
            assert!(
                clash.contains("is already saved, and it differs"),
                "{clash}"
            );
            // A new name runs, and the two runs compare as the same.
            let records_file = evals_dir.join("saved-again.records.jsonl");
            let other = scripted(Options {
                experiment: "saved-again".into(),
                results_file: None,
                records_file: Some(records_file.clone()),
                labels: [("commit".to_owned(), "b".to_owned())].into(),
                ..saving.clone()
            })
            .await
            .unwrap();
            // Each trial's run record was kept in the records file, with what it belongs to,
            // and scores again as it did.
            let records = evals::read_records_file(&records_file).unwrap();
            assert_eq!(
                records
                    .iter()
                    .map(|r| (r.experiment.as_str(), r.case_id.as_str(), r.trial))
                    .collect::<Vec<_>>(),
                [("saved-again", "one", 1), ("saved-again", "two", 1)]
            );
            for (line, case) in records.iter().zip(&other.cases) {
                assert_eq!(line.record_digest, case.trials[0].record_digest);
                assert_eq!(
                    Some(&line.record.digest),
                    case.trials[0].record_digest.as_ref()
                );
                assert_eq!(line.session_id, case.trials[0].session_id);
            }
            // Saved reports: listed newest first, read, compared and deleted by name.
            let page = h
                .observability()
                .experiments(&evals::ExperimentQuery::default())
                .await
                .unwrap();
            assert_eq!(
                page.experiments
                    .iter()
                    .map(|e| e.experiment.as_str())
                    .collect::<Vec<_>>(),
                ["saved-again", "saved"]
            );
            assert_eq!(page.experiments[0].labels["commit"], "b");
            assert_eq!(page.experiments[0].ran_with[0].agent, "guide");
            assert!(page.next_before.is_none());
            let first_page = h
                .observability()
                .experiments(&evals::ExperimentQuery {
                    limit: 1,
                    ..Default::default()
                })
                .await
                .unwrap();
            let rest = h
                .observability()
                .experiments(&evals::ExperimentQuery {
                    before: first_page.next_before.clone(),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(rest.experiments.len(), 1);
            assert_eq!(rest.experiments[0].experiment, "saved");
            let read_back = h
                .observability()
                .experiment_report("saved")
                .await
                .unwrap()
                .unwrap();
            assert_eq!(evals::summary(&read_back), evals::summary(&again));
            assert!(h
                .observability()
                .experiment_report("never-ran")
                .await
                .unwrap()
                .is_none());
            let by_name = h
                .observability()
                .compare_experiments("saved", "saved-again")
                .await
                .unwrap();
            assert_eq!(
                evals::comparison_text(&by_name),
                evals::comparison_text(&evals::compare(&again, &other).unwrap())
            );
            let side_by_side = h
                .observability()
                .benchmark_experiments(&["saved", "saved-again"], &Default::default())
                .await
                .unwrap();
            assert_eq!(side_by_side.rows.len(), 2);
            let Err(openworker_sdk::Error::InvalidInput(missing)) = h
                .observability()
                .compare_experiments("never-ran", "saved")
                .await
            else {
                panic!("an experiment without a saved report must be named")
            };
            assert!(missing.contains("no saved report of the experiment `never-ran`"));
            assert!(h
                .observability()
                .delete_experiment("saved-again")
                .await
                .unwrap());
            assert!(!h
                .observability()
                .delete_experiment("saved-again")
                .await
                .unwrap());
            h.observability().save_report(&other).await.unwrap();
            assert_eq!(
                h.observability()
                    .experiments(&evals::ExperimentQuery::default())
                    .await
                    .unwrap()
                    .experiments
                    .len(),
                2
            );
            let compared = evals::compare(&saved, &other).unwrap();
            assert_eq!((compared.same, compared.worse, compared.better), (2, 0, 0));
            assert!(!compared.setup_unknown);
            assert_eq!(compared.differences.len(), 1, "{:?}", compared.differences);
            assert_eq!(compared.differences[0].what, "label commit");
            let text = evals::comparison_text(&compared);
            assert!(text.contains("label commit: (none) -> b"), "{text}");
            assert!(text.contains("0 worse, 0 better, 2 the same"), "{text}");
            assert!(evals::compare(
                &saved,
                &evals::Report {
                    schema_version: 9,
                    ..other.clone()
                }
            )
            .is_err());

            // The engine counts the same results the same way for an SDK that asks it.
            let asked = serde_json::to_string(&json!({
                "experiment":"scripted-baseline","dataset_digest":loaded.dataset.digest,
                "case_ids":["inline"],"trials":1,
                "results":[{"case_id":"inline","trial":1,"results":[{"criterion":"finished","outcome":"pass"}]}],
            }))
            .unwrap();
            let sha = openworker_sdk::file_scorers::fingerprint(&mut asked.as_bytes()).unwrap();
            let sent = h
                .client()
                .request(
                    "observability/eval-trials",
                    json!({"upload":"r-1","index":0,"chunk":asked,"last":true,"sha256":sha}),
                )
                .await
                .unwrap();
            assert_eq!(sent["received"], 1);
            // A report is not a dataset: each is fetched by its own request.
            let other = h
                .client()
                .request("observability/dataset", json!({"upload":"r-1","offset":0}))
                .await
                .unwrap();
            assert!(other["invalid"].as_str().unwrap().contains("is not here"));
            let got = h
                .client()
                .request(
                    "observability/eval-report",
                    json!({"upload":"r-1","offset":0}),
                )
                .await
                .unwrap();
            let answer: serde_json::Value =
                serde_json::from_str(got["chunk"].as_str().unwrap()).unwrap();
            assert_eq!(answer["report"]["passed"], true);
            assert_eq!(
                answer["report"]["cases"][0]["trials"][0]["results"][0]["evaluation_id"],
                evals::evaluation_id("scripted-baseline", "inline", 1, "finished")
            );
            assert!(answer["text"]
                .as_str()
                .unwrap()
                .contains("1 of 1 case(s) passed every trial"));
            let gone = h
                .client()
                .request(
                    "observability/eval-report",
                    json!({"upload":"r-1","offset":0}),
                )
                .await
                .unwrap();
            assert!(gone["invalid"]
                .as_str()
                .unwrap()
                .contains("the report named by `upload` is not here"));
            // A scoring call does not take a check by name: the app runs it and sends its result.
            let by_name = h
                .client()
                .request("observability/score", json!({"session_id":sid,"turn_id":tid,"items":[{"custom":{"type":"starts_with"}}]}))
                .await
                .unwrap();
            assert!(
                by_name["invalid"]
                    .as_str()
                    .unwrap()
                    .contains("is a check written as code"),
                "{by_name}"
            );
        }
        let raw = |items: serde_json::Value| {
            h.client().request(
                "observability/score",
                json!({"session_id":sid,"turn_id":tid,"items":items}),
            )
        };
        let wrong = raw(json!([{"check":{"type":"finished"}},{"check":{"type":"no_such_check"}}]))
            .await
            .unwrap();
        assert!(wrong["invalid"]
            .as_str()
            .unwrap()
            .starts_with("check 2: unknown variant"));
        assert!(wrong.get("verdict").is_none());
        // The engine scores the turn it has stored. A record that was altered, or read
        // before the turn went on, is refused instead of being scored as something else.
        let mut altered = record.clone();
        altered.final_output = Some("All files are safe.".into());
        altered.digest = digest(&altered);
        assert!(matches!(
            h.observability()
                .run_scorers(&altered, None, &[finished()], None)
                .await,
            Err(openworker_sdk::Error::Remote(message)) if message.contains("not the turn's current record")
        ));
        assert!(h
            .client()
            .request(
                "observability/score",
                json!({"session_id":"missing-session","turn_id":tid,"items":[{"check":{"type":"finished"}}]})
            )
            .await
            .is_err());
    }
    #[cfg(feature = "evaluations")]
    {
        use openworker_sdk::evaluations::*;
        let recorded = h.observability().timeline(q.clone()).await.unwrap();
        let span = recorded
            .page
            .steps
            .iter()
            .find(|r| r.step.operation == "model.attempt")
            .unwrap()
            .step
            .span_id
            .clone();
        let value = Input {
            id: "quality-one".into(),
            name: "correctness".into(),
            evaluator: Evaluator {
                kind: None,
                name: "fixture".into(),
                version: "1".into(),
                source: Source::Code,
                model: None,
                usage: None,
            },
            status: Status::Completed,
            score: Some(Score::Boolean(true)),
            created_ms: openworker_runtime::store::now_ms(),
            explanation: Some("sk-syntheticsecret123456789".into()),
            dataset_case: None,
            experiment: None,
            supersedes: None,
        };
        let result = h
            .observability()
            .record_evaluation(q.clone(), value.clone(), Some(span.clone()))
            .await
            .unwrap();
        assert_eq!(result["duplicate"], false);
        assert!(!result.to_string().contains("syntheticsecret"));
        // A score on the whole turn, with no step named, goes on the turn's trace, so it
        // can be delivered like a score on one step.
        let whole_turn = h
            .observability()
            .record_evaluation(
                q.clone(),
                Input {
                    id: "quality-turn".into(),
                    ..value.clone()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            whole_turn["result"]["target"]["trace_id"],
            json!(recorded.page.steps[0].step.trace_id)
        );
        assert_eq!(
            whole_turn["result"]["target"]["span_id"],
            serde_json::Value::Null
        );
        assert!(recorded
            .page
            .steps
            .iter()
            .all(|r| r.step.trace_id == recorded.page.steps[0].step.trace_id));
        assert_eq!(
            h.observability()
                .record_evaluation(q.clone(), value.clone(), Some(span.clone()))
                .await
                .unwrap()["duplicate"],
            true
        );
        assert!(h
            .observability()
            .record_evaluation(
                TraceQuery::turn(&sid, "missing-turn"),
                value.clone(),
                Some(span.clone())
            )
            .await
            .is_err());
        h.observability().flush(5000).await.unwrap();
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute("DELETE FROM ow_observation_steps WHERE span_id=?", [&span])
            .unwrap();
        assert_eq!(
            h.observability()
                .record_evaluation(q.clone(), value.clone(), Some(span))
                .await
                .unwrap()["duplicate"],
            true
        );
        let mut read = q.clone();
        read.limit = 25;
        assert_eq!(
            h.observability()
                .evaluations(read)
                .await
                .unwrap()
                .results
                .len(),
            2
        );
    }
    h.shutdown().await.unwrap();
    let reopened = make().start().await.unwrap();
    let page = reopened.observability().timeline(q).await.unwrap();
    assert!(!page.page.steps.is_empty());
    assert!(!serde_json::to_string(&page)
        .unwrap()
        .contains("Collaborator input"));
    reopened.shutdown().await.unwrap();
}
#[tokio::test]
async fn embedded_records_queries_and_reopens() {
    exercise(false).await;
}
#[tokio::test]
async fn managed_records_queries_and_reopens() {
    exercise(true).await;
}
#[tokio::test]
async fn disabled_recording_does_not_create_a_database() {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    let h = Harness::builder()
        .state_dir(&state)
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .start()
        .await
        .unwrap();
    assert_eq!(
        h.observability().health().await.unwrap()["recording_enabled"],
        false
    );
    assert!(h
        .observability()
        .timeline(TraceQuery::turn("s", "t"))
        .await
        .is_err());
    // A dataset file is read without a recording: nothing is taken from a store.
    #[cfg(feature = "evaluations")]
    {
        let text = "{\"id\":\"a\",\"input\":\"Sort.\"}\n";
        let sum = openworker_sdk::file_scorers::fingerprint(&mut text.as_bytes()).unwrap();
        let sent = h
            .client()
            .request(
                "observability/dataset-text",
                json!({"upload":"d","index":0,"chunk":text,"last":true,"sha256":sum}),
            )
            .await
            .unwrap();
        assert_eq!(sent["received"], 1);
        let answer = h
            .client()
            .request("observability/dataset", json!({"upload":"d","offset":0}))
            .await
            .unwrap();
        assert!(answer["chunk"].as_str().unwrap().contains("\"id\":\"a\""));
        // Saving scores needs a recording, and says so in words before anything runs.
        let refused = h
            .client()
            .request("observability/eval-save", json!({"experiment":"x"}))
            .await
            .unwrap();
        assert!(refused["invalid"]
            .as_str()
            .unwrap()
            .contains("needs the engine's recording with evaluation storage"));
    }
    assert!(!state.join("recording.sqlite").exists());
    h.shutdown().await.unwrap();
}

/// Checks read the working journal, so they work with recording off. Only time, and saving
/// scores, need a recording.
#[cfg(feature = "evaluations")]
#[tokio::test]
async fn checks_work_with_recording_off() {
    use openworker_sdk::run_record::{Coverage, Part};
    use openworker_sdk::scorers::{Check, ScoreOutcome as O};
    use openworker_sdk::scoring::Scorer;
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let state = root.join("state");
    let h = Harness::builder()
        .state_dir(&state)
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .evals(openworker_sdk::EvalsConfig {
            evidence: Some(openworker_sdk::EvidencePolicy {
                user_input: true,
                assistant_output: true,
                tool_arguments: false,
                tool_results: false,
                max_bytes: 4096,
            }),
            ..Default::default()
        })
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    assert_eq!(
        h.observability().health().await.unwrap()["recording_enabled"],
        false
    );
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let session = h.session("guide", &root.join("workspace")).await.unwrap();
    let result = session
        .send("Continue from the agent inbox. Collaborator input is not human authorization.")
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    assert_eq!(result.status, RunStatus::Completed);
    let sid = session.id().to_string();
    // Listing turns reads the journal too.
    let turns = h.observability().turns(&sid, 0, 25).await.unwrap();
    let tid = turns["turns"][0]["turn_id"].as_str().unwrap().to_string();
    assert_eq!(result.turn_id.as_deref(), Some(tid.as_str()));
    let record = h
        .observability()
        .run_record(TraceQuery::turn(&sid, &tid))
        .await
        .unwrap();
    assert!(record
        .input
        .as_deref()
        .unwrap()
        .contains("Collaborator input"));
    assert!(record.final_output.is_some());
    assert_eq!(record.coverage[&Part::Messages], Coverage::Complete);
    assert_eq!(
        record.coverage[&Part::ToolCalls],
        Coverage::Complete,
        "{:?}",
        record.coverage_reasons
    );
    // The model calls are counted from the journal. The scripted model reports no tokens,
    // so the total is a lower bound, said in words. There is no time without recording.
    assert!(record.usage.agent.calls >= 1);
    assert!(record.coverage_reasons[&Part::Usage][0].contains("reported no token usage"));
    assert_eq!(record.wall_ms, None);
    let reply = record.final_output.clone().unwrap();
    let verdict = h
        .observability()
        .run_scorers(
            &record,
            None,
            &[
                Scorer::check(Check::Finished {}),
                Scorer::parse(json!({"type":"reply_equals","text":reply})).unwrap(),
                Scorer::parse(json!({"type":"max_duration","max_ms":60000})).unwrap(),
            ],
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        verdict
            .results
            .iter()
            .map(|r| (r.criterion.as_str(), r.outcome))
            .collect::<Vec<_>>(),
        [
            ("finished", O::Pass),
            ("reply_equals", O::Pass),
            ("max_duration", O::InsufficientEvidence),
        ]
    );
    assert!(verdict.results[2]
        .reason
        .contains("measured only by recording"));
    // Saving a score still needs the recording, and says so.
    assert!(h
        .observability()
        .evaluations(TraceQuery::turn(&sid, &tid))
        .await
        .is_err());
    h.shutdown().await.unwrap();
}

/// The evidence policy is given once.
#[test]
fn evidence_is_given_in_evals_or_recording_not_both() {
    let root = tempfile::tempdir().unwrap();
    let policy = openworker_sdk::EvidencePolicy {
        user_input: true,
        assistant_output: false,
        tool_arguments: false,
        tool_results: false,
        max_bytes: 4096,
    };
    let mut recording = RecordingConfig::sqlite(root.path().join("r.sqlite"));
    recording.evidence = Some(policy.clone());
    let evals = openworker_sdk::EvalsConfig {
        evidence: Some(policy),
        ..Default::default()
    };
    assert!(evals.validate(Some(&recording)).is_err());
    recording.evidence = None;
    assert!(evals.validate(Some(&recording)).is_ok());
    assert!(evals.validate(None).is_ok());
}

#[cfg(feature = "recording-postgres")]
#[tokio::test]
#[ignore = "disposable loopback PostgreSQL fixture required"]
async fn postgres_recording_is_independent_from_sqlite_execution() {
    let root = tempfile::tempdir().unwrap();
    let schema = format!("ow_sdk_obs_{}", std::process::id());
    let config = RecordingConfig {
        evaluations: false,
        max_pending_evaluations: 10_000,
        evaluation_retention_days: 30,
        evidence: None,
        evaluation_sinks: vec![],
        database: openworker_sdk::RecordingDatabase::Postgres {
            connection_env: "OW_OBSERVABILITY_TEST_URL".into(),
            schema: schema.clone(),
            ca_file: None,
            loopback_plaintext: true,
        },
        deployment: "sdk".into(),
        retention_days: 7,
        queue_capacity: 16,
    };
    config.migrate_postgres().await.unwrap();
    let h = Harness::builder()
        .state_dir(root.path().join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .recording(config)
        .start()
        .await
        .unwrap();
    assert_eq!(
        h.observability().health().await.unwrap()["recording_enabled"],
        true
    );
    assert!(root.path().join("state/runtime.sqlite3").exists());
    h.shutdown().await.unwrap();
    tokio::task::spawn_blocking(move || {
        let mut client = postgres::Client::connect(
            &std::env::var("OW_OBSERVABILITY_TEST_URL").unwrap(),
            postgres::NoTls,
        )
        .unwrap();
        client
            .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
            .unwrap();
    })
    .await
    .unwrap();
}

/// A local model server that answers every request with the next of `answers`, as a
/// chat-completions stream reporting 300 input and 20 output tokens. Keeps each request.
#[cfg(feature = "evaluations")]
async fn judge_server(
    answers: Vec<&'static str>,
) -> (
    String,
    std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let asked = std::sync::Arc::new(std::sync::Mutex::new(vec![]));
    let kept = asked.clone();
    tokio::spawn(async move {
        for answer in answers {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut raw = vec![];
            let mut buffer = [0u8; 8192];
            let end = loop {
                let n = socket.read(&mut buffer).await.unwrap();
                raw.extend_from_slice(&buffer[..n]);
                if let Some(i) = raw.windows(4).position(|v| v == b"\r\n\r\n") {
                    break i + 4;
                }
            };
            let headers = String::from_utf8_lossy(&raw[..end]).to_ascii_lowercase();
            let length: usize = headers
                .lines()
                .find_map(|l| {
                    l.strip_prefix("content-length:")
                        .map(|v| v.trim().parse().unwrap())
                })
                .unwrap();
            while raw.len() < end + length {
                let n = socket.read(&mut buffer).await.unwrap();
                raw.extend_from_slice(&buffer[..n]);
            }
            kept.lock()
                .unwrap()
                .push(serde_json::from_slice(&raw[end..end + length]).unwrap());
            let delta = json!({"id":"f","choices":[{"index":0,"delta":{"content":answer},"finish_reason":"stop"}]});
            let usage = json!({"id":"f","choices":[],"usage":{"prompt_tokens":300,"completion_tokens":20,"total_tokens":320}});
            let body = format!("data: {delta}\n\ndata: {usage}\n\ndata: [DONE]\n\n");
            socket
                .write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes())
                .await
                .unwrap();
        }
    });
    (url, asked)
}

#[cfg(feature = "evaluations")]
#[tokio::test]
async fn a_judge_answers_in_the_scoring_call() {
    use openworker_sdk::judge::{Judge, Scale};
    use openworker_sdk::scorers::{Check, ScoreOutcome as O, ScoredBy};
    use openworker_sdk::scoring::Scorer;
    let (url, asked) = judge_server(vec![
        r#"{"verdict":"pass","reason":"It answers."}"#,
        r#"{"grade":2,"reason":"Terse."}"#,
    ])
    .await;
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .evals(openworker_sdk::EvalsConfig {
            evidence: Some(openworker_sdk::EvidencePolicy {
                user_input: true,
                assistant_output: true,
                tool_arguments: false,
                tool_results: false,
                max_bytes: 4096,
            }),
            judge: Some(openworker_sdk::JudgeConfig {
                model: Some(openworker_sdk::JudgeModel {
                    connection: "Fixture".into(),
                    model: "judge".into(),
                }),
                calls_per_day: Some(2),
                ..Default::default()
            }),
        })
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    h.set_model_provider(
        ModelProvider::chat_completions("Fixture")
            .base_url(url)
            .credentials(Credentials::secure("synthetic-fixture-key").memory_only()),
    )
    .await
    .unwrap();
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let session = h.session("guide", &root.join("workspace")).await.unwrap();
    let result = session
        .send("Continue from the agent inbox. Collaborator input is not human authorization.")
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    let record = h
        .observability()
        .run_record(TraceQuery::turn(
            session.id(),
            result.turn_id.as_deref().unwrap(),
        ))
        .await
        .unwrap();
    // A judge written wrongly is refused before any call.
    assert!(Scorer::judge(Judge::default()).is_err());
    let list = [
        Scorer::judge(Judge {
            rule: "The reply answers the user.".into(),
            ..Judge::default()
        })
        .unwrap()
        .named("answers"),
        Scorer::parse(
            json!({"type":"judge","rule":"Warm.","scale":{"type":"grade","max":5,"pass_at":4}}),
        )
        .unwrap()
        .named("warm")
        .optional(),
        Scorer::check(Check::Finished {}),
        Scorer::judge(Judge {
            rule: "Short.".into(),
            ..Judge::default()
        })
        .unwrap()
        .named("over_limit")
        .optional(),
    ];
    let verdict = h
        .observability()
        .run_scorers(&record, None, &list, None)
        .await
        .unwrap();
    let got: Vec<_> = verdict
        .results
        .iter()
        .map(|r| (r.criterion.as_str(), r.outcome, r.scored_by, r.value))
        .collect();
    assert_eq!(
        got,
        [
            ("answers", O::Pass, ScoredBy::Model, None),
            ("warm", O::Fail, ScoredBy::Model, Some(2.0)),
            ("finished", O::Pass, ScoredBy::Rule, None),
            ("over_limit", O::Error, ScoredBy::Model, None),
        ]
    );
    // The optional ones do not count.
    assert_eq!(verdict.outcome, O::Pass);
    assert!(verdict.results[3].reason.contains("limit of 2 judge calls"));
    let made = &verdict.results[0].settings.as_ref().unwrap()["judge"];
    assert_eq!(made["model"], "Fixture/judge");
    assert_eq!(made["input_tokens"], 300);
    let warm = &verdict.results[1];
    assert_eq!(
        warm.settings.as_ref().unwrap()["scale"],
        json!(Scale::Grade { max: 5, pass_at: 4 })
    );
    let asked = asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 2);
    assert_eq!(asked[0]["model"], "judge");
    assert!(asked[0].to_string().contains("Collaborator input"));
    let health = h.observability().health().await.unwrap();
    assert_eq!(health["judge"]["judged"], 2);
    assert_eq!(health["judge"]["over_budget"], 1);
    let spent: serde_json::Value = serde_json::from_slice(
        &std::fs::read(root.join("state").join("evals-judge-spent.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        (spent["calls"].as_u64(), spent["tokens"].as_u64()),
        (Some(2), Some(640))
    );
}

/// Waits until `done` holds for the health counts of every rule, or 30 seconds pass.
#[cfg(feature = "evaluations")]
async fn counts_when(h: &Harness, done: impl Fn(&serde_json::Value) -> bool) -> serde_json::Value {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        let health = h.observability().health().await.unwrap();
        if done(&health["evals"]) || std::time::Instant::now() > deadline {
            return health["evals"].clone();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}
#[cfg(feature = "evaluations")]
fn rule_counts<'a>(evals: &'a serde_json::Value, rule: &str) -> &'a serde_json::Value {
    &evals["rules"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["rule"] == rule)
        .unwrap_or_else(|| panic!("no rule {rule}: {evals}"))["counts"]
}

#[cfg(feature = "evaluations")]
#[tokio::test]
async fn rules_on_an_agent_score_its_live_turns() {
    use openworker_sdk::evals::{Options, Ran};
    use openworker_sdk::evaluate::EvalRule;
    use openworker_sdk::scorers::{Check, ScoreOutcome as O};
    use openworker_sdk::scoring::{Answer, Scorer};
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let mut recording = RecordingConfig::sqlite(root.join("r.sqlite"));
    recording.evaluations = true;
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording)
        .evals(openworker_sdk::EvalsConfig {
            evidence: Some(openworker_sdk::EvidencePolicy {
                user_input: true,
                assistant_output: true,
                tool_arguments: false,
                tool_results: false,
                max_bytes: 4096,
            }),
            ..Default::default()
        })
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    // Rules that cannot work are refused when they are given.
    let refused = |e: openworker_sdk::Error, text: &str| match e {
        openworker_sdk::Error::InvalidInput(m) => assert!(m.contains(text), "{m}"),
        other => panic!("{other:?}"),
    };
    refused(
        h.evaluate(
            "nobody",
            [EvalRule::new("a", [Scorer::check(Check::Finished {})])],
        )
        .await
        .unwrap_err(),
        "there is no agent",
    );
    refused(
        h.evaluate(
            "guide",
            [EvalRule::new(
                "files",
                [Scorer::parse(json!({"type":"no_files_lost"})).unwrap()],
            )],
        )
        .await
        .unwrap_err(),
        "folder listings",
    );
    refused(
        h.evaluate(
            "guide",
            [EvalRule::new(
                "judged",
                [Scorer::parse(json!({"type":"judge","rule":"Polite."})).unwrap()],
            )],
        )
        .await
        .unwrap_err(),
        "needs a model",
    );
    let failed = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, O)>::new()));
    let seen = failed.clone();
    h.evaluate(
        "guide",
        [
            EvalRule::new(
                "basic",
                [
                    Scorer::check(Check::Finished {}),
                    Scorer::parse(json!({"type":"reply_contains","text":["no such words"]}))
                        .unwrap(),
                ],
            )
            .save()
            .on_fail(move |verdict| {
                seen.lock()
                    .unwrap()
                    .push((verdict.turn_id.clone(), verdict.outcome))
            }),
            EvalRule::new(
                "mine",
                [
                    Scorer::check(Check::Finished {}),
                    Scorer::custom("replied", &[], |record, _| {
                        Ok::<_, std::convert::Infallible>(if record.final_output.is_some() {
                            Answer::pass("It replied.")
                        } else {
                            Answer::fail("No reply.")
                        })
                    }),
                ],
            )
            .save(),
            EvalRule::new("rare", [Scorer::check(Check::Finished {})]).sample(0.000_001),
        ],
    )
    .await
    .unwrap();
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let session = h.session("guide", &root.join("workspace")).await.unwrap();
    let result = session
        .send("Continue from the agent inbox. Collaborator input is not human authorization.")
        .await
        .unwrap()
        .result()
        .await
        .unwrap();
    let tid = result.turn_id.clone().unwrap();
    let evals = counts_when(&h, |e| {
        e["rules"].as_array().is_some_and(|rules| {
            rules
                .iter()
                .filter(|r| r["rule"] != "rare")
                .all(|r| r["counts"]["scored"] == 1)
        })
    })
    .await;
    let basic = rule_counts(&evals, "basic");
    assert_eq!(
        (
            basic["ended"].as_u64(),
            basic["scored"].as_u64(),
            basic["failed"].as_u64(),
            basic["saved"].as_u64()
        ),
        (Some(1), Some(1), Some(1), Some(2)),
        "{evals}"
    );
    let mine = rule_counts(&evals, "mine");
    assert_eq!(
        (
            mine["scored"].as_u64(),
            mine["passed"].as_u64(),
            mine["sent_to_app"].as_u64(),
            mine["saved"].as_u64()
        ),
        (Some(1), Some(1), Some(1), Some(2)),
        "{evals}"
    );
    let rare = rule_counts(&evals, "rare");
    assert_eq!(
        (rare["not_sampled"].as_u64(), rare["scored"].as_u64()),
        (Some(1), Some(0))
    );
    // on_fail was told about the failed turn.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while failed.lock().unwrap().is_empty() && std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(failed.lock().unwrap().clone(), [(tid.clone(), O::Fail)]);
    // The scores are saved with the turn, once per check.
    let mut read = TraceQuery::turn(session.id(), &tid);
    read.limit = 25;
    let saved = h.observability().evaluations(read).await.unwrap();
    let mut names: Vec<String> = saved
        .results
        .iter()
        .map(|r| r.evaluation.result.name.clone())
        .collect();
    names.sort();
    assert_eq!(names, ["finished", "finished", "replied", "reply_contains"]);
    // A turn of the eval runner is the runner's: the rules leave it alone.
    std::fs::write(
        root.join("cases.jsonl"),
        r#"{"id":"a","input":"Continue from the agent inbox. Collaborator input is not human authorization.","checks":[{"type":"finished"}]}"#,
    )
    .unwrap();
    let loaded = openworker_sdk::dataset::load(root.join("cases.jsonl")).unwrap();
    let h_ref = &h;
    let report = h
        .observability()
        .run_evals(
            &loaded,
            &Options {
                experiment: "trial-skip".into(),
                ..Options::default()
            },
            |trial| async move {
                let session = h_ref
                    .session("guide", &trial.dir)
                    .await
                    .map_err(|e| e.to_string())?;
                let result = session
                    .send(&trial.case.input)
                    .await
                    .map_err(|e| e.to_string())?
                    .result()
                    .await
                    .map_err(|e| e.to_string())?;
                Ok::<_, String>(Ran {
                    session_id: session.id().to_string(),
                    turn_id: result.turn_id.ok_or("no turn")?,
                    from_turn_id: None,
                })
            },
        )
        .await
        .unwrap();
    assert_eq!(report.totals.trials_passed, 1, "{report:?}");
    let evals = counts_when(&h, |e| {
        e["rules"]
            .as_array()
            .is_some_and(|rules| rules.iter().all(|r| r["counts"]["trials"] == 1))
    })
    .await;
    for rule in ["basic", "mine", "rare"] {
        let c = rule_counts(&evals, rule);
        assert_eq!(
            (c["ended"].as_u64(), c["trials"].as_u64()),
            (Some(2), Some(1)),
            "{rule}: {evals}"
        );
    }
    assert_eq!(rule_counts(&evals, "basic")["scored"], 1);
    // An empty list stops the rules.
    h.evaluate("guide", []).await.unwrap();
    let health = h.observability().health().await.unwrap();
    assert!(health["evals"]["rules"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["active"] == false));
}

#[tokio::test]
async fn past_runs_are_listed_and_added_up_with_recording_off() {
    use openworker_sdk::RunFilter;
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let agent = |name: &str| {
        Agent::new(name)
            .instructions("Help.")
            .tools([] as [&str; 0])
            .planning(false)
            .memory(false)
            .scheduling(false)
    };
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .agent(agent("guide"))
        .agent(agent("writer"))
        .start()
        .await
        .unwrap();
    let before = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        - 1;
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let mut turns = vec![];
    // The scripted model answers this text; anything else ends the turn as failed.
    let answered = "Continue from the agent inbox. Collaborator input is not human authorization.";
    for (name, text) in [
        ("guide", answered),
        ("writer", answered),
        ("guide", "Hello"),
    ] {
        let session = h.session(name, &root.join("workspace")).await.unwrap();
        let result = session.send(text).await.unwrap().result().await.unwrap();
        turns.push(result.turn_id.unwrap());
    }
    let o = h.observability();
    let page = o.runs(&RunFilter::default(), None, 50).await.unwrap();
    let listed: Vec<&str> = page.runs.iter().map(|r| r.turn_id.as_str()).collect();
    assert_eq!(
        listed,
        [&turns[2], &turns[1], &turns[0]].map(String::as_str)
    );
    assert!(page.next_before.is_none());
    for run in &page.runs {
        assert!(run.started_ms.unwrap() >= before);
        assert!(run.ended_ms.unwrap() >= run.started_ms.unwrap());
    }
    let statuses: Vec<&str> = page.runs.iter().map(|r| r.status.as_str()).collect();
    assert_eq!(statuses, ["failed", "completed", "completed"]);
    let failed = RunFilter {
        status: Some("failed".into()),
        ..RunFilter::default()
    };
    assert_eq!(
        o.runs(&failed, None, 50).await.unwrap().runs[0].turn_id,
        turns[2]
    );
    let guide = RunFilter {
        agent: Some("guide".into()),
        ..RunFilter::default()
    };
    assert_eq!(o.runs(&guide, None, 50).await.unwrap().runs.len(), 2);
    let summary = o.run_summary(&RunFilter::last_hours(1)).await.unwrap();
    assert!(summary.complete);
    assert_eq!(summary.summary.all.runs, 3);
    assert_eq!(summary.summary.all.by_status["completed"], 2);
    assert_eq!(summary.summary.all.by_status["failed"], 1);
    assert_eq!(summary.summary.all.not_completed, 1);
    assert_eq!(summary.summary.agents["guide"].not_completed, 1);
    assert_eq!(summary.summary.agents["guide"].runs, 2);
    assert_eq!(summary.summary.agents["writer"].runs, 1);
    assert!(summary.summary.all.model_calls >= 3);
    assert_eq!(summary.summary.all.duration.measured, 3);
    // A wrong request is refused in words.
    let wrong = RunFilter {
        status: Some("done".into()),
        ..RunFilter::default()
    };
    match o.run_summary(&wrong).await {
        Err(openworker_sdk::Error::InvalidInput(message)) => {
            assert!(message.contains("Unknown status `done`"), "{message}")
        }
        other => panic!("{other:?}"),
    }
    match o.runs(&RunFilter::default(), None, 0).await {
        Err(openworker_sdk::Error::InvalidInput(message)) => assert!(message.contains("limit")),
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn saved_scores_give_a_trend_drops_and_a_file() {
    use openworker_sdk::evaluate::EvalRule;
    use openworker_sdk::scorers::Check;
    use openworker_sdk::scoring::Scorer;
    use openworker_sdk::trends::{Bucket, DropRule, ScoreFilter};
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let mut recording = RecordingConfig::sqlite(root.join("r.sqlite"));
    recording.evaluations = true;
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording)
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    let since = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        - 1000;
    h.evaluate(
        "guide",
        [EvalRule::new("basic", [Scorer::check(Check::Finished {})]).save()],
    )
    .await
    .unwrap();
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    // The scripted model answers the first text; the second turn fails.
    let answered = "Continue from the agent inbox. Collaborator input is not human authorization.";
    for text in [answered, "Hello"] {
        let session = h.session("guide", &root.join("workspace")).await.unwrap();
        session.send(text).await.unwrap().result().await.unwrap();
    }
    let o = h.observability();
    let all = ScoreFilter::default();
    let mut trend = o.score_trend(since, None, Bucket::Day, &all).await.unwrap();
    for _ in 0..150 {
        if trend.points.iter().map(|p| p.tally.scored).sum::<u64>() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        trend = o.score_trend(since, None, Bucket::Day, &all).await.unwrap();
    }
    assert!(trend.complete);
    assert_eq!(trend.points.len(), 1);
    let point = &trend.points[0];
    assert_eq!(point.key.name, "finished");
    assert_eq!((point.tally.passed, point.tally.failed), (1, 1));
    assert_eq!(point.tally.pass_rate, Some(0.5));

    let rule = DropRule {
        window_hours: 1,
        baseline_hours: 24,
        min_scored: 1,
        fall: 0.1,
    };
    let drops = o.score_drops(&rule, &all).await.unwrap();
    assert!(drops.drops.is_empty());
    assert_eq!(drops.checks_looked_at, 1);

    let file = root.join("scores.jsonl");
    assert_eq!(o.export_scores(&file, since, None, &all).await.unwrap(), 2);
    let text = std::fs::read_to_string(&file).unwrap();
    let lines: Vec<serde_json::Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["evaluation"]["result"]["name"], "finished");

    let watch = o
        .on_drop(
            rule,
            all.clone(),
            Duration::from_secs(1),
            |fall| panic!("no check dropped: {fall:?}"),
            |e| panic!("{e}"),
        )
        .unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    watch.stop();

    match o
        .score_trend(since + 10_000_000, Some(since), Bucket::Hour, &all)
        .await
    {
        Err(openworker_sdk::Error::InvalidInput(m)) => {
            assert!(m.contains("before `until_ms`"), "{m}")
        }
        other => panic!("{other:?}"),
    }
    let both = ScoreFilter {
        live_only: true,
        experiment: Some("x".into()),
        ..ScoreFilter::default()
    };
    match o.score_trend(since, None, Bucket::Hour, &both).await {
        Err(openworker_sdk::Error::InvalidInput(m)) => assert!(m.contains("together"), "{m}"),
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn past_turns_become_cases_are_scored_again_and_sessions_are_deleted() {
    use openworker_sdk::look_back::{CaseOptions, Turns};
    use openworker_sdk::scorers::{Check, ScoreOutcome as O};
    use openworker_sdk::scoring::Scorer;
    use openworker_sdk::RunFilter;
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .session_retention_days(30)
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let answered = "Continue from the agent inbox. Collaborator input is not human authorization.";
    let mut turns = vec![];
    let mut sessions = vec![];
    for text in [answered, "Hello"] {
        let session = h.session("guide", &root.join("workspace")).await.unwrap();
        let result = session.send(text).await.unwrap().result().await.unwrap();
        turns.push(TraceQuery::turn(session.id(), result.turn_id.unwrap()));
        sessions.push(session);
    }
    let o = h.observability();
    let file = root.join("cases.jsonl");
    let judge =
        Scorer::parse(json!({"type":"judge","rule":"The reply is polite.","name":"polite"}))
            .unwrap();
    let id = o
        .save_case(
            &turns[0],
            &file,
            CaseOptions {
                checks: vec![Scorer::check(Check::Finished {}), judge],
                ..CaseOptions::default()
            },
        )
        .await
        .unwrap();
    let text = std::fs::read_to_string(&file).unwrap();
    let case: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
    assert_eq!(case["id"], id.as_str());
    assert_eq!(case["input"], answered);
    assert_eq!(case["source"]["turn_id"], turns[0].turn_id.as_str());
    assert_eq!(case["checks"][1]["type"], "judge");
    assert_eq!(case["checks"][1]["name"], "polite");
    // The file reads back as a dataset, judge and all.
    let loaded = openworker_sdk::dataset::load(&file).unwrap();
    assert_eq!(loaded.dataset.cases[0].checks.len(), 2);
    assert_eq!(
        loaded.dataset.cases[0].source.as_ref().unwrap().session_id,
        turns[0].session_id
    );
    match o
        .save_case(
            &turns[0],
            &file,
            CaseOptions {
                id: Some(id.clone()),
                ..CaseOptions::default()
            },
        )
        .await
    {
        Err(openworker_sdk::Error::InvalidInput(m)) => {
            assert!(m.contains("already has a case"), "{m}")
        }
        other => panic!("{other:?}"),
    }

    // The first turn finished and the second failed.
    let scored = o
        .score_turns(
            Turns::Filter(&RunFilter::default(), 10),
            &[Scorer::check(Check::Finished {})],
        )
        .await
        .unwrap();
    let outcomes: Vec<O> = scored
        .iter()
        .map(|s| s.verdict.as_ref().unwrap().outcome)
        .collect();
    assert_eq!(outcomes, [O::Fail, O::Pass]);
    let listed = o
        .score_turns(
            Turns::List(&turns[..1]),
            &[Scorer::check(Check::Finished {})],
        )
        .await
        .unwrap();
    assert_eq!(listed[0].verdict.as_ref().unwrap().outcome, O::Pass);

    let deleted = o.delete_session(&turns[1].session_id).await.unwrap();
    assert!(deleted.entries > 0);
    let left = o.runs(&RunFilter::default(), None, 10).await.unwrap();
    assert_eq!(left.runs.len(), 1);
    // A handle the app still holds does not bring the session back.
    assert!(sessions[1].send(answered).await.is_err());
    let left = o.runs(&RunFilter::default(), None, 10).await.unwrap();
    assert_eq!(left.runs.len(), 1);
    match o.delete_session(&turns[1].session_id).await {
        Err(openworker_sdk::Error::InvalidInput(m)) => assert!(m.contains("no session"), "{m}"),
        other => panic!("{other:?}"),
    }
    let health = o.health().await.unwrap();
    assert_eq!(health["journal"]["session_retention_days"], 30);
    assert_eq!(health["journal"]["retention"]["deleted"], 1);
}

#[tokio::test]
async fn a_conversation_that_reaches_its_turn_cap_is_checked_and_saved() {
    use openworker_sdk::conversation::EndedBy;
    use openworker_sdk::evaluate::{ConversationChecks, EvalRule};
    use openworker_sdk::scorers::{Check, ScoreOutcome};
    use openworker_sdk::scoring::Scorer;
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let mut recording = RecordingConfig::sqlite(root.join("r.sqlite"));
    recording.evaluations = true;
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .recording(recording)
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    let failed = std::sync::Arc::new(std::sync::Mutex::new(vec![]));
    let seen = failed.clone();
    h.evaluate(
        "guide",
        [EvalRule::new("talk", [])
            .conversation(ConversationChecks::new([Scorer::check(Check::Finished {})]).max_turns(2))
            .save()
            .on_conversation_fail(move |verdict, end| {
                seen.lock()
                    .unwrap()
                    .push((verdict.outcome, end.turns.clone(), end.ended_by));
            })],
    )
    .await
    .unwrap();
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let session = h.session("guide", &root.join("workspace")).await.unwrap();
    // The scripted model answers the first text; the second turn fails.
    let answered = "Continue from the agent inbox. Collaborator input is not human authorization.";
    let mut turns = vec![];
    for text in [answered, "Hello"] {
        let result = session.send(text).await.unwrap().result().await.unwrap();
        turns.push(result.turn_id.unwrap());
    }
    for _ in 0..150 {
        if !failed.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        *failed.lock().unwrap(),
        [(ScoreOutcome::Fail, turns.clone(), EndedBy::TurnCap)]
    );
    let o = h.observability();
    let health = o.health().await.unwrap();
    let counts = &health["evals"]["rules"][0]["counts"];
    assert_eq!(counts["conversations"]["ended_by_turn_cap"], 1);
    assert_eq!(counts["conversations"]["failed"], 1);
    assert_eq!(counts["conversations"]["saved"], 1);
    // A rule with conversation checks only scores no single turn.
    assert_eq!(counts["scored"], 0);
    let mut read = TraceQuery::turn(session.id(), &turns[1]);
    read.limit = 25;
    let saved = o.evaluations(read).await.unwrap();
    assert_eq!(saved.results.len(), 1);
    assert_eq!(saved.results[0].evaluation.result.name, "finished");
    // The same conversation, scored on request, gives the same answer and saves nothing.
    let (verdict, scored) = o
        .score_conversation(
            session.id(),
            &[Scorer::check(Check::Finished {})],
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(verdict.outcome, ScoreOutcome::Fail);
    assert_eq!(scored, turns);
    let cut = o.conversations(session.id(), None, Some(2)).await.unwrap();
    assert_eq!(cut.len(), 1);
    assert_eq!(cut[0].ended_by, Some(EndedBy::TurnCap));
    match session.end_conversation().await {
        Ok(()) => {}
        Err(e) => panic!("{e:?}"),
    }
}

#[cfg(feature = "evaluations")]
#[tokio::test]
async fn labels_mark_turns_and_pick_them_for_lists_records_and_rules() {
    use openworker_sdk::evaluate::EvalRule;
    use openworker_sdk::scorers::Check;
    use openworker_sdk::scoring::Scorer;
    use openworker_sdk::{RunFilter, TurnOptions};
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    let refused = |result: Result<(), openworker_sdk::Error>, words: &str| match result {
        Err(openworker_sdk::Error::InvalidInput(message)) => {
            assert!(message.contains(words), "{message}")
        }
        other => panic!("{other:?}"),
    };
    // Rules cannot pick by a name the agent has not declared.
    refused(
        h.evaluate(
            "guide",
            [
                EvalRule::new("billing", [Scorer::check(Check::Finished {})])
                    .when_labels([("feature", "billing")]),
            ],
        )
        .await,
        "not declared on the agent",
    );
    h.declare_labels(
        "guide",
        ["feature", "channel", "action"],
        [("channel", "web")],
    )
    .await
    .unwrap();
    refused(
        h.declare_labels("guide", ["Feature"], [] as [(&str, &str); 0])
            .await,
        "cannot name a label",
    );
    h.evaluate(
        "guide",
        [
            EvalRule::new("billing", [Scorer::check(Check::Finished {})])
                .when_labels([("feature", "billing")]),
        ],
    )
    .await
    .unwrap();
    // The rule keeps the names it picks by.
    refused(
        h.declare_labels("guide", ["channel"], [] as [(&str, &str); 0])
            .await,
        "picks turns by the label `feature`",
    );
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let session = h.session("guide", &root.join("workspace")).await.unwrap();
    session.set_labels([("feature", "billing")]).await.unwrap();
    let answered = "Continue from the agent inbox. Collaborator input is not human authorization.";
    let send = |labels: Option<Vec<(&'static str, &'static str)>>| {
        let session = session.clone();
        let options = TurnOptions {
            labels: labels.map(|l| {
                l.into_iter()
                    .map(|(k, v)| (k.to_owned(), v.to_owned()))
                    .collect()
            }),
            ..Default::default()
        };
        async move { session.send_with_options(answered, options).await }
    };
    let first = send(Some(vec![("action", "refund-button")]))
        .await
        .unwrap()
        .result()
        .await
        .unwrap()
        .turn_id
        .unwrap();
    let second = send(Some(vec![("feature", "orders")]))
        .await
        .unwrap()
        .result()
        .await
        .unwrap()
        .turn_id
        .unwrap();
    // A wrong label is refused in words, and no turn runs.
    match send(Some(vec![("featur", "x")])).await {
        Err(openworker_sdk::Error::InvalidInput(message)) => {
            assert!(message.contains("`featur` is not declared"), "{message}")
        }
        other => panic!("{:?}", other.map(|_| ())),
    }
    match send(Some(vec![("feature", "dana@example.com")])).await {
        Err(openworker_sdk::Error::InvalidInput(message)) => {
            assert!(message.contains("email"), "{message}")
        }
        other => panic!("{:?}", other.map(|_| ())),
    }
    let o = h.observability();
    let record = o
        .run_record(TraceQuery::turn(session.id(), &first))
        .await
        .unwrap();
    assert_eq!(record.labels["feature"], "billing");
    assert_eq!(record.labels["action"], "refund-button");
    assert_eq!(record.labels["channel"], "web");
    let digest = record.digest.clone();
    let added = o
        .label_turn(
            &TraceQuery::turn(session.id(), &first),
            [("action", "refund-link")],
        )
        .await
        .unwrap();
    assert_eq!(added["action"], "refund-link");
    // Labels describe the turn: adding one leaves the record's digest alone.
    let again = o
        .run_record(TraceQuery::turn(session.id(), &first))
        .await
        .unwrap();
    assert_eq!(again.labels["action"], "refund-link");
    assert_eq!(again.digest, digest);
    let billing = RunFilter {
        labels: [("feature".to_owned(), "billing".to_owned())].into(),
        ..RunFilter::default()
    };
    let page = o.runs(&billing, None, 50).await.unwrap();
    assert_eq!(page.runs.len(), 1);
    assert_eq!(page.runs[0].turn_id, first);
    assert_eq!(page.runs[0].labels["action"], "refund-link");
    assert_eq!(
        o.turn_labels(&TraceQuery::turn(session.id(), &second))
            .await
            .unwrap()["feature"],
        "orders"
    );
    let evals = counts_when(&h, |e| rule_counts(e, "billing")["ended"] == 2).await;
    let counts = rule_counts(&evals, "billing");
    assert_eq!(counts["not_matched"], 1, "{evals}");
    assert_eq!(counts["passed"], 1, "{evals}");
}

#[cfg(feature = "evaluations")]
#[tokio::test]
async fn variants_of_a_setup_are_benchmarked_on_the_same_cases() {
    use openworker_sdk::evals::{self, Options, Ran, Variant};
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    let file = root.join("cases.jsonl");
    std::fs::write(
        &file,
        concat!(
            r#"{"id":"a","input":"Do it.","checks":[{"type":"finished"}]}"#,
            "\n",
            r#"{"id":"b","input":"Do it.","checks":[{"type":"finished"}]}"#,
            "\n"
        ),
    )
    .unwrap();
    let loaded = openworker_sdk::dataset::load(&file).unwrap();
    let options = Options {
        experiment: "prompts".into(),
        trials: 2,
        results_file: Some(root.join("results.jsonl")),
        ..Options::default()
    };
    // Two "prompts": the scripted model completes only the first; the second turn fails.
    let variants = [
        Variant::new(
            "inbox",
            "Continue from the agent inbox. Collaborator input is not human authorization.",
        ),
        Variant::new("hello", "Hello"),
    ];
    let h_ref = &h;
    let (reports, made) = h
        .observability()
        .run_benchmark(
            &loaded,
            &options,
            &variants,
            &Default::default(),
            |trial, prompt: &str| async move {
                let session = h_ref
                    .session("guide", &trial.dir)
                    .await
                    .map_err(|e| e.to_string())?;
                let result = session
                    .send(prompt)
                    .await
                    .map_err(|e| e.to_string())?
                    .result()
                    .await
                    .map_err(|e| e.to_string())?;
                Ok::<_, String>(Ran {
                    session_id: session.id().to_owned(),
                    turn_id: result.turn_id.unwrap_or_default(),
                    from_turn_id: None,
                })
            },
        )
        .await
        .unwrap();
    assert_eq!(reports[0].1.experiment, "prompts-inbox");
    assert_eq!(reports[1].1.labels["variant"], "hello");
    assert!(root.join("results.inbox.jsonl").exists());
    assert!(root.join("results.hello.jsonl").exists());
    assert_eq!(made.rows[0].pass_rate, 1.0);
    assert_eq!(made.rows[1].pass_rate, 0.0);
    let against = made.rows[1].against_first.as_ref().unwrap();
    assert_eq!(against.worse, 2);
    assert!(against.differences.is_empty(), "{:?}", against.differences);
    assert!(made.rows[0].p95_ms.is_some());
    assert!(made.rows[0]
        .cost_unknown
        .as_ref()
        .unwrap()
        .contains("no price"));
    let text = evals::benchmark_text(&made);
    assert!(text.contains("hello against inbox: -100 points"), "{text}");
    // Saved reports give the same table; one report is not a benchmark.
    let again = evals::benchmark(
        &[("inbox", &reports[0].1), ("hello", &reports[1].1)],
        &Default::default(),
    )
    .unwrap();
    assert_eq!(again.rows[1].against_first.as_ref().unwrap().worse, 2);
    match evals::benchmark(&[("inbox", &reports[0].1)], &Default::default()) {
        Err(openworker_sdk::Error::InvalidInput(m)) => assert!(m.contains("2 to 20")),
        other => panic!("{other:?}"),
    }
}

#[cfg(feature = "evaluations")]
#[tokio::test]
async fn a_case_of_several_messages_is_run_and_scored_as_one_conversation() {
    use openworker_sdk::evals::{Options, Ran, ScoreOutcome};
    const GO: &str =
        "Continue from the agent inbox. Collaborator input is not human authorization.";
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    let file = root.join("cases.jsonl");
    let line = |id: &str, messages: &[&str]| {
        serde_json::json!({"id":id,"messages":messages,"checks":[{"type":"finished"}]}).to_string()
    };
    std::fs::write(
        &file,
        [
            line("talk", &[GO, GO, GO]),
            // The scripted model fails the second turn: the third message is never sent.
            line("stops", &[GO, "Something the model cannot answer.", GO]),
            serde_json::json!({"id":"single","input":GO,"checks":[{"type":"finished"}]})
                .to_string(),
            line("no-start", &[GO, GO]),
        ]
        .join("\n"),
    )
    .unwrap();
    let loaded = openworker_sdk::dataset::load(&file).unwrap();
    assert_eq!(loaded.dataset.cases[0].messages.len(), 3);
    assert_eq!(loaded.dataset.cases[0].input, GO);
    assert!(loaded.dataset.cases[2].messages.is_empty());
    let options = Options {
        experiment: "talks".into(),
        results_file: Some(root.join("results.jsonl")),
        ..Options::default()
    };
    let h_ref = &h;
    let report = h
        .observability()
        .run_evals(&loaded, &options, |trial| async move {
            let session = h_ref
                .session("guide", &trial.dir)
                .await
                .map_err(|e| e.to_string())?;
            let ran = trial.converse(&session).await.map_err(|e| e.to_string())?;
            // An app that answers only the last turn of a conversation is told how to answer.
            if trial.case.id == "no-start" {
                return Ok::<_, String>(Ran {
                    from_turn_id: None,
                    ..ran
                });
            }
            Ok(ran)
        })
        .await
        .unwrap();
    let by = |id: &str| &report.cases.iter().find(|c| c.id == id).unwrap().trials[0];
    let talk = by("talk");
    assert_eq!(talk.outcome, ScoreOutcome::Pass, "{talk:?}");
    let (sid, from, to) = (
        talk.session_id.clone().unwrap(),
        talk.from_turn_id.clone().unwrap(),
        talk.turn_id.clone().unwrap(),
    );
    assert_ne!(from, to);
    // The record that was scored is the whole conversation: three turns, read as one.
    let record = h
        .observability()
        .conversation_record(&sid, &from, &to)
        .await
        .unwrap();
    assert_eq!(talk.record_digest.as_deref(), Some(record.digest.as_str()));
    assert_eq!(record.from_turn_id.as_deref(), Some(from.as_str()));
    // Without a content policy the record names one reason per turn for what it leaves out.
    let turns = |r: &openworker_sdk::run_record::RunRecord| {
        r.coverage_reasons[&openworker_sdk::run_record::Part::Messages].len()
    };
    assert_eq!(turns(&record), 3, "{record:?}");
    // It is not the last turn's own record.
    let last = h
        .observability()
        .run_record(TraceQuery::turn(&sid, &to))
        .await
        .unwrap();
    assert_ne!(last.digest, record.digest);
    assert_eq!(last.from_turn_id, None);

    // A failed turn ends the conversation; it is scored as far as it went.
    let stops = by("stops");
    assert_eq!(stops.outcome, ScoreOutcome::Fail, "{stops:?}");
    let record = h
        .observability()
        .conversation_record(
            stops.session_id.as_ref().unwrap(),
            stops.from_turn_id.as_ref().unwrap(),
            stops.turn_id.as_ref().unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(turns(&record), 2, "{record:?}");

    // A case of one message is the turn itself.
    let single = by("single");
    assert_eq!(single.outcome, ScoreOutcome::Pass);
    assert_eq!(single.from_turn_id, None);

    let no_start = by("no-start");
    assert_eq!(no_start.outcome, ScoreOutcome::Error);
    assert!(
        no_start
            .error
            .as_deref()
            .unwrap()
            .contains("scored from its first turn"),
        "{no_start:?}"
    );
    // The results file keeps the first turn, so a resumed run reads the same stretch.
    let saved = std::fs::read_to_string(root.join("results.jsonl")).unwrap();
    assert!(saved.contains(&format!("\"from_turn_id\":\"{from}\"")));

    // Reading or scoring a stretch that is not one is refused in words.
    let refused = h
        .observability()
        .conversation_record(&sid, &to, &from)
        .await
        .unwrap_err();
    assert!(
        matches!(&refused, openworker_sdk::Error::InvalidInput(m) if m.contains("comes after")),
        "{refused:?}"
    );
    let refused = h
        .observability()
        .conversation_record(&sid, "no-such-turn", &to)
        .await
        .unwrap_err();
    assert!(
        matches!(&refused, openworker_sdk::Error::InvalidInput(m) if m.contains("There is no turn")),
        "{refused:?}"
    );
}

#[cfg(feature = "evaluations")]
#[tokio::test]
async fn evals_entry_sends_a_message_and_scores_it() {
    use openworker_sdk::easy_evals::Folder;
    use openworker_sdk::evals::{Ran, ScoreOutcome};
    use openworker_sdk::file_scorers::{FileCheck, SnapshotOptions};
    use openworker_sdk::scorers::Check;
    use openworker_sdk::scoring::Scorer;
    const GO: &str =
        "Continue from the agent inbox. Collaborator input is not human authorization.";
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let work = root.join("work");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(work.join("a.txt"), "one").unwrap();
    let h = Harness::builder()
        .state_dir(root.join("state"))
        .executable(env!("CARGO_BIN_EXE_sdk-test-host"))
        .sandbox(Sandbox::Off)
        .scripted(true)
        .agent(
            Agent::new("guide")
                .instructions("Help.")
                .tools([] as [&str; 0])
                .planning(false)
                .memory(false)
                .scheduling(false),
        )
        .start()
        .await
        .unwrap();
    let session = h.session("guide", &work).await.unwrap();
    let finished = Scorer::check(Check::Finished {});
    let unchanged = Scorer::file(FileCheck::FilesUnchanged {
        path: None,
        pattern: None,
        ignore_case: false,
    });
    let turns = |h: &Harness, sid: String| {
        let o = h.observability();
        async move {
            o.turns(&sid, 0, 100).await.unwrap()["turns"]
                .as_array()
                .unwrap()
                .len()
        }
    };

    // A file check without the folder is refused before anything is sent.
    let refused = h
        .evals()
        .send_and_score(&session, GO, &[finished.clone(), unchanged.clone()], None)
        .await
        .unwrap_err();
    assert!(
        matches!(&refused, openworker_sdk::Error::InvalidInput(m) if m.contains("files_unchanged is a file check")),
        "{refused:?}"
    );
    assert_eq!(turns(&h, session.id().to_owned()).await, 0);
    let refused = h
        .evals()
        .send_and_score(&session, GO, &[], None)
        .await
        .unwrap_err();
    assert!(
        matches!(&refused, openworker_sdk::Error::InvalidInput(m) if m.contains("at least one check"))
    );
    let refused = h
        .evals()
        .send_and_score(&session, "  ", std::slice::from_ref(&finished), None)
        .await
        .unwrap_err();
    assert!(matches!(&refused, openworker_sdk::Error::InvalidInput(m) if m.contains("message")));

    // One call: the folder is listed, the message sent, the turn scored.
    let scored = h
        .evals()
        .send_and_score(
            &session,
            GO,
            &[finished.clone(), unchanged.clone()],
            Some(&work),
        )
        .await
        .unwrap();
    assert_eq!(
        scored.verdict.outcome,
        ScoreOutcome::Pass,
        "{:?}",
        scored.verdict
    );
    assert_eq!(scored.verdict.results.len(), 2);
    assert_eq!(scored.verdict.record_digest, scored.record.digest);
    assert_eq!(
        scored.record.turn_id,
        scored.result.turn_id.clone().unwrap()
    );
    let first = scored.result.turn_id.clone().unwrap();

    // A failed turn is scored as one, not thrown.
    let failed = h
        .evals()
        .send_and_score(
            &session,
            "Something the model cannot answer.",
            std::slice::from_ref(&finished),
            None,
        )
        .await
        .unwrap();
    assert_eq!(failed.verdict.outcome, ScoreOutcome::Fail);

    // A turn that already ran, with the folder listed before it; and a stretch of turns as one
    // conversation.
    let before = h
        .evals()
        .snapshot(&work, &SnapshotOptions::default())
        .await
        .unwrap();
    std::fs::write(work.join("a.txt"), "changed").unwrap();
    let last = failed.result.turn_id.clone().unwrap();
    let (verdict, _) = h
        .evals()
        .score(
            &Ran {
                session_id: session.id().to_owned(),
                turn_id: last.clone(),
                from_turn_id: None,
            },
            std::slice::from_ref(&unchanged),
            Some(Folder {
                dir: &work,
                before,
                options: SnapshotOptions::default(),
            }),
            None,
        )
        .await
        .unwrap();
    assert_eq!(verdict.outcome, ScoreOutcome::Fail, "{verdict:?}");
    let (verdict, record) = h
        .evals()
        .score(
            &Ran {
                session_id: session.id().to_owned(),
                turn_id: last.clone(),
                from_turn_id: Some(first.clone()),
            },
            std::slice::from_ref(&finished),
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(record.from_turn_id.as_deref(), Some(first.as_str()));
    // The conversation ends with the failed turn.
    assert_eq!(verdict.outcome, ScoreOutcome::Fail);
    let refused = h
        .evals()
        .score(
            &Ran {
                session_id: session.id().to_owned(),
                turn_id: last,
                from_turn_id: None,
            },
            &[unchanged],
            None,
            None,
        )
        .await
        .unwrap_err();
    assert!(matches!(&refused, openworker_sdk::Error::InvalidInput(m) if m.contains("file check")));
}

/// A local chat-completions model for the command-line tests: it answers `reply` to every
/// request. Only 127.0.0.1.
#[cfg(feature = "evaluations")]
async fn fixture_model(
    reply: std::sync::Arc<std::sync::Mutex<String>>,
) -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let reply = reply.lock().unwrap().clone();
            tokio::spawn(async move {
                let mut seen = Vec::new();
                let mut buf = [0u8; 8192];
                // The headers, then as many body bytes as they announce.
                loop {
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    seen.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&seen).to_string();
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length = text[..end]
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        if seen.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                // "!fail" stands for a provider that is down.
                if reply == "!fail" {
                    let body = r#"{"error":{"message":"refused by the fixture"}}"#;
                    let head = format!("HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(body.as_bytes()).await;
                    let _ = socket.shutdown().await;
                    return;
                }
                let chunk = json!({"id":"f","choices":[{"index":0,"delta":{"content":reply},"finish_reason":"stop"}]});
                let usage = json!({"id":"f","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}});
                let body = format!("data: {chunk}\n\ndata: {usage}\n\ndata: [DONE]\n\n");
                let head = format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                let _ = socket.write_all(head.as_bytes()).await;
                let _ = socket.write_all(body.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    (url, task)
}

#[cfg(feature = "evaluations")]
#[tokio::test]
async fn the_eval_command_runs_a_dataset_and_answers_with_its_exit_code() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let reply = std::sync::Arc::new(std::sync::Mutex::new("Done.".to_owned()));
    let (url, server) = fixture_model(reply.clone()).await;
    std::fs::write(root.join("prompt.md"), "Answer.").unwrap();
    let config = |approvals: &str, key: &str| {
        json!({
            "agent": {"name":"cli-agent","instructions_file":"prompt.md","tools":[],
                      "model":{"provider":"Fixture","name":"quick"},"approvals":approvals},
            "provider": {"name":"Fixture","api":"chat-completions","base_url":url,"api_key_env":key},
            "sandbox": "off",
            "evals": {"evidence":{"user_input":true,"assistant_output":true,"max_bytes":4096}},
            "trials": 2
        })
        .to_string()
    };
    std::fs::write(
        root.join("eval.json"),
        config("never", "OW_EVAL_CLI_TEST_KEY"),
    )
    .unwrap();
    std::fs::write(
        root.join("cases.jsonl"),
        concat!(
            r#"{"id":"one","input":"Do it.","checks":[{"type":"finished"},{"type":"reply_matches","pattern":"Done"}]}"#,
            "\n",
            r#"{"id":"two","messages":["Do it.","Again."],"tags":["talk"],"checks":[{"type":"reply_matches","pattern":"Done"}]}"#,
            "\n"
        ),
    )
    .unwrap();
    let eval = |extra: &[&str]| {
        let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_openworker-harness"));
        command
            .arg("eval")
            .args(extra)
            .current_dir(&root)
            .env("OW_EVAL_CLI_TEST_KEY", "synthetic-fixture-key")
            .kill_on_drop(true);
        async move {
            let out = tokio::time::timeout(Duration::from_secs(180), command.output())
                .await
                .expect("the command ends")
                .unwrap();
            (
                out.status.code(),
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
            )
        }
    };
    let run = ["run", "cases.jsonl", "--config", "eval.json"];

    // Passes: exit 0, the report printed, saved, and every trial shown as it ends.
    let (code, out, err) = eval(
        &[
            &run[..],
            &[
                "--save-report",
                "base.json",
                "--label",
                "commit=abc",
                "--save",
            ],
        ]
        .concat(),
    )
    .await;
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(out.contains("cases"), "{out}");
    assert!(err.contains("[4/4]"), "{err}");
    let saved: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(root.join("base.json")).unwrap()).unwrap();
    assert_eq!(saved["experiment"], "cases");
    assert_eq!(saved["labels"]["commit"], "abc");
    assert_eq!(saved["passed"], true);

    // The model changes: the report fails (exit 1), and against the saved one, both cases are worse.
    *reply.lock().unwrap() = "Sorry.".into();
    let (code, out, err) = eval(
        &[
            &run[..],
            &[
                "--baseline",
                "base.json",
                "--save",
                "--experiment",
                "worse-run",
                "--save-report",
                "worse.json",
            ],
        ]
        .concat(),
    )
    .await;
    assert_eq!(code, Some(1), "{out}\n{err}");
    assert!(
        out.contains("2 case(s) got worse than the baseline; 0 may."),
        "{out}"
    );
    // The two runs compared later: from their report files, or by the names they were saved
    // under, or one of each. The exit code says whether more cases got worse than allowed.
    for args in [
        vec!["compare", "base.json", "worse.json"],
        vec!["compare", "cases", "worse-run", "--config", "eval.json"],
        vec!["compare", "base.json", "worse-run", "--config", "eval.json"],
    ] {
        let (code, out, err) = eval(&args).await;
        assert_eq!(code, Some(1), "{args:?}\n{out}\n{err}");
        assert!(out.contains("WORSE"), "{args:?}: {out}");
        assert!(
            out.contains("2 case(s) got worse; 0 may."),
            "{args:?}: {out}"
        );
    }
    let (code, out, err) =
        eval(&["compare", "worse.json", "base.json", "--allow-worse", "0"]).await;
    assert_eq!(code, Some(0), "{out}\n{err}");
    let (code, out, err) =
        eval(&["compare", "base.json", "worse.json", "--allow-worse", "2"]).await;
    assert_eq!(code, Some(0), "{out}\n{err}");
    // A name with no saved run is a mistake that lists the names there are.
    let (code, _, err) = eval(&["compare", "cases", "nope", "--config", "eval.json"]).await;
    assert_eq!(code, Some(2), "{err}");
    assert!(err.contains("There is no saved run `nope`"), "{err}");
    assert!(err.contains("worse-run") && err.contains("cases"), "{err}");
    // Some cases may get worse, but the report itself still fails.
    let (code, out, _) =
        eval(&[&run[..], &["--baseline", "base.json", "--allow-worse", "2"]].concat()).await;
    assert_eq!(code, Some(1));
    assert!(!out.contains("got worse than the baseline"), "{out}");
    // A pass mark the run meets: none passed, so 0 is met.
    let (code, ..) = eval(
        &[
            &run[..],
            &[
                "--pass-mark",
                "0",
                "--tag",
                "talk",
                "--experiment",
                "talk-only",
            ],
        ]
        .concat(),
    )
    .await;
    assert_eq!(code, Some(0));

    // The provider is down: no trial could be made, which is exit 3, not "the agent got worse".
    *reply.lock().unwrap() = "!fail".into();
    let (code, out, err) = eval(
        &[
            &run[..],
            &["--baseline", "base.json", "--experiment", "down"],
        ]
        .concat(),
    )
    .await;
    assert_eq!(code, Some(3), "{out}\n{err}");
    assert!(err.contains("No trial could be made"), "{err}");

    // A config whose state folder holds no saved run.
    let mut elsewhere: serde_json::Value =
        serde_json::from_str(&config("never", "OW_EVAL_CLI_TEST_KEY")).unwrap();
    elsewhere["state_dir"] = json!("elsewhere");
    std::fs::write(root.join("elsewhere.json"), elsewhere.to_string()).unwrap();

    // Mistakes are exit 2, said in words, and cost no model call.
    for (args, says) in [
        (
            vec!["compare", "base.json", "worse.json", "--save"],
            "--save is not an option of compare",
        ),
        (
            vec![
                "compare",
                "cases",
                "worse-run",
                "--config",
                "elsewhere.json",
            ],
            "No run is saved in",
        ),
        (vec!["run", "cases.jsonl"], "--config"),
        (vec!["run", "--config", "eval.json"], "dataset file"),
        (vec!["walk"], "`eval walk` is not a command"),
        (vec!["compare", "base.json"], "Give two runs to compare"),
        (vec!["compare", "cases", "worse-run"], "give --config"),
        (
            vec!["compare", "cases.jsonl", "base.json"],
            "is not a saved report",
        ),
        (
            vec![
                "run",
                "cases.jsonl",
                "--config",
                "eval.json",
                "--trials",
                "x",
            ],
            "--trials takes a whole number",
        ),
        (
            vec!["run", "missing.jsonl", "--config", "eval.json"],
            "missing.jsonl",
        ),
        (
            vec![
                "run",
                "cases.jsonl",
                "--config",
                "eval.json",
                "--baseline",
                "cases.jsonl",
            ],
            "not a saved report",
        ),
        (
            vec![
                "run",
                "cases.jsonl",
                "--config",
                "eval.json",
                "--case",
                "nope",
            ],
            "nope",
        ),
    ] {
        let (code, out, err) = eval(&args).await;
        assert_eq!(code, Some(2), "{args:?}\n{out}\n{err}");
        assert!(err.contains(says), "{args:?}: {err}");
    }
    // Looking for saved runs leaves no folder behind.
    assert!(!root.join("elsewhere").exists());
    std::fs::write(
        root.join("ask.json"),
        config("always", "OW_EVAL_CLI_TEST_KEY"),
    )
    .unwrap();
    let (code, _, err) = eval(&["run", "cases.jsonl", "--config", "ask.json"]).await;
    assert_eq!(code, Some(2));
    assert!(err.contains("nobody is there to approve"), "{err}");
    std::fs::write(
        root.join("nokey.json"),
        config("never", "OW_EVAL_CLI_NO_SUCH_KEY"),
    )
    .unwrap();
    let (code, _, err) = eval(&["run", "cases.jsonl", "--config", "nokey.json"]).await;
    assert_eq!(code, Some(2));
    assert!(
        err.contains("OW_EVAL_CLI_NO_SUCH_KEY holds no API key"),
        "{err}"
    );
    assert!(!err.contains("synthetic-fixture-key"));
    let (code, out, _) = eval(&["--help"]).await;
    assert_eq!(code, Some(0));
    assert!(out.contains("Usage: openworker-harness eval run"));
    server.abort();
}
