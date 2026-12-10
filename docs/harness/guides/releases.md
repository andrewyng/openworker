# Versions and installation

npm installs the SDK and the native runtime it requires.

## Published packages

Verified on December 3, 2026.

| Package | Version | Purpose |
| --- | --- | --- |
| `@openworkerai/harness-sdk` | **0.1.0-beta.6** | TypeScript/Node client |
| Matching platform runtime | **0.1.0-beta.6** | Rust harness executable selected automatically by npm |
| `@openworkerai/openworker-harness-builder` | **0.1.0-beta.9** | App-building skill installer |

Install with `npm install @openworkerai/harness-sdk`, or append
`@0.1.0-beta.6` to pin this release. Keep npm optional dependencies enabled and
commit your lockfile. Node.js 20+ is supported. The complete Desktop and Web
examples require **22.12+**. Native packages cover ARM64 and x64 on macOS,
Windows and glibc Linux. On Linux, use a glibc distribution such as Debian or Ubuntu.

If your app sets `OPENWORKER_EXECUTABLE` or bundles the helper explicitly, use
the runtime version required by your installed client.

Builder beta.9 targets SDK beta.6 and bundles the [agent memory guide](memory.md).
Use `npx @openworkerai/openworker-harness-builder --agent codex --project .`
for a project install. Use `--detect-agents` to install for supported coding
agents with existing configuration directories. The installer records its
tested SDK version in `references/installation.json`. See the
[installer README](../../../skills/README.md) for global installs and other agents.

## What changed in this release

- Compatible saved conversations and pending approvals can resume after an
  upgrade from beta.3 or beta.5. See [sessions and recovery](sessions.md).
- Apps can switch between manual approval and LLM review between turns.
  Local apps can opt in to editing application tools between restarts while
  keeping their saved conversations. See [approval modes and tool updates](sessions.md#tool-changes-and-saved-sessions).
- The builder detects configured coding agents and includes guidance for
  saving, recalling, and sharing selected facts with agent memory.

Published capabilities also include [attachments](attachments.md),
[standalone sub-agents](subagents.md), [streaming and retries](streaming.md),
and [observability](observability.md). Remote services and custom hosts
advertise the capabilities they support.

## Rust from source

The npm release is not a crates.io publication. Use a pinned Git dependency for
Rust. This docs revision uses the following source revision:

```toml
[dependencies]
openworker-sdk = { git = "https://github.com/andrewyng/openworker.git", rev = "37f62333cbe6b08fb1e31f72f4362c8ca77acb70" }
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
