use super::*;
use openworker_sdk::{
    agents::{Agent, Approvals, Harness, RunStatus, Sandbox, SessionRef},
    BuiltinTools, Credentials, ModelProvider, RecordingConfig, TraceQuery,
};

pub(super) struct Work {
    pub sid: String,
    pub rid: String,
    pub input: String,
    pub definition: Definition,
}

pub fn start(s: Shared) {
    #[cfg(feature = "combined-preview")]
    let export = true;
    #[cfg(not(feature = "combined-preview"))]
    let export = s.observe.destination.is_some();
    if export {
        let publisher = s.clone();
        tokio::spawn(async move {
            let mut updates = publisher.updates.subscribe();
            let mut delay = 1;
            loop {
                match export_one(&publisher).await {
                    Ok(true) => {
                        delay = 1;
                        continue;
                    }
                    Err(e) => {
                        eprintln!("Observe delivery pending: {e}");
                        tokio::time::sleep(Duration::from_secs(delay)).await;
                        delay = (delay * 2).min(30);
                        continue;
                    }
                    _ => {}
                }
                let _ = tokio::time::timeout(Duration::from_secs(1), updates.changed()).await;
            }
        });
    }
    tokio::spawn(async move {
        let mut updates = s.updates.subscribe();
        loop {
            let Ok(permit) = s.slots.clone().acquire_owned().await else {
                break;
            };
            match claim(&s).await {
                Ok(Some(work)) => {
                    let state = s.clone();
                    tokio::spawn(async move {
                        let mut slot = Some(permit);
                        let rid = work.rid.clone();
                        let result = execute(&state, work, None, &mut slot).await;
                        if let Err(e) = state
                            .write(move |tx| match result {
                                Ok((answer, usage)) => store::finish(tx, &rid, "completed", Some(&answer), None, usage),
                                Err(e) => {
                                    eprintln!("Turn {rid} failed: {e}");
                                    let reason="Inference failed. Check the configured model and server logs.";
                                    #[cfg(not(feature="combined-preview"))]
                                    let reason=e.downcast_ref::<interactions::WaitError>().map_or(reason,|e|e.0);
                                    #[cfg(not(feature="combined-preview"))]
                                    let reason = if capabilities::effects(tx,&rid)?.iter().any(|e|e["outcome"]=="error") {
                                        "Application callback failed. Reconcile any effects before retrying."
                                    } else { reason };
                                    store::finish(tx, &rid, "failed", None, Some(reason), None)
                                }
                            })
                            .await
                        {
                            eprintln!("Could not persist turn: {e}")
                        }
                    });
                    continue;
                }
                Ok(None) => {}
                Err(e) => eprintln!("Could not claim turn: {e}"),
            }
            drop(permit);
            let _ = tokio::time::timeout(Duration::from_secs(1), updates.changed()).await;
        }
    });
}
async fn claim(s: &Server) -> Result<Option<Work>> {
    let Some(rid) = s
        .db(|c| {
            Ok(c.query_row(
                "SELECT rid FROM runs WHERE status='queued' AND NOT EXISTS
                 (SELECT 1 FROM run_options WHERE run=rid AND due>?) ORDER BY rowid LIMIT 1",
                [now()],
                |r| r.get::<_, String>(0),
            )
            .optional()?)
        })
        .await?
    else {
        return Ok(None);
    };
    s.write(move |tx| {
        if tx.execute("UPDATE runs SET status='running' WHERE rid=? AND status='queued'", [&rid])? == 0 {
            return Ok(None);
        }
        let (sid, input, definition): (String, String, String) = tx.query_row("SELECT sid,request,definition FROM runs JOIN sessions USING(sid) JOIN revisions ON sessions.agent=revisions.name WHERE rid=?", [&rid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        store::event(tx, &sid, Some(&rid), "model_requested", json!({}))?;
        Ok(Some(Work { sid, rid, input, definition: serde_json::from_str(&definition)? }))
    })
    .await
}

pub(super) async fn execute(
    s: &Shared,
    work: Work,
    trial: Option<&std::path::Path>,
    slot: &mut Option<tokio::sync::OwnedSemaphorePermit>,
) -> Result<(String, Option<Value>)> {
    let d = &work.definition;
    ensure!(
        d.endpoint == s.active.endpoint,
        "The pinned endpoint is no longer configured"
    );
    let mut provider = ModelProvider::chat_completions("Local").base_url(&d.endpoint);
    if env::var_os("OW_MODEL_KEY").is_some() {
        provider = provider.credentials(Credentials::from_env("OW_MODEL_KEY").memory_only());
    }
    // One private root per durable session. Trials get independent disposable roots.
    let root = trial
        .map(|p| p.to_owned())
        .unwrap_or_else(|| s.root.join("sessions").join(&work.sid));
    let builder = Harness::builder()
        .state_dir(root.join("runtime"))
        .persist_sessions(true)
        .sandbox(Sandbox::Off)
        .recording(RecordingConfig::sqlite(root.join("recording.sqlite")))
        .model_provider(provider);
    #[cfg(not(feature = "combined-preview"))]
    let builder = builder.executable(env::current_exe()?);
    let h = builder.embedded().await?;
    let result = infer(s, &h, work, slot).await;
    if let Err(e) = h.shutdown().await {
        eprintln!("Host shutdown failed: {e}")
    }
    result
}
async fn infer(
    s: &Shared,
    h: &Harness,
    work: Work,
    _slot: &mut Option<tokio::sync::OwnedSemaphorePermit>,
) -> Result<(String, Option<Value>)> {
    let d = work.definition.clone();
    capabilities::install(h, s, &d, &work.sid, &work.rid).await?;
    let mut prompt = d.instructions.clone();
    for (name, content) in capabilities::SKILLS {
        if d.skills.iter().any(|k| k == name) {
            prompt.push_str(&format!("\n{name}: {content}"));
        }
    }
    #[cfg(feature = "combined-preview")]
    let (agent_name, namespace) = ("support", "support");
    #[cfg(not(feature = "combined-preview"))]
    let (agent_name, namespace) = (d.family.as_str(), "app");
    let approvals = if d.tools.is_empty() {
        Approvals::default()
    } else {
        Approvals::Never
    };
    #[cfg(feature = "combined-preview")]
    let ask_user = false;
    #[cfg(not(feature = "combined-preview"))]
    let (approvals, ask_user) = {
        let r = &d.registration;
        let mode = if let Some(model) = &r.reviewer_model {
            Approvals::Auto(openworker_sdk::agents::ModelChoice {
                connection: "Local".into(),
                model: model.clone(),
                notify_on_session_state: None,
            })
        } else if r.tool_approvals {
            Approvals::Always
        } else {
            approvals
        };
        (mode, r.ask_user)
    };
    #[cfg(feature = "combined-preview")]
    let workflow = false;
    #[cfg(not(feature = "combined-preview"))]
    let workflow = d.registration.workflow;
    let agent = h
        .create_agent(
            Agent::new(agent_name)
                .instructions(prompt)
                .model("Local", d.model.clone())
                .tools(d.tools.iter().map(|k| format!("{namespace}.{k}")))
                .approvals(approvals)
                .planning(workflow)
                .memory(workflow)
                .scheduling(false)
                .builtin_tools(BuiltinTools {
                    ask_user: Some(ask_user),
                    read_history: Some(workflow),
                }),
        )
        .await?;
    let list = h.client().request("session/list", json!({})).await?;
    let session = match list["sessions"]
        .as_array()
        .context("Missing session list")?
        .as_slice()
    {
        [] => {
            #[cfg(not(feature="combined-preview"))]
            let options = {
                let sid=work.sid.clone();
                let config: Option<String> = s.db(move |c| {
                    Ok(c.query_row("SELECT config FROM session_recall WHERE sid=?", [sid], |r| r.get(0)).optional()?)
                }).await?;
                let options=openworker_sdk::SessionOptions::default();
                match config {
                    Some(raw)=>options.builtin_auto_recall(serde_json::from_str(&raw)?),
                    None=>options,
                }
            };
            #[cfg(feature="combined-preview")]
            let options=openworker_sdk::SessionOptions::default();
            agent.new_session_with(options).await?
        },
        [row] => {
            agent
                .resume_session(SessionRef {
                    session_id: row["id"].as_str().context("Invalid session")?.into(),
                    agent: agent_name.into(),
                    team: None,
                })
                .await?
        }
        _ => bail!("Ambiguous session root"),
    };
    // Dropped when this run ends, which is before its engine is stopped.
    #[cfg(not(feature = "combined-preview"))]
    let _attached = callbacks::attach(h, s, &d, &work.sid, &work.rid, session.id()).await;
    let mut updates = s.updates.subscribe();
    let cancelled = || {
        let rid = work.rid.clone();
        s.db(move |c| {
            Ok(c.query_row(
                "SELECT EXISTS(SELECT 1 FROM runs WHERE rid=? AND status='cancelling')",
                [rid],
                |r| r.get::<_, bool>(0),
            )?)
        })
    };
    if cancelled().await? {
        bail!("Cancelled before submission")
    }
    if workflow {
        let rid = work.rid.clone();
        let compact = s
            .db(move |c| {
                Ok(
                    c.query_row("SELECT compact FROM run_options WHERE run=?", [rid], |r| {
                        r.get::<_, bool>(0)
                    })
                    .optional()?
                    .unwrap_or(false),
                )
            })
            .await?;
        if compact {
            let report = session
                .compact_with_options(openworker_sdk::ManualCompactionOptions {
                    additional_instructions: None,
                    keep_recent_tokens: Some(0),
                })
                .await;
            #[cfg(not(feature = "combined-preview"))]
            let report = report
                .map_err(|_| interactions::WaitError("Compaction failed before submission"))?;
            #[cfg(feature = "combined-preview")]
            let report = report?;
            let sid = work.sid.clone();
            let rid = work.rid.clone();
            s.write(move |tx| {
                store::event(
                    tx,
                    &sid,
                    Some(&rid),
                    "context_compaction",
                    json!({"compacted":report.is_some()}),
                )
            })
            .await?;
        }
    }
    if cancelled().await? {
        bail!("Cancelled before submission")
    }
    let run = session.send_with_id(&work.rid, &work.input).await?;
    #[cfg(not(feature = "combined-preview"))]
    let mut reported = std::collections::HashSet::new();
    let response = loop {
        let result = async {
            #[cfg(not(feature = "combined-preview"))]
            if workflow || work.definition.registration.reviewer_model.is_some() {
                interactions::review_events(s, &work, &run, &mut reported).await?;
            }
            Ok::<_, anyhow::Error>(run.result().await?)
        };
        tokio::pin!(result);
        let outcome = loop {
            tokio::select! {
                result=&mut result=>break result?,
                _=updates.changed()=>{
                    if cancelled().await?{session.cancel().await?;bail!("Cancelled")}
                    #[cfg(not(feature="combined-preview"))]
                    workflow::deliver(s,h,&session,&work).await?;
                }
            }
        };
        #[cfg(not(feature = "combined-preview"))]
        if outcome.status == RunStatus::Interrupted && !outcome.interruptions.is_empty() {
            for item in &outcome.interruptions {
                let decision = match interactions::decide(s, &work, item, _slot).await {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = session.cancel().await;
                        return Err(e);
                    }
                };
                if cancelled().await? {
                    session.cancel().await?;
                    bail!("Cancelled")
                }
                workflow::deliver(s, h, &session, &work).await?;
                session.respond(item, decision).await?;
            }
            continue;
        }
        break outcome;
    };
    ensure!(
        response.status == RunStatus::Completed,
        "Model turn ended with {:?}",
        response.status
    );
    let mut usage = None;
    if let Some(tid) = response.turn_id {
        let obs = h.observability();
        let _ = obs.flush(3000).await;
        #[cfg(not(feature = "combined-preview"))]
        if let Ok(timeline) = obs
            .timeline(TraceQuery::turn(session.id(), tid.clone()))
            .await
        {
            let rid = work.rid.clone();
            let steps = serde_json::to_string(&timeline.page.steps)?;
            s.write(move |tx| {
                tx.execute(
                    "INSERT OR REPLACE INTO timelines VALUES(?,?)",
                    params![rid, steps],
                )?;
                Ok(())
            })
            .await?;
        }
        if let Ok(record) = obs.run_record(TraceQuery::turn(session.id(), tid)).await {
            usage = Some(serde_json::to_value(record.usage.agent)?);
        }
    }
    let (reply, hits) = capabilities::output(
        &d,
        response.final_output.context("Missing assistant message")?,
    );
    if !hits.is_empty() {
        let rid = work.rid.clone();
        s.write(move |tx| capabilities::record(tx, &rid, &hits))
            .await?;
    }
    #[cfg(not(feature = "combined-preview"))]
    callbacks::evaluate(s, &d, &work, &reply).await?;
    Ok((reply, usage))
}

pub(super) fn attr(k: &str, v: &str) -> Value {
    json!({"key":k,"value":{"stringValue":v}})
}
fn next_batch(
    c: &Connection,
    destination: Option<String>,
    allow_content: bool,
    project: Option<String>,
) -> Result<Option<(String, Value)>> {
    #[cfg(feature = "combined-preview")]
    let eligible = "?1 IS NULL";
    #[cfg(not(feature = "combined-preview"))]
    let eligible = "EXISTS(SELECT 1 FROM dispatch WHERE run=rid AND destination=?1)";
    let mut stmt = c.prepare(
        &format!("SELECT rid,sid,status,request,answer,started,ended,usage,definition,capture,coalesce(source,'application'),tag
 FROM runs JOIN sessions USING(sid) JOIN revisions ON sessions.agent=revisions.name LEFT JOIN origins USING(sid) LEFT JOIN session_tags USING(sid)
 WHERE ended IS NOT NULL AND exported=0 AND {eligible} ORDER BY runs.rowid LIMIT 1"),
    )?;
    let mut q = stmt.query([destination])?;
    let Some(r) = q.next()? else { return Ok(None) };
    let rid: String = r.get(0)?;
    let sid: String = r.get(1)?;
    let status: String = r.get(2)?;
    let d: Definition = serde_json::from_str(&r.get::<_, String>(8)?)?;
    let capture = allow_content && r.get::<_, bool>(9)?;
    let service = project.unwrap_or_else(|| d.service());
    let mut common = vec![
        attr("openworker.project.id", &service),
        attr("openworker.agent.id", &d.family),
        attr("openworker.variation.id", &d.variation),
        attr("gen_ai.conversation.id", &sid),
        attr("gen_ai.turn.id", &rid),
        attr("gen_ai.agent.name", &d.family),
        attr("gen_ai.agent.version", &d.variation),
        attr("openworker.variation", &d.variation),
        attr("openworker.revision", &d.name()),
        attr("openworker.routing.origin", &r.get::<_, String>(10)?),
    ];
    if let Some(tag) = r.get::<_, Option<String>>(11)? {
        common.push(attr("observe.tag", &tag));
    }
    let mut attrs = common.clone();
    attrs.extend([
        attr("gen_ai.request.model", &d.model),
        attr("openworker.outcome", &status),
    ]);
    if capture {
        for (key, i) in [("gen_ai.prompt", 3), ("gen_ai.completion", 4)] {
            if let Some(v) = r.get::<_, Option<String>>(i)? {
                attrs.push(attr(key, &v));
            }
        }
    }
    if let Some(u) = r.get::<_, Option<String>>(7)? {
        let usage: Value = serde_json::from_str(&u)?;
        for k in ["input", "output"] {
            if let Some(n) = usage[k].as_u64() {
                attrs.push(json!({"key":format!("gen_ai.usage.{k}_tokens"),"value":{"intValue":n.to_string()}}));
            }
        }
    }
    for k in ["observe.turn.complete", "observe.tools.complete"] {
        attrs.push(json!({"key":k,"value":{"boolValue":true}}))
    }
    let effects = capabilities::effects(c, &rid)?;
    #[cfg(not(feature = "combined-preview"))]
    attrs.push(attr(
        "observe.guardrails",
        &d.registration.guard_evidence(&effects).to_string(),
    ));
    let start = r.get::<_, i64>(5)?;
    let end = r.get::<_, i64>(6)?.max(start);
    let parent = &digest(&rid)[..16];
    let mut spans = vec![
        json!({"traceId":rid,"spanId":parent,"name":"agent.turn","attributes":attrs,
    "startTimeUnixNano":format!("{start}000000"),"endTimeUnixNano":format!("{end}000000"),"status":{"code":if status=="completed"{1}else{2}}}),
    ];
    for (i, item) in effects.into_iter().enumerate() {
        let mut fields = common.clone();
        let operation = if let Some(name) = item["evaluation"].as_str() {
            fields.push(attr("observe.eval.name", name));
            if let Some(status @ ("pass" | "fail")) = item["status"].as_str() {
                fields.push(
                    json!({"key":"observe.eval.passed","value":{"boolValue":status=="pass"}}),
                );
            }
            fields.push(attr(
                "openworker.outcome",
                item["status"].as_str().unwrap_or("unknown"),
            ));
            "inline.eval".to_owned()
        } else if let Some(name) = item["tool"].as_str() {
            fields.push(attr("gen_ai.tool.name", name));
            fields.push(attr(
                "openworker.outcome",
                item["outcome"].as_str().unwrap_or("ok"),
            ));
            if capture {
                fields.push(attr(
                    "gen_ai.tool.call.arguments",
                    &item["input"].to_string(),
                ));
                fields.push(attr("gen_ai.tool.call.result", &item["output"].to_string()));
            }
            "execute_tool".to_owned()
        } else {
            if let Some(target) = item["target"].as_str() {
                fields.push(attr("observe.guardrail.tool", target));
                fields.push(attr(
                    "observe.guardrail.name",
                    item["rule"].as_str().unwrap_or_default(),
                ));
                fields.push(attr(
                    "observe.guardrail.action",
                    item["action"].as_str().unwrap_or_default(),
                ));
            }
            fields.push(attr(
                "openworker.sandbox.enforcement",
                item["action"].as_str().unwrap_or("redacted"),
            ));
            format!(
                "guardrail.{} · {}",
                item["phase"].as_str().unwrap_or("input"),
                item["rule"].as_str().unwrap_or_default()
            )
        };
        let at = item["start"].as_i64().unwrap_or(
            if item["phase"] == "output" || item.get("evaluation").is_some() {
                end
            } else {
                start
            },
        );
        let until = item["end"].as_i64().unwrap_or(at).max(at);
        spans.push(json!({"traceId":rid,"parentSpanId":parent,"spanId":&digest(&format!("{rid}-{i}"))[..16],"name":operation,"attributes":fields,
        "startTimeUnixNano":format!("{at}000000"),"endTimeUnixNano":format!("{until}000000"),"status":{"code":1}}));
    }
    let batch = json!({"resourceSpans":[{"resource":{"attributes":[attr("service.name",&service)]},"scopeSpans":[{"scope":{"name":"openworker.sdk"},"spans":spans}]}]});
    Ok(Some((rid, batch)))
}
// Stable span IDs make the outbox idempotent across a crash after ingest.
async fn export_one(s: &Server) -> Result<bool> {
    #[cfg(feature = "combined-preview")]
    let destination = None;
    #[cfg(not(feature = "combined-preview"))]
    let destination = s.observe.destination_key();
    #[cfg(not(feature = "combined-preview"))]
    let project = s.observe.project.clone();
    #[cfg(feature = "combined-preview")]
    let project = None;
    let capture = s.observe.captures_content();
    let Some((rid, batch)) = s
        .db(move |c| next_batch(c, destination, capture, project))
        .await?
    else {
        return Ok(false);
    };
    s.observe.record(batch).await?;
    s.write(move |tx| {
        tx.execute("UPDATE runs SET exported=1 WHERE rid=?", [rid])?;
        Ok(())
    })
    .await?;
    Ok(true)
}
