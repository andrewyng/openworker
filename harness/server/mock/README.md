# Developer workspace design review

A self-contained HTML mock assembled from the actual Observe shell, fonts, SVG symbols, trace viewer, quality screens and synthetic test fixtures. It is separate from the service. Nothing typed here is sent to a model. Use synthetic input. The mock stores edits in the current browser, simulates inference and the setup check, and does not start scheduled jobs or run a judge. Use **Demo guide → Reset example data** to start over.

From `harness/` with the debug Observe binary built:

```sh
cargo build --locked -p openworker-observe
out=$(mktemp -d)
mkdir "$out/web"
(cd observe && node ../server/mock/seed.mjs "$out/fixture.json")
node server/mock/build.mjs "$out/fixture.json" "$out/web/index.html"
python3 -m http.server 49735 --bind 127.0.0.1 --directory "$out/web"
```

Open the printed loopback address. The HTML also works as a portable file in a modern browser with local storage enabled. Use the generated fixture only. The build inlines its contents into the document.

For a desktop walkthrough in an isolated browser, run the following from `harness/` in a second terminal. Supply your Playwright path and a screenshots folder.

```sh
OBSERVE_PLAYWRIGHT=/path/to/playwright SHOTS=/path/to/shots node server/mock/test.mjs http://127.0.0.1:49735
```

The browser test exercises setup, session grouping, card-number redaction, the trace, saved cases, variation creation, comparison and default selection, a saved-answer evaluation, review promotion, connection setup, model and agent creation, and draft resumption. The mock uses a deterministic billing example. It does not predict arbitrary changes to instructions, models, skills or tools.
