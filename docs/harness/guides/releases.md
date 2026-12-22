# Versions and installation

npm installs the SDK and the native runtime it requires.

## SDK beta.10 and Teams CLI beta.11

These are the versions targeted by this release. Once published, install the
exact versions to try the beta without following npm's `latest` tag.

```sh
npm install --save-exact @openworkerai/harness-sdk@0.1.0-beta.10
npm install --global @openworkerai/agent-teams-cli@0.1.0-beta.11
```

Teams CLI beta.11 pins SDK beta.10. The SDK selects the matching native runtime
for macOS, Windows or glibc Linux on ARM64 or x64. Keep optional dependencies
enabled and commit your lockfile. If you set `OPENWORKER_EXECUTABLE`, supply
the matching beta.10 executable. Node.js 20+ is supported. The full desktop
and web examples require Node.js 22.12 or later.

The [builder skill](../../../skills/README.md) is versioned separately.
Its installer records the tested SDK version in `references/installation.json`.

## Changes since SDK beta.9

- [Application services](application-services.md) provide typed PII and web search
  clients in TypeScript and Rust. A local owner can configure endpoints.
  Apps connected to Standalone Serve use the operator's existing configuration.
- Connected agents can register application tools, resume a session, steer work
  and answer requests on hosts that advertise those capabilities.
- Memory providers, automatic recall and conversation sinks are configurable.
  Omitting memory inherits the host setting. Explicitly disabling it overrides
  the host. Reopening an older agent accepts equivalent legacy settings.
- [Observability](observability.md) and [evaluations](evals.md) support run records,
  datasets, scoring and experiment comparisons. The npm SDK ships the evaluation
  APIs without installing an `openworker-eval` command.

## Compatibility checks before upgrading

Back up the complete state directory before starting the new runtime. Read the
[storage upgrade instructions](upgrades.md) before attempting a rollback.

TypeScript applications can still construct a `RunResult` without `turnId` and use
a health report as `Record<string, unknown>`. Handle `StateInUse` in exhaustive
error handling and `allowWithBlockedItems` in safety decisions. When reading
`Agent.memory`, account for configuration objects as well as booleans.

Rust callers using exhaustive patterns should handle `Error::StateInUse` and
`RunResult.turn_id`. Include `labels` in full `TurnOptions` literals or use
`..Default::default()`. Check full literals for `HostConfig`, `DesktopOptions`
and `service::SessionOptions` as well.

If Teams CLI cannot resume an old Board because its Lead definition changed,
the CLI explains how to start fresh in a separate directory or profile.
The saved Board stays in place.

## Rust from source

Pin the Git revision used to build your SDK release. Replace `RELEASE_COMMIT`
with the commit recorded in the matching release archive's `release.json`.
The npm package and Rust source have separate distribution channels.

```toml
[dependencies]
openworker-sdk = { git = "https://github.com/andrewyng/openworker.git", rev = "RELEASE_COMMIT" }
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
futures-util = "0.3"
anyhow = "1"
```

A text-only in-process agent needs no separate helper. If your selected tools or
execution mode require a helper, build it from that same revision:

```sh
cargo build --manifest-path harness/Cargo.toml --locked --release \
  -p openworker-sdk --bin openworker-harness
```

Run that command from the pinned checkout. Supply the resulting absolute path
through the harness builder when needed. The repository Rust examples use local
path dependencies; keep the SDK and helper source revision aligned.

## Examples and source links

The website source drawer contains the example snapshot built with this guide.
The complete TypeScript examples pin the published npm package and resolve its
runtime automatically. GitHub links generally show current development source;
use a pinned checkout or the packaged skill when reproducing a released example.

For TypeScript desktop packaging, place the runtime in application resources
outside ASAR. Build and test on the target OS, including its signing requirements.
See [Desktop](desktop.md) or [Web](server.md) for the runnable track.

## Upgrade an application

1. Back up durable state.
2. Update the SDK and use its selected runtime; update explicit/custom executables too.
3. Follow [storage upgrades](upgrades.md) before opening existing state.
4. For services, drain and coordinate API/worker upgrades.
5. Resume a saved conversation and check the application's providers, tools and files.

Protocol negotiation does not make arbitrary SDK/host releases interchangeable.
Rust users with exhaustive event matches may need to handle new variants;
`RunEvent::TextDelta` carries assistant output. See [streaming](streaming.md).
