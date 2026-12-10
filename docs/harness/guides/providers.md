# Models and credentials

A provider registration names a connection and its API format. An agent selects a
provider plus model ID as its default; session creation can override that choice.
The session saves its resolved model. Unavailable models fail explicitly.

| Service | API | Typical configuration |
|---|---|---|
| OpenAI | Responses | `name: "OpenAI", api: "responses"` |
| Anthropic | Native Messages | `name: "Anthropic", api: "anthropic"` |
| Google Gemini | Google OpenAI-compatible Chat Completions | Google's `/v1beta/openai` base URL and a Gemini API key |
| Sarvam AI | Chat Completions | `https://api.sarvam.ai/v2` base URL and a Sarvam API key |
| Morse | Chat Completions | `https://inference.trymorse.ai/v1` base URL and a Morse API key (`MORSE_API_KEY`) |
| OpenRouter or a compatible proxy | Chat Completions | Custom `baseUrl` and credentials |
| Ollama / vLLM | Chat Completions | Local base URL and an installed model ID |

Keep credentials out of agent instructions, tool arguments and coworker bundles.
Register a provider at startup or after your settings UI obtains a key. Use an
environment-variable reference for server deployments; for desktop UI input,
pass `credentials: { apiKey, storage: "memory" }` and use your application's secret
store for persistence. Only choose SDK secure persistence on a supported platform.

## Where credentials are read

| Interface | What resolves an environment-key reference? |
| --- | --- |
| TypeScript `setModelProvider` / `modelProviders` | The Node process reads `apiKeyEnv` and sends the value over private stdio to the Rust child. |
| Embedded Rust `Credentials::from_env` | The Rust application process reads its environment. |

`inheritEnv` is unnecessary for the TypeScript provider convenience API. Use it
only for variables that Rust or another child must resolve itself; avoid passing
the whole environment. Neither SDK automatically loads env files. Memory-only
credentials must be supplied when the application starts. Secure provider storage
uses macOS Keychain or Windows DPAPI; on Linux choose memory-only credentials or
server provisioning. Callback functions also need registration on app startup.

A custom proxy can supply short-lived bearer tokens through the provider-auth
callback interface and proactively rotate them. Authentication refresh does not
create another session or silently change the selected model.

See the [desktop example](desktop.md), [TypeScript SDK](../../../harness/typescript-sdk/README.md)
and [guardrails guide](guardrails.md).
A compatible endpoint does not guarantee equivalent tool or image behavior;
qualify the specific model/configuration used by your application.

See [Streaming and retries](streaming.md) for provider reasoning display, explicit
Anthropic thinking settings and structured failure diagnostics.

## Register a cloud or local connection

Choose one connection below, then use its name in the agent's `defaultModel`.
The model ID must be available at that endpoint.

```typescript
// Anthropic: keep the key in your trusted process environment.
await harness.setModelProvider({
  name: 'Anthropic', api: 'anthropic',
  credentials: { apiKeyEnv: 'ANTHROPIC_API_KEY', storage: 'memory' },
});

// Ollama: choose a model already installed on this machine.
await harness.setModelProvider({
  name: 'Ollama', api: 'chat-completions',
  baseUrl: 'http://127.0.0.1:11434/v1',
});
```

