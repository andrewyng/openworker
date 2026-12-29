import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { AgentDefinition } from "./types.js";

export interface ProjectBindings {
  models: Readonly<Record<string, { provider: string; name: string }>>;
  tools: readonly string[];
  revision?: string;
}
export interface LoadedProject {
  readonly id: string;
  readonly definitions: readonly { id: string; variation: string; digest: string }[];
  agent(id: string, variation?: string): AgentDefinition;
}
type Obj = Record<string, unknown>;
function valid(condition: unknown, msg: string): asserts condition {
  if (!condition) throw new Error(msg);
}
function text(v: unknown, where: string): string {
  valid(typeof v === "string" && v.trim(), where + ": missing text");
  return v;
}
function id(v: unknown): string {
  const s = text(v, "ID");
  valid(/^[a-z][a-z0-9-]{0,39}$/.test(s), "Invalid resource ID");
  return s;
}
function list(v: unknown, where: string): string[] {
  valid(Array.isArray(v) && new Set(v).size === v.length, where + ": expected unique entries");
  return v.map((t) => text(t, where));
}
async function read(root: string, path: string, fields?: string): Promise<Obj> {
  let p = root;
  for (const part of path.split("/")) {
    p = join(p, part);
    valid(!(await lstat(p)).isSymbolicLink(), "Symlink refused: " + path);
  }
  const f = await lstat(p);
  valid(f.isFile() && f.size <= 1048576, "Invalid size or file: " + path);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(p)));
  } catch {
    throw Error(path + ": invalid JSON or UTF-8");
  }
  valid(value && typeof value === "object" && !Array.isArray(value), path + ": expected an object");
  if (fields) {
    const names = fields.split(" ");
    if (path.startsWith("variations/") && Object.hasOwn(value, "snapshot")) names.push("snapshot");
    for (const k of Object.keys(value)) valid(names.includes(k), path + ": unsupported " + k);
    for (const k of names) valid(Object.hasOwn(value, k), path + ": missing " + k);
  }
  return value as Obj;
}
/** Resolve a trusted immutable directory without starting a host or reading quality data. */
export async function loadProject(path: string, bindings: ProjectBindings): Promise<LoadedProject> {
  let root = await realpath(path);
  const current = await lstat(join(root, "current.json")).catch((err) => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  if (current) {
    const key = text((await read(root, "current.json")).active, "current.json");
    valid(/^[a-f0-9]{64}$/i.test(key), "Invalid deployment pointer");
    for (const part of ["releases", key]) {
      root = join(root, part);
      valid((await lstat(root)).isDirectory(), "Invalid deployment directory");
    }
  }
  const m = await read(root, "project.json", "format id name agents variations");
  valid(m.format === "openworker/v1", "project.json: unsupported format");
  const project = id(m.id);
  text(m.name, "project.json");
  const agents = list(m.agents, "agents").map(id),
    vars = list(m.variations, "variations").map(id);
  valid(
    agents.length > 0 && agents.length <= 128 && vars.length <= 128,
    "Expected 1–128 agents and up to 128 variations",
  );
  const bases = new Map<string, Obj>();
  const serverOnly = new Set<string>();
  const resolved = new Map<string, AgentDefinition>();
  const definitions: { id: string; variation: string; digest: string }[] = [];
  const revision = bindings.revision ?? "";
  valid(typeof revision === "string", "Invalid binding revision");
  function add(a: Obj, v?: Obj) {
    const key = id(a.id),
      variant = v ? id(v.id) : "original",
      label = key + "/" + variant;
    const snap = v?.snapshot as Obj | undefined;
    if (snap !== undefined) {
      valid(
        snap &&
          typeof snap === "object" &&
          !Array.isArray(snap) &&
          Object.keys(snap).sort().join(",") === "instructions,model,rules,skills,tools" &&
          v?.appendInstructions === "" &&
          list(v.addTools, label).length === 0,
        label + ": invalid snapshot",
      );
      const rules = list(snap.rules, label),
        skills = list(snap.skills, label);
      if (rules.length || skills.length) serverOnly.add(label);
    }
    const model = snap?.model != null ? text(snap.model, label) : id(a.model);
    valid(Object.hasOwn(bindings.models, model), label + ": unresolved model " + model);
    const mapping = bindings.models[model]!;
    const provider = text(mapping.provider, label),
      name = text(mapping.name, label);
    const tools = snap
      ? list(snap.tools, label)
      : list([...list(a.tools, label), ...(v ? list(v.addTools, label) : [])], label);
    for (const tool of tools) valid(bindings.tools.includes(tool), label + ": unavailable tool " + tool);
    const instructions = snap
      ? text(snap.instructions, label)
      : text(a.instructions, label) + (v ? "\n" + text(v.appendInstructions, label) : "");
    valid(Buffer.byteLength(instructions) <= 32000, label + ": prompt exceeds 32000 bytes");
    const description = text(a.description, label);
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          m.format,
          project,
          key,
          variant,
          description,
          instructions,
          tools,
          provider,
          name,
          revision,
          ...(snap && serverOnly.has(label) ? [snap.rules, snap.skills] : []),
        ]),
      )
      .digest("hex");
    definitions.push({ id: key, variation: variant, digest });
    resolved.set(label, {
      name: key.slice(0, 16) + "-" + digest.slice(0, 32),
      instructions,
      description,
      defaultModel: { provider, name },
      tools,
      approvals: { mode: "always" },
      memory: false,
      scheduling: false,
      planning: false,
      builtinTools: { askUser: false, readHistory: false },
    });
  }
  for (const key of agents) {
    const a = await read(root, "agents/" + key + ".json", "id name description instructions model tools");
    valid(a.id === key, "Agent ID differs from filename: " + key);
    text(a.name, key);
    bases.set(key, a);
    add(a);
  }
  for (const key of vars) {
    const v = await read(
      root,
      "variations/" + key + ".json",
      "id name agent hypothesis appendInstructions addTools",
    );
    const a = bases.get(id(v.agent));
    valid(a && v.id === key && key !== "original", "Invalid variation or base: " + key);
    text(v.name, key);
    text(v.hypothesis, key);
    add(a, v);
  }
  return {
    id: project,
    definitions,
    agent(key, variation = "original") {
      const label = id(key) + "/" + id(variation);
      valid(!serverOnly.has(label), label + ": server rules or skills require openworker-server");
      const def = resolved.get(label);
      valid(def, "Unknown agent or variation");
      return structuredClone(def);
    },
  };
}
