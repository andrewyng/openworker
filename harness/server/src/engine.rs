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
    let publisher = s.clone();
    tokio::spawn(async move {
        let mut updates = publisher.updates.subscribe();
        loop {
            match export_one(&publisher).await {
                Ok(true) => continue,
                Err(e) => eprintln!("Observe delivery pending: {e}"),
                _ => {}
            }
            let _ = tokio::time::timeout(Duration::from_secs(1), updates.changed()).await;
        }
    });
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
                        let _permit = permit;
                        let rid = work.rid.clone();
                        let result = execute(&state, work, None).await;
                        if let Err(e) = state
                            .write(move |tx| match result {
                                Ok((answer, usage)) => store::finish(tx, &rid, "completed", Some(&answer), None, usage),
                                Err(e) => {
                                    eprintln!("Turn {rid} failed: {e}");
                                    store::finish(tx, &rid, "failed", None, Some("Inference failed. Check the configured model and server logs."), None)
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
                "SELECT rid FROM runs WHERE status='queued' ORDER BY rowid LIMIT 1",
                [],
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
    let h = Harness::builder()
        .state_dir(root.join("runtime"))
        .persist_sessions(true)
        .sandbox(Sandbox::Off)
        .recording(RecordingConfig::sqlite(root.join("recording.sqlite")))
        .model_provider(provider)
        .embedded()
        .await?;
    let result = infer(s, &h, work).await;
    if let Err(e) = h.shutdown().await {
        eprintln!("Host shutdown failed: {e}")
    }
    result
}
async fn infer(s: &Shared, h: &Harness, work: Work) -> Result<(String, Option<Value>)> {
    let d = work.definition;
    capabilities::install(h, s, &d, &work.sid, &work.rid).await?;
    let mut prompt = d.instructions.clone();
    for (name, content) in capabilities::SKILLS {
        if d.skills.iter().any(|k| k == name) {
            prompt.push_str(&format!("\n{name}: {content}"));
        }
    }
    let agent = h
        .create_agent(
            Agent::new("support")
                .instructions(prompt)
                .model("Local", d.model.clone())
                .tools(d.tools.iter().map(|k| format!("support.{k}")))
                .approvals(if d.tools.is_empty() {
                    Approvals::default()
                } else {
                    Approvals::Never
                })
                .planning(false)
                .memory(false)
                .scheduling(false)
                .builtin_tools(BuiltinTools {
                    ask_user: Some(false),
                    read_history: Some(false),
                }),
        )
        .await?;
    let list = h.client().request("session/list", json!({})).await?;
    let session = match list["sessions"]
        .as_array()
        .context("Missing session list")?
        .as_slice()
    {
        [] => agent.new_session().await?,
        [row] => {
            agent
                .resume_session(SessionRef {
                    session_id: row["id"].as_str().context("Invalid session")?.into(),
                    agent: "support".into(),
                    team: None,
                })
                .await?
        }
        _ => bail!("Ambiguous session root"),
    };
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
    let run = session.send_with_id(&work.rid, &work.input).await?;
    let result = run.result();
    tokio::pin!(result);
    let response = loop {
        tokio::select! {
            result=&mut result=>break result?,
            _=updates.changed()=>if cancelled().await?{session.cancel().await?;bail!("Cancelled")}
        }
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
        if let Ok(record) = obs.run_record(TraceQuery::turn(session.id(), tid)).await {
            usage = Some(serde_json::to_value(record.usage.agent)?);
        }
    }
    let (reply, hits) = capabilities::output(
        &d,
        response.final_output.context("Missing assistant message")?,
    );
    if !hits.is_empty() {
        s.write(move |tx| capabilities::record(tx, &work.rid, &hits))
            .await?;
    }
    Ok((reply, usage))
}

fn attr(k: &str, v: &str) -> Value {
    json!({"key":k,"value":{"stringValue":v}})
}
fn next_batch(c: &Connection) -> Result<Option<(String, Value)>> {
    let mut stmt = c.prepare(
        "SELECT rid,sid,status,request,answer,started,ended,usage,definition,capture,coalesce(source,'application'),tag
 FROM runs JOIN sessions USING(sid) JOIN revisions ON sessions.agent=revisions.name LEFT JOIN origins USING(sid) LEFT JOIN session_tags USING(sid)
 WHERE ended IS NOT NULL AND exported=0 ORDER BY runs.rowid LIMIT 1",
    )?;
    let mut q = stmt.query([])?;
    let Some(r) = q.next()? else { return Ok(None) };
    let rid: String = r.get(0)?;
    let sid: String = r.get(1)?;
    let status: String = r.get(2)?;
    let d: Definition = serde_json::from_str(&r.get::<_, String>(8)?)?;
    let capture = r.get::<_, bool>(9)?;
    let mut common = vec![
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
    let start = r.get::<_, i64>(5)?;
    let end = r.get::<_, i64>(6)?.max(start);
    let parent = &digest(&rid)[..16];
    let mut spans = vec![
        json!({"traceId":rid,"spanId":parent,"name":"agent.turn","attributes":attrs,
    "startTimeUnixNano":format!("{start}000000"),"endTimeUnixNano":format!("{end}000000"),"status":{"code":if status=="completed"{1}else{2}}}),
    ];
    for (i, item) in capabilities::effects(c, &rid)?.into_iter().enumerate() {
        let mut fields = common.clone();
        let operation = if let Some(name) = item["tool"].as_str() {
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
        let at = item["start"]
            .as_i64()
            .unwrap_or(if item["phase"] == "output" {
                end
            } else {
                start
            });
        let until = item["end"].as_i64().unwrap_or(at).max(at);
        spans.push(json!({"traceId":rid,"parentSpanId":parent,"spanId":&digest(&format!("{rid}-{i}"))[..16],"name":operation,"attributes":fields,
        "startTimeUnixNano":format!("{at}000000"),"endTimeUnixNano":format!("{until}000000"),"status":{"code":1}}));
    }
    let batch = json!({"resourceSpans":[{"resource":{"attributes":[attr("service.name",&d.service())]},"scopeSpans":[{"scope":{"name":"openworker.sdk"},"spans":spans}]}]});
    Ok(Some((rid, batch)))
}
// Stable span IDs make the outbox idempotent across a crash after ingest.
async fn export_one(s: &Server) -> Result<bool> {
    let Some((rid, batch)) = s.db(next_batch).await? else {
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
