# Prepare an SDK release

`manifest.json` is the release version, public Rust dependency closure and native
platform matrix. This directory prepares artifacts; it never publishes them.
See [versions and compatibility](../../docs/harness/guides/releases.md).

## Local candidate

```sh
npm --prefix harness/typescript-sdk ci
npm --prefix harness/typescript-sdk run build
npm --prefix workerbots ci
npm --prefix workerbots run build
cargo build --manifest-path harness/Cargo.toml --locked --release \
  -p openworker-sdk --bin openworker-harness --features security-adapters,compliance-export,recording-postgres,evaluation-export
node harness/release/prepare.mjs \
  /absolute/target/release/openworker-harness aarch64-apple-darwin /absolute/new-candidate
```

Choose the actual Rust target and executable extension. The output directory must
not exist. The preparer checks architecture and (on the matching native host)
version, creates the platform npm package, client, starter and Rust CLI preview tarballs, a standalone
runtime archive, SHA256SUMS and `release.json`. It refuses to overwrite a candidate.
Native compilation and clean-machine testing are required on every claimed target.
Linux release jobs set `OPENSSL_STATIC=1` and select the OpenSSL library and include directories explicitly so the package can run on minimal glibc images. Windows release jobs use an explicit Cargo target and static CRT linkage. The
preparer inspects PE imports and rejects a host that requires separately installed
Visual C++ runtime DLLs.

The npm client is `@openworkerai/harness-sdk`; matching runtime packages are
`@openworkerai/harness-runtime-<platform>-<arch>`. Linux builds also stage
`@openworkerai/harness-openshell-runtime-linux-<arch>` for the macOS CLI.
Guided setup verifies and installs that Linux runner into the Docker-backed
sandbox. On Linux it uses the installed native runtime package.

The candidate also includes
`@openworkerai/openworker-harness-builder`, which installs the shared Desktop/Web
skill for OpenWorker, Claude Code, Codex and other coding agents, per project or user-wide with `--global`. The skill package has no runtime or
SDK dependency. Its package version can advance independently;
`openworkerSdkVersion` declares the compatible SDK release. To prepare just that archive without compiling Rust:

```sh
node skills/prepare.mjs /absolute/new-skills-candidate
```

Run this command from the repository root. See [skill installation](../../skills/README.md).
For a full SDK release, set the skill's compatibility pin to the candidate SDK
version. The native package smoke tests the exact builder archive in fresh project
and global installations for Codex and Claude, including replacement backups.

Source npm manifests remain `private` so a plain `npm publish` in the checkout
cannot accidentally publish an incomplete client. Staging removes that marker and
adds the exact-version platform dependencies. This also keeps `npm ci` usable before
the first platform packages exist in the registry. No package uses a postinstall
hook or fetches an executable during startup.

## Agent Teams CLI candidate

The scoped package is `@openworkerai/agent-teams-cli`. It installs `owteams-cli`
and `owteams`. Both start the project team by default and accept `solo` for a
single-agent session.

### CLI-only release against a published SDK

Set the two exact versions in `workerbots/packaging/cli-release.json`. Leave the
shared manifest and source package versions unchanged. Build in a temporary
directory so the local SDK link resolves to the published SDK, including the
copy bundled into the native ACP adapter. Run from a clean repository root
after committing the pins.

```sh
set -eu
stage=$(mktemp -d)
git archive HEAD workerbots harness/release LICENSE | tar -x -C "$stage"
cd "$stage"
sdk=$(node -p 'require("./workerbots/packaging/cli-release.json").sdkVersion')
archive=$(npm pack --silent --ignore-scripts "@openworkerai/harness-sdk@$sdk")
mkdir -p harness/typescript-sdk
tar -xzf "$archive" --strip-components=1 -C harness/typescript-sdk
npm --prefix workerbots ci
npm --prefix workerbots run build
node harness/release/prepare-agent-teams.mjs "$stage/candidate" --standalone
node harness/release/smoke-bots.mjs "$stage"/candidate/*.tgz
npm publish --dry-run --access public --tag beta "$stage"/candidate/*.tgz
```

