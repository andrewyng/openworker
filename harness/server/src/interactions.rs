//! The service owns the human wait. The callback deadline starts only when
//! the runtime dispatches a tool after the decision.
use super::*;
use openworker_sdk::agents::{
    ApprovalDecision, Interruption, InterruptionKind, Response as Decision,
};
use tokio::sync::OwnedSemaphorePermit;

#[derive(Debug)]
pub struct WaitError(pub &'static str);
impl std::fmt::Display for WaitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for WaitError {}

pub async fn decide(
    s: &Shared,
    work: &engine::Work,
    item: &Interruption,
    slot: &mut Option<OwnedSemaphorePermit>,
) -> Result<Decision> {
    let (kind, call) = match &item.kind {
        InterruptionKind::Approval {
            tool, arguments, ..
        } => ("approval", json!({"tool":tool,"arguments":arguments})),
        InterruptionKind::Question { question, options } => {
            ("question", json!({"question":question,"options":options}))
        }
        _ => bail!(WaitError("Unsupported interaction")),
    };
    let sid = work.sid.clone();
    let rid = work.rid.clone();
    let expires = now() + 30 * 60 * 1000;
    let pin = work.definition.name();
    let owner = s.connections.identity(&pin)?;
    let interaction = json!({"id":item.id,"kind":kind,"session_id":sid,"turn_id":rid,"native":true,
        "call":call,"expiresAt":expires,"response":null,"bundle_digest":digest(&pin),
        "schema_digest":digest(&serde_json::to_string(&work.definition.registration)?),
        "policy_digest":owner,"resource_policy_digest":digest(&json!([sid,rid,item.id,call]).to_string())});
    let mut updates = s.updates.subscribe();
    s.write(move |tx| {
        let updated = tx.execute(
            "UPDATE runs SET status='waiting',approval=?
             WHERE rid=? AND status='running'
             AND EXISTS(SELECT 1 FROM dispatch WHERE run=? AND owner=?)",
            params![interaction.to_string(), rid, rid, owner],
        )?;
        ensure!(
            updated == 1,
            WaitError("Tool owner unavailable or run cancelled")
        );
        let event = if kind == "question" {
            "question_requested"
        } else {
            "approval_requested"
        };
        store::event(tx, &sid, Some(&rid), event, interaction)
    })
    .await?;
    // Do not occupy an inference permit during human think time.
    drop(slot.take());
    loop {
        let rid = work.rid.clone();
        let (phase, pending): (String, String) = s
            .db(move |c| {
                Ok(
                    c.query_row("SELECT status,approval FROM runs WHERE rid=?", [rid], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })?,
                )
            })
            .await?;
        let request: Value = serde_json::from_str(&pending)?;
        ensure!(
            phase == "waiting" || phase == "running",
            WaitError("Decision cancelled")
        );
        ensure!(
            s.connections.identity(&pin).ok().as_deref() == request["policy_digest"].as_str(),
            WaitError("Tool owner disconnected")
        );
        if phase == "running" {
            *slot = Some(s.slots.clone().acquire_owned().await?);
            ensure!(now() < expires, WaitError("Decision expired"));
            ensure!(
                s.connections.identity(&pin).ok().as_deref() == request["policy_digest"].as_str(),
                WaitError("Tool owner disconnected")
            );
            let response = request["response"].as_str().context("Missing decision")?;
            return Ok(match (kind, response) {
                ("approval", "once") => Decision::Approve(ApprovalDecision::Once),
                ("approval", "deny") => Decision::Deny,
                ("question", text) => Decision::Answer(text.to_owned()),
                _ => bail!(WaitError("Invalid interaction response")),
            });
        }
        ensure!(now() < expires, WaitError("Decision expired"));
        let _ = tokio::time::timeout(Duration::from_secs(2), updates.changed()).await;
    }
}

/// The SDK replays earlier decisions on resume. Persist each origin once
/// per interaction, including escalation from reviewer to human.
pub async fn review_events(
    s: &Shared,
    work: &engine::Work,
    run: &openworker_sdk::agents::Run,
    reported: &mut std::collections::HashSet<(String, String)>,
) -> Result<()> {
    use futures_util::StreamExt;
    use openworker_sdk::agents::RunEvent;
    let mut events = run.events();
    while let Some(next) = events.next().await {
        let event = next?;
        if let RunEvent::PlanUpdated { plan, .. } = &event {
            if reported.insert(("plan".into(), digest(&plan.to_string()))) {
                let (sid, rid, plan) = (work.sid.clone(), work.rid.clone(), plan.clone());
                s.write(move |tx| store::event(tx, &sid, Some(&rid), "plan_updated", plan))
                    .await?;
            }
        }
        if let RunEvent::ApprovalDecision { decision, .. } = event {
            if reported.insert((decision.interaction_id.clone(), decision.origin.clone())) {
                let sid = work.sid.clone();
                let rid = work.rid.clone();
                s.write(move |tx| {
                    store::event(tx, &sid, Some(&rid), "approval_decision", json!(decision))
                })
                .await?;
            }
        }
    }
    Ok(())
}
