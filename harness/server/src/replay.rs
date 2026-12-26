use super::engine::{execute, Work};
use super::*;
/// A typed in-process execution link. Telemetry can never install a target.
pub struct Bridge(pub std::sync::Weak<Server>);
impl openworker_observe::Workspace for Bridge {
    fn versions(&self, service: &str) -> Result<Vec<(String, String)>> {
        let s = self.0.upgrade().context("Server stopped")?;
        let c = store::connect(&s.root)?;
        let mut choices = vec![];
        for (label, pin) in catalog::versions(&c, service)? {
            let d: Definition = serde_json::from_str(&store::definition(&c, &pin)?)?;
            if !s.active.require_approval
                && !d.require_approval
                && d.endpoint == s.active.endpoint
                && capabilities::validate(&d).is_ok()
            {
                choices.push((label, pin))
            }
        }
        Ok(choices)
    }
    fn execute(
        &self,
        service: String,
        pin: String,
        inputs: Vec<String>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send>> {
        let state = self.0.upgrade();
        Box::pin(async move {
            let s = state.context("Server stopped")?;
            let definition: Definition = s
                .db(move |c| Ok(serde_json::from_str(&store::definition(c, &pin)?)?))
                .await?;
            ensure!(
                definition.service() == service
                    && !definition.require_approval
                    && !s.active.require_approval,
                "This target is not authorized for unattended evaluation"
            );
            let _slot = s.slots.acquire().await?;
            let sid = id();
            let root = tempfile::Builder::new()
                .prefix("eval-")
                .tempdir_in(&s.root)?;
            let mut rids = vec![];
            let result = async {
                let mut tools = vec![];
                let mut messages = vec![];
                let mut tokens = Some(0u64);
                let mut reply = String::new();
                let start = now();
                for request in inputs {
                    let rid = id();
                    rids.push(rid.clone());
                    let (input, _) = capabilities::redact(&definition, &request);
                    let work = Work {
                        rid: rid.clone(),
                        sid: sid.clone(),
                        input: input.clone(),
                        definition: definition.clone(),
                    };
                    let (answer, usage) = execute(&s, work, Some(root.path()), &mut None).await.context("Trial inference failed. Check model availability.")?;
                    let effects = s.db(move |c| capabilities::effects(c, &rid)).await?;
                    tools.extend(effects.into_iter().filter(|e| e["tool"].is_string()));
                    tokens = tokens.and_then(|n| {
                        let u = usage?;
                        n.checked_add(u["input"].as_u64()?)?.checked_add(u["output"].as_u64()?)
                    });
                    messages.push(json!({"input":input,"output":answer}));
                    reply = answer;
                }
                Ok(json!({"version":definition.name(),"reply":reply,"tools":tools,"messages":messages,"input":messages.iter().filter_map(|m|m["input"].as_str()).collect::<Vec<_>>().join("\n"),"toolCoverage":true,"tokens":tokens,"ms":now()-start}))
            }
            .await;
            s.write(move |tx| {
                tx.execute("DELETE FROM cases WHERE session=?", [sid])?;
                for rid in rids {
                    tx.execute("DELETE FROM effects WHERE run=?", [rid])?;
                }
                Ok(())
            })
            .await?;
            result
        })
    }
}
