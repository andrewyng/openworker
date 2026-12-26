//! App-owned agent definitions. No callbacks or credentials are serialized here.
use crate::agents::Agent;
use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, OptionalExtension};
use std::{path::Path, sync::Mutex};

pub(super) type ToolRevision = (String, String, String);

pub(super) struct Catalog {
    db: Mutex<Connection>,
    inherits_memory: bool,
}
impl Catalog {
    pub fn open(root: &Path, defaults: &crate::conversation::Options) -> Result<Self> {
        let path = root.join("sdk-agents.sqlite");
        if let Ok(meta) = path.symlink_metadata() {
            ensure!(
                !openworker_runtime::platform::linked(&meta),
                "Agent catalog cannot be a link"
            );
        }
        let db = Connection::open(path)?;
        db.execute_batch("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY, definition TEXT NOT NULL);")?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS application_tools(name TEXT PRIMARY KEY,descriptor TEXT NOT NULL)")?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS mcp_servers(name TEXT PRIMARY KEY,definition TEXT NOT NULL)")?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS sdk_tool_revisions (
                agent TEXT NOT NULL, previous TEXT NOT NULL, current TEXT NOT NULL,
                PRIMARY KEY(agent, current, previous)
            )",
        )?;
        Ok(Self {
            db: Mutex::new(db),
            inherits_memory: defaults.memory.is_some() || defaults.memory_scope.is_some(),
        })
    }

    pub fn memory_changed(saved: &Agent, requested: &Agent) -> bool {
        saved.data_options.memory != requested.data_options.memory
            || saved
                .subagents
                .iter()
                .zip(&requested.subagents)
                .any(|(a, b)| Self::memory_changed(a, b))
    }

    // Beta.9 stored the legacy flag and scope alone. A matching explicit
    // boolean is redundant only when there is no host memory policy to inherit.
    // Compare normalized copies, never strip the override from the running agent.
    pub fn conflict(
        &self,
        saved: &Agent,
        requested: &Agent,
    ) -> Result<Option<crate::AgentDefinitionConflict>> {
        fn normalize(agent: &mut Agent) {
            if matches!(agent.data_options.memory, Some(crate::conversation::Choice::Enabled(value))
                if value == agent.memory && (value || agent.memory_scope.is_none()) && agent.data_options.memory_scope.is_none())
            {
                agent.data_options.memory = None;
            }
            for member in &mut agent.subagents {
                normalize(member);
            }
        }
        if self.inherits_memory || !Self::memory_changed(saved, requested) {
            return crate::AgentDefinitionConflict::between(saved, requested);
        }
        let (mut a, mut b) = (saved.clone(), requested.clone());
        normalize(&mut a);
        normalize(&mut b);
        crate::AgentDefinitionConflict::between(&a, &b)
    }

    pub fn load(&self) -> Result<Vec<Agent>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("SELECT definition FROM agents ORDER BY id")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut agents = Vec::new();
        for row in rows {
            let raw = row?;
            ensure!(
                raw.len() <= 4 * 1024 * 1024,
                "Stored agent definition exceeds limit"
            );
            agents.push(serde_json::from_str(&raw).context("Invalid stored agent definition")?);
            ensure!(agents.len() <= 16, "Agent catalog exceeds capacity");
        }
        Ok(agents)
    }
    pub fn servers(&self) -> Result<Vec<crate::McpServer>> {
        let db = self.db.lock().unwrap();
        let mut q = db.prepare("SELECT definition FROM mcp_servers ORDER BY name")?;
        let mut servers = vec![];
        for row in q.query_map([], |r| r.get::<_, String>(0))? {
            let raw = row?;
            ensure!(
                raw.len() <= 64000 && servers.len() < 16,
                "MCP catalog exceeds limits"
            );
            servers.push(serde_json::from_str(&raw)?);
        }
        Ok(servers)
    }
    pub fn insert_server(&self, server: &crate::McpServer) -> Result<()> {
        let db = self.db.lock().unwrap();
        db.execute(
            "INSERT INTO mcp_servers(name,definition) VALUES(?1,?2)",
            [server.name(), &serde_json::to_string(server)?],
        )?;
        Ok(())
    }
    pub fn tools(&self) -> Result<Vec<openworker_tools::ToolDescriptor>> {
        let db = self.db.lock().unwrap();
        let mut q = db.prepare("SELECT descriptor FROM application_tools ORDER BY name")?;
        let mut tools = vec![];
        for row in q.query_map([], |r| r.get::<_, String>(0))? {
            let value = row?;
            ensure!(
                value.len() <= 64000 && tools.len() < 128,
                "Application tool catalog exceeds bounds"
            );
            tools.push(serde_json::from_str(&value)?);
        }
        Ok(tools)
    }
    pub fn tool_revisions(&self, agent: &str, current: &str) -> Result<Vec<String>> {
        let db = self.db.lock().unwrap();
        let mut q = db.prepare(
            "WITH RECURSIVE pins(digest) AS (
                SELECT ?2 UNION SELECT previous FROM sdk_tool_revisions JOIN pins
                ON current = digest WHERE agent = ?1
            ) SELECT digest FROM pins WHERE digest != ?2",
        )?;
        let rows = q.query_map([agent, current], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn insert_tools(
        &self,
        tools: &[openworker_tools::ToolDescriptor],
        revisions: &[ToolRevision],
        allow_edits: bool,
    ) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        for descriptor in tools {
            let raw = serde_json::to_string(descriptor)?;
            let previous: Option<String> = tx
                .query_row(
                    "SELECT descriptor FROM application_tools WHERE name=?1",
                    [&descriptor.qualified_name],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(previous) = previous {
                if serde_json::from_str::<openworker_tools::ToolDescriptor>(&previous)?
                    != *descriptor
                {
                    // The host refuses a changed tool, saying what changed, before it gets
                    // here; this holds should anything reach the catalog another way.
                    ensure!(
                        allow_edits,
                        "The tool `{}` is not the same as when it was registered in this state folder: register it under a new name, use a new state folder, or turn off toolFingerprinting while developing",
                        descriptor.qualified_name
                    );
                    tx.execute(
                        "UPDATE application_tools SET descriptor=?2 WHERE name=?1",
                        [&descriptor.qualified_name, &raw],
                    )?;
                }
            } else {
                tx.execute(
                    "INSERT INTO application_tools(name,descriptor) VALUES(?1,?2)",
                    [&descriptor.qualified_name, &raw],
                )?;
            }
        }
        let count: i64 =
            tx.query_row("SELECT COUNT(*) FROM application_tools", [], |r| r.get(0))?;
        ensure!(count <= 128, "Application tool capacity exceeded");
        save_revisions(&tx, revisions)?;
        tx.commit()?;
        Ok(())
    }
    pub fn insert(&self, agent: &Agent) -> Result<()> {
        self.save_agent(agent, None)
    }

    pub fn replace_agent(&self, agent: &Agent, revisions: &[ToolRevision]) -> Result<()> {
        self.save_agent(agent, Some(revisions))
    }

    fn save_agent(&self, agent: &Agent, revisions: Option<&[ToolRevision]>) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        let encoded = serde_json::to_string(agent)?;
        let previous: Option<String> = tx
            .query_row(
                "SELECT definition FROM agents WHERE id=?1",
                [&agent.id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(previous) = previous {
            let existing = serde_json::from_str::<Agent>(&previous)?;
            if let Some(conflict) = self.conflict(&existing, agent)? {
                ensure!(revisions.is_some(), conflict);
            }
            if revisions.is_some() || Self::memory_changed(&existing, agent) {
                tx.execute(
                    "UPDATE agents SET definition=?2 WHERE id=?1",
                    [&agent.id, &encoded],
                )?;
            }
        } else {
            tx.execute(
                "INSERT INTO agents(id,definition) VALUES(?1,?2)",
                [&agent.id, &encoded],
            )?;
        }
        save_revisions(&tx, revisions.unwrap_or_default())?;
        tx.commit()?;
        Ok(())
    }
}

fn save_revisions(tx: &rusqlite::Transaction<'_>, revisions: &[ToolRevision]) -> Result<()> {
    for (agent, previous, current) in revisions {
        tx.execute(
            "INSERT OR IGNORE INTO sdk_tool_revisions(agent,previous,current) VALUES(?1,?2,?3)",
            [agent, previous, current],
        )?;
    }
    Ok(())
}

impl Catalog {
    pub fn merge(&self, startup: &[Agent], saved: Vec<Agent>) -> Result<Vec<Agent>> {
        let mut result = startup.to_vec();
        for agent in saved {
            if let Some(existing) = result.iter().find(|a| a.id == agent.id) {
                if let Some(conflict) = self.conflict(&agent, existing)? {
                    return Err(conflict.into());
                }
            } else {
                result.push(agent);
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn agent() -> Agent {
        Agent::new("builder")
            .instructions("Build.")
            .tool("game.preview")
    }
    #[test]
    fn old_memory_flags_match_only_equivalent_overrides() {
        use crate::conversation::{Choice, Options};
        let dir = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(dir.path(), &Options::default()).unwrap();
        let old = agent();
        let off = agent().memory(false);
        catalog.insert(&old).unwrap();
        let merged = catalog
            .merge(std::slice::from_ref(&off), catalog.load().unwrap())
            .unwrap();
        assert_eq!(merged[0].data_options, off.data_options);
        catalog.insert(&off).unwrap();
        assert_eq!(catalog.load().unwrap()[0].data_options, off.data_options);
        assert!(catalog.conflict(&off, &old).unwrap().is_none());
        let scoped = agent().memory_scope("account");
        let on = scoped.clone().memory(true);
        assert!(catalog.conflict(&scoped, &on).unwrap().is_none());
        for other in [
            agent().memory(true),
            agent().memory_scope("other"),
            agent().builtin_auto_recall(Default::default()),
            agent().conversation_sinks(Vec::new()),
            agent().instructions("Different"),
        ] {
            assert!(catalog.conflict(&off, &other).unwrap().is_some());
        }
        let parent = Agent::new("parent").subagent(old.clone());
        let updated = Agent::new("parent").subagent(off.clone());
        catalog.insert(&parent).unwrap();
        catalog.insert(&updated).unwrap();
        let loaded = catalog
            .load()
            .unwrap()
            .into_iter()
            .find(|a| a.id == "parent")
            .unwrap();
        assert_eq!(loaded.subagents[0].data_options, off.data_options);
        drop(catalog);
        let defaults = Options {
            memory: Some(Choice::Enabled(true)),
            ..Options::default()
        };
        let inherited = Catalog::open(dir.path(), &defaults).unwrap();
        assert!(inherited.conflict(&old, &off).unwrap().is_some());
        assert!(inherited.insert(&old).is_err());
        assert!(inherited.merge(&[old], inherited.load().unwrap()).is_err());
    }

    #[test]
    fn durable_idempotent_and_conflicts_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let c = Catalog::open(dir.path(), &Default::default()).unwrap();
        c.insert(&agent()).unwrap();
        c.insert(&agent()).unwrap();
        assert!(c.insert(&agent().instructions("Different")).is_err());
        drop(c);
        let c = Catalog::open(dir.path(), &Default::default()).unwrap();
        assert_eq!(c.load().unwrap().len(), 1);
        assert_eq!(c.merge(&[agent()], c.load().unwrap()).unwrap().len(), 1);
        assert!(c
            .merge(&[agent().instructions("Different")], c.load().unwrap())
            .is_err());
    }
    #[cfg(unix)]
    #[test]
    fn catalog_symlink_rejected() {
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(
            dir.path().join("outside"),
            dir.path().join("sdk-agents.sqlite"),
        )
        .unwrap();
        assert!(Catalog::open(dir.path(), &Default::default()).is_err());
    }
}
