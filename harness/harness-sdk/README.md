# OpenWorker harness SDK for Rust

Embed an agent runtime in your Rust application, with model connections, tools,
approvals and durable conversations. Use the same engine through a managed child
process when your product needs that process boundary.

[SDK overview](../README.md) · [Desktop guide](../../docs/harness/guides/desktop.md) · [Tools](../../docs/harness/guides/tools.md) · [Examples](../examples/)

## Add the SDK

Use a pinned OpenWorker checkout and add the crate to your application's
`Cargo.toml`. These instructions use source dependencies; npm publication does
not publish a Rust crate. Use the checkout's [pinned Rust toolchain](../rust-toolchain.toml).

```toml
[dependencies]
openworker-sdk = { path = "/absolute/path/to/openworker/harness/harness-sdk" }
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
anyhow = "1"
```

A tool-free agent running in-process with `Sandbox::Off` can start without a
separate helper. Managed processes and profiles with bound tools still need the
matching helper. Build it from the same checkout when adding those capabilities:

```sh
cargo +1.96.0 build --manifest-path /absolute/path/to/openworker/harness/Cargo.toml \
  --locked -p openworker-sdk --bin openworker-harness
```

Pass its absolute path with `.executable(path)` (`openworker-harness.exe` on
Windows), or set `OPENWORKER_EXECUTABLE`. Existing bundled-helper discovery is
preserved. A harness started without a helper rejects later registration of a
profile with bound tools; restart with the matching helper to add them. Keep the
same execution configuration when resuming existing sessions.

## Run your first agent

Save as `src/main.rs`. Set `OPENAI_API_KEY` privately in the process environment
and `OPENWORKER_MODEL` to an exact model ID available to your account. Cargo does
not load env files automatically.

```rust
use openworker_sdk::{Agent, Credentials, Harness, Model, ModelProvider, Sandbox};
use openworker_sdk::agents::RunStatus;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let model = std::env::var("OPENWORKER_MODEL")?;
    let harness = Harness::builder()
        .state_dir(std::env::current_dir()?.join(".openworker-state"))
        .sandbox(Sandbox::Off)
        .start().await?;
    let outcome = async {
        harness.set_model_provider(ModelProvider::responses("OpenAI")
            .base_url(std::env::var("OPENWORKER_MODEL_URL")
                .unwrap_or_else(|_| "https://api.openai.com/v1".into()))
            .credentials(Credentials::from_env("OPENAI_API_KEY").memory_only()))
            .await?;
        let agent = harness.create_agent(Agent::new("first-agent-v1")
            .instructions("Give concise, helpful answers.")
            .default_model(Model::new("OpenAI", model))
            .tools([] as [&str; 0]).planning(false).memory(false).scheduling(false))
            .await?;
        let session = agent.new_session().await?;
        let result = session.run("Suggest three names for a file-organizing app.").await?;
        anyhow::ensure!(matches!(result.status, RunStatus::Completed),
            "Run ended: {:?}", result.status);
        println!("{}", result.final_output.unwrap_or_default());
        Ok::<(), anyhow::Error>(())
    }.await;
    harness.shutdown().await?;
    outcome
}
```

```sh
cargo +1.96.0 run
```

`OPENWORKER_MODEL_URL` optionally selects another Responses-compatible endpoint.

Rust embeds the harness by default. This text-only example exposes no tools and
explicitly selects `Sandbox::Off`. App callbacks keep the application's privileges.
For isolated shell/file execution, configure [OpenShell](../../docs/harness/guides/openshell.md).
Use `HarnessClient::managed_stdio` or the custom host interfaces only when you
need an explicit process boundary; see the [native host guide](../partner/README.md).

## Add the next capability

| You want to… | Start here |
| --- | --- |
| Register native or app-owned tools | [Tools and MCP](../../docs/harness/guides/tools.md) · [Tools SDK](../tools-sdk/README.md) |
| Handle streaming, approvals and cancellation | [Streaming](../../docs/harness/guides/streaming.md) · [Sessions](../../docs/harness/guides/sessions.md) |
| Use local models or rotate credentials | [Models and credentials](../../docs/harness/guides/providers.md) |
| Add teams, memory or scheduling | [Sessions and teams](../../docs/harness/guides/sessions.md) |
| Add guardrails or inspect traces | [Guardrails](../../docs/harness/guides/guardrails.md) · [Observability](../../docs/harness/guides/observability.md) |
| Test what the agent does: checks, test cases, comparing prompts or models, live quality | [Evaluations](../../docs/harness/guides/evals.md) · `harness.evals()` with Cargo feature `evaluations`, or `openworker-harness eval run` for CI |
| Deploy a service | [Deployment options](../../docs/harness/guides/deployment.md) |

