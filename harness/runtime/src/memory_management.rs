//! Operations available to trusted applications only. Scope comes from the session.
use super::{now, Memory, MemoryBank};
use anyhow::{ensure, Context, Result};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewMemory {
    key: Option<String>,
    summary: String,
    content: String,
    #[serde(default)]
    always_include: bool,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum MemoryCommand {
    List,
    Initialize {
        entries: Vec<NewMemory>,
    },
    Create {
        entry: NewMemory,
    },
    Update {
        id: String,
        expected_revision: u64,
        summary: Option<String>,
        content: Option<String>,
        always_include: Option<bool>,
    },
    Delete {
        id: String,
        expected_revision: u64,
    },
}

impl MemoryCommand {
    pub fn requests_inclusion(&self) -> bool {
        match self {
            Self::Initialize { entries } => entries.iter().any(|m| m.always_include),
            Self::Create { entry } => entry.always_include,
            Self::Update { always_include, .. } => *always_include == Some(true),
            _ => false,
        }
    }
}
impl MemoryBank {
    pub fn manage(&mut self, command: MemoryCommand) -> Result<bool> {
        if matches!(command, MemoryCommand::List)
            || (self.initialized && matches!(command, MemoryCommand::Initialize { .. }))
        {
            return Ok(false);
        }
        let mut next = self.clone();
        match command {
            MemoryCommand::List => unreachable!(),
            MemoryCommand::Initialize { entries } => {
                for entry in entries {
                    next.create(entry)?;
                }
                next.initialized = true;
                next.revision += 1;
            }
            MemoryCommand::Create { entry } => next.create(entry)?,
            MemoryCommand::Update {
                id,
                expected_revision,
                summary,
                content,
                always_include,
            } => {
                let mut entry = self.checked(&id, expected_revision)?.clone();
                if let Some(summary) = summary {
                    ensure!(
                        entry.key.is_none() || entry.summary == summary,
                        "Named memory labels are fixed"
                    );
                    entry.summary = summary;
                }
                if let Some(content) = content {
                    entry.content = content;
                }
                if let Some(include) = always_include {
                    entry.always_include = include;
                }
                next.save(entry)?;
            }
            MemoryCommand::Delete {
                id,
                expected_revision,
            } => {
                let entry = self.checked(&id, expected_revision)?;
                ensure!(
                    entry.key.is_none(),
                    "Clear a named memory instead of deleting it"
                );
                next.entries.remove(&id);
                next.revision += 1;
            }
        }
        ensure!(
            serde_json::to_vec(&next)?.len() <= 400000,
            "Memory scope byte limit reached"
        );
        *self = next;
        Ok(true)
    }

    fn checked(&self, id: &str, revision: u64) -> Result<&Memory> {
        let entry = self.entries.get(id).context("Memory not found")?;
        ensure!(entry.revision == revision, "Stale memory revision");
        Ok(entry)
    }

    fn create(&mut self, input: NewMemory) -> Result<()> {
        ensure!(
            self.entries.len() < 128,
            "Memory scope is full (128 entries)"
        );
        if let Some(key) = &input.key {
            ensure!(
                !key.is_empty()
                    && key.len() <= 80
                    && key
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c)),
                "Invalid memory key"
            );
            ensure!(
                !self.entries.values().any(|m| m.key.as_ref() == Some(key)),
                "Duplicate memory key"
            );
        }
        self.save(Memory {
            id: crate::id("memory"),
            revision: 0,
            key: input.key,
            summary: input.summary,
            content: input.content,
            always_include: input.always_include,
            updated_at: now(),
        })
    }

    fn save(&mut self, mut entry: Memory) -> Result<()> {
        ensure!(
            !entry.summary.trim().is_empty()
                && entry.summary.len() <= 240
                && !entry.summary.contains('\0'),
            "Invalid memory summary"
        );
        // Named slots can hold imported workspace preferences with multi-byte characters.
        let limit = if entry.key.is_some() { 6000 } else { 2000 };
        ensure!(
            entry.content.len() <= limit && !entry.content.contains('\0'),
            "Invalid memory content"
        );
        if entry.content.trim().is_empty() {
            ensure!(entry.key.is_some(), "Memory content required");
            entry.content.clear();
            entry.always_include = false;
        }
        self.check_inclusion(&entry)?;
        self.revision += 1;
        entry.revision = self.revision;
        entry.updated_at = now();
        self.entries.insert(entry.id.clone(), entry);
        Ok(())
    }

    pub(super) fn check_inclusion(&self, candidate: &Memory) -> Result<()> {
        if candidate.always_include {
            let size = self
                .entries
                .values()
                .filter(|m| m.always_include && m.id != candidate.id)
                .chain(std::iter::once(candidate))
                .map(|m| m.summary.len() + m.content.len() + 8)
                .sum::<usize>();
            ensure!(
                size <= 32000,
                "Automatically included memories exceed 32,000 bytes"
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn apply(bank: &mut MemoryBank, command: Value) -> Result<bool> {
        bank.manage(serde_json::from_value(command)?)
    }

    #[test]
    fn legacy_bank_and_atomic_named_initialization() {
        let mut bank: MemoryBank = serde_json::from_value(json!({"revision":1,"entries":{"old":{"id":"old","summary":"Old","content":"Fact","revision":1,"updated_at":0}}})).unwrap();
        assert!(!bank.entries["old"].always_include);
        let seed =
            json!({"key":"plan","summary":"Planning","content":"Ask first","alwaysInclude":true});
        assert!(apply(
            &mut bank,
            json!({"action":"initialize","entries":[seed,seed]})
        )
        .is_err());
        assert_eq!(bank.entries.len(), 1);
        let initialize = json!({"action":"initialize","entries":[seed]});
        assert!(apply(&mut bank, initialize.clone()).unwrap());
        let entry = bank
            .entries
            .values()
            .find(|m| m.key.is_some())
            .unwrap()
            .clone();
        let clear =
            json!({"action":"update","id":entry.id,"expectedRevision":entry.revision,"content":""});
        assert!(apply(&mut bank, clear.clone()).unwrap());
        assert!(apply(&mut bank, clear).is_err());
        assert!(!apply(&mut bank, initialize).unwrap());
        assert!(!bank.entries[&entry.id].always_include);
        assert_eq!(bank.entries[&entry.id].content, "");
    }
}