Only the CLI is packed. The SDK and both Linux OpenShell companions stay
pinned to `sdkVersion`. The smoke test installs the platform runtime from npm.

### Coordinated release with the SDK

The release manifest sets the SDK and native runtime versions. The CLI uses
`workerbots/package.json` for its own version. The compatibility wrapper must
match the CLI. Keep `workerbots/packaging/cli-release.json` in sync when the
same pair should also be buildable through the standalone path.

For SDK beta.10 and Teams CLI beta.11, qualify the archives from the same
clean commit on all six targets. Check the SHA256SUMS and the SDK version in
the CLI tarball. After approval, publish the matching native packages and
OpenShell companions first, then the TypeScript SDK, then the CLI. Use the
explicit `--tag beta` on every npm publication. Verify that `latest` is
unchanged for each package. Smoke-test the packaged CLI against the published
SDK before publishing the CLI. The starter, compatibility wrapper and builder
skill are also staged for tests and have separate publication decisions.

After building `workerbots`, prepare and test the CLI tarball on its own:

```sh
node harness/release/prepare-agent-teams.mjs /absolute/new-cli-candidate
node harness/release/smoke-bots.mjs /absolute/new-cli-candidate/openworkerai-agent-teams-cli-0.1.0-beta.11.tgz
```

This builds the npm tarball from the compiled CLI and pins the exact SDK version
in `manifest.json`. The install resolves the SDK and the platform runtime from
npm. It installs into a clean global prefix and exercises help, version, solo
launch, team startup and resume, and the Board's bundled assets. Pass `--keep`
to inspect the isolated installation.

Full SDK preparation also stages the older `workerbots` compatibility wrapper
with its existing command names. Pass the full candidate's `archives` directory
to the same smoke script to exercise both packages using its loopback registry.
The manual SDK release workflow runs that check on Linux, macOS, and Windows.
Windows qualifies local mode. MXC integration is separate.

The CLI tarball is configured for public access and the `beta` dist-tag.
Complete the smoke checks against the intended dependency versions before
promoting it.

## Rust archives

Package the crates listed in `manifest.json` together, in dependency order.
Cargo rewrites path+version dependencies into registry dependencies. For example:

```sh
cargo package --manifest-path harness/Cargo.toml --no-verify \
  -p openworker-artifacts -p openworker-compliance -p openworker-guardrails \
  -p openworker-telemetry -p openworker-tools -p openworker-computer-tools -p openworker-runtime \
  -p openworker-security-adapters -p openworker-store-postgres -p openworker-observability -p openworker-sdk
node harness/release/check-examples.mjs /absolute/new-examples
python3 harness/release/verify-crates.py \
  --packages /absolute/target/package --out /absolute/new-consumer \
  --example /absolute/new-examples/desktop.rs
```

The isolated verifier extracts real `.crate` archives and supplies registry patches
pointing only to those extracted crates. It never uses source-checkout dependencies.
Use a shared `CARGO_TARGET_DIR` to avoid duplicate build caches. Before first
publication, Cargo 1.96.0's multi-package verification encountered an internal
“no hash listed” temporary-registry error locally; this separate consumer check
covers archive completeness. On a clean machine, add `--fetch` to populate third-party
dependencies before the offline consumer check; CI uses this option.
Normal `cargo publish --dry-run`/verification against
registry dependencies remains a promotion gate, not a claimed completed upload.

## CI and promotion

`.github/workflows/harness-packages.yml` is manually triggered and only uploads
artifacts. It builds on native macOS/Windows/Linux ARM64/x64 runners and produces
Rust crates and static documentation. It does not grant registry publish permissions.

Before publishing, confirm name ownership and publisher identity, run target-machine
and partner acceptance, confirm checksums/signing, and ensure `release.json` identifies
a clean immutable commit. Do not publish this local dirty-tree rehearsal unchanged.
Publish Rust dependency crates before the SDK facade. Publish the platform npm
packages and OpenShell companions before the CLI, client and starter. Use the
`beta` tag. Test installation
from the actual registries after promotion. First-package creation and npm trusted
publisher configuration require the organization's registry owner.