## Integration contract

- Define agents once and create a session per conversation. Persist its reference
  and call `agent.resume_session(reference)` after restart.
- Definitions persist and are immutable. Use a new agent name when changing its
  instructions, tools or approvals; identical registration is idempotent.
- Credentials resolve in the Rust application process. `memory_only()` requires
  supplying them again after app restart. Keep keys out of instructions and files
  available to agent tools.
- A workspace selects the working directory and supported path-policy scope.
  Arbitrary callbacks retain application privileges; it is not an OS sandbox.
- Treat interruptions as requests for a real app/user decision. Dropping an event
  stream does not cancel execution; call `session.cancel()` explicitly.
- Reconcile unknown tool outcomes before retrying, and keep state outside tool-readable directories.

Generate full API documentation from the checkout with
`cargo doc --manifest-path harness/Cargo.toml -p openworker-sdk --no-deps`.
See [versions](../../docs/harness/guides/releases.md) and
[troubleshooting](../../docs/harness/guides/troubleshooting.md) before upgrading an app.

## Application services

[Configure a PII or web search service](../../docs/harness/guides/application-services.md)
on an owned harness and use the same typed clients from a connected application.
See the [runnable example](examples/application_services.rs) for a synthetic check.

## Memory providers and conversation sinks

Use `.memory(true)` for the built-in store. A trusted runtime can register a
custom memory backend and one or more destinations for completed turns. Memory
and capture are separate choices. Selecting a memory provider alone exports no
transcript. The following illustrates registration inside an embedded host.

```rust,ignore
use openworker_sdk::{integrations, Agent, Harness, MemoryConfig, ConversationSinkConfig};
use serde_json::json;

let mut registry = integrations::Registry::default();
registry.register_memory_provider("project-notes", "1", configure_memory)?;
registry.register_conversation_sink("project-notes", "1", configure_capture)?;
let harness = Harness::builder()
    .integration_registry(registry)
    .conversation_sinks(vec![ConversationSinkConfig::new("evals")
        .provider_options(json!({"dataset":"support"}))
        .include(["userText", "assistantText"])
        .sampling_rate(0.1)])
    .start().await?;
let agent = harness.create_agent(Agent::new("helper")
    .instructions("Recall project decisions when asked.")
    .memory_provider(MemoryConfig::new("project-notes")
        .provider_options(json!({"project":"docs"})))
    .memory_scope("project/docs")).await?;
```

Supply the two factories in your crate. `configure_memory` returns
`integrations::Instance::MemoryProvider` with a stable namespace and a
`memory::MemoryProvider`. Implement `call` for model tools and `manage` for
application operations on the same scope. Enforce atomic revisions and isolate
reads and writes by the opaque scope provided with each call. Retain assigned
record IDs, deduplicate by operation ID and reconcile ambiguous writes before
retrying. External providers must protect application-managed keys and labels.
Pinned memories (`alwaysInclude`) require built-in memory.

Automatic recall is a separate opt-in. Use `.builtin_auto_recall(AutoRecall::default())`
on an agent or session, or pass `MemoryConfig::new("project-notes").auto_recall(AutoRecall::default())`
to `.memory_provider(...)`. Before the first model request of a new user turn the
runtime searches the authorized scope with up to 2,000 bytes of user text.
This sends the query to the selected provider. No tool approval is requested
for this automatic read. Explicit tools keep their ordinary approval rules.

Defaults are five hits, a 1,500 ms search deadline and a cumulative budget of
2,000 estimated tokens. New revisions supersede older ones. The oldest retained
matches are evicted first. A search miss or timeout keeps existing context.
Same-session edits and deletes invalidate the retained copy. An external change
in another session needs a provider update to become visible. Historical records
are preserved. The `memory_recall` event reports status, new match count and
elapsed time without the query or results.

`configure_capture` returns an `Arc<dyn conversation::ConversationSink>`.
Return `Delivery::Ack(batch.delivery_id)` after durable acceptance. Repeated
deliveries carry the same ID. Use `Retry` for temporary outages or `Reject`
to block that destination and session. The host enforces a ten-second
delivery deadline, retries with backoff, and blocks after twelve attempts.
Inspect `session.conversation_health().await?` for aggregate state.

For managed clients, compile the same registry into the executable with
`cli::main_with_integrations`. See the [TypeScript guide](../typescript-sdk/README.md#conversation-sinks)
for field selection and local destinations.
