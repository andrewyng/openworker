import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Json } from "@openworkerai/harness-sdk";
import { approvalPreview } from "./render.js";

const git = promisify(execFile);
const fileLimit = 1024 * 1024;

async function currentFile(root: string, relative: string) {
  if (!relative || isAbsolute(relative) || relative.split(/[\\/]/).some(p => ["..", ".git", ".openworker"].includes(p.toLowerCase())))
    throw new Error("Outside the preview workspace");
  const path = join(await realpath(root), relative);
  if (await realpath(path) !== path) throw new Error("Linked file");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > fileLimit) throw new Error("Unsupported file");
    const entry = await lstat(path);
    if (entry.dev !== stat.dev || entry.ino !== stat.ino || await realpath(path) !== path) throw new Error("File changed");
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error("File changed");
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== stat.size) throw new Error("File changed");
    return new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(buffer);
  } finally { await handle.close(); }
}

async function changeLines(before: string, after: string): Promise<string[]> {
  if (before === after) return ["No changes"];
  const dir = await mkdtemp(join(tmpdir(), "ow-preview-"));
  try {
    await writeFile(join(dir, "before"), before, {mode:0o600});
    await writeFile(join(dir, "after"), after, {mode:0o600});
    let patch = "";
    try {
      await git("git", ["-c", "diff.algorithm=myers", "diff", "--no-index", "--no-ext-diff", "--no-textconv",
        "--no-color", "--text", "--unified=3", "--", "before", "after"], {cwd:dir, maxBuffer:16*fileLimit, timeout:5000});
    } catch (error) {
      // git diff returns 1 for a successful comparison with differences.
      const result = error as {code?:number; stdout?:string};
      if (result.code !== 1 || !result.stdout) throw error;
      patch = result.stdout;
    }
    const rows: string[] = [];
    let oldLine = 0, newLine = 0;
    for (const line of patch.replace(/\n$/, "").split("\n")) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        if (rows.length) rows.push("     …");
        oldLine = Number(hunk[1]); newLine = Number(hunk[2]);
      } else if (oldLine || newLine) {
        if (line.startsWith("-")) rows.push(String(oldLine++).padStart(4) + " " + line);
        else if (line.startsWith("+")) rows.push(String(newLine++).padStart(4) + " " + line);
        else if (line.startsWith(" ")) { rows.push(String(newLine++).padStart(4) + " " + line); oldLine++; }
        else rows.push(line);
      }
    }
    if (!rows.length) throw new Error("No diff received");
    return rows;
  } finally { await rm(dir, {recursive:true,force:true}); }
}

export async function fileApprovalPreview(tool: string, args: Json, root?: string) {
  const panel = approvalPreview(tool, args);
  if (!["write_file","edit_file"].includes(tool) || !args || typeof args !== "object" || Array.isArray(args) || args.create_only === true) return panel;
  const fallback = () => tool === "write_file" ? {...panel, title:"Proposed file contents · comparison unavailable"} : panel;
  if (!root) return fallback();
  let before: string;
  try { before = await currentFile(root, panel.path); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" && tool === "write_file" ? {...panel,title:"Create file"} : fallback(); }
  try {
    if (args.expected_sha256 && args.expected_sha256 !== createHash("sha256").update(before).digest("hex")) return fallback();
    let after = args.content;
    if (tool === "edit_file") {
      const old = args.old_text, next = args.new_text;
      if (typeof old !== "string" || !old || typeof next !== "string" || before.split(old).length !== 2) return fallback();
      after = before.replace(old, () => next);
    }
    if (typeof after !== "string") return fallback();
    return {...panel, title:"Edit file", diff:true, numbered:true, details:await changeLines(before, after)};
  } catch { return fallback(); }
}
