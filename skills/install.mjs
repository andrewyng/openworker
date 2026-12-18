#!/usr/bin/env node
// Project or user-wide installation with explicit replacement and retained backups.
import { mkdir, mkdtemp, lstat, realpath, readFile, writeFile, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
const source = dirname(fileURLToPath(import.meta.url));
// Where each agent loads skills from, per its official documentation (see README).
// Agents that read the shared `.agents/skills` folder all get that one copy.
const shared = {project:['.agents','skills'], global:['.agents','skills'], readers:'Codex, Cursor, Gemini CLI, OpenCode, Windsurf, GitHub Copilot CLI and other agents that read .agents/skills',
 extraFiles:['agents/openai.yaml']}; // Codex-only metadata; other agents ignore it.
export const AGENTS = Object.freeze({
 openworker:{project:['.coworker','skills'], global:'openworker', readers:'the OpenWorker desktop app', extraFiles:[]},
 claude:{project:['.claude','skills'], global:['.claude','skills'], readers:'Claude Code', extraFiles:[]},
 // VS Code's default Copilot harness documents only these; every Copilot surface reads them.
 copilot:{project:['.github','skills'], global:['.copilot','skills'], readers:'GitHub Copilot (VS Code, CLI and cloud agent)', extraFiles:[]},
 codex:shared, cursor:shared, gemini:shared, opencode:shared, windsurf:shared, agents:shared,
});
const agentNames = Object.keys(AGENTS).join(', ');
const usage = 'openworker-harness-builder ((--agent <name> | --detect-agents) (--project /path/to/your-app | --global) | --dir /path/to/skills) [--replace-existing]';
// Detection hints are separate from the destinations the agents can read.
const agentFolders = {
 openworker:{project:['.coworker']},
 claude:{project:['.claude'], home:['.claude']},
 copilot:{project:['.github','skills'], home:['.copilot']},
 codex:{project:['.codex'], home:['.codex']},
 cursor:{project:['.cursor'], home:['.cursor']},
 gemini:{project:['.gemini'], home:['.gemini']},
 opencode:{project:['.opencode'], home:['.config','opencode']},
 windsurf:{project:['.windsurf'], home:['.codeium','windsurf']},
 agents:{project:['.agents','skills'], home:['.agents','skills']},
};
const files = ['SKILL.md','references/desktop.md','references/web.md','references/sdk.md','references/projects.md','references/tools.md','references/approvals.md','references/memory.md','references/local-script.md','references/runtime-options.md','references/subagents.md','references/observability.md','references/evals.md','references/railway.md','assets/railway/Dockerfile','assets/railway/.dockerignore','assets/local-script/file-tools.mjs','assets/local-script/organizer.mjs'];
const agentFiles = [...new Set(Object.values(AGENTS).flatMap(entry => entry.extraFiles))];
const scopeError = () => Error(`Use ${usage}; choose exactly one installation scope.`);
function validate({agent, project, global: userWide = false, dir, replaceExisting = false}) {
 if (typeof userWide !== 'boolean' || typeof replaceExisting !== 'boolean' ||
     (project !== undefined && (typeof project !== 'string' || !project.trim())) ||
     (dir !== undefined && (typeof dir !== 'string' || !dir.trim()))) throw scopeError();
 if (dir !== undefined) {
  if (agent !== undefined || project !== undefined || userWide) throw Error(`--dir replaces --agent, --project and --global. Use ${usage}.`);
  return;
 }
 if (agent === undefined) throw Error(`Choose an agent with --agent (${agentNames}), or another agent's skills folder with --dir. Use ${usage}.`);
 if (typeof agent !== 'string' || !Object.hasOwn(AGENTS, agent))
  throw Error(`Unknown agent "${agent}". Choose one of: ${agentNames}. For another agent, use --dir /path/to/its/skills.`);
 if (userWide === (project !== undefined)) throw scopeError();
}
// Mirrors coworker/secrets.py state_dir(): the folder the OpenWorker desktop app reads.
export function openworkerStateDir({env = process.env, platform = process.platform, userHome = homedir()} = {}) {
 const expand = path => path === '~' || /^~[\\/]/.test(path) ? join(userHome, path.slice(1)) : path;
 if (env.COWORKER_STATE_DIR) return resolve(expand(env.COWORKER_STATE_DIR));
 const confined = (env.OPENWORKER_BASE_DIR || '').trim();
 if (confined) return join(resolve(expand(confined)), 'state');
 if (platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'coworker');
 return join(userHome, '.config', 'coworker');
}
// Root is the user's own folder (it may be linked); every part below it must be a real directory.
async function target({agent, project, global: userWide = false, dir}, {userHome, env, platform}) {
 if (dir !== undefined) {
  const folder = resolve(dir), parent = dirname(folder);
  if (parent === folder) throw Error('--dir must name a skills folder, not a filesystem root.');
  return {root: await realpath(parent), parts: [basename(folder)], extraFiles: []};
 }
 const entry = AGENTS[agent];
 if (!userWide) return {root: await realpath(project), parts: entry.project, ...entry};
 if (entry.global !== 'openworker') return {root: await realpath(userHome), parts: entry.global, ...entry};
 // The app creates its state folder on first run; create it the same way if it is missing.
 const state = openworkerStateDir({env, platform, userHome});
 await mkdir(state, {recursive:true});
 return {root: await realpath(state), parts: ['skills'], ...entry};
}
export function parseInstallArgs(args) {
 const {values} = parseArgs({args, options:{agent:{type:'string'}, 'detect-agents':{type:'boolean'}, project:{type:'string'}, global:{type:'boolean'}, dir:{type:'string'}, 'replace-existing':{type:'boolean'}}});
 const {'replace-existing': replaceExisting, 'detect-agents': detect, ...options} = values;
 if (replaceExisting !== undefined) options.replaceExisting = replaceExisting;
 if (detect) {
  if (options.agent !== undefined || options.dir !== undefined) throw Error('--detect-agents cannot be combined with --agent or --dir.');
  validate({...options, agent:'agents'});
  return {...options, detect};
 }
 validate(options);
 return options;
}
async function hasAgentFolder(root, parts) {
 try {
  for (const part of parts) {
   root = join(root, part);
   if (!(await lstat(root)).isDirectory()) return false;
  }
  return true;
 } catch (error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
  throw error;
 }
}
async function detectAgents({project}, environment) {
 const userHome = await realpath(environment.userHome);
 const projectRoot = project === undefined ? undefined : await realpath(project);
 const state = openworkerStateDir(environment);
 const detected = [];
 for (const [agent, folders] of Object.entries(agentFolders)) {
  const atHome = agent === 'openworker'
   ? await hasAgentFolder(dirname(state), [basename(state)])
   : await hasAgentFolder(userHome, folders.home);
  if (atHome || (projectRoot && await hasAgentFolder(projectRoot, folders.project))) detected.push(agent);
 }
 return detected;
}
async function realDirectory(path) {
 try { await mkdir(path); } catch(error) { if(error.code !== 'EEXIST') throw error; }
 const stat = await lstat(path);
 if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error(`Expected a real directory: ${path}`);
}
async function existingDirectory(path) {
 try {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error(`Expected a real skill directory: ${path}`);
  return stat;
 } catch(error) { if(error.code === 'ENOENT') return null; throw error; }
}
export async function install(options, {
 userHome = homedir(), env = process.env, platform = process.platform,
 confirmReplace, onBackup = () => {}, renamePath = rename,
} = {}) {
 validate(options);
 const {replaceExisting = false} = options;
 const pkg = JSON.parse(await readFile(join(source,'package.json'),'utf8'));
 // Read and validate the complete package before touching an existing install.
 const packaged = new Map(await Promise.all([...files, ...agentFiles].map(async name =>
  [name, await readFile(join(source,'openworker-harness-builder',name))])));
 const where = await target(options, {userHome, env, platform});
 const names = [...files, ...where.extraFiles];
 const content = names.map(name => packaged.get(name));
 const {root} = where;
 if (!(await lstat(root)).isDirectory()) throw Error('Installation root must be an existing directory.');
 // The folder holding the skills folder keeps the lock, staging copy and backups.
 let settings = root;
 for (const part of where.parts.slice(0, -1)) { settings = join(settings, part); await realDirectory(settings); }
 const parent = join(settings, where.parts.at(-1)); await realDirectory(parent);
 const destination = join(parent, 'openworker-harness-builder');
 // Serialize installers; an interrupted process leaves a visible, reviewable lock.
 const lock = join(settings, '.openworker-harness-builder.install-lock');
 try { await mkdir(lock); }
 catch(error) {
  if(error.code !== 'EEXIST') throw error;
  throw Error(`Installation lock exists: ${lock}. If no installer is running, review and remove that lock directory before retrying.`);
 }
 let stage, backup, backupContainer, moved = false;
 try {
  const previous = await existingDirectory(destination);
  if (previous && !replaceExisting) {
   if (!confirmReplace) throw Object.assign(Error('An installation already exists. Run interactively to review replacement, or use --replace-existing to replace it with a backup.'), {code:'EEXIST'});
   if (await confirmReplace(destination) !== true)
    throw Object.assign(Error('Installation cancelled; existing skill unchanged.'), {code:'INSTALL_CANCELLED'});
  }
  // Staging and backups stay outside the watched skills directory, so neither
  // partial installs nor old copies can be discovered as additional skills.
  stage = await mkdtemp(join(settings, '.harness-builder-stage-'));
  for (const [index,name] of names.entries()) {
   await mkdir(dirname(join(stage,name)), {recursive:true});
   await writeFile(join(stage,name), content[index], {flag:'wx'});
  }
  await writeFile(join(stage,'references/installation.json'), JSON.stringify({
   package:pkg.name, version:pkg.version, sdkPackage:'@openworkerai/harness-sdk', sdkVersion:pkg.openworkerSdkVersion,
  },null,2)+'\n', {flag:'wx'});
  const current = await existingDirectory(destination);
  if (!!previous !== !!current || (previous && (previous.ino !== current.ino || previous.dev !== current.dev)))
   throw Error('The existing installation changed while preparing. Review it and retry.');
  if (previous) {
   const backupRoot = join(settings, 'skill-backups'); await realDirectory(backupRoot);
   backupContainer = await mkdtemp(join(backupRoot, 'openworker-harness-builder-'));
   backup = join(backupContainer, 'openworker-harness-builder');
   await renamePath(destination, backup); moved = true;
  }
  try { await renamePath(stage, destination); stage = undefined; }
  catch(error) {
   if (moved) {
    try { await renamePath(backup, destination); moved = false; }
    catch { throw Error(`Replacement failed and the previous installation could not be restored automatically. Its backup is preserved at ${backup}. Inspect ${destination} before retrying.`, {cause:error}); }
    throw Error('Replacement failed; the previous installation was restored.', {cause:error});
   }
   throw error;
  }
 } finally {
  if(stage) await rm(stage, {recursive:true,force:true});
  if(backupContainer && !moved) await rmdir(backupContainer);
  await rmdir(lock);
 }
 if(backup) onBackup(backup);
 return destination;
}
const help = `${usage}

--agent chooses where the skill goes (project folder | --global folder):
  openworker   .coworker/skills | OpenWorker state folder/skills
               (Windows: %APPDATA%\\coworker\\skills; macOS/Linux: ~/.config/coworker/skills)
  claude       .claude/skills   | ~/.claude/skills
  copilot      .github/skills   | ~/.copilot/skills
  codex, cursor, gemini, opencode, windsurf, agents
               .agents/skills   | ~/.agents/skills   (one shared copy these agents all read)
--detect-agents checks for known folders in your home directory and selected project,
  then installs once per detected destination. Use --global or --project with it.
--dir installs into <dir>/openworker-harness-builder for any other agent; the
  installer keeps its lock and backups in the folder that contains <dir>.
Existing skills prompt in an interactive terminal; --replace-existing skips that prompt.
Replacements always save a backup outside the active skills directory.
`;
export async function runCli(args, {input = stdin, output = stdout, errorOutput = stderr, userHome = homedir(), env = process.env, platform = process.platform} = {}) {
 if(args.length === 1 && args[0] === '--help') { output.write(help); return 0; }
 try {
  const options = parseInstallArgs(args);
  const {detect, ...scope} = options;
  const environment = {userHome,env,platform};
  let installations = [scope];
  if (detect) {
   const agents = await detectAgents(scope, environment);
   if (!agents.length) throw Error('No known agent folders detected. Choose an agent with --agent or a skills folder with --dir.');
   output.write(`Detected: ${agents.join(', ')}\n`);
   const destinations = new Map(agents.map(agent => [AGENTS[agent], agent]));
   installations = [...destinations.values()].map(agent => ({...scope,agent}));
  }
  const confirmReplace = input.isTTY && output.isTTY ? async destination => {
   output.write(`Existing skill: ${destination}\n`);
   const terminal = createInterface({input,output,terminal:false});
   const controller = new AbortController();
   terminal.once('close',()=>controller.abort());
   try {
    const answer = await terminal.question('Replace the existing skill? A backup will be saved. [y/N] ', {signal:controller.signal});
    return /^(y|yes)$/i.test(answer.trim());
   } catch { return false; } // EOF/cancel never authorizes replacement.
   finally { terminal.close(); }
  } : undefined;
  let status = 0;
  for (const selection of installations) {
   try {
    let backup;
    const destination = await install(selection, {...environment,confirmReplace,onBackup:path => {backup = path;}});
    if(backup) output.write(`Backup saved: ${backup}\n`);
    const readers = selection.dir === undefined ? AGENTS[selection.agent].readers : 'the agent that reads that folder';
    const next = selection.agent === 'openworker'
     ? `OpenWorker picks it up from your next message${selection.global ? '' : ' in a conversation using that project folder'}.`
     : `Open a new coding-agent session${selection.global || selection.dir !== undefined ? '' : ' in that project'} to use openworker-harness-builder.`;
    output.write(`Installed: ${destination}\nRead by ${readers}.\n${next}\n`);
   } catch(error) {
    if (!detect) throw error;
    if (error.code === 'INSTALL_CANCELLED') output.write(`${selection.agent}: ${error.message}\n`);
    else {
     errorOutput.write(`${selection.agent}: ${error.message}\n`);
     status = 1;
    }
   }
  }
  return status;
 } catch(error) {
  if(error.code === 'INSTALL_CANCELLED') { output.write(error.message+'\n'); return 0; }
  errorOutput.write(error.message+'\n'); return 1;
 }
}
// Canonicalize both sides for Windows directory casing and npm's symlinked bin.
const entryPath = process.argv[1] && await realpath(process.argv[1]).catch(() => resolve(process.argv[1]));
const modulePath = await realpath(fileURLToPath(import.meta.url));
const isMain = entryPath && (process.platform === 'win32'
 ? entryPath.toLowerCase() === modulePath.toLowerCase() : entryPath === modulePath);
if (isMain) process.exitCode = await runCli(process.argv.slice(2));
