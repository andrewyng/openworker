// Keep every SDK integration target in CI without one serial 40-minute job.
// New targets default to core; each job owns its own PostgreSQL service.
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const groups = {
  teams: ["agent_team", "storage_teams", "team_types", "standalone_subagents"],
  workspaces: ["team_workspaces", "coding_presets", "dynamic_agents"],
};
const root = fileURLToPath(new URL("../", import.meta.url));
const targets = readdirSync(new URL("../harness-sdk/tests/", import.meta.url))
  .filter((name) => name.endsWith(".rs"))
  .map((name) => name.slice(0, -3)).sort();
for (const name of Object.values(groups).flat()) {
  if (!targets.includes(name)) throw Error(`Missing SDK test target: ${name}`);
}
groups.core = targets.filter((name) => !Object.values(groups).flat().includes(name));
const shard = process.argv[2];
if (!Object.hasOwn(groups, shard)) throw Error("Expected core, teams or workspaces");
if (process.argv.includes("--list")) {
  console.log(JSON.stringify(groups[shard]));
} else {
  if (!process.env.OW_PG_TEST_URL) throw Error("OW_PG_TEST_URL is required: do not silently skip storage coverage");
  const run = (args) => {
    const result = spawnSync("cargo", args, { cwd: root, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  };
  process.env.OW_OBSERVABILITY_TEST_URL = process.env.OW_PG_TEST_URL;
  const features = shard === "core" ? "test-support,recording-postgres,evaluation-export" : shard === "teams" ? "test-support,recording" : "test-support";
  const cargoTest = ["test", "--locked", "-p", "openworker-sdk", "--features", features];
  // Storage targets opt into ignored PostgreSQL fixtures. The ignored routing
  // tests instead require a live model and a disposable combined-preview server.
  const routing = "variation_routing";
  run([...cargoTest,
    ...(shard === "core" ? ["--lib", "--bins"] : []),
    ...groups[shard].filter((name) => name !== routing).flatMap((name) => ["--test", name]),
    "--", "--include-ignored", "--test-threads=1"]);
  if (groups[shard].includes(routing)) {
    run([...cargoTest, "--test", routing, "--", "--test-threads=1"]);
  }
  if (shard === "core") run(["test", "--locked", "-p", "openworker-sdk", "--doc"]);
}
