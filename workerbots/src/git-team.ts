import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, win32, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { LocalOpenShell, OpenShellSandboxRef } from "@openworkerai/harness-sdk";
import { UsageError, writeJsonAtomic } from "./config.js";

const execFile = promisify(execFileCallback);
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const githubCredentialHelper = '!f() { if test "$1" = get && test -n "$GITHUB_TOKEN"; then printf "%s\\n" "username=x-access-token" "password=$GITHUB_TOKEN"; fi; }; f';
const statusArgs = ["status", "--porcelain=v1", "--untracked-files=normal", "-z"];
const windows = process.platform === "win32";
const gitConfig = ["-c", windows ? "core.hooksPath=NUL" : "core.hooksPath=/dev/null",
  ...(windows ? ["-c", "core.longpaths=true"] : []), "-c", "protocol.ext.allow=never", "-c", "submodule.recurse=false",
  "-c", "fetch.fsckObjects=true"];
function sandboxGit() {
  if (!windows) return "git";
  const executable = process.env.OPENWORKER_MXC_GIT ?? "C:\\Program Files\\Git\\cmd\\git.exe";
  if (!/^[a-z]:[\\/]/i.test(executable) || win32.basename(executable).toLowerCase() !== "git.exe")
    throw new UsageError("Set OPENWORKER_MXC_GIT to the absolute path of the Git executable mounted in MXC.");
  return executable;
}

const mergeConfig = ["-c", "user.name=OpenWorker", "-c", "user.email=openworker@localhost",
  "-c", "rerere.enabled=false", "-c", "merge.autoStash=false"];
const safeGitEnv = (signal?: AbortSignal) => ({
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  timeout: 120_000, maxBuffer: 256_000, signal,
});

async function git(directory: string, args: string[], signal?: AbortSignal, input?: string): Promise<string> {
  try {
    const options = safeGitEnv(signal);
    const command = execFile("git", [...gitConfig, "-C", directory, ...args], { ...options, env: { ...options.env, LC_ALL: "C" } });
    if (input !== undefined) command.child.stdin?.end(input);
    return (await command).stdout.trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    const detail = stderr?.split("\n").find(line => line.startsWith("fatal:")) ?? stderr?.split("\n").at(-1);
    throw new UsageError(`Git ${args[0]} failed${detail ? ` (${detail.slice(0, 250)})` : ""}.`);
  }
}

export class MergeConflict extends UsageError {
  constructor(readonly target: string, readonly files: string[]) {
    super("Merge conflict in " + files.join(", "));
  }
}

export type GitTeamRef = { base: string; scope: string; initialMode?:number; deferred?:boolean };
export type CodeSubmission = { id: string; base: string; commit: string; checksum?: string };
export type GitAssignment = { path: string; base: string; reviewedParent?:string; target?: OpenShellSandboxRef };

/** Snapshot tracked names only. A path-specific commit can include unstaged edits. */
export async function commitReviewPaths(directory:string,signal:AbortSignal) {
  const {stdout}=await execFile("git",[...gitConfig,"--no-optional-locks","-c","core.fsmonitor=false",
    "-C",directory,"status","--porcelain=v1","--no-renames","--untracked-files=no","-z"],
    {...safeGitEnv(signal),timeout:2000,maxBuffer:8000,encoding:"buffer"});
  const records=new TextDecoder("utf-8",{fatal:true}).decode(stdout).split("\0");
  if(records.pop()!=="")throw new UsageError("Incomplete Git status snapshot.");
  const stagedPathsBeforeCommand:string[]=[], unstagedTrackedPathsBeforeCommand:string[]=[];
  for (const record of records) {
    if (record.length<4 || record[2]!==" " || record.slice(0,2).includes("U") || ["AA","DD"].includes(record.slice(0,2)))
      throw new UsageError("Ambiguous Git status snapshot.");
    if (record[0]!==" ") stagedPathsBeforeCommand.push(record.slice(3));
    if (record[1]!==" ") unstagedTrackedPathsBeforeCommand.push(record.slice(3));
  }
  return {stagedPathsBeforeCommand,unstagedTrackedPathsBeforeCommand};
}

