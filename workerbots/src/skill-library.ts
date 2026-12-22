import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { lockSync } from "proper-lockfile";
import { parseDocument } from "yaml";
import { UsageError } from "./config.js";

const namePattern = /^[a-z0-9][a-z0-9-]{0,79}$/;
const sources = ["project", "personal", "bundled"] as const;
type Source = typeof sources[number];
type Skill = { id: string; name: string; source: Source; file: string };
export type InstructionSet = Record<string, { label: string; text: string }>;

export function skillRef(ref: string): string {
  const pos = ref.indexOf(":");
  const source = pos < 0 ? "project" : ref.slice(0, pos);
  const name = pos < 0 ? ref : ref.slice(pos + 1);
  // Older custom types accepted a wider naming scheme. Keep these as visible
  // missing references. Only IDs returned by directory discovery resolve to files.
  if (!sources.includes(source as Source) || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,79}$/.test(name))
    throw new UsageError("Invalid skill reference: " + ref);
  return source + ":" + name;
}

export function discoverSkills(project?: string, personal = homedir()) {
  const skills = new Map<string, Skill>();
  const roots = {
    project: project && join(project, ".agents", "skills"),
    personal: join(personal, ".agents", "skills"),
    bundled: fileURLToPath(new URL("../skills/", import.meta.url)),
  };
  for (const source of sources) {
    const root = roots[source];
    if (!root || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !namePattern.test(entry.name)) continue;
      const file = join(root, entry.name, "SKILL.md");
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 16384) continue;
      const id = source + ":" + entry.name;
      skills.set(id, { id, name: entry.name, source, file });
    }
  }
  return skills;
}

function mapping(project: string) {
  const dir = join(project, ".agents");
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw new UsageError(".agents must be a project directory.");
  const file = join(dir, "skill-roles.yaml");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.size > 262144)) throw new UsageError("Invalid .agents/skill-roles.yaml file.");
  const doc = parseDocument(stat ? readFileSync(file, "utf8") : "");
  if (doc.errors.length) throw new UsageError("Invalid skill-roles.yaml: " + doc.errors[0]!.message);
  const parsed = doc.toJS({ maxAliasCount: 0 });
  const roles = parsed?.roles ?? {};
  if ((parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) || typeof roles !== "object" || Array.isArray(roles)) throw new UsageError("skill-roles.yaml needs a roles mapping.");
  const assignments = new Map<string, string[]>();
  for (const [role, refs] of Object.entries(roles)) {
    if (!Array.isArray(refs) || refs.some(ref => typeof ref !== "string")) throw new UsageError("Expected a list of skills for " + role);
    assignments.set(role, [...new Set(refs.map(skillRef))]);
  }
  return { doc, file, dir, assignments, mode: stat ? stat.mode & 0o777 : 0o666 };
}

const designId="bundled:artifact-design";
function defaultSkills(role:string) {
  return role==="lead" || role==="implementer" ? [designId] : [];
}

export function setRoleSkills(project: string, role: string, refs: string[], previous: string[] | undefined) {
  if (!namePattern.test(role) || Object.hasOwn(Object.prototype, role)) throw new UsageError("Invalid skill role.");
  const next = [...new Set(refs.map(skillRef))].sort();
  const { dir, file } = mapping(project);
  mkdirSync(dir, { recursive: true });
  const release = lockSync(file, { realpath: false });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    const { doc, assignments, mode } = mapping(project);
    const current = assignments.get(role);
    // Migration only fills absent roles, including when another Board already migrated them.
    if (previous === undefined && current !== undefined) return;
    if (previous && JSON.stringify((current ?? defaultSkills(role)).sort()) !== JSON.stringify([...previous].sort()))
      throw new UsageError("Role skills changed. Reopen the picker and try again.");
    if (!doc.get("roles")) doc.set("roles", doc.createNode({}));
    doc.setIn(["roles", role], next.map(id => /^project:[^:]+$/.test(id) ? id.slice(8) : id));
    writeFileSync(tmp, doc.toString(), { flag: "wx", mode });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
    release();
  }
}

export function roleAssignments(project: string, role: string) {
  return mapping(project).assignments.get(role) ?? defaultSkills(role);
}

function readSkill(skill: Skill) {
  let fd: number | undefined;
  try {
    fd = openSync(skill.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return undefined;
    // A file can grow or disappear between discovery and delivery.
    const bytes = Buffer.alloc(16385);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used === bytes.length) return undefined;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (["ENOENT", "ENOTDIR", "ELOOP", "ERR_ENCODING_INVALID_ENCODED_DATA"].includes(code ?? "")) return undefined;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Managed runtimes receive their guidance as a prompt instead of SDK skills.
export function managedDesignSkill(project:string,role:string) {
  if(!roleAssignments(project,role).includes(designId))return "";
  const skill=discoverSkills(project).get(designId);
  return skill && readSkill(skill) || "";
}

export function skillContext(project: string, role: string, selected: string[]): InstructionSet {
  const skills = discoverSkills(project);
  const entries: InstructionSet = {};
  for (const id of new Set([...roleAssignments(project, role), ...selected])) {
    const skill = skills.get(id);
    const text = skill && readSkill(skill);
    if (skill && text !== undefined) entries[id] = { label: skill.source + " skill · " + skill.name, text };
  }
  return entries;
}

export function skillChoices(project: string, role: string, selections: string[] = []) {
  const assigned = roleAssignments(project, role);
  const available = discoverSkills(project);
  return [...new Set([...available.keys(), ...assigned, ...selections])].sort().map(id => {
    const skill = available.get(id);
    const text = skill && readSkill(skill);
    const front = text && /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    const description = front && parseDocument(front[1]!).get("description");
    return { id, description: typeof description === "string" ? description.replace(/[\x00-\x1f\x7f-\x9f]/g," ").replace(/\s+/g," ").trim() : "",
      available: text !== undefined, assigned: assigned.includes(id), selected: selections.includes(id) };
  });
}
