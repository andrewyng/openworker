import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Harness } from "../dist/index.js";

const context = { sandboxId: "demo", sessionId: "example" };
const masked = { text: "[name]", changed: true, entity_counts: { NAME: 1 }, replacement_count: 1 };
const hit = { title: "Docs", url: "https://example.com/", snippet: "API", rank: 1, source: "example.com" };

async function serve(t, handle) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(handle(req, res, body)));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return "http://127.0.0.1:" + server.address().port;
}

test("owned harness configures PII and search, then restores both services", {
  skip: !process.env.OW_TS_TEST_HOST, timeout: 90000,
}, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "ow-services-"));
  t.after(() => rm(stateDir, {recursive:true, force:true}));
  const requests = [];
  const endpoint = await serve(t, (req, res, body) => {
    requests.push([req.url, body]);
    switch (req.url) {
      case "/health/live": return { status: "live" };
      case "/health/ready": return { status: "ready" };
      case "/v1/capabilities": return { implementation: "test", version: "1", languages: ["en"],
        entities_by_language: { en: ["NAME"] }, pseudonym_formats: ["tag"],
        entity_policies: { NAME: { restore: true, operator: "mask", params: { enabled: true } } } };
      case "/v1/analyze": return { spans: [{ entity_type: "NAME", start: 1, end: 4, score: 0.9 }] };
      case "/v1/anonymize": return masked;
      case "/v1/deanonymize": return { ...masked, text: "Sam" };
      case "/search": return { results: [{ ...hit, content: "API", publishedDate: "2026-01-01" }] };
      default: res.statusCode = 404; return {};
    }
  });
  const options = { stateDir, executable: process.env.OW_TS_TEST_HOST, sandbox: "off" };
  const host = await Harness.start(options);
  try {
    await host.services.configure("privacy", {kind:"pii", endpoint, timeoutMs: 2000});
    await host.services.configure("research", {kind:"web_search", endpoint});
    await assert.rejects(host.services.pii("research"), {code:"Setup"});
    const pii = await host.services.pii("privacy");
    await pii.live();
    await pii.ready();
    assert.equal((await pii.capabilities()).entityPolicies.NAME.params.enabled, true);
    assert.deepEqual((await pii.detect("🌍Sam", "en")).spans, [{entityType:"NAME",start:1,end:4,score:0.9}]);
    assert.deepEqual(await pii.mask("Sam", "en", context), {
      text:"[name]", changed:true, entityCounts:{NAME:1}, replacementCount:1,
    });
  } finally { await host.shutdown(); }
  const reopened = await Harness.start(options);
  try {
    const pii = await reopened.services.pii("privacy");
    assert.equal((await pii.unmask("[name]", context)).text, "Sam");
    for (const [, body] of requests.slice(-2)) {
      assert.deepEqual(JSON.parse(body).context, {sandbox_id:"demo", session_id:"example"});
    }
    const search = await reopened.services.webSearch("research");
    assert.deepEqual(await search.search("sdk docs"), {provider:"searxng", results:[{...hit,publishedAt:"2026-01-01"}]});
    assert.equal(new URLSearchParams(requests.at(-1)[1]).get("q"), "sdk docs");
  } finally { await reopened.shutdown(); }
});

test("Serve services allow typed calls only and never retry a failed mask", async t => {
  const calls = [];
  const url = await serve(t, (req, res, raw) => {
    res.setHeader("x-openworker-namespace", "test");
    res.setHeader("x-openworker-service-id", "one");
    if (req.url === "/v1/capabilities") return {apiVersion:"1",namespace:"test",serviceId:"one",features:{applicationServices:true}};
    if (req.url === "/v1/auth/me") return {principal:"test"};
    if (req.url === "/v1/services/privacy") return {name:"privacy",kind:"pii"};
    if (req.url === "/v1/services/search") return {name:"search",kind:"web_search"};
    const body = JSON.parse(raw);
    calls.push([req.url, body]);
    if (body.method === "mask") { res.statusCode = 502; return { error:"private details" }; }
    if (body.method === "unmask") return {...masked,text:"Sam"};
    if (body.method === "detect") return {spans:[{start:0,end:50,entity_type:"NAME"}]};
    if (body.method === "search") return {provider:"fixture",results:[hit]};
    return {};
  });
  const host = await Harness.connect({url, namespace:"test", credentials:{getToken:async()=>"test-only-credential-".repeat(3)}});
  try {
    assert.equal(host.services.configure, undefined);
    await assert.rejects(host.services.pii("../other"), {code:"InvalidInput"});
    const pii = await host.services.pii("privacy");
    await assert.rejects(pii.mask("Sam", "en", context), e => !String(e).includes("private details"));
    assert.deepEqual(calls, [["/v1/services/privacy/call",{method:"mask",input:{text:"Sam",language:"en",context:{sandbox_id:"demo",session_id:"example"}}}]]);
    assert.equal((await pii.unmask("[name]", context)).text, "Sam");
    await assert.rejects(pii.detect("Sam", "en"), {code:"Protocol"});
    const search = await host.services.webSearch("search");
    assert.deepEqual(await search.search("sdk"), {provider:"fixture",results:[hit]});
    assert.deepEqual(calls.at(-1), ["/v1/services/search/call",{method:"search",input:{query:"sdk"}}]);
  } finally { host.disconnect(); }
});
