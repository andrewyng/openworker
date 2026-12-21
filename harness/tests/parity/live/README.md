# Live Standalone qualification

Run only against a model endpoint you control. From harness, build the
TypeScript SDK with `npm --prefix typescript-sdk ci` and
`npm --prefix typescript-sdk run build`. Build the native executable with
`cargo build --locked --release -p openworker-server`. Include the repository's
surfaces/gui/src/fonts directory in the build context.

Set OW_MODEL_URL to the loopback Chat Completions base URL ending in /v1,
OW_TEST_MODEL to the served name, and OW_MODEL_KEY_FILE to the private key
file when required. Optionally set SERVER_BIN and OW_TEST_ROOT. The launch
helper creates a new private directory per trial. Keep it private because
the SQLite databases contain session content. Each run stops its own server.

- `node tests/parity/live/smoke.mjs` asks for a random marker, disconnects
  the client and recovers the exact response with a separate SDK connection.

### M8.1 · DGX Spark

The local M7 source at 6cd4ca6e built for Linux ARM64 with Rust 1.96.1.
Node 22.23.5 connected to headless Standalone Serve on loopback. The existing
Qwen3-Coder-Next Q4_K_M endpoint reported a 65,536-token context and one
inference slot. The exact marker and resumed result matched. No runtime
containers or external inference were needed.

### M8.2 · Live checkout

Run `node tests/parity/live/checkout.mjs` with Git and Python 3 installed.
The operator fixture accepts the two fixture filenames, a fixed test
command and only the expected one-expression patch against the exact
revision. It never supplies the solution to the model. It also denies
a command in a second session and checks that the handler did not run.

Qwen made five approved calls on Spark. It read both files, reproduced
the failure, changed the shipping threshold calculation and reran the
four tests. The exit codes were 1 then 0. The test source remained
unchanged, Git's whitespace check passed, and a separate loop checked
39,409 price and coupon combinations. Denial produced no additional
test invocation.

### M8.3 · Session continuity

Run `node tests/parity/live/continuity.mjs`. With Qwen on Spark the decision
client reattached after 61 seconds to the identical pending memory call.
After approval it scheduled a second turn, disconnected again and recovered
that turn from its submission ID. The journal confirmed actual context
compaction. Qwen made a memory search and returned the saved random marker
and original $54.95 expected total. The registration host and server stayed
online throughout. This tests forced compaction, not context exhaustion.

### M8.4 · Headless Board

Build workerbots with npm ci and npm run build, and build the matching
openworker-harness for local Board state. Run `node tests/parity/live/ticket.mjs`.
The test creates a private Git repository, starts the real CLI without
stdin and creates a ticket from the Board HTTP API. It verifies that the
Lead posted the random marker from the ticket body without assigning it.

On Spark a conditional read initially hid the request. The revision in a
triage notice does not establish that the agent has read the body. The
connected adapter now requests the full ticket and requires the revision
on comments. The rerun produced the correct comment at revision 2.
