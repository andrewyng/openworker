import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveOptions, hostConfig, agentWire } from "../dist/config.js";

test("built-in controls are omitted by default and preserve explicit false", () => {
  const base={id:"guide",instructions:"Help",tools:["app.lookup"]};
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(agentWire(base))),"builtin_tools"),false);
  const configured=JSON.parse(JSON.stringify(agentWire({...base,builtinTools:{askUser:false,readHistory:false},limits:{maxModelCalls:4,maxOutputTokens:60000,maxOutputTokensPerCall:24000}})));
  assert.deepEqual(configured.builtin_tools,{askUser:false,readHistory:false});
  assert.equal(configured.limits.maxOutputTokensPerCall,24000);
});

test("trusted coworker packages preserve policy and server registration", () => {
  const root = join(tmpdir(), "ow-package-config");
  const paths = {
    bundle: join(root, "bundle"),
    servers: join(root, "servers.json"),
    toolPolicy: join(root, "tools.json"),
    runtimePolicy: join(root, "policy.json"),
  };
  const options = {
    executable: join(root, "harness"),
    stateDir: join(root, "state"),
    coworkers: [{ ...paths, model: "model", provider: "anthropic" }],
  };
  assert.deepEqual(hostConfig(options).coworkers, [
    {
      bundle: paths.bundle,
      model: "model",
      provider: "anthropic",
      servers: paths.servers,
      tool_policy: paths.toolPolicy,
      runtime_policy: paths.runtimePolicy,
    },
  ]);
  assert.throws(
    () =>
      hostConfig({
        ...options,
        coworkers: [{ ...options.coworkers[0], bundle: "relative" }],
      }),
    { code: "InvalidInput" },
  );
});

for (const kind of ["directory", "file", "resources"])
  test(`bundled executable discovery: ${kind}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "ow-sdk-path-"));
    const original = process.argv[1],
      environment = process.env.OPENWORKER_EXECUTABLE;
    const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
    t.after(async () => {
      process.argv[1] = original;
      if (environment === undefined) delete process.env.OPENWORKER_EXECUTABLE;
      else process.env.OPENWORKER_EXECUTABLE = environment;
      if (resources) Object.defineProperty(process, "resourcesPath", resources);
      else delete process.resourcesPath;
      await rm(root, { recursive: true, force: true });
    });
    delete process.env.OPENWORKER_EXECUTABLE;
    const bin = join(root, "bin");
    await mkdir(bin);
    const runtime = join(
      bin,
      process.platform === "win32"
        ? "openworker-harness.exe"
        : "openworker-harness",
    );
    await writeFile(runtime, "discovery fixture; never executed");
    await writeFile(join(root, "main.mjs"), "");
    process.argv[1] = kind === "directory" ? root : join(root, "main.mjs");
    Object.defineProperty(process, "resourcesPath", {
      value: kind === "resources" ? bin : undefined,
      configurable: true,
    });
    assert.equal(
      resolveOptions({ appId: "discovery-test" }).executable,
      runtime,
    );
  });

 test("agent budgets retain their typed wire values",()=>{const limits={maxModelCalls:40,maxOutputTokens:64000,summaryTokens:512};const wire=agentWire({id:"builder",instructions:"Build",tools:["coding.read_file"],limits});assert.deepEqual(wire.limits,limits);});

test("standalone enablement is additive and legacy subagent arrays retain their wire format",()=>{
  const base={id:"parent",instructions:"Help",tools:[]};
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(agentWire(base))),"standalone_subagents"),false);
  const enabled=agentWire({...base,subagents:{enabled:true,maxConcurrent:2,maxChildren:8}});
  assert.deepEqual(enabled.standalone_subagents,{enabled:true,maxConcurrent:2,maxChildren:8});
  const legacy=agentWire({...base,subagents:[{id:"worker",instructions:"Build",tools:[]}]});
  assert.equal(legacy.subagents[0].id,"worker");
  assert.equal(legacy.standalone_subagents,undefined);
});

test("application guidance maps to the private wire without changing compaction tuning",()=>{
  const a=JSON.parse(JSON.stringify(agentWire({id:"a",instructions:"Help.",tools:[],autoApproverContext:"review",compaction:{additionalInstructions:"summary"}})));
  assert.equal(a.auto_approver_context,"review");
  assert.deepEqual(a.compaction,{additional_instructions:"summary"});
  const global=hostConfig({executable:"/harness",stateDir:"/state",compaction:{additionalInstructions:"global",triggerAtContextFraction:0.7,contextWindow:160000}});
  assert.deepEqual(global.desktop.compaction,{additional_instructions:"global",threshold_pct:0.7,context_window:160000});
});

test("compaction token limits validate and preserve an explicit zero retention target", () => {
  const options = { executable: "/harness", stateDir: "/state" };
  const config = hostConfig({ ...options, compaction: { maxTriggerTokens: 700000, keepRecentTokens: 0 } });
  assert.equal(config.desktop.compaction.cap_tokens, 700000);
  assert.equal(config.desktop.compaction.keep_recent_tokens, 0);
  assert.throws(() => hostConfig({ ...options, compaction: { maxTriggerTokens: 511 } }), { code: "InvalidInput" });
  assert.throws(() => hostConfig({ ...options, compaction: { keepRecentTokens: 0.5 } }), { code: "InvalidInput" });
});

test("workspace-only file access is an optional agent setting", () => {
  const base = {id:"helper", instructions:"Check files", tools:["coding.read_file"]};
  assert.equal(agentWire(base).never_allow_read_write_outside_workspace, undefined);
  for (const setting of [true, false]) {
    assert.equal(agentWire({...base, neverAllowReadWriteOutsideWorkspace:setting})
      .never_allow_read_write_outside_workspace, setting);
  }
});
