//! Typed memory backend for trusted runtime integrations.
use crate::{assistant_tools, store::Session};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};

pub use assistant_tools::{Memory, MemoryBank, MemoryCommand};
pub type Management<'a> =
    futures_util::future::BoxFuture<'a, std::result::Result<MemoryBank, Error>>;
pub fn scope(namespace: &str, app: Option<&str>, session: &Session) -> Result<String> {
    Ok(crate::bundle::digest(&serde_json::to_vec(&(
        namespace,
        app,
        assistant_tools::scope(session),
    ))?))
}

/// The scope and operation ID are supplied by the runtime after tool approval.
/// A provider must isolate every read and write by scope, enforce revisions
/// atomically, and use the operation ID to deduplicate writes if it retries.
pub struct Request {
    pub scope: String,
    pub operation_id: String,
    pub operation: Operation,
}

pub enum Operation {
    Remember {
        id: String,
        summary: String,
        content: String,
    },
    Read {
        id: String,
    },
    Search {
        query: String,
        limit: usize,
    },
    Update {
        id: String,
        expected_revision: u64,
        summary: String,
        content: String,
    },
    Forget {
        id: String,
        expected_revision: u64,
    },
}

pub enum Response {
    Entry(Memory),
    Matches(Vec<Memory>),
    Forgotten,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    NotFound,
    StaleRevision,
    ScopeFull,
    /// The action was rejected before it could take effect.
    Unavailable,
    /// The provider may have accepted a write. Reconcile before retrying.
    OutcomeUnknown,
}

pub type Call<'a> = futures_util::future::BoxFuture<'a, std::result::Result<Response, Error>>;

pub trait MemoryProvider: Send + Sync {
    fn call(&self, request: Request) -> Call<'_>;
    /// Application operations must use the same scoped backend as the model tools.
    /// Backends without management support fail explicitly instead of using local storage.
    fn manage(&self, _scope: String, _command: MemoryCommand) -> Management<'_> {
        Box::pin(async { Err(Error::Unavailable) })
    }
}

impl Operation {
    fn parse(session: &Session, call: &Value, args: &Value) -> Result<Self> {
        use assistant_tools::text;
        ensure!(
            args.get("key").is_none() && args.get("alwaysInclude").is_none(),
            "Memory metadata is application-managed"
        );
        let id = || text(args, "id", 80);
        let revision = || {
            args["expected_revision"]
                .as_u64()
                .filter(|value| *value > 0)
                .context("A positive expected revision is required")
        };
        let summary = || text(args, "summary", 240);
        let content = || text(args, "content", 2000);
        Ok(match call["name"].as_str().unwrap_or_default() {
            "memory_remember" => Self::Remember {
                id: assistant_tools::id(session, call, "memory"),
                summary: summary()?,
                content: content()?,
            },
            "memory_read" => Self::Read { id: id()? },
            "memory_search" => {
                let (query, limit) = assistant_tools::memory_query(args)?;
                Self::Search { query, limit }
            }
            "memory_update" => Self::Update {
                id: id()?,
                expected_revision: revision()?,
                summary: summary()?,
                content: content()?,
            },
            "memory_forget" => Self::Forget {
                id: id()?,
                expected_revision: revision()?,
            },
            _ => anyhow::bail!("Unknown memory tool"),
        })
    }
}

/// Only validated notes reach the transcript and tool event. Provider-specific
/// response fields and diagnostics never enter the agent conversation.
pub(crate) async fn execute(
    provider: &dyn MemoryProvider,
    namespace: &str,
    app: Option<&str>,
    session: &Session,
    call: &Value,
    args: &Value,
) -> Result<Value> {
    let operation = match Operation::parse(session, call, args) {
        Ok(operation) => operation,
        Err(error) => return Ok(tool_error(&error.to_string())),
    };
    let scope = scope(namespace, app, session)?;
    let (id, minimum_revision, limit, forgetting, writes) = match &operation {
        Operation::Remember { id, .. } => (Some(id.clone()), 0, 0, false, true),
        Operation::Read { id } => (Some(id.clone()), 0, 0, false, false),
        Operation::Search { limit, .. } => (None, 0, *limit, false, false),
        Operation::Update {
            id,
            expected_revision,
            ..
        } => (Some(id.clone()), *expected_revision, 0, false, true),
        Operation::Forget { id, .. } => (Some(id.clone()), 0, 0, true, true),
    };
    let request = Request {
        scope,
        operation_id: assistant_tools::id(session, call, "memory_call"),
        operation,
    };
    let result = tokio::time::timeout(std::time::Duration::from_secs(30), provider.call(request))
        .await
        .unwrap_or(Err(if writes {
            Error::OutcomeUnknown
        } else {
            Error::Unavailable
        }));
    let response = match result {
        Ok(response) => response,
        Err(Error::NotFound) => return Ok(tool_error("Memory not found")),
        Err(Error::StaleRevision) => {
            return Ok(tool_error("Stale revision; read the current record first"))
        }
        Err(Error::ScopeFull) => return Ok(tool_error("Memory scope is full")),
        Err(Error::Unavailable) => return Ok(tool_error("Memory provider unavailable")),
        Err(Error::OutcomeUnknown) => return Ok(unknown_outcome()),
    };
    let valid_record = |memory: &Memory| {
        !memory.id.trim().is_empty()
            && memory.id.len() <= 80
            && memory.revision > 0
            && !memory.summary.trim().is_empty()
            && memory.summary.len() <= 240
            && (!memory.content.trim().is_empty() || memory.key.is_some())
            && memory.content.len() <= if memory.key.is_some() { 6000 } else { 2000 }
    };
    let value = match response {
        Response::Entry(memory)
            if !forgetting
                && id.as_ref() == Some(&memory.id)
                && memory.revision > minimum_revision
                && valid_record(&memory) =>
        {
            json!({"memory": memory, "source": "agent_memory"})
        }
        Response::Matches(memories)
            if limit > 0 && memories.len() <= limit && memories.iter().all(valid_record) =>
        {
            json!({"memories":memories.iter().map(assistant_tools::memory_excerpt).collect::<Vec<_>>(),
                   "source":"agent_memory"})
        }
        Response::Forgotten if forgetting => json!({"deleted": id}),
        _ if writes => unknown_outcome(),
        _ => tool_error("Invalid memory provider response"),
    };
    Ok(value)
}

fn unknown_outcome() -> Value {
    json!({
        "type": "tool_outcome_unknown",
        "source": "memory_provider",
        "isError": true,
        "message": "The memory provider did not confirm the write. Check the current memory before deciding whether to try again."
    })
}

pub(crate) fn tool_error(message: &str) -> Value {
    json!({"isError":true, "message":message})
}

pub(crate) fn validate_namespace(namespace: &str) -> Result<()> {
    ensure!(
        !namespace.trim().is_empty() && namespace.len() <= 128,
        "Memory provider needs a stable storage namespace (1 to 128 bytes)"
    );
    Ok(())
}
