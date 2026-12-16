use super::*;
use axum::{body::Bytes, http::HeaderMap};
use opentelemetry_proto::tonic::{
    collector::trace::v1::ExportTraceServiceRequest,
    common::v1::{any_value, KeyValue},
};
use prost::Message;

fn attr(items: &[KeyValue], capture: bool) -> Value {
    let mut map = json!({});
    for kv in items {
        let key = &kv.key;
        let metadata = matches!(
            key.as_str(),
            "service.name"
                | "service.version"
                | "service.instance.id"
                | "openworker.session.hash"
                | "session.id"
                | "gen_ai.conversation.id"
                | "openworker.turn.hash"
                | "gen_ai.turn.id"
                | "openworker.operation"
                | "gen_ai.operation.name"
                | "openworker.outcome"
                | "gen_ai.request.model"
                | "gen_ai.response.model"
                | "gen_ai.tool.name"
                | "gen_ai.usage.input_tokens"
                | "gen_ai.usage.output_tokens"
                | "openworker.sandbox.enforcement"
                | "openworker.policy.digest"
                | "observe.tag"
                | "observe.complete"
                | "observe.cost_usd"
                | "observe.turn.complete"
                | "observe.tools.complete"
                | "openworker.timing.known"
                | "observe.eval.name"
                | "observe.eval.passed"
                | "gen_ai.agent.name"
                | "gen_ai.agent.version"
        );
        if !metadata && !capture {
            continue;
        }
        use any_value::Value::*;
        let Some(v) = kv.value.as_ref().and_then(|v| v.value.as_ref()) else {
            continue;
        };
        let value = match v {
            StringValue(s) => json!(s),
            IntValue(i) => json!(i),
            DoubleValue(n) => json!(n),
            BoolValue(b) => json!(b),
            _ if capture => json!(kv.value),
            _ => continue,
        };
        map[key] = value;
    }
    map
}
fn first(m: &Value, keys: &[&str]) -> Value {
    keys.iter()
        .find_map(|k| m.get(k))
        .cloned()
        .unwrap_or_default()
}
fn hex(b: &[u8], len: usize) -> Result<String> {
    ensure!(
        b.len() == len && b.iter().any(|n| *n > 0),
        "Invalid trace or span ID"
    );
    Ok(b.iter().map(|v| format!("{v:02x}")).collect())
}
fn ingest(c: &mut Connection, req: ExportTraceServiceRequest, capture: bool) -> Result<()> {
    let tx = c.transaction()?;
    let mut count = 0;
    let mut size = 0;
    for batch in req.resource_spans {
        let res = attr(&batch.resource.unwrap_or_default().attributes, capture);
        let service = res["service.name"].as_str().unwrap_or("unknown_service");
        ensure!(
            !service.is_empty() && service.len() <= 256 && res.to_string().len() < 65536,
            "Invalid service or oversized resource"
        );
        for scope in batch.scope_spans {
            for s in scope.spans {
                count += 1;
                ensure!(count <= 4000, "Split this batch into at most 4000 spans");
                let trace = hex(&s.trace_id, 16)?;
                let span = hex(&s.span_id, 8)?;
                let parent = if s.parent_span_id.is_empty() {
                    None
                } else {
                    Some(hex(&s.parent_span_id, 8)?)
                };
                let a = attr(&s.attributes, capture);
                let session = first(
                    &a,
                    &[
                        "openworker.session.hash",
                        "gen_ai.conversation.id",
                        "session.id",
                    ],
                );
                let sid = session.as_str().filter(|s| !s.is_empty()).unwrap_or(&trace);
                ensure!(sid.len() <= 512, "Invalid session ID");
                let start = s.start_time_unix_nano / 1_000_000;
                let end = s.end_time_unix_nano / 1_000_000;
                ensure!(end >= start, "Invalid timestamp order");
                let status = s.status.unwrap_or_default().code;
                let outcome = if status == 2 {
                    "error"
                } else {
                    a["openworker.outcome"].as_str().unwrap_or(if status == 1 {
                        "ok"
                    } else {
                        "unset"
                    })
                };
                let turn = first(&a, &["openworker.turn.hash", "gen_ai.turn.id"]);
                let v = json!({
                "session_hash":sid,"trace_id":trace,"span_id":span,"parent_span_id":parent,"turn_hash":turn,
                "operation":s.name,"started_ms":start,"ended_ms":end,"duration_us":s.end_time_unix_nano.saturating_sub(s.start_time_unix_nano)/1000,
                "model":first(&a,&["gen_ai.response.model","gen_ai.request.model"]),"tool":a["gen_ai.tool.name"],"outcome":outcome,
                "usage":{"input":a["gen_ai.usage.input_tokens"],"output":a["gen_ai.usage.output_tokens"]},
                "input":first(&a,&["gen_ai.tool.call.arguments","gen_ai.input.messages","gen_ai.prompt","input.value"]),
                "output":first(&a,&["gen_ai.tool.call.result","gen_ai.output.messages","gen_ai.completion","output.value"]),
                "release":a.get("gen_ai.agent.version").unwrap_or(&res["service.version"]),
                "scope":scope.scope.as_ref().map(|v|&v.name),"resource":res,"attributes":a,"status":status,
                "enforcement":a["openworker.sandbox.enforcement"],"tag":a["observe.tag"],"cost":a["observe.cost_usd"],
                "closed":a["observe.complete"],"turn_closed":a["observe.turn.complete"]
                });
                let data = v.to_string();
                size += data.len();
                ensure!(size <= 16_000_000, "Expanded batch too large");
                tx.execute("INSERT INTO spans(app,sid,trace,span,start,end,received,data) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(app,trace,span) DO NOTHING",params![service,sid,trace,span,start,end,now(),data])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}
pub async fn receive(
    State(app): State<App>,
    headers: HeaderMap,
    body: Bytes,
) -> std::result::Result<Response, Problem> {
    let mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|x| x.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    let proto = match mime {
        "application/json" => false,
        "application/x-protobuf" => true,
        _ => {
            return Err(Problem(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Use OTLP/HTTP JSON or protobuf".into(),
            ))
        }
    };
    app.query(move |c, app| {
        let data = if proto {
            ExportTraceServiceRequest::decode(body)
                .map_err(|_| anyhow::anyhow!("Invalid protobuf"))?
        } else {
            serde_json::from_slice(&body).map_err(|_| anyhow::anyhow!("Invalid OTLP JSON"))?
        };
        ingest(c, data, app.capture)
    })
    .await?;
    Ok(if proto {
        (
            [(header::CONTENT_TYPE, "application/x-protobuf")],
            Bytes::new(),
        )
            .into_response()
    } else {
        Json(json!({})).into_response()
    })
}
