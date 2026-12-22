# Application services in TypeScript and Rust

An application can configure a named endpoint on a host it creates. Other
applications connected to that host can use the same typed clients. A service
is available to application code. Registering one does not expose a model tool
or automatically scan messages.

**Use a host shared only by trusted apps.** Every connected app can use all
configured methods, including `unmask`. A sandbox and session ID select a
provider mapping. They do not authenticate the caller.

## TypeScript

Use `Harness.start()` to own a local runtime. Configure each endpoint once.
The host stores the settings under its state directory. Keep credentials in
the host environment and supply only their variable names in configuration.

```ts
import { Harness, type ApplicationServices } from "@openworkerai/harness-sdk";

async function check(services: ApplicationServices) {
  const privacy = await services.pii("privacy");
  await privacy.ready();
  const text = "Contact alice@example.com";
  const context = { sandboxId: "example", sessionId: "report-1" };
  const { spans } = await privacy.detect(text, "en");
  const masked = await privacy.mask(text, "en", context);
  const restored = await privacy.unmask(masked.text, context);
  const search = await services.webSearch("research");
  const { results } = await search.search("Rust programming language");
  return { spans, restored, results };
}

const host = await Harness.start({ stateDir: "/absolute/path/to/state" });
try {
  await host.services.configure("privacy", {
    kind: "pii", endpoint: "http://127.0.0.1:8080", timeoutMs: 12000,
  });
  await host.services.configure("research", {
    kind: "web_search", endpoint: "https://search.example", credentialEnv: "SEARCH_TOKEN",
  });
  await check(host.services);
} finally {
  await host.shutdown();
}
```

With Standalone Serve, the operator supplies the service file shown below.
A connected app can reuse the same `check` function. Its services have no
`configure` method. The server must advertise `features.applicationServices`.

```ts
const connected = await Harness.connect({
  url: "http://127.0.0.1:8090",
  namespace: "default",
  credentials: { tokenEnv: "OW_APP_TOKEN" },
});
try {
  await check(connected.services);
} finally {
  connected.disconnect();
}
```

Use `privacy.live()` for liveness and `privacy.capabilities()` for supported
languages and policies. PII offsets count Unicode code points. Use
`Array.from(text).slice(span.start, span.end).join("")` for a detected span.
Search results expose `publishedAt` when the provider supplies a date.

## Rust

```rust
use openworker_sdk::{Harness, Sandbox, services::{pii, web_search, PiiContext}};
use std::time::Duration;

let options = Harness::builder()
    .state_dir(state_dir)
    .sandbox(Sandbox::Off);
let owned = Harness::create(options).await?;
owned.services().configure("privacy",
    pii::configure("http://127.0.0.1:8080").timeout(Duration::from_secs(12))
).await?;
owned.services().configure("research",
    web_search::configure("https://search.example").credential_env("SEARCH_TOKEN")
).await?;

let privacy = owned.services().get::<pii::Client>("privacy").await?;
privacy.ready().await?;
let findings = privacy.detect("Contact alice@example.com", "en").await?;
let context = PiiContext { sandbox_id: "example".into(), session_id: "report-1".into() };
let masked = privacy.mask("Contact alice@example.com", "en", context.clone()).await?;
let restored = privacy.unmask(&masked.text, context).await?;
```

`state_dir` is a private absolute path. The example only makes application calls.
Choose the appropriate sandbox before running agents. For a managed child use
`options.create_managed(program, RestartPolicy::default()).await?`.
Pass `.inherit_env("SEARCH_TOKEN")` to the builder if the managed child needs
that variable. Credentials are resolved by the host at call time.

The owner persists service settings in `application-services.json` under its
state directory. Reopening that directory restores definitions. Reconfiguring
an existing name updates subsequent calls, including calls from existing
handles. In-flight calls use their original settings. A name cannot change
service kinds. The registry stores the credential variable name. Keep tokens
out of endpoint URLs.

## Connect and search

```rust
use openworker_sdk::service::ConnectOptions;

let connected = Harness::connect(ConnectOptions::new(
    "http://127.0.0.1:8090", "default", "OW_APP_TOKEN"
)).await?;
let search = connected.services().get::<web_search::Client>("research").await?;
let response = search.search("Rust programming language").await?;
for hit in response.results {
    println!("{} ({}) {}", hit.title, hit.source, hit.url);
}
```

For another handle in the same local application use
`Harness::connect(owned.client().clone()).await?`. Connected handles offer
lookup and invocation. The owner controls configuration. A configured service
handle can be cloned into a guardrail handler. The application chooses which
tools to guard and whether a failed scan should block an action.

The search adapter sends a form POST to `/search` with `q` and `format=json`.
Enable JSON on the [SearXNG instance](https://docs.searxng.org/dev/search_api.html).
The SDK returns a `SearchResponse` with a provider name and up to 20 ordered
results. Each result contains a title, HTTP(S) URL, snippet and source.
`source` is the upstream engine when supplied and otherwise the link hostname.
`rank` is the one-based position before invalid links are skipped. A supplied
publication date is preserved in `published_at`. Use the URL for citations.
An empty result list is valid. A failed transport or malformed response is an error.

## Standalone Serve

Supply the complete definitions through a trusted JSON file.

```json
{
  "privacy": { "kind": "pii", "endpoint": "http://127.0.0.1:8080" },
  "research": {
    "kind": "web_search",
    "endpoint": "https://search.example",
    "credentialEnv": "SEARCH_TOKEN",
    "timeoutMs": 15000
  }
}
```

```sh
OW_SERVE_SERVICES_FILE=/etc/openworker/services.json openworker-server --only-serve --headless
```

Restarting Serve reloads the file. Omitting it starts Serve with an empty
registry. The execution listener uses the existing application bearer and
namespace. The inspection listener has no service routes. Lookup returns
the name and kind. There is no HTTP configuration route.

## Provider contract and limits

The PII client uses `/v1/analyze`, `/v1/anonymize`, `/v1/deanonymize`,
`/v1/capabilities`, `/health/live` and `/health/ready`. Detection offsets
count Unicode characters. A context contains `sandbox_id` and `session_id`.
The provider controls mapping retention. The SDK does not retry a failed
transformation automatically. A lost response can leave a mapping on the provider.

Use HTTPS or loopback HTTP. Redirects are disabled. The default provider timeout
is 15 seconds, configurable from 100 to 25,000 ms. Each host allows up to 32
services and 32 concurrent calls. Serialized request input is limited to 64,000
bytes and provider responses to 256,000 bytes. Service spans report outcome and
duration. Standalone Serve includes a fixed method label, and SDK exporters
include it when metadata capture is enabled. Requests, responses, endpoint
addresses and credentials are excluded from service spans.

## Qualify the installation

From the repository's `harness` directory, run the [example](../../../harness/harness-sdk/examples/application_services.rs)
with either or both endpoint variables set. The example uses a synthetic
email address and a public search query. It prints search URLs and no PII text.

```sh
PII_SENTINEL_URL=http://127.0.0.1:8080 SEARXNG_URL=http://127.0.0.1:8888 \
  cargo run --locked -p openworker-sdk --example application_services
```