**Sarvam AI.** Sarvam serves `sarvam-105b` through an OpenAI-compatible Chat Completions API.
Use the `/v2` base URL: it accepts the key as a bearer token and supports the
streaming usage option. Create a key at
[indus.sarvam.ai](https://indus.sarvam.ai/key-management).

<!-- sdk-tabs -->
### TypeScript

```typescript
await harness.setModelProvider({
  name: 'Sarvam', api: 'chat-completions',
  baseUrl: 'https://api.sarvam.ai/v2',
  credentials: { apiKeyEnv: 'SARVAM_API_KEY', storage: 'memory' },
});
// Then use { provider: 'Sarvam', name: 'sarvam-105b' } as the agent's defaultModel.
```

### Rust

```rust,ignore
harness.set_model_provider(
    ModelProvider::chat_completions("Sarvam")
        .base_url("https://api.sarvam.ai/v2")
        .credentials(Credentials::from_env("SARVAM_API_KEY").memory_only()),
).await?;
// Then use Model::new("Sarvam", "sarvam-105b") as the agent's default model.
```
<!-- /sdk-tabs -->

**Morse.** Morse is a private, OpenAI-compatible Chat Completions API whose catalog
includes uncensored and abliterated open-weight models (DeepSeek V4.1 Flash, GLM 5.3,
Qwen3.8 27B and Kimi K3.1 Pro uncensored variants) alongside standard ones, with zero data
retention on every model. Model ids keep their lab's prefix, such as
`deepseek/deepseek-v4.1-flash`. Create a key at
[console.trymorse.ai](https://console.trymorse.ai); the model list is public at
`https://inference.trymorse.ai/v1/models`.

<!-- sdk-tabs -->
### TypeScript

```typescript
await harness.setModelProvider({
  name: 'Morse', api: 'chat-completions',
  baseUrl: 'https://inference.trymorse.ai/v1',
  credentials: { apiKeyEnv: 'MORSE_API_KEY', storage: 'memory' },
});
// Then use { provider: 'Morse', name: 'deepseek/deepseek-v4.1-flash' } as the agent's defaultModel.
```

### Rust

```rust,ignore
harness.set_model_provider(
    ModelProvider::chat_completions("Morse")
        .base_url("https://inference.trymorse.ai/v1")
        .credentials(Credentials::from_env("MORSE_API_KEY").memory_only()),
).await?;
// Then use Model::new("Morse", "deepseek/deepseek-v4.1-flash") as the agent's default model.
```
<!-- /sdk-tabs -->

Use the [Desktop example](desktop.md#connect-a-model) for OpenAI Responses.
For an authenticated OpenAI-compatible proxy, use `api: 'chat-completions'`, its
`baseUrl` and application-owned credentials. A provider registration does not make
a text-only model understand images or PDFs; see [attachments](attachments.md).

## Streaming token usage

Chat Completions providers request `stream_options: { include_usage: true }` by
default. When the server reports usage, the harness emits `model_usage` with the
provider's token counts. Some compatible servers do not support this request
option; disable it explicitly on that provider:

<!-- sdk-tabs -->
### TypeScript

```typescript
await harness.setModelProvider({
  name: "Local",
  api: "chat-completions",
  baseUrl: "http://127.0.0.1:11434/v1",
  streamUsage: false, // Only if this server rejects stream_options.
});
```

### Rust

```rust,ignore
harness.set_model_provider(
    ModelProvider::chat_completions("Local")
        .base_url("http://127.0.0.1:11434/v1")
        .stream_usage(false),
).await?;
```
<!-- /sdk-tabs -->

The setting persists across restart and credential rotation. Re-registering the
provider without it keeps the existing choice; set it to `true` to re-enable
usage requests. It applies only to Chat Completions. The harness never retries a
request automatically merely to remove this option.

Missing usage is unknown, not zero. Servers may omit it, and an interrupted stream
may never deliver its final accounting frame. Token counts alone also do not
establish a dollar cost; apply the pricing for the chosen provider and model.
The [OpenAI streaming contract](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
describes the optional final usage chunk.

## Anthropic prompt caching

Anthropic Messages requests enable automatic prompt caching by default using
`cache_control: { type: "ephemeral" }`. The provider moves the cache breakpoint
with the growing conversation, covering the reusable tool definitions, system
instructions and history. The default lifetime is five minutes. A request below
the provider's minimum cacheable length can still report zero cache reads.

Disable it for a proxy that rejects this field, or when your application does
not want caching:

```typescript
await harness.setModelProvider({
  name: "Anthropic", api: "anthropic",
  credentials: { apiKeyEnv: "ANTHROPIC_API_KEY", storage: "memory" },
  promptCaching: false,
});
```

```rust,ignore
harness.set_model_provider(
    ModelProvider::anthropic("Anthropic")
        .credentials(Credentials::from_env("ANTHROPIC_API_KEY").memory_only())
        .prompt_caching(false),
).await?;
```

The choice persists across credential rotation and restart. Omission preserves
an existing choice; `true` re-enables caching. The option is valid only for
Anthropic Messages. There is no silent fallback or automatic request replay.
`model_usage` reports cache reads and writes separately; total input tokens
include both. Actual hit rates and cost depend on model, prefix stability,
minimum prompt size and provider pricing. See
[Anthropic's prompt caching guide](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

## Gemini tool conversations

Register Google's compatible endpoint and choose a model available to your
Google account. The SDK manages streamed tool calls and their follow-up requests:

```typescript
await harness.setModelProvider({
  name: "Gemini",
  api: "chat-completions",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  credentials: { apiKeyEnv: "GEMINI_API_KEY", storage: "memory" },
});
const agent = harness.createAgent({
  name: "assistant",
  instructions: "Use the application's lookup tool to answer the user.",
  tools: ["app.lookup"], // Register this application tool first.
  defaultModel: { provider: "Gemini", name: "gemini-3.8-flash" },
});
```

```rust,ignore
harness.set_model_provider(
    ModelProvider::chat_completions("Gemini")
        .base_url("https://generativelanguage.googleapis.com/v1beta/openai")
        .credentials(Credentials::from_env("GEMINI_API_KEY").memory_only()),
).await?;
```

Google's opaque thought signatures are preserved in durable provider-private
history and replayed unchanged on the corresponding tool call or assistant
message. They survive host restart and credential rotation. They do not appear
in application tool arguments, display history, reasoning text, or telemetry
content—even when full-content telemetry is enabled.

Private replay state is bound to the connection identity, API, endpoint and
model. Sending it to another connection/model is rejected; the harness does not
invent signatures or bypass Google's signature validation. Use a fresh session
when changing providers. A provider-side proxy must preserve Google's
`extra_content.google.thought_signature` fields for this flow to work.

If a guardrail blocks or changes arguments in a signed tool-call batch, the
harness discards that candidate before any tool runs and asks the model for a
fresh compliant response. This uses the existing `blockedOutputOptions.maxRetries`
limit; exhausting it stops the turn. It never pairs modified arguments with an
old signature or keeps denied arguments in conversation history.

The compatible adapter accepts Google's complete tool calls without an `index`,
as well as indexed argument fragments. It never guesses how to combine partial
unindexed calls, and incomplete streams cannot authorize tool execution.
See [Google's compatibility guide](https://ai.google.dev/gemini-api/docs/openai)
and [thought signature requirements](https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures).

## Inference request options

A provider registration can supply nonsecret headers, URL query parameters and
extra JSON body fields. In TypeScript use `inferenceOptions`. Rust accepts
`ModelProvider::inference_options(InferenceOptions { .. })`. The runtime stores
these settings with the provider and applies them to that endpoint's inference
requests. Configure credentials separately. Omitting options during credential
rotation preserves them. Supply an empty options object to clear them.

```typescript
await harness.setModelProvider({
  name: "local-router", api: "chat-completions", baseUrl,
  credentials: { apiKeyEnv: "ROUTER_KEY", storage: "memory" },
  inferenceOptions: {
    headers: { "x-routing-group": "desktop" },
    query: { "api-version": "2" },
    body: { sampling_hint: "interactive" },
    timeouts: { requestMs: 300_000, generationMs: 360_000 },
  },
});
```


`requestMs` limits a single HTTP request, including its streamed response.
`generationMs` limits all attempts for one model call, including retry delays.
The defaults are 180 seconds per request and 240 seconds per model call. If you
set only `requestMs`, the overall budget is at least one minute longer.

These are harness-side limits; they are not added to the inference JSON body.
`requestMs` accepts 1–3,600,000 ms. `generationMs` must cover a request and cannot
exceed 7,200,000 ms. Invalid settings fail registration. The same options work on
cluster-managed providers through `registerModelProvider` or
`owcluster model-provider register`. Provider definitions are pinned: use a new
provider name when changing their configuration; rotating credentials preserves it.

## Native provider integrations

Compiled Rust integrations receive `Endpoint::agent_context` during inference
preparation and `integrations::Event::agent_context` during lifecycle delivery:

```rust
pub struct AgentContext {
    pub agent_id: String,
    pub parent_agent_id: Option<String>,
    pub root_agent_id: String,
}
```

These are stable instance IDs from the session and durable team roster, not
developer-defined agent names or types. A root has no parent and its root ID is
its own ID. A child has its immediate creator as parent and shares the root ID.
They survive turn changes and recovery. No conversation-inheritance flag or
child-count flag is included. Invalid ancestry fails rather than becoming a new root.

The runtime supplies this context to the installed integration; the integration
owns any translation to its provider's request fields. Ordinary providers do not
receive additional identity fields automatically. Probes without a session and
manually delivered events without context can have `None`; real runtime lifecycle
delivery resolves the durable context. No app-supplied name or system prompt is
added to identity metadata.
