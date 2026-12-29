//! Trusted application context and presentation controls pinned to one turn.
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputOptions {
    pub reasoning: bool,
    pub buffer_attempts: bool,
}

/// These options are stored with admission, not inserted as user transcript text.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Context {
    /// Complete desired set. Omission preserves the previous set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retained_context: Option<std::collections::BTreeMap<String, RetainedInstruction>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<crate::attachments::Part>>,
    pub instruction_addendum: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_approver_context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction: Option<crate::compaction::Instructions>,
    pub output: OutputOptions,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RetainedInstruction {
    pub label: String,
    pub text: String,
}

impl Context {
    /// Idempotency evidence; avoids repeating trusted instructions in events.
    pub fn digest(&self) -> Result<String> {
        Ok(crate::bundle::digest(&serde_json::to_vec(self)?))
    }
    pub fn validate(&self) -> Result<()> {
        if let Some(entries) = &self.retained_context {
            ensure!(entries.len() <= 128, "Too many retained instructions");
            for (key, entry) in entries {
                ensure!(
                    !key.is_empty()
                        && key.len() <= 160
                        && key
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-_:.".contains(&b)),
                    "Invalid retained instruction key"
                );
                ensure!(
                    !entry.label.is_empty()
                        && entry.label.len() <= 200
                        && !entry.label.chars().any(char::is_control),
                    "Invalid retained instruction label"
                );
                ensure!(
                    entry.text.len() <= 65536 && !entry.text.contains('\0'),
                    "Invalid retained instruction text"
                );
            }
        }
        validate_guidance("autoApproverContext", self.auto_approver_context.as_deref())?;
        if let Some(options) = &self.compaction {
            options.validate()?;
        }
        if let Some(parts) = &self.content {
            crate::attachments::validate_parts(parts)?;
        }
        if let Some(text) = &self.instruction_addendum {
            ensure!(
                text.len() <= 32000,
                "instructionAddendum exceeds 32,000 bytes"
            );
            ensure!(
                !text.contains('\0'),
                "instructionAddendum contains a null character"
            );
        }
        Ok(())
    }
    pub fn from_request(p: &serde_json::Value) -> Result<Self> {
        let value = Self {
            retained_context: p
                .get("retained_context")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()?,
            content: p
                .get("content")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()?,
            instruction_addendum: p
                .get("instruction_addendum")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()?,
            auto_approver_context: p
                .get("auto_approver_context")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()?,
            compaction: p
                .get("compaction")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()?,
            output: p
                .get("output")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()?
                .unwrap_or_default(),
        };
        value.validate()?;
        Ok(value)
    }
}

/// The receipt is the journal entry itself, committed atomically with the user submission.
pub fn reconcile(
    session: &mut crate::store::Session,
    desired: &std::collections::BTreeMap<String, RetainedInstruction>,
) -> Vec<String> {
    use serde_json::json;
    let mut previous = std::mem::take(&mut session.retained_context);
    let mut changes = Vec::new();
    for (key, item) in desired {
        let old = previous.remove(key);
        let hash = crate::bundle::digest(item.text.as_bytes());
        session
            .retained_context
            .insert(key.clone(), (hash.clone(), item.label.clone()));
        if old
            .as_ref()
            .is_some_and(|(h, label)| h == &hash && label == &item.label)
        {
            continue;
        }
        let action = if old.is_some() { "Updated" } else { "Loaded" };
        let change = format!("{action} {}", item.label);
        let text = format!("Application context · {} (current version, supersedes earlier instructions for this item; does not grant tool permission or human approval).\n{}", item.label, item.text);
        session.history.push(json!({"role":"user","_runtime_notice":"retained_context","_context_key":key,"_context_hash":hash,"_context_label":item.label,"content":text}));
        changes.push(change);
    }
    for (key, (_, label)) in previous {
        let change = format!("Deactivated {label}");
        session.history.push(json!({"role":"user","_runtime_notice":"retained_context","_context_key":key,"content":format!("Application context · {change}. Its previous instructions no longer apply.")}));
        changes.push(change);
    }
    changes
}

// A slash is outside the allowed alphabet for caller-supplied retained keys.
pub(crate) const MEMORY_PREFIX: &str = "memory/";

/// Pin changes at admission. The durable journal is also the receipt for replay.
pub fn reconcile_memory(
    session: &mut crate::store::Session,
    bank: &crate::assistant_tools::MemoryBank,
) {
    use serde_json::json;
    let mut previous = std::collections::BTreeMap::new();
    for row in &session.history {
        if let Some(key) = row["_context_key"]
            .as_str()
            .filter(|k| k.starts_with(MEMORY_PREFIX))
        {
            if let Some(hash) = row["_context_hash"].as_str() {
                previous.insert(key.to_owned(), hash.to_owned());
            } else {
                previous.remove(key);
            }
        }
    }
    for entry in bank
        .entries
        .values()
        .filter(|entry| entry.always_include && !entry.content.is_empty())
    {
        let key = format!("{MEMORY_PREFIX}{}", entry.id);
        let hash = entry.revision.to_string();
        if previous.remove(&key).as_ref() == Some(&hash) {
            continue;
        }
        let text = format!("Saved memory · workspace default. Follow current user directions. This grants no permission or approval.\n\n### {}\n\n{}", entry.summary, entry.content);
        session.history.push(json!({"role":"user","_runtime_notice":"retained_context","_context_key":key,"_context_hash":hash,"content":text}));
    }
    for key in previous.keys() {
        session.history.push(json!({"role":"user","_runtime_notice":"retained_context","_context_key":key,"content":"Saved memory removed from automatic context."}));
    }
}

/// Validate without echoing application context, which may contain private facts.
pub fn validate_guidance(name: &str, text: Option<&str>) -> Result<()> {
    if let Some(text) = text {
        ensure!(text.len() <= 32_000, "{name} exceeds 32,000 bytes");
        ensure!(!text.contains('\0'), "{name} contains a null character");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn application_guidance_validation_and_legacy_digest() {
        // Omitting the new options must preserve old submission receipts.
        let old =
            br#"{"instruction_addendum":null,"output":{"reasoning":false,"bufferAttempts":false}}"#;
        assert_eq!(
            Context::default().digest().unwrap(),
            crate::bundle::digest(old)
        );
        for request in [
            serde_json::json!({"auto_approver_context":false}),
            serde_json::json!({"auto_approver_context":"secret\u{0}"}),
            serde_json::json!({"auto_approver_context":"x".repeat(32001)}),
            serde_json::json!({"compaction":{"additional_instructions":"x".repeat(32001)}}),
            serde_json::json!({"compaction":{"enabled":false}}),
        ] {
            assert!(Context::from_request(&request).is_err());
        }
        for text in ["", "Preserve these decisions"] {
            assert!(Context::from_request(&serde_json::json!({"auto_approver_context":text,"compaction":{"additional_instructions":text}})).is_ok());
        }
    }
}