export async function gitRepository(directory: string, initialize = false, allowUnborn = false): Promise<{ root: string; head: string } | undefined> {
  let root: string;
  try {
    root = await git(directory, ["rev-parse", "--show-toplevel"]);
  } catch (error) {
    if (!initialize) return undefined;
    if (!(error instanceof UsageError) || !error.message.includes("not a git repository")) throw error;
    await git(directory, ["init", "--quiet", "--template=", "--initial-branch=main"]);
    root = directory;
  }
  root = await realpath(root);
  const readHead = () => git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  try {
    return {root, head:await readHead()};
  } catch (error) {
    if (!initialize) {
      // An unborn branch can host a Board before its first coding task.
      if (allowUnborn && await git(root, ["symbolic-ref", "-q", "HEAD"]).catch(() => "") &&
          !(await git(root, ["rev-parse", "--verify", "HEAD"]).catch(() => ""))) return {root,head:""};
      throw error;
    }
  }
  // Seed the branch without reading or changing the user's index.
  const ref = await git(root, ["symbolic-ref", "HEAD"]);
  if (!ref.startsWith("refs/heads/")) throw new UsageError("Choose a Git working tree with a local branch.");
  const tree = await git(root, ["hash-object", "-w", "-t", "tree", "--stdin"], undefined, "");
  const seed = await git(root, [...mergeConfig, "-c", "commit.gpgSign=false", "commit-tree", tree, "-m", "Start WorkerBots project"]);
  try {
    await git(root, ["update-ref", ref, seed, "0".repeat(seed.length)]);
  } catch (error) {
    // A concurrent launcher may already have seeded the same branch.
    try { return {root, head:await readHead()}; } catch { throw error; }
  }
  return {root, head:seed};
}

/** Inspect a tracked file or its patch at one revision in the managed local Lead checkout. */
export async function inspectLeadFile(directory:string, path:unknown, patch:boolean, signal:AbortSignal): Promise<Record<string,string>> {
  if (typeof path!=="string" || path.length>1024 || path.split("/").some(part=>!part || part==="." || part===".." || part.toLowerCase()===".git") ||
      /[:\\\x00-\x1f]/.test(path)) return {error:"Choose a repository-relative tracked file."};
  try {
    const commit=await git(directory,["rev-parse","--verify","HEAD^{commit}"],signal);
    if (!objectId.test(commit)) return {error:"The checkout has no current commit."};
    const args=patch ? ["--literal-pathspecs","show","--root","--no-ext-diff","--no-textconv","--no-color","--format=",commit,"--",path]
      : ["cat-file","blob",commit+":"+path];
    const {stdout}=await execFile("git",[...gitConfig,"-C",directory,...args],{...safeGitEnv(signal),maxBuffer:65536});
    if (stdout.includes("\0")) return {error:"Choose a text file."};
    return {commit,path,text:stdout};
  } catch {return {error:"Could not inspect this path at HEAD within the 64 KiB output limit."};}
}

async function fileHash(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

function validateSubmission(submission: CodeSubmission): void {
  if (!/^[0-9a-f]{32}$/.test(submission.id) || !objectId.test(submission.base)
    || !objectId.test(submission.commit) || (submission.checksum !== undefined && !/^[0-9a-f]{64}$/.test(submission.checksum)))
    throw new UsageError("The submitted revision could not be read.");
}

function hasUncommittedChanges(status: string): boolean {
  // The coding runtime owns this lock and may recreate it during a tool call.
  // Ignore only the exact untracked entry, including in an integration worktree.
  return status.split("\0").some((entry) => entry !== "" && entry !== "?? .openworker-coding.lock");
}

export class GitTeam {
  private integrationQueue: Promise<unknown> = Promise.resolve();
  private exclude?: Promise<void>;
  private readonly seeds = new Map<string, Promise<string>>();
  constructor(
    readonly repository: { root: string; head: string },
    private readonly directory: string,
    private readonly gateway?: LocalOpenShell,
    private readonly githubProvider?: string,
  ) {}

  newSession(base = this.repository.head,initialMode?:number): GitTeamRef {
    return { base, ...(!base ? {deferred:true} : {}), scope: randomUUID().replaceAll("-", ""), ...(initialMode===undefined?{}:{initialMode}) };
  }

  branch(ref: GitTeamRef): string {
    if (!objectId.test(ref.base) || !/^[0-9a-f]{32}$/.test(ref.scope))
      throw new UsageError("Invalid saved team workspace.");
    return `openworker/${ref.scope}`;
  }

  private commonDirectory(): Promise<string> {
    return git(this.repository.root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  }

  async localMetadataProject(): Promise<string | undefined> {
    // The SDK can register Git metadata that is contained in the selected project.
    const root = this.repository.root;
    const common = await realpath(await this.commonDirectory());
    const fromProject = relative(root, common);
    if (isAbsolute(fromProject) || fromProject.split(sep)[0] === "..") return undefined;
    try {
      await lstat(join(common, "objects", "info", "alternates"));
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return root;
  }

  private async localWorkspace(ref: GitTeamRef, label: string, commit: string, branch?: string, reuse = false, parentRoot = this.repository.root): Promise<string> {
    const name = this.branch(ref).split("/")[1]!;
    const project = this.repository.root;
    const parent = join(parentRoot, ".openworker", "worktrees");
    const leaf = `${name}-${label}`;
    let path = join(parent, leaf);
    await mkdir(parent, { recursive: true });
    if (await realpath(parent) !== parent) throw new UsageError("The team worktree folder must be inside the repository without symlinks.");
    const common = await this.commonDirectory();
    const lookup = (directory: string) => lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    let existing = await lookup(path);
    if (windows && !branch && !existing) {
      // The checkout is also the worker's home. Leave room for Git's config paths.
      path = join(parent, createHash("sha256").update(leaf).digest("hex").slice(0, 32));
      existing = await lookup(path);
    }
    if (existing) {
      if (!existing.isDirectory() || await realpath(await git(path, ["rev-parse", "--show-toplevel"])) !== path
        || await realpath(await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) !== await realpath(common))
        throw new UsageError("The existing team worktree could not be verified.");
      if (branch && await git(path, ["symbolic-ref", "--short", "HEAD"]) !== branch)
        throw new UsageError("The integration worktree is on an unexpected branch.");
      if (!branch && !reuse && await git(path, ["rev-parse", "HEAD"]) !== commit)
        throw new UsageError("This assignment already has a worktree at a different revision.");
      return path;
    }
    if (reuse) throw new UsageError("The requested builder workspace is missing. Choose a fresh checkout or restore the workspace.");
    this.exclude ??= (async () => {
      await mkdir(join(common, "info"), { recursive: true });
      const file = join(common, "info", "exclude");
      const list = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      const patterns = ["/.openworker/worktrees/"];
      if (windows) {
        // The runtime uses the checkout as USERPROFILE. PowerShell writes its own startup cache.
        patterns.push("/AppData/Local/Microsoft/Windows/PowerShell/StartupProfileData-NonInteractive");
      }
      const existingPatterns = new Set(list.split(/\r?\n/));
      const missing = patterns.filter(pattern => !existingPatterns.has(pattern));
      if (missing.length) await appendFile(file, "\n" + missing.join("\n") + "\n");
    })();
    await this.exclude;
    let checkout = ["--detach"];
    let startPoint = commit;
    if (branch) {
      const tip = await git(project, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch]).catch(() => "");
      if (tip && tip !== commit) throw new UsageError("The missing integration worktree's branch has moved.");
      // Git can create the branch before it fails to create the checkout.
      // Reuse only the original revision. Git still checks whether the branch is in use.
      checkout = tip ? [] : ["-b", branch];
      if (tip) startPoint = branch;
    }
    // Git for Windows passes this argument to its checkout subprocess in GIT_DIR.
    const destination = windows ? relative(project, path).split(sep).join("/") : path;
    await git(project, ["worktree", "add", ...checkout, "--", destination, startPoint]);
    return path;
  }

  private coordinator(ref:GitTeamRef):string {
    if (!/^[0-9a-f]{32}$/.test(ref.scope))throw new UsageError("Invalid saved team workspace.");
    return join(this.directory,"team-"+ref.scope);
  }

  async sessionWorkspace(ref:GitTeamRef,target?:OpenShellSandboxRef):Promise<string>{
    if (ref.deferred) {
      if (!/^[0-9a-f]{32}$/.test(ref.scope) || target) throw new UsageError("Invalid local team workspace.");
      try {
        const base:unknown = JSON.parse(await readFile(this.basePath(ref), "utf8"));
        if (typeof base!=="string" || !objectId.test(base)) throw new UsageError("Invalid saved team base.");
        await this.integration({...ref,base});
        ref.base=base;
        this.repository.head=base;
      } catch (error) { if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
      // Keep the SDK session rooted at the same directory across preparation and resume.
      const folder=this.coordinator(ref);
      await mkdir(folder,{recursive:true,mode:0o700});
      return folder;
    }
    return this.lead(ref,target);
  }

  async lead(ref:GitTeamRef,target?:OpenShellSandboxRef):Promise<string> {
    if(ref.initialMode===2){
      if(!target)throw new UsageError("Mode 3 requires an OpenShell Lead sandbox. Start this Board with --sandbox openshell.");
      return (await this.githubCheckout(target,ref,"lead",ref.base)).path;
    }
    const integration = await this.integration(ref);
    if (!target) return integration;
    return (await this.prepare(ref, "lead", target)).path;
  }

  private basePath(ref:GitTeamRef) { return join(this.directory, "workspace-base-"+ref.scope+".json"); }
  // A Lead created before Git keeps its original shell root even after preparation.
  async prepareLocalLead(ref: GitTeamRef) {
    const path = await this.prepareProject(ref);
    return { path, shellCwd: ref.deferred ? this.coordinator(ref) : path };
  }

  private preparing = new Map<string,Promise<string>>();

  prepareProject(ref:GitTeamRef):Promise<string> {
    const pending=this.preparing.get(ref.scope);
    if (pending) return pending;
    const prepare=async () => {
      if (!ref.base) {
        const current=await gitRepository(this.repository.root,false,true);
        if(current && current.root!==this.repository.root)throw new UsageError("Reopen the Board from the current project root.");
        const project=current?.head ? current : await gitRepository(this.repository.root,true);
        if (!project || project.root!==this.repository.root) throw new UsageError("The project repository changed. Reopen the Board from its project directory.");
        writeJsonAtomic(this.basePath(ref),project.head);
        const path=await this.integration({...ref,base:project.head});
        ref.base=project.head;
        this.repository.head=project.head;
        return path;
      }
      return await this.integration(ref);
    };
    const result=prepare().finally(()=>this.preparing.delete(ref.scope));
    this.preparing.set(ref.scope,result);
    return result;
  }

  async integration(ref: GitTeamRef): Promise<string> {
    const branch = this.branch(ref);
    let parent = this.repository.root;
    if (ref.deferred) {
      const coordinator = this.coordinator(ref);
      // Preserve existing checkouts. New Windows checkouts avoid the extra profile nesting.
      if (!windows || await lstat(join(coordinator, ".openworker", "worktrees", ref.scope + "-lead")).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      })) parent = coordinator;
    }
    return this.localWorkspace(ref, "lead", ref.base, branch, false, parent);
  }

  private artifact(ref: GitTeamRef, id: string): string {
    this.branch(ref);
    if (!/^[0-9a-f]{32}$/.test(id)) throw new UsageError("Invalid bundle reference.");
    return join(this.directory, "git-handoffs", ref.scope, id + ".bundle");
  }

  private reference(id: string): string { return `refs/openworker/submissions/${id}`; }

  private async remoteGit(target: OpenShellSandboxRef, directory: string, args: string[]): Promise<string> {
    if (!this.gateway) throw new UsageError("The OpenShell gateway is unavailable.");
    return (await this.gateway.workspaceExec(target, [sandboxGit(), ...gitConfig, "-C", directory, ...args])).trim();
  }

  private seed(ref: GitTeamRef, base: string): Promise<string> {
    const key = ref.scope + "/" + base;
    const existing = this.seeds.get(key);
    if (existing) return existing;
    const created = this.writeSeed(ref, base).finally(() => this.seeds.delete(key));
    this.seeds.set(key, created);
    return created;
  }

  private async writeSeed(ref: GitTeamRef, base: string): Promise<string> {
    const artifact = join(dirname(this.artifact(ref, ref.scope)), `seed-${base}.bundle`);
    if (await stat(artifact).then((value) => value.isFile(), () => false)) return artifact;
    const repo = this.repository.root;
    const pin = `refs/openworker/base/${ref.scope}/${base}`;
    await mkdir(dirname(artifact), { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(dirname(artifact), ".seed-"));
    try {
      await git(repo, ["update-ref", pin, base]);
      await git(repo, ["bundle", "create", join(stage, "seed.bundle"), pin]);
      await rename(join(stage, "seed.bundle"), artifact);
      return artifact;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  async prepare(ref: GitTeamRef, assignment: string, target?: OpenShellSandboxRef, submission?: CodeSubmission, reuse = false,parentRoot=this.repository.root): Promise<GitAssignment> {
    this.branch(ref);
    if (submission) validateSubmission(submission);
    const label = assignment === "lead" ? "lead" : createHash("sha256").update(assignment).digest("hex").slice(0, 16);
    const seedCommit = submission?.base ?? (assignment === "lead" ? ref.base
      : await git(this.repository.root, ["rev-parse", "--verify", `refs/heads/${this.branch(ref)}^{commit}`]));
    const base = submission?.commit ?? seedCommit;
    if (!target) {
      const path = await this.localWorkspace(ref, label, base, undefined, reuse,parentRoot);
      return { path, base: reuse ? await git(path, ["rev-parse", "HEAD"]) : base };
    }
    const gateway = this.gateway;
    if (!gateway) throw new UsageError("The OpenShell gateway is unavailable.");
    await gateway.workspaceExec(target, ["git", "--version"]).catch(() => {
      throw new UsageError("The OpenShell workspace needs Git. Use a Git-capable image such as node:24-bookworm.");
    });
    const path = posix.join(target.workspace, ".openworker", "worktrees", ref.scope + "-" + label);
    const existingHead = await this.remoteGit(target, path, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined);
    if (existingHead) {
      if (await this.remoteGit(target, path, ["rev-parse", "--show-toplevel"]) !== path)
        throw new UsageError("The sandbox assignment root is not a standalone checkout.");
      if (!reuse && existingHead !== base && label !== "lead") throw new UsageError("This sandbox assignment already has a different revision.");
      return { path, base: existingHead, target };
    }
    if (reuse) throw new UsageError("The requested builder workspace is unavailable in this sandbox. Choose a fresh checkout.");
    await gateway.workspaceExec(target, ["mkdir", "-p", "--", path]);
    await this.remoteGit(target, path, ["init", "--template=", `--object-format=${ref.base.length === 64 ? "sha256" : "sha1"}`, "."]);
    const seed = await this.seed(ref, seedCommit);
    await this.importRemote(target, path, seed, ".ow-base.bundle", `refs/openworker/base/${ref.scope}/${seedCommit}`, seedCommit);
    if (submission) {
      if (!submission.checksum) throw new UsageError("The submitted Git bundle is missing.");
      const artifact = this.artifact(ref, submission.id);
      if (await fileHash(artifact) !== submission.checksum) throw new UsageError("The submitted bundle checksum does not match.");
      await this.importRemote(target, path, artifact, ".ow-submission.bundle", this.reference(submission.id), submission.commit);
    }
    await this.remoteGit(target, path, ["checkout", "--detach", base, "--"]);
    await this.remoteGit(target, path, ["config", "user.name", "OpenWorker"]);
    await this.remoteGit(target, path, ["config", "user.email", "openworker@localhost"]);
    return { path, base, target };
  }

  private async importRemote(target: OpenShellSandboxRef, directory: string, local: string, file: string, ref: string, commit: string): Promise<void> {
    const remote = posix.join(directory, file);
    await this.gateway!.uploadWorkspaceFile(target, local, remote);
    try {
      await this.remoteGit(target, directory, ["bundle", "verify", remote]);
      await this.remoteGit(target, directory, ["fetch", "--no-tags", "--no-recurse-submodules", remote, `+${ref}:${ref}`]);
      if (await this.remoteGit(target, directory, ["rev-parse", "--verify", `${ref}^{commit}`]) !== commit)
        throw new UsageError("The transferred bundle contains a different commit.");
    } finally {
      await this.gateway!.workspaceExec(target, ["rm", "-f", "--", remote]);
    }
  }

  async resumeAssignment(ref:GitTeamRef, original:string, base:string, target?:OpenShellSandboxRef) {
    if (!objectId.test(base)) throw new UsageError("Invalid checkpoint base.");
    const workspace = await this.prepare(ref,original,target,undefined,true);
    const run = (args:string[]) => target ? this.remoteGit(target,workspace.path,args) : git(workspace.path,args);
    await run(["merge-base","--is-ancestor",base,"HEAD"]).catch(()=>{
      throw new UsageError("The saved checkout has diverged from the assignment base. Check the original worktree.");
    });
    if (await run(["ls-files","--unmerged"])) throw new UsageError("Resolve outstanding Git conflicts before resuming.");
    return {...workspace,base};
  }

  async submit(ref: GitTeamRef, workspace: GitAssignment, id: string): Promise<CodeSubmission> {
    const { path, base, target } = workspace;
    const run = (args: string[]) => target ? this.remoteGit(target, path, args) : git(path, args);
    if (hasUncommittedChanges(await run(statusArgs)))
      throw new UsageError("Commit your intended changes and leave a clean workspace before submitting.");
    const commit = await run(["rev-parse", "--verify", "HEAD^{commit}"]);
    const submission = { id, base, commit };
    validateSubmission(submission);
    if (commit === base) throw new UsageError("Create a commit with your changes before submitting.");
    await run(["merge-base", "--is-ancestor", base, commit]);
    if(workspace.reviewedParent)await run(["merge-base","--is-ancestor",workspace.reviewedParent,commit]);
    const reference = this.reference(id);
    await run(["update-ref", reference, commit]);
    if (!target) return submission;

    const artifact = this.artifact(ref, id);
    const stage = `${artifact}.${randomUUID()}`;
    await mkdir(join(this.directory, "git-handoffs", ref.scope), { recursive: true, mode: 0o700 });
    const remote = posix.join(path, `.openworker-${id}.bundle`);
    await run(["bundle", "create", remote, `${base}..${reference}`]);
    try {
      await this.gateway!.downloadWorkspaceFile(target, remote, stage);
      await git(this.repository.root, ["bundle", "verify", stage]);
      await git(this.repository.root, ["fetch", "--no-tags", "--no-recurse-submodules", stage, `+${reference}:${reference}`]);
      if (await git(this.repository.root, ["rev-parse", "--verify", `${reference}^{commit}`]) !== commit)
        throw new UsageError("The received bundle contains a different commit.");
      const checksum = await fileHash(stage);
      await rename(stage, artifact);
      return { ...submission, checksum };
    } finally {
      await rm(stage, { force: true });
      await this.gateway!.workspaceExec(target, ["rm", "-f", "--", remote]);
    }
  }

  async integrationHead(ref: GitTeamRef): Promise<string> {
    return git(this.repository.root, ["rev-parse", "--verify", "refs/heads/" + this.branch(ref) + "^{commit}"]);
  }

  async containsSubmission(head:string, submitted:string):Promise<boolean>{
    if(!objectId.test(head) || !objectId.test(submitted))return false;
    return await git(this.repository.root,["merge-base",head,submitted]).catch(()=>undefined) === submitted;
  }

  integrate(ref: GitTeamRef, submission: CodeSubmission, validate = () => {}) {
    const operation = this.integrationQueue.then(() => this.mergeReviewed(ref, submission, validate));
    this.integrationQueue = operation.catch(() => {});
    return operation;
  }

  private async mergeReviewed(ref: GitTeamRef, submission: CodeSubmission, validate: () => void) {
    validateSubmission(submission);
    const path = await this.integration(ref);
    const run = (args: string[]) => git(path, args);
    validate();
    const pinned = await run(["rev-parse", "--verify", this.reference(submission.id) + "^{commit}"]);
    if (pinned !== submission.commit) throw new UsageError("The submitted Git reference changed.");
    if (hasUncommittedChanges(await run(statusArgs)))
      throw new UsageError("The integration worktree has uncommitted changes.");
    const head = await run(["rev-parse", "HEAD"]);
    const common = await run(["merge-base", head, pinned]);
    let commit = common === pinned ? head : pinned;
    if (common !== head && common !== pinned) {
      // A disposable index keeps conflict markers out of the Lead checkout.
      const scratch = await this.localWorkspace(ref, "merge-" + randomUUID(), head);
      try {
        try {
          await git(scratch, [...mergeConfig, "merge", "--no-ff", "--no-gpg-sign", "-m", "Merge reviewed submission " + pinned.slice(0,12), "--", pinned]);
        } catch (error) {
          const files = (await git(scratch, ["diff","--name-only","--diff-filter=U","-z"])).split("\0").filter(Boolean);
          if (files.length) throw new MergeConflict(head, files);
          throw error;
        }
        commit = await git(scratch, ["rev-parse","HEAD"]);
      } finally {
        await run(["worktree","remove","--force","--",scratch]);
      }
    }
    validate();
    if (await run(["rev-parse","HEAD"]) !== head) throw new UsageError("The integration target changed. Retry integration.");
    if (head !== commit) {
      if(await run(["symbolic-ref","--short","HEAD"])!==this.branch(ref) || hasUncommittedChanges(await run(statusArgs)))
        throw new UsageError("The integration checkout changed while merging.");
      validate();
      await run(["merge","--ff-only","--",commit]);
    }
    return { branch: this.branch(ref), commit, submission: pinned, workspace: path };
  }

  async prepareResolution(ref:GitTeamRef, originalRef:string, submission:CodeSubmission, targetHead:string, target?:OpenShellSandboxRef) {
    if(!objectId.test(targetHead)) throw new UsageError("Invalid conflict target revision.");
    const workspace=await this.prepare(ref,originalRef,target,submission,true);
    const run=(args:string[])=>target ? this.remoteGit(target,workspace.path,args) : git(workspace.path,args);
    if(workspace.base!==submission.commit){
      // A retry can follow a committed resolution whose report or upload was interrupted.
      await run(["merge-base","--is-ancestor",submission.commit,workspace.base]);
      await run(["merge-base","--is-ancestor",targetHead,workspace.base]);
      if(hasUncommittedChanges(await run(statusArgs)))throw new UsageError("The resolved checkout contains unsubmitted changes.");
      return {...workspace,base:targetHead,reviewedParent:submission.commit};
    }
    const merging=await run(["rev-parse","--verify","MERGE_HEAD"]).catch(()=>undefined);
    if(!merging){
      if(hasUncommittedChanges(await run(statusArgs)))throw new UsageError("The implementation checkout contains unsubmitted changes.");
      if(target){
        const seed=await this.seed(ref,targetHead);
        await this.importRemote(target,workspace.path,seed,".ow-target.bundle",`refs/openworker/base/${ref.scope}/${targetHead}`,targetHead);
      }
      try {await run([...mergeConfig,"merge","--no-commit","--no-ff","--",targetHead]);}
      catch(error){if(!await run(["ls-files","--unmerged"]))throw error;}
    }
    if(await run(["rev-parse","--verify","MERGE_HEAD"])!==targetHead)throw new UsageError("Unexpected merge in the worker checkout.");
    return {...workspace,base:targetHead,reviewedParent:submission.commit};
  }

  async prepareLeadStage(ref:GitTeamRef, assignment:string, submission:CodeSubmission|undefined, savedBase:string|undefined,target?:OpenShellSandboxRef):Promise<GitAssignment> {
    const root=await this.lead(ref,target);
    const work=await this.prepare(ref,assignment,target?{...target,workspace:root}:undefined,submission,!!savedBase,root);
    return {...work,base:savedBase??work.base};
  }

  async confirmGithubMerge(work:GitAssignment,repository:string,branch:string,commit:string){
    const expectedRepo=await this.githubRepository();
    if(!work.target || repository!==expectedRepo || !objectId.test(commit))throw new UsageError("Choose the team's remote repository and reviewed revision.");
    const run=(args:string[])=>this.remoteGit(work.target!,work.path,args);
    await git(this.repository.root,["check-ref-format","refs/heads/"+branch]);
    const origin="https://github.com/"+expectedRepo+".git";
    const symref=await run(["ls-remote","--symref",origin,"HEAD"]);
    const target=/^ref: refs\/heads\/([^\s]+)\s+HEAD$/m.exec(symref)?.[1];
    if(!target || target===branch)throw new UsageError("Merge the ticket branch into the repository default branch.");
    const pushed=await run(["ls-remote",origin,"refs/heads/"+branch]);
    if(pushed.split(/\s+/)[0]!==commit)throw new UsageError("The ticket branch moved or is unavailable. Check the current revision.");
    await run(["fetch","--no-tags",origin,"refs/heads/"+target]);
    const tip=await run(["rev-parse","FETCH_HEAD"]);
    await run(["merge-base","--is-ancestor",commit,tip]);
    return {branch:target,commit,tip};
  }

  async githubRepository():Promise<string> {
    const remote=await git(this.repository.root,["remote","get-url","origin"]);
    const match=/^(?:https:\/\/github\.com\/|git@github\.com:)([a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(remote);
    if(!match || match[1]!.split("/").some(part=>part==="." || part===".."))throw new UsageError("Configure a GitHub origin for the team's repository.");
    return match[1]!;
  }

  async joinedGithubCheckout(repository:string,commit:string,branch?:string){
    if(!objectId.test(commit) || await this.githubRepository()!==repository)throw new UsageError("Open this worker in a clone of the assigned GitHub repository.");
    const origin="https://github.com/"+repository+".git";
    if(branch)await git(this.repository.root,["check-ref-format","refs/heads/"+branch]);
    const helperKey="credential."+origin+".helper";
    try {
      await git(this.repository.root,["-c",helperKey+"="+githubCredentialHelper,"fetch","--no-tags",origin,branch?"refs/heads/"+branch:commit]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      const denied = /authenticat|could not read Username|repository .*not found|unable to access.*40[13]|permission denied/i.test(detail);
      throw new UsageError(denied ? "Board connected. GitHub denied repository access. Check the worker’s repository credential." :
        "Board connected. GitHub fetch failed. Check the repository address, network and assigned revision.");
    }
    if (branch && await git(this.repository.root,["rev-parse","FETCH_HEAD"]) !== commit)
      throw new UsageError("Board connected. The GitHub branch moved from the assigned revision. Refresh the review ticket.");
    const ref=this.newSession(commit);
    const path=await this.localWorkspace(ref,"assignment",commit);
    return path;
  }

  async githubCheckout(target:OpenShellSandboxRef,ref:GitTeamRef,assignment:string,commit:string,branch?:string):Promise<GitAssignment> {
    this.branch(ref);
    if(!this.gateway || !objectId.test(commit))throw new UsageError("A sandbox and a pinned commit are required.");
    if(this.githubProvider)await this.gateway.attachProvider(target,this.githubProvider);
    const repository=await this.githubRepository();
    const directory=(windows ? win32 : posix).join(target.workspace,".openworker","github",ref.scope,createHash("sha256").update(assignment).digest("hex").slice(0,16));
    const url="https://github.com/"+repository+".git";
    if(branch)await git(this.repository.root,["check-ref-format","refs/heads/"+branch]);
    if (windows) {
      await this.gateway.workspaceExec(target,[target.executable,"mxc-checkout",target.workspace,directory,sandboxGit(),repository]);
    } else await this.gateway.workspaceExec(target,["mkdir","-p",directory]);
    const exec=(args:string[])=>this.remoteGit(target,directory,args);
    if (!windows) await exec(["init","--template=","."]);
    const origin=await exec(["remote","get-url","origin"]).catch(()=>undefined);
    if(origin && origin!==url)throw new UsageError("The existing checkout has a different origin.");
    if(!origin)await exec(["remote","add","origin",url]);
    if (!windows) await exec(["config","--local","credential."+url+".helper",githubCredentialHelper]);
    const existing=await exec(["rev-parse","--verify","HEAD"]).catch(()=>undefined);
    if(existing && existing!==commit && assignment!=="lead")throw new UsageError("This assignment checkout already contains another revision.");
    if(!existing){
      await exec(["fetch","--no-tags","origin",branch?"refs/heads/"+branch:commit]);
      await exec(["checkout","--detach",commit,"--"]);
    }
    await exec(["config","user.name","OpenWorker"]);
    await exec(["config","user.email","openworker@localhost"]);
    return {path:directory,base:commit,target};
  }

  async checkoutSubmission(ref:GitTeamRef, submission:CodeSubmission, target?:OpenShellSandboxRef):Promise<GitAssignment> {
    validateSubmission(submission);
    const pinned=await git(this.repository.root,["rev-parse","--verify",this.reference(submission.id)+"^{commit}"]);
    if(pinned!==submission.commit) throw new UsageError("The ticket revision changed.");
    const lead=await this.lead(ref,target);
    const attempt="inspect-"+randomUUID();
    if(target) return this.prepare(ref,attempt,{...target,workspace:lead},submission);
    const path=await this.localWorkspace(ref,attempt,submission.commit,undefined,false,lead);
    return {path,base:submission.commit};
  }

  async inspectReview(workspace: GitAssignment): Promise<{ head: string; dirty: boolean }> {
    const { target, path } = workspace;
    const run = (args: string[]) => target ? this.remoteGit(target, path, args) : git(path, args);
    return { head: await run(["rev-parse", "HEAD"]), dirty: hasUncommittedChanges(await run(statusArgs)) };
  }

  async submissionPatch(submission: CodeSubmission): Promise<string> {
    if (!objectId.test(submission.base) || !objectId.test(submission.commit)) return "";
    // The submission was exported into the repository, including for a sandbox assignment.
    return git(this.repository.root, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", submission.base, submission.commit, "--"],
      AbortSignal.timeout(4000));
  }

  async checkVerification(workspace: GitAssignment, commit: string): Promise<void> {
    const { target, path } = workspace;
    const run = (args: string[]) => target ? this.remoteGit(target, path, args) : git(path, args);
    if (await run(["rev-parse", "--verify", "HEAD^{commit}"]) !== commit
      || await run(["status", "--porcelain", "--untracked-files=no"]))
      throw new UsageError("Verification changed the submitted revision or its tracked files. Use a fresh verifier checkout.");
  }
}
